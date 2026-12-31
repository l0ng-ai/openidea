/**
 * PyCharm's "Convert method to property": adds `@property` above a class method and
 * rewrites its zero-argument calls `obj.m()` to `obj.m` across the project.
 *
 * Stricter than PyCharm, to avoid leaving broken descriptors: the method must have
 * exactly one plain `self` or `cls` parameter (optionally annotated), no decorators,
 * a non-dunder name, no other same-name direct class member, and start its own line.
 * The whole conversion is refused when usages cannot be searched completely or any
 * usage is not a zero-argument member call.
 */
import { language } from "@codemirror/language";
import { Text, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { Channel } from "@tauri-apps/api/core";
import { whenAllSynced, whenSynced, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  commands,
  nextRequestId,
  type FileEdit,
  type Location,
  type Pos,
  type TextEdit,
  type WorkspaceEdit,
} from "@/platform/ipc";
import { readManyFileLines } from "../../files";
import { showHint } from "../../hint";
import { docOf, lspRequest } from "../../lsp";
import { comparePos, offsetToPos } from "../../positions";
import { classMembers, enclosingClass } from "./members";
import { pythonSyntax } from "./syntax";

const RECEIVERS = new Set(["self", "cls"]);
const PYTHON_FILE = /\.(?:py|pyi|pyw)$/i;
const NESTED_SCOPES = new Set(["FunctionDefinition", "LambdaExpression", "ClassDefinition"]);
const TARGET_SKIP = /^(?:TypeDef|MemberExpression|SubscriptExpression|CallExpression|AssignOp|UpdateOp)$/;

interface MethodPlan {
  name: string;
  nameNode: SyntaxNode;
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
  const name = state.sliceDoc(nameNode.from, nameNode.to);
  if (name.startsWith("__") && name.endsWith("__")) return null;

  const params = fn.getChild("ParamList");
  if (!params || !plainReceiver(state, params)) return null;
  if (!hasReturnOrYield(fn.getChild("Body"))) return null;

  const line = state.doc.lineAt(fn.from);
  const indent = state.sliceDoc(line.from, fn.from);
  if (indent.trim()) return null;
  if (hasOtherMember(state, cls, fn, name, line.number)) return null;
  return { name, nameNode, lineNumber: line.number, indent };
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

function declaresName(state: EditorState, stmt: SyntaxNode, name: string): boolean {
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

const nodeText = (state: EditorState, node: SyntaxNode | null) => (node ? state.sliceDoc(node.from, node.to) : null);

function collectTargets(state: EditorState, node: SyntaxNode, names: Set<string>) {
  if (node.name === "VariableName") {
    names.add(state.sliceDoc(node.from, node.to));
    return;
  }
  if (TARGET_SKIP.test(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectTargets(state, child, names);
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

  const parsed = new Map<string, ParsedFile>();
  const parsedFile = (path: string): ParsedFile | null => {
    const cached = parsed.get(path);
    if (cached) return cached;
    let text: Text;
    if (path === ownPath) text = before;
    else {
      const lines = linesByPath.get(path);
      if (!lines) return null;
      text = Text.of(lines.length ? lines : [""]);
    }
    const file = { text, tree: parser.parse(text.toString()) };
    parsed.set(path, file);
    return file;
  };

  const editsByPath = new Map<string, TextEdit[]>();
  const addEdit = (path: string, edit: TextEdit) => {
    const edits = editsByPath.get(path);
    if (edits) edits.push(edit);
    else editsByPath.set(path, [edit]);
  };

  for (const loc of ordered) {
    const file = parsedFile(loc.path);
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
