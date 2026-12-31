/**
 * JetBrains' YAML inspection "Recursive alias" (`YAMLRecursiveAliasInspection`): an alias
 * (`*name`) whose anchor (`&name`) has a value that contains the alias, such as
 * `x: &an {y: *an}`. The check reads only the syntax tree; aliases resolve per document to
 * the last anchor of the same name before them.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  YAML_RECURSIVE_ALIAS_INSPECTION,
  YAML_RECURSIVE_ALIAS_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

const DEBOUNCE_MS = 300;
const PARSE_MS = 50;
const SOURCE = "YAML";

export interface RecursiveAliasFinding {
  /** The alias (`*name`), including the `*`. */
  from: number;
  to: number;
}

/** The name an anchor or alias node names, without the `&` or `*`. */
function nodeName(node: SyntaxNode, doc: Text): string {
  const text = doc.sliceString(node.from, node.to);
  // In `{*a: 1}` the parser folds the separator into the key and reports a missing colon.
  // Otherwise a trailing colon belongs to the name, as in `&a: [*a:]`.
  if (
    node.name === "Alias" &&
    text.endsWith(":") &&
    node.parent?.name === "Key" &&
    node.parent.nextSibling?.type.isError
  )
    return text.slice(1, -1);
  return text.slice(1);
}

/** The value an anchor marks: the child after the anchor in its enclosing `Anchored` node. */
function anchoredValue(anchor: SyntaxNode): SyntaxNode | null {
  const parent = anchor.parent;
  if (!parent || parent.name !== "Anchored") return null;
  let value = anchor.nextSibling;
  while (value && value.name === "Comment") value = value.nextSibling;
  return value;
}

/** Whether `node` lies inside `outer` (or is `outer`). */
function isInside(node: SyntaxNode, outer: SyntaxNode): boolean {
  for (let current: SyntaxNode | null = node; current; current = current.parent) {
    if (current.from === outer.from && current.to === outer.to && current.name === outer.name) return true;
  }
  return false;
}

/** Aliases in `state` whose anchor's value contains them, in source order. */
export function recursiveAliasFindings(state: EditorState): RecursiveAliasFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_MS) ?? syntaxTree(state);
  const doc = state.doc;
  const findings: RecursiveAliasFinding[] = [];
  for (const document of tree.topNode.getChildren("Document")) {
    // An alias resolves to the last anchor of the same name before it in its document.
    const anchors = new Map<string, SyntaxNode>();
    document.cursor().iterate((node) => {
      if (node.name === "Anchor") {
        anchors.set(nodeName(node.node, doc), node.node);
      } else if (node.name === "Alias") {
        const name = nodeName(node.node, doc);
        const anchor = anchors.get(name);
        const value = anchor ? anchoredValue(anchor) : null;
        // Leave out a `:` the node took from the mapping key after the alias.
        if (value && isInside(node.node, value)) findings.push({ from: node.from, to: node.from + 1 + name.length });
      }
    });
  }
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[YAML_RECURSIVE_ALIAS_INSPECTION]?.enabled ?? enabledByDefault(YAML_RECURSIVE_ALIAS_INSPECTION);

function problemsOf(doc: Text, findings: readonly RecursiveAliasFinding[]): Diagnostic[] {
  return findings.map(({ from, to }) => ({
    range: offsetsToRange(doc, from, to),
    severity: "error",
    message: tx`Alias can't be recursive`,
    source: SOURCE,
    code: YAML_RECURSIVE_ALIAS_INSPECTION,
  }));
}

/** Reports YAML aliases that resolve to an anchor whose value contains them. */
export function yamlRecursiveAliasExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "yaml" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    const release = holdFileDiagnostics(ctx.path, YAML_RECURSIVE_ALIAS_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clear = () => setFileDiagnostics(ctx.path, YAML_RECURSIVE_ALIAS_PRODUCER, []);

    const run = () => {
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = recursiveAliasFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      setFileDiagnostics(ctx.path, YAML_RECURSIVE_ALIAS_PRODUCER, [
        ...applyProfile(profile, YAML_RECURSIVE_ALIAS_PRODUCER, problemsOf(doc, findings)),
      ]);
    };

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    run();

    return {
      update: (update) => {
        if (update.docChanged) schedule(DEBOUNCE_MS);
      },
      destroy: () => {
        clearTimeout(timer);
        offProfile();
        release();
      },
    };
  });
  return plugin;
}
