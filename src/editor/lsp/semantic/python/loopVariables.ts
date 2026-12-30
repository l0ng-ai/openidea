/**
 * Whether the variables of a comprehension can become `for` loop variables. A comprehension keeps
 * them to itself; a loop binds them in the function or module around it, where the code may already
 * use the same name for something else.
 */
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { isBinding } from "./dictForm";

/** Statements that always bind their targets; the branches of an `if` or `try` may not run. */
const PLAIN = /^(?:AssignStatement|ImportStatement|FunctionDefinition|ClassDefinition|DecoratedStatement)$/;

/** Whether `node` is a comprehension or generator expression, including the bare one in `any(x for x in xs)`. */
const isComprehension = (node: SyntaxNode) => node.name !== "ForStatement" && !!node.getChild("for");

const same = (a: SyntaxNode, b: SyntaxNode) => a.from === b.from && a.to === b.to && a.name === b.name;
const within = (node: SyntaxNode, outer: SyntaxNode) => node.from >= outer.from && node.to <= outer.to;

/** The scope that evaluates `node`: a function, class, lambda, comprehension or the module. */
export function scopeAround(node: SyntaxNode): SyntaxNode {
  for (let child = node, up = node.parent; up; child = up, up = up.parent) {
    if (up.name === "Script") return up;
    if (up.name === "ClassDefinition" && child.name === "Body") return up;
    if (up.name === "FunctionDefinition" || up.name === "LambdaExpression") {
      // Defaults, annotations and the function's own name belong to the scope outside.
      const parameter = child.name === "ParamList" && node.parent!.name === "ParamList";
      if (parameter ? node.prevSibling?.name !== "AssignOp" : /^(?:Body|TypeParamList)$/.test(child.name)) return up;
      if (up.name === "LambdaExpression" && child.name !== "ParamList") return up;
    } else if (isComprehension(up)) {
      // The first iterable is evaluated outside the comprehension.
      const first = up.getChild("in");
      let last = first?.nextSibling;
      while (last && !/^(?:for|async|if|[)\]}])$/.test(last.name)) last = last.nextSibling;
      if (!first || child.from < first.to || (last && child.from >= last.from)) return up;
    }
  }
  return node;
}

/** The scope the binding `node` gives a value in: `:=` in a comprehension binds in the scope around it. */
export function bindingScope(node: SyntaxNode): SyntaxNode {
  let owner = scopeAround(node);
  if (node.parent!.name === "NamedExpression") while (isComprehension(owner)) owner = scopeAround(owner);
  return owner;
}

/** The names bound by the `for` clauses of `comprehension` itself. */
export function comprehensionTargets(state: EditorState, comprehension: SyntaxNode): Set<string> {
  const names = new Set<string>();
  comprehension.cursor().iterate((ref) => {
    if (ref.name !== "VariableName") return;
    const node = ref.node;
    if (node.parent!.name === "NamedExpression") return;
    if (isBinding(state, node) && same(scopeAround(node), comprehension)) names.add(state.sliceDoc(node.from, node.to));
  });
  return names;
}

/** `foo` in `f(foo=1)`, `case P(foo=1)`, `import foo.bar` and `from foo import bar`: not a variable. */
export function isLabel(node: SyntaxNode): boolean {
  const parent = node.parent!.name;
  if (parent === "ArgList") return node.nextSibling?.name === "AssignOp";
  if (parent === "KeywordPattern") return !node.prevSibling;
  return parent === "ImportStatement";
}

/** Whether evaluating the expression `node` reads `name` from outside it. */
export function readsName(state: EditorState, node: SyntaxNode, name: string): boolean {
  const reads: SyntaxNode[] = [];
  const owners: SyntaxNode[] = [];
  node.cursor().iterate((ref) => {
    if (ref.name !== "VariableName" || state.sliceDoc(ref.from, ref.to) !== name) return;
    if (isBinding(state, ref.node)) owners.push(scopeAround(ref.node));
    else if (!isLabel(ref.node)) reads.push(scopeAround(ref.node));
  });
  return reads.some((scope) => !owners.some((owner) => within(scope, owner)));
}

/** Whether running `statement` always gives one of `bindings` a value; `:=` may be skipped. */
export function alwaysBinds(statement: SyntaxNode, bindings: SyntaxNode[]): boolean {
  if (!PLAIN.test(statement.name)) return false;
  if (statement.name === "AssignStatement" && !statement.getChild("AssignOp")) return false;
  return bindsIn(statement, bindings);
}

const bindsIn = (node: SyntaxNode, bindings: SyntaxNode[]) =>
  bindings.some((b) => b.parent!.name !== "NamedExpression" && within(b, node));

/** Whether code after `from` always gives the variable a new value on the way to `read`. */
export function isRebound(read: SyntaxNode, from: number, bindings: SyntaxNode[], scope: SyntaxNode): boolean {
  for (let child = read, up = read.parent; up && !same(child, scope); child = up, up = up.parent) {
    let header = child.name === "Body" && up.name !== "ClassDefinition";
    for (let prev = child.prevSibling; prev && prev.from >= from; prev = prev.prevSibling) {
      // The targets of `for x in …:`, `with … as x:`, `except … as x:` and `case x:` are set when the body runs.
      if (prev.name === "Body") header = false;
      if (alwaysBinds(prev, bindings) || (header && bindsIn(prev, bindings))) return true;
    }
  }
  return false;
}

/** The innermost loop that can run `read` again after `statement`. */
export function sharedLoop(statement: SyntaxNode, read: SyntaxNode, scope: SyntaxNode): SyntaxNode | null {
  for (let child = statement, up = statement.parent; up && !same(child, scope); child = up, up = up.parent)
    if (/^(?:For|While)Statement$/.test(up.name) && within(read, up.name === "WhileStatement" ? up : child)) return up;
  return null;
}

interface OuterRead {
  node: SyntaxNode;
  /** In a function or lambda, which may run at any time. */
  deferred: boolean;
}

/**
 * The reads of `names`, as variables of `scope`, by code outside `skipped`, the bindings `scope` has
 * for a name, and whether `global` or `nonlocal` shares one of them with other functions.
 */
export function outerReads(
  state: EditorState,
  scope: SyntaxNode,
  skipped: SyntaxNode,
  names: ReadonlySet<string>,
): { reads: OuterRead[]; bindingsOf: (name: string) => SyntaxNode[]; declared: boolean } {
  const textOf = (node: SyntaxNode) => state.sliceDoc(node.from, node.to);
  const uses: SyntaxNode[] = [];
  const bindings: SyntaxNode[] = [];
  let declared = false;
  scope.cursor().iterate((ref) => {
    if (ref.name !== "VariableName" || !names.has(state.sliceDoc(ref.from, ref.to))) return;
    const node = ref.node;
    if (within(node, skipped) && within(scopeAround(node), skipped)) return;
    const binding = isBinding(state, node);
    // A `nonlocal` name is never the module's.
    if (node.parent!.name === "ScopeStatement" && (scope.name !== "Script" || node.parent!.getChild("global")))
      declared = true;
    if (binding) bindings.push(node);
    if (binding ? node.parent!.name === "UpdateStatement" : !isLabel(node)) uses.push(node);
  });

  const owners = bindings.map((node) => ({ node, name: textOf(node), owner: bindingScope(node) }));
  const reads: OuterRead[] = [];
  for (const node of uses) {
    const name = textOf(node);
    let deferred = false;
    let visible = true;
    let owner = scopeAround(node);
    for (let first = true; visible && !same(owner, scope); first = false, owner = scopeAround(owner)) {
      // The module can cover the same range as the only function in it.
      if (owner.name === "Script" || !within(owner, scope)) visible = false;
      else if (first || owner.name !== "ClassDefinition")
        visible = !owners.some((b) => b.name === name && same(b.owner, owner));
      if (/^(?:FunctionDefinition|LambdaExpression)$/.test(owner.name)) deferred = true;
    }
    if (visible) reads.push({ node, deferred });
  }
  const bindingsOf = (name: string) => owners.filter((b) => b.name === name && same(b.owner, scope)).map((b) => b.node);
  return { reads, bindingsOf, declared };
}

/**
 * Whether code outside `comprehension`, the value of `statement`, could notice that `names` are now
 * loop variables around it. Reads that always follow a new value, as in a later `for` over the same
 * name, are fine. The document is parsed up to `parsedTo`.
 */
export function loopVariablesClash(
  state: EditorState,
  statement: SyntaxNode,
  comprehension: SyntaxNode,
  names: Set<string>,
  parsedTo: number,
): boolean {
  const scope = scopeAround(statement);
  // The rest of a long file, which may use the variables, may not be parsed yet.
  if (scope.to >= parsedTo && parsedTo < state.doc.length) return true;
  // A loop variable would become an attribute of the class, or a member of the enum.
  if (scope.name === "ClassDefinition") return true;

  const { reads, bindingsOf, declared } = outerReads(state, scope, comprehension, names);
  if (declared) return true;
  return reads.some(({ node: read, deferred }) => {
    // A nested function may run at any time.
    if (deferred) return true;
    const own = bindingsOf(state.sliceDoc(read.from, read.to));
    if (read.from >= statement.to) return !isRebound(read, statement.to, own, scope);
    // The loop would make a name read from outside the function local to all of it.
    if (scope.name === "FunctionDefinition" && !own.length) return true;
    const loop = sharedLoop(statement, read, scope);
    return !!loop && !isRebound(read, loop.from, own, scope);
  });
}
