/**
 * PyCharm's "Convert method to property": adds `@property` above a class method and
 * rewrites its zero-argument calls `obj.m()` to `obj.m` across the project.
 *
 * Stricter than PyCharm, to avoid leaving broken descriptors: the method must have
 * exactly one plain `self` or `cls` parameter (optionally annotated), no decorators,
 * a non-dunder name, no other same-name direct class member, and start its own line.
 * The whole conversion is refused when usages cannot be searched completely, any
 * usage is not a zero-argument member call, or a class above, below or beside declares the
 * name as a callable: calls through that class would call the property's value.
 */
import { language } from "@codemirror/language";
import { Text, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { Channel } from "@tauri-apps/api/core";
import { whenAllSynced, whenSynced, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import {
  declarationKey,
  updateInheritanceGraphForEdits,
  type InheritanceDeps,
} from "@/editor/navigation/inheritanceGraph";
import {
  classAt,
  projectPythonHierarchy,
  pythonAncestorsWithLibraries,
  pythonDescendants,
  pythonHierarchy,
  type LibraryDeps,
} from "@/editor/navigation/pythonHierarchy";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  nextRequestId,
  type ClassInheritance,
  type FileEdit,
  type Location,
  type Pos,
  type TextEdit,
  type WorkspaceEdit,
} from "@/platform/ipc";
import { useTasks } from "@/workbench/tasks";
import { readManyFileLines } from "../../files";
import { showHint } from "../../hint";
import { docOf, lspRequest } from "../../lsp";
import { comparePos, offsetToPos } from "../../positions";
import { classMembers, enclosingClass } from "./members";
import { pythonSyntax } from "./syntax";

const RECEIVERS = new Set(["self", "cls"]);
const PYTHON_FILE = /\.(?:py|pyi|pyw)$/i;
const NESTED_SCOPES = new Set(["FunctionDefinition", "LambdaExpression", "ClassDefinition"]);
/** What the text of a node is read from. */
type Source = Pick<EditorState, "sliceDoc">;
const TARGET_SKIP = /^(?:TypeDef|MemberExpression|SubscriptExpression|CallExpression|AssignOp|UpdateOp)$/;

interface MethodPlan {
  name: string;
  nameNode: SyntaxNode;
  /** The name of the class that declares the method. */
  classNode: SyntaxNode;
  /** 1-based line of `def` / `async`. */
  lineNumber: number;
  indent: string;
}

interface EligibleMethod {
  state: EditorState;
  doc: EditorDocContext;
  before: Text;
  plan: MethodPlan;
}

interface ParsedFile {
  text: Text;
  tree: Tree;
}

/** Method plans per document snapshot, keyed by the method's `def` offset. */
const plans = new WeakMap<Text, Map<number, MethodPlan | null>>();
/** Each document snapshot's lines, so repeated lookups share them (and `members.ts`'s cache hits). */
const linesByDoc = new WeakMap<Text, string[]>();

function docLines(doc: Text): string[] {
  let lines = linesByDoc.get(doc);
  if (!lines) linesByDoc.set(doc, (lines = doc.toJSON()));
  return lines;
}

export function pythonMethodToPropertyIntentions(view: EditorView): ContributedIntention[] {
  if (!eligibleMethod(view)) return [];
  return [
    {
      id: "python.methodToProperty",
      label: tx`Convert method to property`,
      icon: "bulb",
      run: () => convertMethodToProperty(view),
    },
  ];
}

function eligibleMethod(view: EditorView): EligibleMethod | null {
  const state = view.state;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return null;
  const plan = methodPlan(state, state.selection.main.head);
  return plan ? { state, doc, before: state.doc, plan } : null;
}

function methodPlan(state: EditorState, pos: number): MethodPlan | null {
  const tree = pythonSyntax(state);
  if (tree.length < state.doc.length) return null;
  const fn = methodNodeAt(tree, state.doc, pos);
  if (!fn) return null;
  let byOffset = plans.get(state.doc);
  if (byOffset?.has(fn.from)) return byOffset.get(fn.from)!;
  const plan = planMethod(state, fn);
  if (!byOffset) plans.set(state.doc, (byOffset = new Map<number, MethodPlan | null>()));
  byOffset.set(fn.from, plan);
  return plan;
}

function planMethod(state: EditorState, fn: SyntaxNode): MethodPlan | null {
  const body = fn.parent;
  if (!body || body.name !== "Body") return null;
  const cls = body.parent;
  if (!cls || cls.name !== "ClassDefinition") return null;
  if (hasSyntaxError(cls)) return null;

  const nameNode = defName(fn);
  if (!nameNode) return null;
  const classNode = className(cls);
  if (!classNode) return null;
  const name = state.sliceDoc(nameNode.from, nameNode.to);
  if (name.startsWith("__") && name.endsWith("__")) return null;

  const params = fn.getChild("ParamList");
  if (!params || !plainReceiver(state, params)) return null;
  if (!hasReturnOrYield(fn.getChild("Body"))) return null;

  const line = state.doc.lineAt(fn.from);
  const indent = state.sliceDoc(line.from, fn.from);
  if (indent.trim()) return null;
  if (hasOtherMember(state, cls, fn, name, line.number)) return null;
  return { name, nameNode, classNode, lineNumber: line.number, indent };
}

/** The innermost `FunctionDefinition` at `pos`, including the indentation before `def`. */
function methodNodeAt(tree: Tree, doc: Text, pos: number): SyntaxNode | null {
  const found: SyntaxNode[] = [];
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "FunctionDefinition") node = node.parent;
    if (node && containsPosition(doc, node, pos)) found.push(node);
  }
  if (!found.length) {
    const fallback = methodOnDefLine(tree, doc, pos);
    if (fallback) found.push(fallback);
  }
  found.sort((a, b) => a.to - a.from - (b.to - b.from) || b.from - a.from);
  return found[0] ?? null;
}

function containsPosition(doc: Text, fn: SyntaxNode, pos: number): boolean {
  if (pos < fn.from || pos > fn.to) return false;
  return pos < fn.to || pos === doc.length;
}

function methodOnDefLine(tree: Tree, doc: Text, pos: number): SyntaxNode | null {
  const line = doc.lineAt(pos);
  if (doc.sliceString(line.from, pos).trim()) return null;
  const indent = line.text.length - line.text.trimStart().length;
  if (pos > line.from + indent) return null;
  if (!/^(?:async\s+)?def\s/.test(line.text.slice(indent))) return null;
  let node: SyntaxNode | null = tree.resolveInner(line.from + indent, 1);
  while (node && node.name !== "FunctionDefinition") node = node.parent;
  return node?.from === line.from + indent ? node : null;
}

function hasSyntaxError(node: SyntaxNode): boolean {
  let error = false;
  node.cursor().iterate(({ type, node: at }) => {
    if (!error && type.isError && !isBareYieldError(at)) error = true;
  });
  return error;
}

/** The parser marks a bare `yield` (and `(yield)`) with a zero-width error, though it is valid Python. */
function isBareYieldError(error: SyntaxNode): boolean {
  if (error.from !== error.to) return false;
  const parent = error.parent;
  if (!parent || error.from !== parent.to) return false;
  if (parent.name !== "YieldStatement" && parent.name !== "YieldExpression") return false;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.name === "yield" || child.name === "Comment") continue;
    if (child.from === error.from && child.to === error.to && child.type.isError) continue;
    return false;
  }
  return true;
}

function defName(fn: SyntaxNode): SyntaxNode | null {
  let afterDef = false;
  for (let child = fn.firstChild; child; child = child.nextSibling) {
    if (afterDef && child.name === "VariableName") return child;
    if (child.name === "def") afterDef = true;
  }
  return null;
}

function className(cls: SyntaxNode): SyntaxNode | null {
  return cls.getChild("VariableName");
}

function plainReceiver(state: EditorState, params: SyntaxNode): boolean {
  const parts: SyntaxNode[] = [];
  for (let child = params.firstChild; child; child = child.nextSibling) parts.push(child);
  if (parts.length < 3 || parts[0]!.name !== "(" || parts[parts.length - 1]!.name !== ")") return false;
  const middle = parts.slice(1, -1);
  const first = middle[0];
  if (!first || first.name !== "VariableName" || !RECEIVERS.has(state.sliceDoc(first.from, first.to))) return false;
  let at = 1;
  if (middle[at]?.name === "TypeDef") at++;
  if (middle[at]?.name === ",") at++;
  return at === middle.length && !hasUncovered(state, params);
}

/** Whether `node` contains non-whitespace the syntax tree has no child for, such as `/` in `(self, /)`. */
function hasUncovered(state: EditorState, node: SyntaxNode): boolean {
  let at = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (state.sliceDoc(at, child.from).trim()) return true;
    at = child.to;
  }
  return state.sliceDoc(at, node.to).trim().length > 0;
}

function hasReturnOrYield(body: SyntaxNode | null): boolean {
  if (!body) return false;
  for (let child = body.firstChild; child; child = child.nextSibling) {
    if (NESTED_SCOPES.has(child.name)) continue;
    if (child.name === "YieldStatement" || child.name === "YieldExpression") return true;
    if (child.name === "ReturnStatement" && returnHasValue(child)) return true;
    if (hasReturnOrYield(child)) return true;
  }
  return false;
}

function returnHasValue(statement: SyntaxNode): boolean {
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name !== "return" && child.name !== "Comment" && !child.type.isError) return true;
  }
  return false;
}

function hasOtherMember(
  state: EditorState,
  cls: SyntaxNode,
  fn: SyntaxNode,
  name: string,
  lineNumber: number,
): boolean {
  const lines = docLines(state.doc);
  const header = enclosingClass(lines, lineNumber, true);
  if (header !== null && classMembers(lines, header).filter((member) => member.name === name).length > 1) return true;
  const body = cls.getChild("Body");
  if (!body) return false;
  for (let stmt = body.firstChild; stmt; stmt = stmt.nextSibling) {
    if (stmt.name === ":" || (stmt.from === fn.from && stmt.to === fn.to)) continue;
    if (declaresName(state, stmt, name)) return true;
  }
  return false;
}

function declaresName(state: Source, stmt: SyntaxNode, name: string): boolean {
  if (stmt.name === "FunctionDefinition") return nodeText(state, defName(stmt)) === name;
  if (stmt.name === "ClassDefinition") return nodeText(state, className(stmt)) === name;
  if (stmt.name === "TypeDefinition") return nodeText(state, stmt.getChild("VariableName")) === name;
  if (stmt.name === "DecoratedStatement") {
    for (let child = stmt.firstChild; child; child = child.nextSibling) {
      if ((child.name === "FunctionDefinition" || child.name === "ClassDefinition") && declaresName(state, child, name))
        return true;
    }
    return false;
  }
  if (stmt.name === "StatementGroup") {
    for (let child = stmt.firstChild; child; child = child.nextSibling) {
      if (declaresName(state, child, name)) return true;
    }
    return false;
  }
  if (stmt.name === "AssignStatement" || stmt.name === "UpdateStatement") {
    let lastOp: SyntaxNode | null = null;
    for (let child = stmt.firstChild; child; child = child.nextSibling) {
      if (child.name === "AssignOp" || child.name === "UpdateOp") lastOp = child;
    }
    const targets = new Set<string>();
    for (let child = stmt.firstChild; child; child = child.nextSibling) {
      if (lastOp !== null && child.from >= lastOp.from) break;
      collectTargets(state, child, targets);
    }
    return targets.has(name);
  }
  return false;
}

const nodeText = (state: Source, node: SyntaxNode | null) => (node ? state.sliceDoc(node.from, node.to) : null);

function collectTargets(state: Source, node: SyntaxNode, names: Set<string>) {
  if (node.name === "VariableName") {
    names.add(state.sliceDoc(node.from, node.to));
    return;
  }
  if (TARGET_SKIP.test(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectTargets(state, child, names);
}

/** What finds the bases a class has in the installed packages, each asked for once; `failed` once a request did. */
function libraryLookup() {
  const asked = new Map<string, Promise<unknown>>();
  const lookup = { failed: false, readFiles: readManyFileLines, moduleFile, fileClasses };
  const once = <T>(key: string, ask: () => Promise<T>): Promise<T> => {
    let answer = asked.get(key) as Promise<T> | undefined;
    if (!answer) {
      asked.set(key, (answer = ask()));
      answer.catch(() => (lookup.failed = true));
    }
    return answer;
  };
  function moduleFile(module: string, from: string) {
    return once(`${from}\0${module}`, () => call(commands.navPythonLibraryModule(module, from)));
  }
  function fileClasses(path: string) {
    return once(path, () => call(commands.navPythonFileClasses(path)));
  }
  return lookup;
}

const PROPERTY_DECORATOR = /^@\s*[\w.]*(?:property|\.(?:setter|getter|deleter))\s*(?:[(#]|$)/;
const PROPERTY_VALUE = /=\s*[\w.]*property\s*\(/;

/**
 * Where the class at `cls` defines `name` as a method or assigns it; null when it doesn't, or when
 * it is a property or an annotated attribute there, which are read without a call too.
 */
function callableIn({ text, tree }: ParsedFile, cls: ClassInheritance, name: string): Location | null {
  const source: Source = { sliceDoc: (from, to) => text.sliceString(from ?? 0, to) };
  const at = offsetAt(text, cls);
  const nameNode = at === null ? null : tree.resolveInner(at, 1);
  const definition = nameNode?.parent;
  if (definition?.name !== "ClassDefinition" || nodeText(source, nameNode) !== cls.name)
    throw new Error("The file changed after its classes were read");
  let found: SyntaxNode | null = null;
  const look = (node: SyntaxNode): boolean => {
    const code = (part: SyntaxNode) => nodeText(source, part)!;
    if (node.name === "FunctionDefinition") {
      const own = defName(node);
      const property = node.parent!.getChildren("Decorator").some((d) => PROPERTY_DECORATOR.test(code(d)));
      if (own && code(own) === name && !property) found ??= own;
    } else if (node.name === "AssignStatement" && declaresName(source, node, name)) {
      const type = node.getChild("TypeDef");
      // `value = property(value)` after the method makes it a property.
      if (PROPERTY_VALUE.test(code(node))) found = null;
      else if (!type || /\bCallable\b/.test(code(type))) found ??= node;
    }
    return !NESTED_SCOPES.has(node.name);
  };
  definition
    .getChild("Body")
    ?.cursor()
    .iterate(({ node }) => look(node));
  const member = found as SyntaxNode | null;
  if (!member) return null;
  return { path: cls.path, range: { start: offsetToPos(text, member.from), end: offsetToPos(text, member.to) } };
}

/** The project's classes, with those of `path` when it is a file the index leaves out (`.pyw`, a file outside the project). */
async function hierarchyWith(path: string, deps: InheritanceDeps & Pick<LibraryDeps, "fileClasses">) {
  const project = await projectPythonHierarchy();
  if (project.index.byPath.has(path)) return project;
  return pythonHierarchy([...[...project.index.byPath.values()].flat(), ...(await deps.fileClasses(path))], deps);
}

/**
 * Where a class above, below or beside (another base of a class below) the one at `pos` declares a
 * callable `name`. Throws when that can't be told.
 */
async function relatedCallables(
  path: string,
  pos: Pos,
  name: string,
  parse: (path: string, lines: string[] | null | undefined) => ParsedFile | null,
): Promise<{ overridden: Location | null; overriding: Location | null }> {
  // The classes of a project that is still being indexed are not all known.
  if (useTasks.getState().indexing) throw new Error("Indexing");
  updateInheritanceGraphForEdits();
  const libraries = libraryLookup();
  const hierarchy = await hierarchyWith(path, libraries);
  const cls = classAt(hierarchy, path, pos);
  if (!cls) throw new Error("The index is behind the file");
  const below = await pythonDescendants(hierarchy, cls, Infinity);
  const ancestors = await Promise.all(
    [cls, ...below].map((c) => pythonAncestorsWithLibraries(hierarchy, libraries, c.path, c, Infinity)),
  );
  if (libraries.failed) throw new Error("A base could not be looked up");
  const known = new Set([cls, ...below].map(declarationKey));
  // Python spells `__name` with the name of its class, so only a class named the same shares it.
  const mangled = (c: ClassInheritance) => c.name.replace(/^_+/, "");
  const shares = (c: ClassInheritance) => !name.startsWith("__") || mangled(c) === mangled(cls);
  const above = ancestors
    .flatMap((classes) => classes ?? [])
    .filter((c) => {
      const key = declarationKey(c);
      return !known.has(key) && !!known.add(key) && shares(c);
    });
  const others = below.filter(shares);
  const paths = new Set([...above, ...others].map((c) => c.path));
  paths.delete(path);
  const files = paths.size ? await readManyFileLines([...paths]) : new Map<string, string[] | null>();
  const declaredIn = async (classes: readonly ClassInheritance[]) => {
    for (const candidate of classes) {
      const lines = files.get(candidate.path);
      if (candidate.path !== path) {
        if (!lines) throw new Error("Unreadable");
        if (!lines.some((line) => line.includes(name))) continue;
      }
      const file = parse(candidate.path, lines);
      const declared = file && callableIn(file, candidate, name);
      if (declared) return declared;
      // Many files can be parsed here: give queued input and paint a turn.
      // oxlint-disable-next-line no-await-in-loop -- the pause between two parses
      await new Promise<void>((resume) => setTimeout(resume, 0));
    }
    return null;
  };
  const overridden = await declaredIn(above);
  return { overridden, overriding: overridden ? null : await declaredIn(others) };
}

async function convertMethodToProperty(view: EditorView): Promise<void> {
  const opening = eligibleMethod(view);
  if (!opening) return;
  const { state, doc, before, plan } = opening;
  const parser = state.facet(language)?.parser;
  if (!parser) return;
  const lineBreak = state.lineBreak;
  const current = () => view.state.doc === before && docOf(view) === doc;

  const ownPath = doc.path;
  let usages: Location[];
  try {
    await whenSynced(view);
    if (!current()) return;
    const refs = await lspRequest(() =>
      commands.lspReferences(
        nextRequestId(),
        doc.doc,
        offsetToPos(before, plan.nameNode.from),
        false,
        true,
        false,
        false,
        new Channel(),
      ),
    );
    if (refs.incomplete) throw new Error("incomplete");
    usages = refs.locations;
  } catch {
    if (current())
      showHint(view, tx`Cannot convert '${plan.name}' to a property: its usages could not be searched`, {
        tone: "warning",
      });
    return;
  }
  if (!current()) return;

  const parsed = new Map<string, ParsedFile>();
  const parsedFile = (path: string, lines: string[] | null | undefined): ParsedFile | null => {
    const cached = parsed.get(path);
    if (cached) return cached;
    if (path !== ownPath && !lines) return null;
    const text = path === ownPath ? before : Text.of(lines!.length ? lines! : [""]);
    const file = { text, tree: parser.parse(text.toString()) };
    parsed.set(path, file);
    return file;
  };

  const related = await relatedCallables(
    ownPath,
    offsetToPos(before, plan.classNode.from),
    plan.name,
    parsedFile,
  ).catch(() => null);
  if (!current()) return;
  // The files the usages are in are read again below, and may have changed.
  parsed.clear();
  if (!related) {
    showHint(view, tx`Cannot convert '${plan.name}' to a property: its usages could not be searched`, {
      tone: "warning",
    });
    return;
  }
  const { overridden, overriding } = related;
  if (overridden || overriding) {
    const location = locationText((overridden ?? overriding)!);
    showHint(
      view,
      overridden
        ? tx`Cannot convert '${plan.name}' to a property: it overrides the declaration at ${location}`
        : tx`Cannot convert '${plan.name}' to a property: it is overridden at ${location}`,
      { tone: "warning" },
    );
    return;
  }

  const ordered: Location[] = [];
  const seen = new Set<string>();
  for (const loc of usages) {
    if (loc.path === ownPath) {
      const from = offsetAt(before, loc.range.start);
      const to = offsetAt(before, loc.range.end);
      if (from !== null && to !== null && from <= plan.nameNode.from && to >= plan.nameNode.to) continue;
    }
    const { start, end } = loc.range;
    const key = `${loc.path}\0${start.line}:${start.col}-${end.line}:${end.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(loc);
  }

  for (const loc of ordered) {
    if (loc.path === ownPath || PYTHON_FILE.test(loc.path)) continue;
    const location = locationText(loc);
    showHint(view, tx`Cannot convert '${plan.name}' to a property: usage at ${location} is not in a Python file`, {
      tone: "warning",
    });
    return;
  }

  const otherPaths = [...new Set(ordered.map((loc) => loc.path).filter((path) => path !== ownPath))];
  let linesByPath = new Map<string, string[] | null>();
  if (otherPaths.length) {
    try {
      linesByPath = await readManyFileLines(otherPaths);
    } catch {
      // Missing files stay unreadable; the usage loop reports the first one.
    }
    if (!current()) return;
  }

  const editsByPath = new Map<string, TextEdit[]>();
  const addEdit = (path: string, edit: TextEdit) => {
    const edits = editsByPath.get(path);
    if (edits) edits.push(edit);
    else editsByPath.set(path, [edit]);
  };

  for (const loc of ordered) {
    const file = parsedFile(loc.path, linesByPath.get(loc.path));
    if (!file) {
      const location = locationText(loc);
      showHint(view, tx`Cannot convert '${plan.name}' to a property: usage at ${location} could not be read`, {
        tone: "warning",
      });
      return;
    }
    const from = offsetAt(file.text, loc.range.start);
    const to = offsetAt(file.text, loc.range.end);
    const args = from !== null && to !== null && to > from ? zeroArgCallArgs(nodeAtRange(file.tree, from, to)) : null;
    if (!args) {
      const location = locationText(loc);
      showHint(
        view,
        tx`Cannot convert '${plan.name}' to a property: usage at ${location} is not a zero-argument member call`,
        { tone: "warning" },
      );
      return;
    }
    addEdit(loc.path, {
      range: { start: offsetToPos(file.text, args.from), end: offsetToPos(file.text, args.to) },
      new_text: "",
    });
  }

  addEdit(ownPath, {
    range: { start: { line: plan.lineNumber - 1, col: 0 }, end: { line: plan.lineNumber - 1, col: 0 } },
    new_text: `${plan.indent}@property${lineBreak}`,
  });
  for (const edits of editsByPath.values()) {
    edits.sort((a, b) => comparePos(a.range.start, b.range.start) || comparePos(a.range.end, b.range.end));
  }
  const files: FileEdit[] = [];
  for (const path of [ownPath, ...[...editsByPath.keys()].filter((path) => path !== ownPath).sort()]) {
    const edits = editsByPath.get(path);
    if (edits?.length) files.push({ kind: "edit", path, edits });
  }
  const edit: WorkspaceEdit = { files };

  try {
    await whenAllSynced();
    if (!current()) return;
    const prepared = await lspRequest(() => commands.prepareWorkspaceEdit(edit));
    if (!current()) return;
    await lspRequest(() => commands.applyWorkspaceEdit(prepared));
  } catch {
    if (current())
      showHint(view, tx`Cannot convert '${plan.name}' to a property: the edit could not be applied`, {
        tone: "warning",
      });
  }
}

function locationText(loc: Location): string {
  return `${loc.path}:${loc.range.start.line + 1}:${loc.range.start.col + 1}`;
}

function offsetAt(text: Text, pos: Pos): number | null {
  if (!Number.isInteger(pos.line) || !Number.isInteger(pos.col) || pos.line < 0 || pos.col < 0) return null;
  if (pos.line >= text.lines) return null;
  const line = text.line(pos.line + 1);
  return pos.col > line.length ? null : line.from + pos.col;
}

function nodeAtRange(tree: Tree, from: number, to: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    const node = tree.resolveInner(from, side);
    if (node.from === from && node.to === to) return node;
  }
  return null;
}

/** The `( ... )` span when `node` is a member name whose immediate call has no arguments or comments. */
function zeroArgCallArgs(node: SyntaxNode | null): { from: number; to: number } | null {
  if (!node || (node.name !== "PropertyName" && node.name !== "VariableName")) return null;
  const member = node.parent;
  if (!member || member.name !== "MemberExpression") return null;
  if (member.lastChild?.from !== node.from || member.lastChild?.to !== node.to) return null;
  const call = member.parent;
  if (!call || call.name !== "CallExpression") return null;
  if (call.firstChild?.from !== member.from || call.firstChild?.to !== member.to) return null;
  const args = call.getChild("ArgList");
  if (!args) return null;
  const parts: SyntaxNode[] = [];
  for (let child = args.firstChild; child; child = child.nextSibling) parts.push(child);
  if (parts.length !== 2 || parts[0]!.name !== "(" || parts[1]!.name !== ")") return null;
  return { from: args.from, to: args.to };
}
