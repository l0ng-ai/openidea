/**
 * PyCharm's "Add alias" and "Remove alias" on a name in an import statement: `import numpy` ↔
 * `import numpy as np`, with every use in the file. Neither is offered where a use can't follow.
 */
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { PYTHON_KEYWORDS, PYTHON_NAME } from "@/editor/refactor/identifiers";
import { tx } from "@/platform/i18n";
import { promptInput } from "@/workbench/inputDialogs";
import { showHint } from "../../hint";
import {
  attributeOf,
  binds,
  childrenOf,
  endOf,
  importAtCaret,
  isPlainUse,
  mayBeBuiltin,
  namesAround,
} from "./importForm";

/** The usual aliases, suggested when they are free. */
const USUAL = new Map([
  ["matplotlib", "mpl"],
  ["matplotlib.pyplot", "plt"],
  ["numpy", "np"],
  ["pandas", "pd"],
  ["polars", "pl"],
  ["seaborn", "sns"],
  ["tensorflow", "tf"],
  ["xml.etree.ElementTree", "ET"],
]);

interface ImportedName {
  /** The parts of `a.b` in `import a.b as c`; one after `from … import`. */
  path: SyntaxNode[];
  alias: SyntaxNode | null;
}

/** The names the statement imports, or null when it isn't complete or is a star import. */
function importedNames(statement: SyntaxNode): ImportedName[] | null {
  const nodes = childrenOf(statement);
  const names: ImportedName[] = [];
  let next = true;
  for (const node of nodes.slice(nodes.findIndex((child) => child.name === "import") + 1)) {
    if (/^(?:[().]|as|Comment)$/.test(node.name)) continue;
    if (node.name === ",") next = true;
    else if (node.name !== "VariableName") return null;
    else if (next) {
      names.push({ path: [node], alias: null });
      next = false;
    } else if (node.prevSibling!.name === "as") names.at(-1)!.alias = node;
    else if (node.prevSibling!.name === ".") names.at(-1)!.path.push(node);
    else return null;
  }
  return names;
}

/** What `local` stands for where it is used: `a.b` after `import a.b`; null when a use can't be rewritten. */
function usesOf(state: EditorState, uses: SyntaxNode[], rest: string[]): { from: number; to: number }[] | null {
  const spans: { from: number; to: number }[] = [];
  for (const use of uses) {
    if (binds(state, use)) return null;
    const end = rest.length ? attributeOf(state, use, rest.slice(0, -1)) : use;
    if (!end || (rest.length && state.sliceDoc(end.from, end.to) !== rest.at(-1))) return null;
    if (!isPlainUse(state, rest.length && end.parent!.name !== "Decorator" ? end.parent! : end)) return null;
    if (/[^\p{L}\p{N}_.\s\\]/u.test(state.sliceDoc(use.from, end.to))) return null;
    spans.push({ from: use.from, to: end.to });
  }
  return spans;
}

/** ⌥↵ rows that give the import at the caret an alias, or take it away. */
export async function pythonImportAliasIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const { state } = view;
  const at = await importAtCaret(view, signal);
  // `from a import b c` lacks a comma.
  const names = at && endOf(state, at.statement) !== null && importedNames(at.statement);
  if (!names) return [];
  const { head } = state.selection.main;
  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const found =
    names.length === 1
      ? names[0]!
      : names.find(({ path, alias }) => head >= path[0]!.from && head <= (alias ?? path.at(-1)!).to);
  if (!found) return [];
  const { path, alias } = found;
  const parts = path.map(textOf);
  const name = parts.join(".");
  // A class renames `__x`, and `__future__` isn't an ordinary module.
  if (parts.some((part) => part.startsWith("__")) || textOf(at.statement).includes("__future__")) return [];

  const around = namesAround(state, at.statement);
  if (!around) return [];
  const siblings = new Set(names.filter((other) => other !== found).map((o) => textOf(o.alias ?? o.path[0]!)));
  const isUsed = (word: string) => siblings.has(word) || around.quoted.has(word) || around.variables(word).length > 0;
  const local = alias ? textOf(alias) : parts[0]!;
  if (siblings.has(local) || around.quoted.has(local)) return [];
  const uses = around.variables(local);
  if (mayBeBuiltin(at.statement, local, uses)) return [];
  const spans = usesOf(state, uses, alias ? [] : parts.slice(1));
  if (!spans) return [];
  const end = path.at(-1)!.to;
  const apply = (edit: ChangeSpec, insert: string) =>
    view.dispatch({ changes: [edit, ...spans.map((span) => ({ ...span, insert }))], userEvent: "input" });
  const isCurrent = () => view.state.doc === state.doc && !view.state.readOnly;

  if (alias) {
    // `import x as x` marks a name as meant for other files.
    if (local === name || isUsed(parts[0]!) || state.sliceDoc(end, alias.from).includes("#")) return [];
    return [
      {
        id: "python.removeImportAlias",
        label: tx`Remove alias '${local}'`,
        icon: "bulb",
        run: () => {
          if (isCurrent()) apply({ from: end, to: alias.to }, name);
        },
      },
    ];
  }

  const validate = (value: string) => {
    const typed = value.trim();
    if (!typed) return tx("Value must not be empty");
    const valid = PYTHON_NAME.test(typed) && !typed.startsWith("__") && typed === typed.normalize("NFKC");
    if (!valid || PYTHON_KEYWORDS.has(typed)) return tx`'${typed}' is not a valid alias`;
    return typed === local || isUsed(typed) ? tx`'${typed}' is already used in this file` : null;
  };
  const usual = USUAL.get(name);
  return [
    {
      id: "python.addImportAlias",
      label: tx`Add alias for '${name}'…`,
      icon: "bulb",
      run: async () => {
        const typed = await promptInput({
          title: tx("Add Import Alias"),
          label: tx`Alias for '${name}':`,
          initial: usual && !validate(usual) ? usual : "",
          validate,
        });
        if (typed === null) return;
        if (isCurrent()) apply({ from: end, insert: ` as ${typed}` }, typed);
        else showHint(view, tx("The file changed; the alias was not added"), { tone: "warning" });
      },
    },
  ];
}
