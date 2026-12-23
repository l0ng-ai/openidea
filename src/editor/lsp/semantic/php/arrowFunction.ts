/**
 * PhpStorm's Convert closure to arrow function, and the way back: `function ($x) use ($y) { return $x + $y; }`
 * ↔ `fn($x) => $x + $y`. An arrow function takes the variables of the code around it by value and by itself,
 * so either way is offered only where the same variables reach the body.
 */
import { ensureSyntaxTree, indentUnit, language } from "@codemirror/language";
import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { docOf } from "../../lsp";
import { phpLocalName, SUPERGLOBALS } from "./locals";

const PARSE_BUDGET_MS = 50;
const CLOSURE = "FunctionExpression";
const ARROW = "ArrowFunction";
/** Declarations with variables of their own, unreachable from the code around them. */
const OWN_SCOPE = new Set(["FunctionDefinition", "PropertyHook", "DeclarationList", "EnumBody"]);
/** Literals the parser leaves whole, variables included. */
const OPAQUE = new Set(["HeredocString", "ShellExpression"]);
/** Where only a constant expression may stand: PHP 8.5 allows a static closure there, but no arrow function. */
const CONSTANT = new Set([
  "PropertyDeclaration",
  "ConstDeclaration",
  "Parameter",
  "PropertyParameter",
  "Attribute",
  "EnumCase",
]);
const LOOP = /^(For|Foreach|While|Do)Statement$/;
/** In a literal the parser leaves whole: `${$n}`, `${'a' . $n}` or `$$n`. */
const COMPUTED_NAME = /\$\$|\$\{(?![A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*[}[])/;
/** Calls that read or write variables by name. */
const BY_NAME = /^\\?(compact|extract|get_defined_vars|eval|parse_str)$/i;

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const textOf = (node: SyntaxNode, doc: Text) => doc.sliceString(node.from, node.to);

const isComment = (node: SyntaxNode) => node.name.endsWith("Comment");

/** The name in `"${name}"` or `"${name[0]}"`; null for a computed one, such as `"${$n}"`. */
function interpolatedName(node: SyntaxNode, doc: Text): string | null {
  const inner = node.firstChild?.nextSibling;
  const name = inner?.name === "SubscriptExpression" ? inner.firstChild : inner;
  return name?.name === "Name" ? doc.sliceString(name.from, name.to) : null;
}

/** Adds the local variables `node` uses in its own scope, leaving out nodes `skip` says no to. */
function addVariables(node: SyntaxNode, doc: Text, out: Set<string>, skip?: (node: SyntaxNode) => boolean): void {
  if (OWN_SCOPE.has(node.name) || skip?.(node)) return;
  if (node.name === "VariableName") {
    // `A::$name` is a property, but `A::$name()` calls the method `$name` holds, and the parser stumbles on `A::$$name`.
    const member = node.parent?.name === "ClassMemberName" ? node.parent : null;
    const call = member?.parent?.parent;
    const called = call?.name === "CallExpression" && call.firstChild?.from === member?.parent?.from;
    const name =
      called || member?.prevSibling?.type.isError ? doc.sliceString(node.from, node.to) : phpLocalName(node, doc);
    if (name) out.add(name);
    return;
  }
  if (OPAQUE.has(node.name)) {
    const text = doc.sliceString(node.from, node.to);
    if (/^[bB]?<<<[ \t]*'/.test(text)) return;
    for (const [, name] of text.matchAll(/\\[^]|\$\{?([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)/g))
      if (name && !SUPERGLOBALS[`$${name}`]) out.add(`$${name}`);
    return;
  }
  if (node.name === CLOSURE) {
    const uses = node.getChild("UseList");
    if (uses) addVariables(uses, doc, out, skip);
    return;
  }
  if (node.name === ARROW) {
    const body = new Set<string>();
    if (node.lastChild) addVariables(node.lastChild, doc, body, skip);
    const own = parameters(node, doc);
    for (const name of body) if (!own.has(name)) out.add(name);
    return;
  }
  if (node.name === "Interpolation" && node.firstChild?.name === "${") {
    const name = interpolatedName(node, doc);
    if (name && !SUPERGLOBALS[`$${name}`]) out.add(`$${name}`);
  }
  for (const child of children(node)) addVariables(child, doc, out, skip);
}

function parameters(fn: SyntaxNode, doc: Text): Set<string> {
  const out = new Set<string>();
  const list = fn.getChild("ParamList");
  if (list) addVariables(list, doc, out);
  return out;
}

const contains = (node: SyntaxNode, other: SyntaxNode) => node.from <= other.from && other.to <= node.to;

/** The variable written by an assignment whose value contains `fn`, so set only after `fn` is created. */
function assignedAfter(assignment: SyntaxNode, doc: Text): SyntaxNode | null {
  const op = assignment.getChild("AssignOp");
  if (!op || doc.sliceString(op.from, op.to) !== "=") return null;
  let target = assignment.firstChild;
  while (target?.name === "SubscriptExpression") target = target.firstChild;
  return target?.name === "VariableName" || target?.name === "ArrayExpression" ? target : null;
}

/**
 * The variables of the code around `fn` that may be set where `fn` is created: named before it, or
 * anywhere in a loop around it. `complete` is false when there can be others: a file shares the
 * variables of the one that includes it, and `extract()` names none.
 */
function surroundingVariables(fn: SyntaxNode, doc: Text): { names: Set<string>; complete: boolean } {
  const names = new Set<string>();
  let scope = fn;
  let loop: SyntaxNode | null = null;
  const later: SyntaxNode[] = [];
  while (scope.parent && !OWN_SCOPE.has(scope.parent.name)) {
    scope = scope.parent;
    if (scope.name === CLOSURE) break;
    if (LOOP.test(scope.name)) loop = scope;
    const target = scope.name === "AssignmentExpression" && assignedAfter(scope, doc);
    if (target) later.push(target);
    if (scope.name === ARROW) for (const name of parameters(scope, doc)) names.add(name);
  }
  // Coming from the body of a function or property hook, `scope.parent` is the one with the parameters.
  if (scope.parent?.name === "FunctionDefinition" || scope.parent?.name === "PropertyHook") scope = scope.parent;
  if (scope.name === "PropertyHook" && !scope.getChild("ParamList") && /^set\b/i.test(textOf(scope, doc)))
    names.add("$value");
  // What another arrow function sets stays inside it.
  const apart = (node: SyntaxNode) => node.name === ARROW && !contains(node, fn);
  const unset = (node: SyntaxNode) => node.from >= fn.from || later.some((t) => contains(t, node));
  for (const child of children(scope)) addVariables(child, doc, names, (node) => apart(node) || unset(node));
  if (loop) addVariables(loop, doc, names, (node) => apart(node) || (node.from === fn.from && node.name === fn.name));
  const inFunction = scope.name !== "Template" && scope.name !== "Program" && !!scope.parent;
  return { names, complete: inFunction && !usesVariablesByName(scope, doc) };
}

/** Whether the parser stumbled in `fn`, so its bounds can't be trusted. `Foo::match()` is only marked, not misread. */
function isMisread(fn: SyntaxNode): boolean {
  let found = false;
  fn.cursor().iterate((n) => {
    if (n.type.isError && !(n.node.parent?.name === "ScopedExpression" && n.node.firstChild)) found = true;
    return !found;
  });
  return found;
}

/** Whether `node` contains code that reaches variables by name, so what it uses can't be told from its text. */
function usesVariablesByName(node: SyntaxNode, doc: Text): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "DynamicVariable" || n.name === "IncludeExpression" || n.name === "RequireExpression") found = true;
    else if (n.name === "Interpolation" && n.node.firstChild?.name === "${") found ||= !interpolatedName(n.node, doc);
    else if (OPAQUE.has(n.name)) found ||= COMPUTED_NAME.test(doc.sliceString(n.from, n.to));
    else if (n.name === "CallExpression") {
      const callee = n.node.firstChild;
      if (callee && BY_NAME.test(doc.sliceString(callee.from, callee.to))) found = true;
    }
    return !found;
  });
  return found;
}

/** Whether `|>` comes right before `fn`, comments aside. */
function isPiped(fn: SyntaxNode, doc: Text): boolean {
  const before = doc.sliceString(Math.max(0, fn.from - 1000), fn.from);
  return /\|>\s*(?:\/\*[^]*?\*\/\s*|(?:\/\/|#).*\n\s*)*$/.test(before);
}

/**
 * Whether the function can be swapped for the other kind without parentheses. The body of an arrow
 * function runs on through any operator after it, and `|>` takes no bare arrow function.
 */
function standsAlone(fn: SyntaxNode, doc: Text): boolean {
  const after = doc.sliceString(fn.to, Math.min(doc.length, fn.to + 1000)).trimStart();
  if (!/^(?:[,;)\]}]|:(?!:)|\?>)/.test(after) || isPiped(fn, doc)) return false;
  for (let node = fn.parent; node && node.name !== "Block" && node.name !== "PropertyHook"; node = node.parent) {
    // The parser doesn't know `new #[Attribute(…)] class`: there `#[` is an error.
    if (CONSTANT.has(node.name) || node.getChildren("⚠").some((e) => textOf(e, doc).startsWith("#["))) return false;
  }
  return true;
}

const indentAt = (doc: Text, pos: number) => /^[ \t]*/.exec(doc.lineAt(pos).text)![0];

/** Starts of the lines `node` continues on, without those inside a string or HTML, where indentation is text. */
function continuationLines(node: SyntaxNode, doc: Text): number[] {
  const strings: Array<{ from: number; to: number }> = [];
  node.cursor().iterate((n) => {
    if (n.name === "String" || n.name === "TextInterpolation" || OPAQUE.has(n.name))
      strings.push({ from: n.from, to: n.to });
  });
  const out: number[] = [];
  for (let line = doc.lineAt(node.from).number + 1; line <= doc.lineAt(node.to).number; line++) {
    const { from, text } = doc.line(line);
    if (text.trim() && !strings.some((s) => s.from < from && from < s.to)) out.push(from);
  }
  return out;
}

function closureToArrow(fn: SyntaxNode, doc: Text): ChangeSpec[] | null {
  const keyword = fn.getChild("function");
  const params = fn.getChild("ParamList");
  const block = fn.getChild("Block");
  const uses = fn.getChild("UseList");
  if (!keyword || !params || !block || uses?.getChild("&")) return null;
  if (uses && children(uses).some(isComment)) return null;
  const statement = block.getChild("ReturnStatement");
  // `{`, the return statement and `}`; `return`, the expression and `;`. A comment beside them would be lost.
  if (!statement || children(block).length !== 3 || block.lastChild!.name !== "}") return null;
  const [returns, value, semicolon, ...rest] = children(statement);
  if (!returns || !value || semicolon?.name !== ";" || rest.length) return null;

  const captured = new Set<string>();
  if (uses) addVariables(uses, doc, captured);
  if (captured.size && usesVariablesByName(value, doc)) return null;
  const known = new Set([...captured, ...parameters(fn, doc)]);
  const used = new Set<string>();
  addVariables(value, doc, used);
  const around = surroundingVariables(fn, doc);
  // Unset in the closure, but an arrow function would see the outer variable.
  if ([...used].some((name) => !known.has(name) && (around.names.has(name) || !around.complete))) return null;

  const changes: ChangeSpec[] = [{ from: keyword.from, to: keyword.nextSibling!.from, insert: "fn" }];
  if (uses) changes.push({ from: params.to, to: uses.to });
  changes.push({ from: block.prevSibling!.to, to: value.from, insert: " => " });
  const outer = indentAt(doc, block.from);
  const inner = indentAt(doc, value.from);
  if (inner.length > outer.length && inner.startsWith(outer))
    for (const from of continuationLines(value, doc))
      if (indentAt(doc, from).startsWith(inner)) changes.push({ from: from + outer.length, to: from + inner.length });
  changes.push({ from: value.to, to: fn.to });
  return changes;
}

function arrowToClosure(fn: SyntaxNode, doc: Text, unit: string): ChangeSpec[] | null {
  const keyword = fn.getChild("fn");
  const params = fn.getChild("ParamList");
  const arrow = fn.getChild("=>");
  const value = arrow?.nextSibling;
  if (!keyword || !params || !arrow || !value || value.nextSibling) return null;

  const own = parameters(fn, doc);
  const used = new Set<string>();
  addVariables(value, doc, used);
  const around = surroundingVariables(fn, doc);
  const outside = [...used].filter((name) => !own.has(name));
  const captured = outside.filter((name) => around.names.has(name));
  // The rest are the body's own, like `$m` in `preg_match('/x/', $s, $m)`, unless they may come from elsewhere.
  if (captured.length < outside.length && !around.complete) return null;

  const type = arrow.prevSibling!;
  const never = type.name !== "ParamList" && /^\\?never$/i.test(doc.sliceString(type.from, type.to));
  // A function that never returns may not say `return`.
  const lead = value.name === "ThrowExpression" || never ? "" : "return ";
  const outer = indentAt(doc, arrow.from);
  const changes: ChangeSpec[] = [{ from: keyword.from, to: keyword.nextSibling!.from, insert: "function " }];
  if (captured.length) changes.push({ from: params.to, insert: ` use (${captured.join(", ")})` });
  changes.push({ from: type.to, to: value.from, insert: ` {\n${outer}${unit}${lead}` });
  if (doc.lineAt(arrow.from).from === doc.lineAt(value.from).from)
    for (const from of continuationLines(value, doc)) changes.push({ from, insert: unit });
  changes.push({ from: value.to, insert: `;\n${outer}}` });
  return changes;
}

/** The conversion of the closure or arrow function whose header (all before its body) is at `pos`, or null. */
export function arrowFunctionChanges(
  state: EditorState,
  pos: number,
): { to: "arrow" | "closure"; changes: ChangeSpec[] } | null {
  const { doc } = state;
  // A tree that stops short cuts the function off there, and misses variables further down.
  const tree = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS);
  if (!tree) return null;
  const php = state.facet(language);
  for (const side of [1, -1] as const) {
    // The parser of embedded JavaScript uses the same node names.
    if (!php?.isActiveAt(state, pos, side)) continue;
    let fn: SyntaxNode | null = tree.resolveInner(pos, side);
    while (fn && fn.name !== CLOSURE && fn.name !== ARROW) fn = fn.parent;
    const body = fn?.getChild("Block") ?? fn?.getChild("=>");
    if (!fn || !body || pos > body.from) continue;
    // A comment in the header has no sure place in the other form.
    if (children(fn).some(isComment) || isMisread(fn) || !standsAlone(fn, doc)) continue;
    const arrow = fn.name === ARROW;
    const changes = arrow ? arrowToClosure(fn, doc, state.facet(indentUnit)) : closureToArrow(fn, doc);
    if (changes) return { to: arrow ? "closure" : "arrow", changes };
  }
  return null;
}

/** Whether the project is set to a PHP version without arrow functions. */
function lacksArrowFunctions(): boolean {
  const level = useProject.getState().settings?.languages?.php?.languageLevel;
  return !!level && Number(level) < 7.4;
}

export function phpArrowFunctionIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = arrowFunctionChanges(state, state.selection.main.head);
  if (!found || (found.to === "arrow" && lacksArrowFunctions())) return [];
  return [
    {
      id: "php.arrowFunction",
      label: found.to === "arrow" ? tx("Convert closure to arrow function") : tx("Convert arrow function to closure"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const now = arrowFunctionChanges(view.state, view.state.selection.main.head);
        if (now?.to === found.to) view.dispatch({ changes: now.changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
