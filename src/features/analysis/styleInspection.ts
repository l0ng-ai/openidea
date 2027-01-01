/** The editor side of the style sheet inspections: publishes what one finds as local diagnostics, with a quick fix if there is one. */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode, SyntaxNodeRef, Tree } from "@lezer/common";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic } from "@/platform/ipc";

/** Larger documents are not scanned after each edit. */
export const MAX_LENGTH = 200_000;
const DEBOUNCE_MS = 300;
const SOURCE = "CSS";

/** Languages with style sheet code. */
const STYLE_LANGUAGES = ["css", "scss", "sass", "less", "html", "vue", "svelte"];

/** Visits the nodes of `tree`, with those of `style` attributes. */
export function iterateStyles(tree: Tree, visit: (node: SyntaxNodeRef) => void) {
  const enter = (ref: SyntaxNodeRef) => {
    if (ref.name === "AttributeValue") {
      // The tree of a `style` attribute is an overlay, which iterating the tree leaves out.
      let styles: SyntaxNode | null = tree.resolveInner(ref.from + 1, 1);
      while (styles && styles.name !== "Styles") styles = styles.parent;
      styles?.cursor().iterate(enter);
    } else visit(ref);
  };
  tree.iterate({ enter });
}

/** The change that deletes a declaration or an at-rule, with its line when nothing else is on it. */
export function removeStatement({ doc }: EditorState, { from, to }: { from: number; to: number }) {
  const line = doc.lineAt(from);
  const last = doc.lineAt(to);
  const rest = doc.sliceString(to, last.to);
  const tail = /^\s*;?[^\S\r\n]*/.exec(rest)![0];
  if (tail.length < rest.length || doc.sliceString(line.from, from).trim()) return { from, to: to + tail.length };
  return last.to < doc.length
    ? { from: line.from, to: last.to + 1 }
    : { from: Math.max(0, line.from - 1), to: last.to };
}

interface StyleInspection<Finding> {
  /** The inspection's id in the profile. */
  id: string;
  producer: string;
  find: (state: EditorState, language: string) => Finding[];
  message: (finding: Finding) => string;
  quickFix?: {
    id: string;
    label: () => string;
    /** Whether it is offered for a finding; always when left out. */
    canFix?: (finding: Finding) => boolean;
    changes: (state: EditorState, finding: Finding) => ChangeSpec;
  };
}

/** The editor extension of an inspection. */
export function styleInspection<Finding extends { from: number; to: number }>({
  id,
  producer,
  find,
  message,
  quickFix,
}: StyleInspection<Finding>): (ctx: EditorDocContext) => Extension {
  const isOn = (profile: ProfileOverrides): boolean => profile[id]?.enabled ?? enabledByDefault(id);
  const latestFindings = new WeakMap<EditorView, { doc: Text; findings: Finding[] }>();

  return (ctx) => {
    if (!STYLE_LANGUAGES.includes(ctx.language) || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
    const plugin = ViewPlugin.define((view: EditorView) => {
      const release = holdFileDiagnostics(ctx.path, producer);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let destroyed = false;

      const clear = () => {
        latestFindings.delete(view);
        setFileDiagnostics(ctx.path, producer, []);
      };

      const run = () => {
        if (destroyed) return;
        const doc = view.state.doc;
        const profile = inspectionProfile();
        const findings = isOn(profile) ? find(view.state, ctx.language) : [];
        if (!findings.length) {
          clear();
          return;
        }
        const diagnostics: Diagnostic[] = findings.map((finding) => ({
          range: offsetsToRange(doc, finding.from, finding.to),
          severity: "warning",
          message: message(finding),
          source: SOURCE,
          code: id,
        }));
        latestFindings.set(view, { doc, findings });
        setFileDiagnostics(ctx.path, producer, [...applyProfile(profile, producer, diagnostics)]);
      };

      const schedule = (delay = DEBOUNCE_MS) => {
        clearTimeout(timer);
        latestFindings.delete(view);
        timer = setTimeout(run, delay);
      };

      const offProfile = subscribeInspectionProfile(() => schedule(0));
      run();

      return {
        update: (update) => {
          // A large file is parsed in steps after it opens.
          if (update.docChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) schedule();
        },
        destroy: () => {
          destroyed = true;
          clearTimeout(timer);
          offProfile();
          latestFindings.delete(view);
          release();
        },
      };
    });

    if (!quickFix) return plugin;

    const reports = (doc: Text, pos: number) => inspectionsAt(ctx.path, doc, pos).some((i) => i.id === id);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      const current = latestFindings.get(view);
      if (view.state.readOnly || current?.doc !== view.state.doc) return [];
      const { doc, findings } = current;
      return findings
        .filter(
          (finding) =>
            from <= finding.to &&
            to >= finding.from &&
            (quickFix.canFix?.(finding) ?? true) &&
            reports(doc, finding.from),
        )
        .map((finding) => ({
          id: `${quickFix.id}:${finding.from}`,
          label: quickFix.label(),
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc || !isOn(inspectionProfile())) return;
            view.dispatch({ changes: quickFix.changes(view.state, finding), userEvent: "input" });
          },
        }));
    };

    return [
      plugin,
      quickFixProviders.of(fixes),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  };
}
