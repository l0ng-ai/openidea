/**
 * PyCharm's "Convert relative import to absolute" and "Convert absolute import to relative" on a
 * `from … import` statement: only the module path changes, the imported names stay as written.
 * The file's module name comes from the project; the target module need not exist.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { whenSynced, type ContributedIntention } from "@/editor/api";
import { PYTHON_KEYWORDS } from "@/editor/refactor/identifiers";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { docOf } from "../../lsp";

const MODULE =
  /^(?:\.+[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*|\.+|[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MODULE_TOKENS = new Set([".", "Ellipsis", "VariableName"]);
const INIT_FILE = /^__init__\.pyi?$/;

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; value: Promise<string | null> }>();

/** Forgets cached module-name lookups (project change, tests). */
export function clearRelativeImportCache(): void {
  cache.clear();
}

useProject.subscribe(() => clearRelativeImportCache());

/** The file's Python module name, cached per path for 30 s; failed lookups are not cached. */
function moduleName(path: string): Promise<string | null> {
  const now = Date.now();
  const hit = cache.get(path);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  if (hit) cache.delete(path);
  if (cache.size > 512) {
    for (const [key, entry] of cache) if (now - entry.at >= CACHE_MS) cache.delete(key);
  }
  const entry = { at: now, value: call(commands.navPythonModule(path)) };
  entry.value = entry.value.catch(() => {
    if (cache.get(path) === entry) cache.delete(path);
    return null;
  });
  cache.set(path, entry);
  return entry.value;
}

/** The module path of a `from … import` statement. */
interface ModuleRef {
  moduleStart: number;
  moduleEnd: number;
  moduleText: string;
  /** Leading dots; 0 for an absolute import. */
  dots: number;
  explicitParts: string[];
}

interface Rewrite {
  id: string;
  label: string;
  insert: string;
}

/** The module path of `statement`, when the statement can be rewritten safely. */
function moduleRefIn(state: EditorState, tree: Tree, statement: SyntaxNode): ModuleRef | null {
  // The rest of a long file may not be parsed yet.
  if (statement.to >= tree.length && tree.length < state.doc.length) return null;
  const children: SyntaxNode[] = [];
  for (let child = statement.firstChild; child; child = child.nextSibling) children.push(child);
  if (children[0]?.name !== "from") return null;
  const importAt = children.findIndex((child) => child.name === "import");
  if (importAt < 0) return null;
  const path = children.slice(1, importAt);
  const first = path[0];
  const last = path[path.length - 1];
  if (!first || !last) return null;
  // Anything else (an error such as `.class`, a comment, `*`, `(`) means the path isn't a plain dotted name.
  if (!path.every((child) => !child.type.isError && MODULE_TOKENS.has(child.name))) return null;
  const moduleText = state.sliceDoc(first.from, last.to);
  // `from __future__ import …` is a compiler directive, and spaces or backslashes break the dotted path.
  if (!MODULE.test(moduleText) || moduleText.startsWith("__future__")) return null;
  const dots = /^\.*/.exec(moduleText)![0].length;
  const rest = moduleText.slice(dots);
  const explicitParts = rest ? rest.split(".") : [];
  if (explicitParts.some((part) => !IDENTIFIER.test(part) || PYTHON_KEYWORDS.has(part))) return null;
  return { moduleStart: first.from, moduleEnd: last.to, moduleText, dots, explicitParts };
}

/**
 * The module path of the `from … import` statement at `pos`, or null when there is none (or the caret
 * is in a comment).
 */
function moduleRefAt(state: EditorState, pos: number): ModuleRef | null {
  const tree = syntaxTree(state);
  const nodes = ([1, -1] as const).map((side) => tree.resolveInner(pos, side));
  for (const node of nodes)
    for (let up: SyntaxNode | null = node; up; up = up.parent)
      // A comment that ended before `pos` (on the line above) is not the caret's.
      if (up.name === "Comment" && up.from <= pos && pos <= up.to) return null;
  for (const node of nodes)
    for (let up: SyntaxNode | null = node; up; up = up.parent)
      if (up.name === "ImportStatement") return moduleRefIn(state, tree, up);
  return null;
}

/** The rewritten module path for `ref`, or null when the statement cannot change direction. */
function conversion(module: string, isInit: boolean, ref: ModuleRef): Rewrite | null {
  const fileParts = module.split(".");
  if (fileParts.some((part) => !IDENTIFIER.test(part) || PYTHON_KEYWORDS.has(part))) return null;
  if (ref.dots > 0) {
    // A package's `__init__.py` is the package itself; any other module's last part is its own name.
    const base = isInit ? fileParts : fileParts.slice(0, -1);
    const keep = base.length - (ref.dots - 1);
    if (keep <= 0) return null;
    const target = [...base.slice(0, keep), ...ref.explicitParts];
    if (!target.length) return null;
    return {
      id: "python.relativeImportToAbsolute",
      label: tx`Convert relative import to absolute`,
      insert: target.join("."),
    };
  }
  const target = ref.explicitParts;
  if (!target.length || target[0] !== fileParts[0]) return null;
  let common = 0;
  while (common < fileParts.length && common < target.length && fileParts[common] === target[common]) common++;
  const dots = fileParts.length - common + (isInit ? 1 : 0);
  if (dots < 1) return null;
  return {
    id: "python.absoluteImportToRelative",
    label: tx`Convert absolute import to relative`,
    insert: ".".repeat(dots) + target.slice(common).join("."),
  };
}

/** Import style intentions at the caret, once the backend knows the file's Python module name. */
export async function pythonImportStyleIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const doc = docOf(view);
  const state = view.state;
  const selection = state.selection.main;
  if (!doc || doc.uiMode !== "Python" || doc.readOnly || state.readOnly || !selection.empty) return [];
  const ref = moduleRefAt(state, selection.head);
  if (!ref) return [];
  const usable = () => {
    const current = docOf(view);
    return (
      !signal.aborted &&
      view.state.doc === state.doc &&
      current?.uiMode === "Python" &&
      current === doc &&
      !view.state.readOnly &&
      view.state.selection.main.empty
    );
  };
  await whenSynced(view);
  if (!usable()) return [];
  const module = await moduleName(doc.path);
  if (!usable() || !module) return [];
  const isInit = INIT_FILE.test(doc.path.split(/[\\/]/).pop() ?? "");
  const rewrite = conversion(module, isInit, ref);
  if (!rewrite) return [];
  return [
    {
      id: rewrite.id,
      label: rewrite.label,
      icon: "bulb",
      run: () => {
        if (view.state.readOnly || docOf(view) !== doc || view.state.doc !== state.doc) return;
        const now = moduleRefAt(view.state, selection.head);
        if (!now || now.moduleText !== ref.moduleText) return;
        const again = conversion(module, isInit, now);
        if (!again || again.insert !== rewrite.insert) return;
        view.dispatch({
          changes: { from: now.moduleStart, to: now.moduleEnd, insert: again.insert },
          userEvent: "input",
        });
      },
    },
  ];
}
