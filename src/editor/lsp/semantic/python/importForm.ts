/**
 * PyCharm's "Convert to 'from os import …'" on `import os`, and "Convert to 'import os'" on
 * `from os import path`: the statement changes form, and so does every use of what it imports.
 * Neither is offered where the new code could mean something else.
 */
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { commands, nextRequestId } from "@/platform/ipc";
import { readFileLines } from "../../files";
import { docOf, lspRequest } from "../../lsp";
import { offsetToPos } from "../../positions";
import { isBinding } from "./dictForm";
import { PYTHON_BUILTIN_NAMES } from "./highlight";
import { isLabel, scopeAround } from "./loopVariables";

const PARSE_BUDGET_MS = 50;
const INIT_FILE = /(?:^|[\\/])__init__\.pyi?$/;

interface Conversion {
  /** The new import, as the label names it. */
  code: string;
  changes: ChangeSpec[];
}

interface FromConversion extends Conversion {
  /** The imported names; one that is a submodule isn't always an attribute of its package. */
  names: SyntaxNode[];
  /** The parts of the module path, without the dots of a relative import. */
  module: SyntaxNode[];
  dots: number;
}

export const childrenOf = (node: SyntaxNode) => {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
};

/** The import statement at `pos`, unless the caret is in a comment. */
function statementAt(tree: Tree, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const)
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === "Comment") break;
      if (node.name === "ImportStatement") return node;
    }
  return null;
}

/** Whether `node`, part of an `import` statement, is a name that statement binds. */
function importBinds(state: EditorState, node: SyntaxNode): boolean {
  if (node.parent!.firstChild!.name === "from" || node.prevSibling!.name === "as") return isBinding(state, node);
  if (node.prevSibling!.name === ".") return false;
  let last = node;
  while (last.nextSibling && /^(?:\.|VariableName)$/.test(last.nextSibling.name)) last = last.nextSibling;
  return last.nextSibling?.name !== "as";
}

/** `a` in `f(a := 1)`, which the parser takes for a keyword argument. */
const isArgumentWalrus = (state: EditorState, node: SyntaxNode) =>
  node.parent!.name === "ArgList" &&
  node.nextSibling?.name === "AssignOp" &&
  state.sliceDoc(node.nextSibling.from, node.nextSibling.to) === ":=";

export const binds = (state: EditorState, node: SyntaxNode) =>
  node.parent!.name === "ImportStatement"
    ? importBinds(state, node)
    : isBinding(state, node) || isArgumentWalrus(state, node);

interface ScopeNames {
  /** The scope is the whole module. */
  module: boolean;
  /** Where the scope and the functions in it use or bind the variable `name`, `statement` left out. */
  variables: (name: string) => SyntaxNode[];
  /** Names in quoted types, `__all__`, type comments, doctests, mock targets and what the parser misses in f- and t-strings: no edit here follows them. */
  quoted: Set<string>;
}

/** What the scope of `statement` names, or null when some of it can't be known. */
export function namesAround(state: EditorState, statement: SyntaxNode): ScopeNames | null {
  // An `except ImportError` may count on what the statement raises.
  for (let up = statement.parent; up; up = up.parent) if (up.name === "TryStatement") return null;
  const scope = scopeAround(statement);
  // The names of a class body are its attributes.
  if (scope.name === "ClassDefinition") return null;
  const module = scope.name === "Script";
  const nodes = new Map<string, SyntaxNode[]>();
  const quoted = new Set<string>();
  let unknown = !isNormal(state.sliceDoc(statement.from, statement.to));
  scope.cursor().iterate((ref) => {
    if (ref.name === "ImportStatement" && ref.from === statement.from) return false;
    if (ref.name === "*" && ref.node.parent!.name === "ImportStatement") unknown = true;
    // What the parser skipped is in no other node.
    if (ref.type.isError) for (const word of wordsOf(state.sliceDoc(ref.from, ref.to))) quoted.add(word);
    if (/^(?:Comment|String|FormatString)$/.test(ref.name)) {
      for (const word of quotedNames(state, ref.node)) quoted.add(word);
    } else if (ref.name === "VariableName") {
      const name = state.sliceDoc(ref.from, ref.to);
      if (!isNormal(name)) unknown = true;
      const found = nodes.get(name);
      if (found) found.push(ref.node);
      else nodes.set(name, [ref.node]);
    }
  });
  if (unknown) return null;
  const isVariable = (node: SyntaxNode) => {
    if (node.parent!.name === "Decorator" && node.prevSibling?.name === ".") return false;
    if (!binds(state, node) && isLabel(node)) return false;
    if (module) return true;
    // Defaults and annotations of the function itself belong to the scope outside.
    let owner = scopeAround(node);
    while (owner.name !== "Script" && (owner.from !== scope.from || owner.to !== scope.to)) owner = scopeAround(owner);
    return owner.name !== "Script";
  };
  return { module, quoted, variables: (name) => (nodes.get(name) ?? []).filter(isVariable) };
}

const wordsOf = (code: string): string[] => code.match(/[\p{L}\p{N}_]+/gu) ?? [];

/** Python takes `ﬁx` and `fix` for the same name. */
const isNormal = (code: string) => code === code.normalize("NFKC");

/** Whether the module's `name` can be the builtin where it is used: `if PY2: from io import open`. */
export function mayBeBuiltin(statement: SyntaxNode, name: string, uses: SyntaxNode[]): boolean {
  const builtin = PYTHON_BUILTIN_NAMES.has(name) || /(?:Error|Warning)$/.test(name);
  if (scopeAround(statement).name !== "Script" || !builtin) return false;
  return statement.parent!.name !== "Script" || uses.some((use) => use.from < statement.from);
}

/** The names the string or comment `node` gives to something that looks them up. */
function quotedNames(state: EditorState, node: SyntaxNode): string[] {
  const text = state.sliceDoc(node.from, node.to);
  if (node.name === "Comment") return /^#\s*type:/.test(text) ? wordsOf(text) : [];
  // The parser takes the brace of `\{x}` for an escaped one; Python reads `x` there.
  if (node.name === "FormatString")
    return [...text.matchAll(/(?:^|[^\\])(?:\\\\)*\\\{([^}]*)/g)].flatMap((found) => wordsOf(found[1]!));
  // The parser takes a t-string for a plain one, on its own even for a variable `t` before a string.
  const before = state.sliceDoc(Math.max(0, node.from - 3), node.from);
  const template = /(?:^|[^\p{L}\p{N}_])(?:t|rt|tr)["']/iu.test(before + text.slice(0, 3));
  if (template || isTypeOrExport(state, node)) return wordsOf(text);
  // `mock.patch("os.getcwd")`
  const target = /^\w*["'][\p{L}\p{N}_.]*\.([\p{L}\p{N}_]+)["']$/u.exec(text);
  if (target) return [target[1]!];
  return (text.match(/^[ \t]*(?:\w*["']{3})?(?:>>>|\.\.\.) .*/gm) ?? []).flatMap(wordsOf);
}

/** Calls that take the names of types in strings. */
const TYPE_CALL = /(?:^|\.)(?:cast|TypeVar|NewType|ForwardRef|NamedTuple|TypedDict)$/;
/** What `[…]` after it makes a generic type, rather than an element of a collection. */
const GENERIC = /(?:^|\.)(?:[A-Z]\w*|list|dict|set|frozenset|tuple|type|deque|defaultdict)$/;

/** Whether the string holds a type, or is an entry of `__all__`. */
function isTypeOrExport(state: EditorState, node: SyntaxNode): boolean {
  const textOf = (part: SyntaxNode | null) => (part ? state.sliceDoc(part.from, part.to) : "");
  let top = node;
  for (; top.parent && !/^(?:Script|Body)$/.test(top.parent.name); top = top.parent) {
    const up = top.parent;
    if (top.name === "TypeDef" || up.name === "TypeDefinition") return true;
    if (up.name === "AssignStatement" && /\bTypeAlias\b/.test(textOf(up.getChild("TypeDef")))) return true;
    if (up.name === "MemberExpression" && top.prevSibling && GENERIC.test(textOf(up.firstChild))) return true;
    if (up.name === "ArgList" && TYPE_CALL.test(textOf(up.prevSibling))) return true;
  }
  return state.sliceDoc(top.from, top.from + 7) === "__all__";
}

const PLATFORM = /platform|version|hasattr|win|["']nt["']|linux|mac|darwin|posix|unix|bsd|PY\d|TYPE_CHECKING|os\.name/i;
/** A check that can return early, or a decorator that skips a test. */
const FUNCTION_CHECK =
  /\bsys\.(?:platform|version_info)\b|\bos\.name\b|\bplatform\.system\b|\bhasattr\b|\bskip(?:if|If|Unless)\b/;
const HANDLED = /AttributeError|NameError|\bException\b|\bexcept(?:\s+(?:else|finally)\b|\s*$)/;

/** Whether `node` may never run, or fail and be handled, where what it reads doesn't exist: `if sys.platform == "win32":`. */
function isGuarded(state: EditorState, node: SyntaxNode): boolean {
  for (let child = node, up = node.parent; up; child = up, up = up.parent) {
    const text = (parts: SyntaxNode[]) => parts.map((part) => state.sliceDoc(part.from, part.to)).join(" ");
    const header = () => text(childrenOf(up!).filter((part) => part.name !== "Body" && part.from !== child.from));
    if (/^(?:Try|With)Statement$/.test(up.name) && HANDLED.test(header())) return true;
    if (/^(?:IfStatement|ConditionalExpression|BinaryExpression)$/.test(up.name) && PLATFORM.test(header()))
      return true;
    if (up.name === "FunctionDefinition") {
      const whole = up.parent!.name === "DecoratedStatement" ? up.parent! : up;
      if (FUNCTION_CHECK.test(text([whole]))) return true;
    }
  }
  return false;
}

/** Whether `node` is in an annotation, which Python may never evaluate. */
function inAnnotation(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent) if (up.name === "TypeDef") return true;
  return false;
}

/** The end of the import, or null when the line goes on with something else, as after a missing comma. */
export function endOf(state: EditorState, statement: SyntaxNode): number | null {
  // The statement's own end can include the line break after a trailing backslash.
  const { to } = statement.lastChild!;
  return /^\s*(?:$|[#;\\])/.test(state.sliceDoc(to, state.doc.lineAt(to).to)) ? to : null;
}

/** Whether the variable or attribute `node` is only read, in a place that takes both `x` and `a.x`. */
export function isPlainUse(state: EditorState, node: SyntaxNode): boolean {
  if (node.parent!.name !== "Decorator" && binds(state, node)) return false;
  let target = node;
  while (/^(?:Tuple|Array|Parenthesized)Expression$/.test(target.parent!.name)) target = target.parent!;
  if (/^(?:Delete|Scope)Statement$/.test(target.parent!.name)) return false;
  for (let up: SyntaxNode | null = node; up && !/Statement$|Definition$/.test(up.name); up = up.parent) {
    // `case x:` binds, `case a.x:` compares; `f"{x=}"` prints the code.
    if (up.name.endsWith("Pattern")) return false;
    if (up.name === "FormatReplacement" && up.getChild("FormatSelfDoc")) return false;
  }
  return true;
}

/** The attribute read from the module at `head`, whose further path is `rest`: `join` in `os.path.join`. */
export function attributeOf(state: EditorState, head: SyntaxNode, rest: string[]): SyntaxNode | null {
  let node = head;
  let name: SyntaxNode | null = null;
  for (const part of [...rest, null]) {
    const dot = node.nextSibling;
    name = dot?.name === "." ? dot.nextSibling : null;
    if (!name || !/^(?:PropertyName|VariableName)$/.test(name.name)) return null;
    if (part !== null && state.sliceDoc(name.from, name.to) !== part) return null;
    node = name.parent!.name === "Decorator" ? name : name.parent!;
  }
  return name;
}

/** `import os` → `from os import getcwd, path`, with the names the code reads from the module. */
function toFrom(state: EditorState, statement: SyntaxNode): Conversion | null {
  const nodes = childrenOf(statement).slice(1);
  if (nodes.some((node) => !/^(?:VariableName|\.|as)$/.test(node.name))) return null;
  const words = nodes.filter((node) => node.name === "VariableName").map((node) => state.sliceDoc(node.from, node.to));
  const alias = nodes.some((node) => node.name === "as") ? words.pop() : undefined;
  if (!words.length || words[0]!.startsWith("__")) return null;
  const [head, ...rest] = alias === undefined ? words : [alias];
  const around = namesAround(state, statement);
  if (!around || around.quoted.has(head!)) return null;

  const imported = new Set<string>();
  const unguarded = new Set<string>();
  const changes: ChangeSpec[] = [];
  for (const use of around.variables(head!)) {
    const attribute = binds(state, use) ? null : attributeOf(state, use, rest);
    if (!attribute || !isPlainUse(state, attribute.parent!.name === "Decorator" ? attribute : attribute.parent!))
      return null;
    const name = state.sliceDoc(attribute.from, attribute.to);
    // `__name__` and the like are already names of this module, and a class renames `__x`.
    if (name.startsWith("__")) return null;
    if (/[^\p{L}\p{N}_.\s\\]/u.test(state.sliceDoc(use.from, attribute.from))) return null;
    imported.add(name);
    // A type such as `csv._writer` can exist for type checkers only.
    if (!isGuarded(state, use) && !(name.startsWith("_") && inAnnotation(use))) unguarded.add(name);
    changes.push({ from: use.from, to: attribute.from });
  }
  // `from os import startfile` would fail at once where `os.startfile` was never reached.
  if (!imported.size || imported.size > unguarded.size) return null;
  for (const name of imported) {
    if (around.quoted.has(name) || (name !== head && around.variables(name).length)) return null;
    // Redirecting the output replaces these while the program runs.
    if (words.join(".") === "sys" && /^std(?:in|out|err)$/.test(name)) return null;
  }
  const to = endOf(state, statement);
  if (to === null) return null;
  const module = words.join(".");
  const insert = `from ${module} import ${[...imported].toSorted().join(", ")}`;
  return {
    code: `from ${module} import …`,
    changes: [{ from: statement.from, to, insert }, ...changes],
  };
}

/** `from os import path` → `import os`, with `os.` before every use of `path`. */
function toModule(state: EditorState, statement: SyntaxNode): FromConversion | null {
  const nodes = childrenOf(statement);
  const at = nodes.findIndex((node) => node.name === "import");
  if (at < 0 || nodes.some((node) => node.type.isError || node.name === "Comment" || node.name === "*")) return null;
  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const module = nodes.slice(1, at).filter((node) => node.name === "VariableName");
  const parts = module.map(textOf);
  if (!parts.length || parts.some((part) => part.startsWith("__"))) return null;
  const dots = state.sliceDoc(nodes[0]!.to, module[0]!.from).replace(/[^.]/g, "").length;
  const last = parts.at(-1)!;
  const insert = dots
    ? `from ${".".repeat(dots)}${parts.slice(0, -1).join(".")} import ${last}`
    : `import ${parts.join(".")}`;
  const qualifier = dots ? last : parts.join(".");
  const head = dots ? last : parts[0]!;

  const around = namesAround(state, statement);
  if (!around) return null;
  const names: SyntaxNode[] = [];
  const locals = new Set<string>();
  const changes: ChangeSpec[] = [];
  for (const node of nodes.slice(at + 1)) {
    if (node.name !== "VariableName" || node.prevSibling!.name === "as") continue;
    names.push(node);
    const name = textOf(node);
    const alias = node.nextSibling?.name === "as" ? node.nextSibling.nextSibling : null;
    const local = alias ? textOf(alias) : name;
    const uses = around.variables(local);
    // A name nothing here reads, or one renamed to itself, may be there for other files.
    if (!uses.length || name.startsWith("__") || (alias && local === name)) return null;
    if (around.quoted.has(local) || around.quoted.has(name)) return null;
    if (locals.has(local) || mayBeBuiltin(statement, local, uses)) return null;
    locals.add(local);
    for (const use of uses) {
      if (!isPlainUse(state, use)) return null;
      changes.push({ from: use.from, to: use.to, insert: `${qualifier}.${name}` });
    }
  }
  const to = endOf(state, statement);
  if (!names.length || to === null) return null;
  // The module's name is free, or this module already imports it: `import os.path` binds `os` too.
  const others = locals.has(head) ? [] : around.variables(head);
  const bindings = others.filter((node) => binds(state, node));
  const sameModule = (node: SyntaxNode) =>
    node.parent!.name === "ImportStatement" &&
    node.parent!.firstChild!.name === "import" &&
    node.prevSibling!.name !== "as" &&
    scopeAround(node).name === "Script";
  if (others.length && (dots || !around.module || !bindings.length || !bindings.every(sameModule))) return null;
  // `os.getcwd = fake` or `patch.object(os, "getcwd")` would now change what the converted code calls.
  for (const node of others) {
    if (bindings.includes(node)) continue;
    if (node.nextSibling?.name !== ".") return null;
    const attribute = attributeOf(state, node, parts.slice(1));
    if (!attribute || !names.some((name) => textOf(name) === textOf(attribute))) continue;
    if (!isPlainUse(state, attribute.parent!.name === "Decorator" ? attribute : attribute.parent!)) return null;
  }
  return {
    code: insert,
    changes: [{ from: statement.from, to, insert }, ...changes],
    names,
    module,
    dots,
  };
}

const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, "");
const baseOf = (path: string) => path.slice(folderOf(path).length + 1);

/** Whether `path` is the file of the module `name`: `name.py` or `name/__init__.py`. */
function isModuleFile(path: string, name: string): boolean {
  const file = INIT_FILE.test(path) ? baseOf(folderOf(path)) : baseOf(path).replace(/\.pyi?$/, "");
  return file === name;
}

/** Whether a package gives `name`, one of its modules, another meaning: `from .config import config`. */
async function hidesModule(init: string, name: string): Promise<boolean> {
  const lines = await readFileLines(init);
  const text = (lines ?? [])
    .join("\n")
    .replace(/^[ \t]*from[ \t]+\.[ \t]+import[ \t]+(?:\([^)]*\)|.*)/gm, (code) => (/\bas\b/.test(code) ? code : ""));
  return (
    /\bimport[ \t]*\*/.test(text) || new RegExp(`(?:^|[^\\p{L}\\p{N}_."'])${name}(?![\\p{L}\\p{N}_])`, "u").test(text)
  );
}

/** Whether every imported name can be read as an attribute of the module, as far as the files tell. */
async function readableFromModule(
  view: EditorView,
  { names, module, dots }: FromConversion,
  live: () => boolean,
): Promise<boolean> {
  const { state } = view;
  const doc = docOf(view)!;
  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const positions = [...module, ...names].map((node) => offsetToPos(state.doc, node.from));
  const found = await lspRequest(
    () => commands.lspGotos(nextRequestId(), doc.doc, "definition", positions),
    live,
  ).catch(() => null);
  if (!found || !live()) return false;
  for (const [i, name] of names.entries()) {
    const targets = found[module.length + i] ?? [];
    if (!targets.length) return false;
    // `import concurrent` alone doesn't load `concurrent.futures`.
    const isSubmodule = targets.some(({ path, range: { start } }) => {
      return start.line === 0 && start.col === 0 && isModuleFile(String(path), textOf(name));
    });
    if (isSubmodule) return false;
  }
  let own = doc.path;
  for (let i = 0; i < dots; i++) own = folderOf(own);
  const packages = [
    dots ? [`${own}/__init__.py`] : [],
    ...found.slice(0, module.length - 1).map((targets) => targets.map((t) => String(t.path))),
  ];
  const hidden = await Promise.all(
    module.flatMap((part, i) =>
      packages[i]!.filter((path) => INIT_FILE.test(path)).map((path) => hidesModule(path, textOf(part))),
    ),
  );
  return live() && !hidden.includes(true);
}

/** The import statement at the caret of an editable file, once the whole file is parsed; `live` while that holds. */
export async function importAtCaret(
  view: EditorView,
  signal: AbortSignal,
): Promise<{ statement: SyntaxNode; live: () => boolean } | null> {
  const doc = docOf(view);
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !empty || !state.facet(language)) return null;
  // Other cells of a notebook use the names too, and a package's `__init__.py` imports for others.
  if (doc.path.startsWith("vscode-notebook-cell:") || INIT_FILE.test(doc.path)) return null;
  if (!statementAt(syntaxTree(state), head)) return null;
  const live = () => !signal.aborted && view.state.doc === state.doc;
  // The names may be used below the part of a long file parsed so far.
  let tree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS);
  while (!tree) {
    // oxlint-disable-next-line no-await-in-loop -- each slice continues the one before
    await new Promise((resolve) => setTimeout(resolve));
    if (!live()) return null;
    tree = ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS);
  }
  const statement = statementAt(tree, head);
  return statement && { statement, live };
}

/** ⌥↵ rows that turn the import statement at the caret into its other form. */
export async function pythonImportFormIntentions(
  view: EditorView,
  signal: AbortSignal,
): Promise<ContributedIntention[]> {
  const { state } = view;
  const at = await importAtCaret(view, signal);
  if (!at) return [];
  const { statement, live } = at;
  let conversion: Conversion | null;
  if (statement.firstChild!.name === "from") {
    const found = toModule(state, statement);
    conversion = found && (await readableFromModule(view, found, live)) ? found : null;
  } else conversion = toFrom(state, statement);
  if (!conversion || !live()) return [];
  const { code, changes } = conversion;
  return [
    {
      id: "python.convertImportForm",
      label: tx`Convert to '${code}'`,
      icon: "bulb",
      run: () => {
        if (view.state.doc === state.doc && !view.state.readOnly) view.dispatch({ changes, userEvent: "input" });
      },
    },
  ];
}
