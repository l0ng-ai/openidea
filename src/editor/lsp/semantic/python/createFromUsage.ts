/**
 * PyCharm's "Create function / class / method" quick fixes on an unresolved
 * reference. Python servers only offer an import or a suppression comment; the
 * server says what is unresolved, the parse tree says where and how it is used.
 */
import { syntaxTree, indentUnit } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { forEachDiagnostic } from "@codemirror/lint";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import type { EditorDiagnostic } from "../../diagnostics";

/** Unresolved-name and missing-attribute codes of basedpyright/pyright, Ruff, ty and pyrefly. */
export const UNDEFINED_NAME = new Set(["reportUndefinedVariable", "F821", "unresolved-reference", "unknown-name"]);
const MISSING_ATTRIBUTE = new Set(["reportAttributeAccessIssue", "unresolved-attribute", "missing-attribute"]);

export interface CreateFix {
  kind: "function" | "class" | "method";
  name: string;
  /** The class a method goes into. */
  owner?: string;
  insert: { from: number; text: string };
  /** Offset of the `pass` placeholder inside `text`. */
  body: number;
}

/** Methods Python turns into class methods when they have no decorator of their own. */
const IMPLICIT_CLASS_METHODS = new Set(["__init_subclass__", "__class_getitem__"]);

const PASS = "pass";
const indentOf = (doc: Text, pos: number) => /^\s*/.exec(doc.lineAt(pos).text)![0];

/** Cell, region and formatter markers: they divide the file rather than describe the statement below them. */
const DIVIDER = /^#\s*(%%|In\s*\[|#?\s*(end)?region\b|<\/?editor-fold\b|(fmt|yapf|isort):)/i;

/**
 * Start of the comment lines right above the statement at `pos`, or `pos` when there are none.
 * A comment that opens the file (a shebang, a license) stays at its top.
 */
function aboveComments(tree: Tree, doc: Text, pos: number): number {
  let line = doc.lineAt(pos);
  while (line.number > 1) {
    const above = doc.line(line.number - 1);
    if (tree.resolveInner(above.from, 1).name !== "Comment" || DIVIDER.test(above.text)) return line.from;
    line = above;
  }
  return pos;
}

/** End of the line at `pos`, or of the last comment below it that is indented at least by `indent`. */
function belowComments(doc: Text, pos: number, indent: string): number {
  const last = doc.lineAt(pos);
  let end = last.to;
  for (let n = last.number + 1; n <= doc.lines; n++) {
    const { text, to } = doc.line(n);
    if (!text.trim()) continue;
    if (!text.startsWith(indent) || !text.trimStart().startsWith("#")) break;
    end = to;
  }
  return end;
}

/**
 * Parameter names for the arguments of `args` (an ArgList), in an order a `def` accepts.
 * Keyword names are kept, since callers pass them by name. The receiver, positional
 * and starred parameters are made unique using Python's identifier normalization.
 */
function paramsFor(args: SyntaxNode | null, doc: Text, receiver?: string): string[] {
  if (!args) return receiver ? [receiver] : [];
  const groups: SyntaxNode[][] = [[]];
  // `f(x for a, b in c)` passes one argument: the commas after `for` separate its targets.
  let generator = false;
  for (let c = args.firstChild; c; c = c.nextSibling) {
    if (c.name === "(" || c.name === ")" || c.name === "Comment") continue;
    if (c.name === "for") generator = true;
    if (c.name === "," && !generator) groups.push([]);
    else groups[groups.length - 1]!.push(c);
  }
  const positional: string[] = [];
  const keyword = new Map<string, string>();
  let star = false;
  let starStar = false;
  for (const g of groups) {
    const [first, second] = g;
    if (!first) continue;
    if (first.name === "*") star = true;
    else if (first.name === "**") starStar = true;
    else if (second?.name === "AssignOp") {
      const name = doc.sliceString(first.from, first.to);
      // `f(x := 1)` passes the value by position.
      if (doc.sliceString(second.from, second.to) === ":=") positional.push(name);
      else keyword.set(name.normalize("NFKC"), name);
    } else if (g.length === 1 && first.name === "VariableName") positional.push(doc.sliceString(first.from, first.to));
    else positional.push("");
  }
  const used = new Set(keyword.keys());
  const unique = (base: string) => {
    let name = base;
    for (let i = 1; used.has(name.normalize("NFKC")); i++) name = `${base}${i}`;
    used.add(name.normalize("NFKC"));
    return name;
  };
  const leading = receiver ? [unique(receiver)] : [];
  const named = positional.map((name) => name && unique(name));
  let next = 0;
  const parameters = named.map((name) => {
    if (name) return name;
    let placeholder: string;
    do placeholder = `param${++next}`;
    while (used.has(placeholder));
    return unique(placeholder);
  });
  const args_ = star ? [`*${unique("args")}`] : [];
  const kwargs = starStar ? [`**${unique("kwargs")}`] : [];
  return [...leading, ...parameters, ...args_, ...keyword.values(), ...kwargs];
}

function topLevel(node: SyntaxNode): SyntaxNode | null {
  for (let n: SyntaxNode | null = node; n; n = n.parent) if (n.parent?.name === "Script") return n;
  return null;
}

function outsideParentheses(node: SyntaxNode): SyntaxNode {
  while (node.parent?.name === "ParenthesizedExpression") node = node.parent;
  return node;
}

/** The call `node` (a name or attribute) is the callee of, if any. */
function callOf(node: SyntaxNode): SyntaxNode | null {
  const callee = outsideParentheses(node);
  const call = callee.parent;
  return call?.name === "CallExpression" && call.firstChild?.from === callee.from && call.firstChild.to === callee.to
    ? call
    : null;
}

function functionText(
  name: string,
  params: string[],
  indent: string,
  unit: string,
  { awaited = false, decorator = "" }: { awaited?: boolean; decorator?: string } = {},
) {
  const head = `${decorator}${indent}${awaited ? "async " : ""}def ${name}(${params.join(", ")}):\n${indent}${unit}`;
  return { text: head + PASS, body: head.length };
}

/** Fixes for an unresolved name at `from..to`. */
export function createForName(tree: Tree, doc: Text, from: number, unit: string): CreateFix[] {
  const node = tree.resolveInner(from, 1);
  if (node.name !== "VariableName") return [];
  const statement = topLevel(node);
  if (!statement) return [];
  const name = doc.sliceString(node.from, node.to);
  const call = callOf(node);
  const args = call?.getChild("ArgList") ?? null;
  const at = aboveComments(tree, doc, statement.from);
  const gap = "\n\n\n";
  const fixes: CreateFix[] = [];
  if (call) {
    const f = functionText(name, paramsFor(args, doc), "", unit, {
      awaited: outsideParentheses(call).parent?.name === "AwaitExpression",
    });
    fixes.push({ kind: "function", name, insert: { from: at, text: f.text + gap }, body: f.body });
  }
  const initParams = paramsFor(args, doc, "self");
  const init = initParams.length > 1 ? functionText("__init__", initParams, unit, unit) : null;
  const head = `class ${name}:\n`;
  const cls = init
    ? { text: head + init.text, body: head.length + init.body }
    : { text: head + unit + PASS, body: head.length + unit.length };
  fixes.push({ kind: "class", name, insert: { from: at, text: cls.text + gap }, body: cls.body });
  return fixes;
}

/** A fix for a missing method called on `self`/`cls` inside its class, the attribute at `from`. */
export function createForAttribute(tree: Tree, doc: Text, from: number, unit: string): CreateFix[] {
  const property = tree.resolveInner(from, 1);
  const member = property.parent;
  if (property.name !== "PropertyName" || member?.name !== "MemberExpression") return [];
  const call = callOf(member);
  const receiver = member.firstChild;
  if (!call || receiver?.name !== "VariableName") return [];
  let fn: SyntaxNode | null = member;
  while (fn && fn.name !== "FunctionDefinition") fn = fn.parent;
  const holder = fn?.parent?.name === "DecoratedStatement" ? fn.parent : fn;
  const cls = holder?.parent?.parent;
  if (!fn || cls?.name !== "ClassDefinition") return [];
  const first = fn.getChild("ParamList")?.getChild("VariableName");
  const self = doc.sliceString(receiver.from, receiver.to);
  if (!first || doc.sliceString(first.from, first.to).normalize("NFKC") !== self.normalize("NFKC")) return [];
  // The new method is of the kind of the one calling it; a static method has no receiver.
  const decorators = (holder === fn ? [] : holder!.getChildren("Decorator")).map(
    (d) => /^@\s*([\w.]+)/.exec(doc.sliceString(d.from, d.to))?.[1],
  );
  const isStatic = decorators.includes("staticmethod") || decorators.includes("builtins.staticmethod");
  const caller = fn.getChild("VariableName")!;
  const callerName = doc.sliceString(caller.from, caller.to);
  // Python passes the class to `__new__` even when it is marked static.
  const implicit = callerName === "__new__" || (IMPLICIT_CLASS_METHODS.has(callerName) && !isStatic);
  if (isStatic && !implicit) return [];
  const name = doc.sliceString(property.from, property.to);
  const owner = doc.sliceString(cls.getChild("VariableName")!.from, cls.getChild("VariableName")!.to);
  const indent = indentOf(doc, holder!.from);
  const classMethod = implicit || decorators.includes("classmethod") || decorators.includes("builtins.classmethod");
  const f = functionText(name, paramsFor(call.getChild("ArgList"), doc, self), indent, unit, {
    awaited: outsideParentheses(call).parent?.name === "AwaitExpression",
    decorator: classMethod ? `${indent}@classmethod\n` : "",
  });
  const body = cls.getChild("Body")!;
  const end = belowComments(doc, body.from + doc.sliceString(body.from, body.to).trimEnd().length, indent);
  return [{ kind: "method", name, owner, insert: { from: end, text: `\n\n${f.text}` }, body: 2 + f.body }];
}

function label(fix: CreateFix): string {
  const { name, owner } = fix;
  if (fix.kind === "function") return tx`Create function '${name}'`;
  if (fix.kind === "class") return tx`Create class '${name}'`;
  return tx`Create method '${name}' in '${owner}'`;
}

export function createFixes(state: EditorState, from: number, to: number): CreateFix[] {
  const tree = syntaxTree(state);
  const unit = state.facet(indentUnit);
  const fixes: CreateFix[] = [];
  const seen = new Set<number>();
  forEachDiagnostic(state, (d, dFrom, dTo) => {
    const code = (d as EditorDiagnostic).problem?.code;
    if (code == null || dFrom > to || dTo < from || seen.has(dFrom)) return;
    if (UNDEFINED_NAME.has(code)) fixes.push(...createForName(tree, state.doc, dFrom, unit));
    else if (MISSING_ATTRIBUTE.has(code)) fixes.push(...createForAttribute(tree, state.doc, dFrom, unit));
    else return;
    seen.add(dFrom);
  });
  return fixes;
}

function apply(view: EditorView, fix: CreateFix): void {
  const { from, text } = fix.insert;
  const body = from + fix.body;
  view.dispatch({
    changes: { from, insert: text },
    selection: { anchor: body, head: body + PASS.length },
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  view.focus();
}

/** Quick fixes of the unresolved references at `from..to` (the caret for ⌥↵). */
export function pythonCreateFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  if (docOf(view)?.uiMode !== "Python") return [];
  return createFixes(view.state, from, to).map((fix) => ({
    id: `python.create.${fix.kind}:${fix.name}`,
    label: label(fix),
    quickFix: true,
    run: () => apply(view, fix),
  }));
}
