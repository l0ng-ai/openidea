/**
 * Which Python expressions are certain to be a `str`, read from the syntax alone: literals, calls that
 * always return one, and variables whose every binding is annotated as `str` or assigned such an expression.
 * An annotation is taken at its word: a member of a `class C(str, Enum)` passes for a `str` too.
 * The built-in functions count as built-in unless the file binds their name itself; `from m import *` is not looked into.
 */
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { isBinding } from "./dictForm";
import { bindingScope, scopeAround } from "./loopVariables";

const FUNCTIONS = /^(?:ascii|bin|chr|format|hex|input|oct|repr|str)$/;
const METHODS =
  /^(?:capitalize|casefold|center|expandtabs|format|format_map|join|ljust|lower|lstrip|removeprefix|removesuffix|replace|rjust|rstrip|strip|swapcase|title|translate|upper|zfill)$/;
const MAX_DEPTH = 100;

const same = (a: SyntaxNode, b: SyntaxNode) => a.from === b.from && a.to === b.to && a.name === b.name;

const bindingsByTree = new WeakMap<Tree, Map<string, SyntaxNode[]>>();

/**
 * Whether `node` may get a value in a way the parser has no node for: `:=` without parentheses, as in
 * `f(x := 1)` or `{x := 1}`, and the targets of a parenthesized `with (a as (x, y), b as z):`.
 */
function mayBind(state: EditorState, node: SyntaxNode): boolean {
  if (isWalrus(state, node)) return true;
  for (let child = node, up = node.parent; up && !/^(?:Body|Script)$/.test(up.name); child = up, up = up.parent)
    if (up.name === "WithStatement") return child.name !== "Body" && /\bas\b/.test(state.sliceDoc(up.from, node.from));
  return false;
}

const isWalrus = (state: EditorState, node: SyntaxNode) => /^\s*:=/.test(state.sliceDoc(node.to, node.to + 20));

/** The entry of `bindingsOf` for `from m import *`, which may bind any name of the module. */
const WILDCARD = "*";

/** Every place the file binds a variable or declares it `global` or `nonlocal`, by name; computed once per tree. */
function bindingsOf(state: EditorState, tree: Tree): Map<string, SyntaxNode[]> {
  const cached = bindingsByTree.get(tree);
  if (cached) return cached;
  const out = new Map<string, SyntaxNode[]>();
  const add = (name: string, node: SyntaxNode) => {
    const found = out.get(name);
    if (found) found.push(node);
    else out.set(name, [node]);
  };
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ImportStatement" && ref.node.lastChild!.name === "*") add(WILDCARD, ref.node);
      if (ref.name === "WithStatement") {
        // The parser drops a target on the line after its `as`.
        const header = state.sliceDoc(ref.from, ref.node.getChild("Body")?.from ?? ref.to);
        for (const [, name] of header.matchAll(/\bas\s*\n\s*(\w+)/g)) add(name!, ref.node);
      }
      if (ref.name !== "VariableName") return;
      const node = ref.node;
      if (node.parent!.name === "ScopeStatement" || isBinding(state, node) || mayBind(state, node))
        add(state.sliceDoc(ref.from, ref.to), node);
    },
  });
  bindingsByTree.set(tree, out);
  return out;
}

/** The parenthesized expression without its parentheses; any other expression as it is. */
export function unparenthesized(node: SyntaxNode): SyntaxNode {
  let inner = node;
  while (inner.name === "ParenthesizedExpression" && inner.firstChild?.nextSibling)
    inner = inner.firstChild.nextSibling;
  return inner;
}

/** Whether `node` always evaluates to a `str`. */
export function isKnownStr(state: EditorState, tree: Tree, node: SyntaxNode): boolean {
  const text = (n: SyntaxNode) => state.sliceDoc(n.from, n.to);
  // The variables found to be a `str` (true) and those whose bindings are being read (false).
  const known = new Map<string, boolean>();
  let circular = false;

  const isStr = (expression: SyntaxNode, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    const next = (n: SyntaxNode | null | undefined) => !!n && isStr(n, depth + 1);
    const n = unparenthesized(expression);
    const first = n.firstChild;
    switch (n.name) {
      case "String":
        return !/^[a-z]*b/i.test(text(n));
      case "FormatString":
        return !/^[a-z]*t/i.test(text(n));
      case "VariableName":
        return isStrVariable(n, depth);
      case "CallExpression":
        if (first?.name === "VariableName")
          return FUNCTIONS.test(text(first)) && !bindingsOf(state, tree).has(text(first));
        return (
          first?.name === "MemberExpression" &&
          first.lastChild!.name === "PropertyName" &&
          METHODS.test(text(first.lastChild!)) &&
          next(first.firstChild)
        );
      case "MemberExpression":
        // An index or a slice of a string.
        return n.lastChild!.name === "]" && next(first);
      case "BinaryExpression": {
        const op = text(first!.nextSibling!);
        return op === "+" ? next(first) && next(n.lastChild) : (op === "%" || op === "*") && next(first);
      }
      case "ConditionalExpression":
        return next(first) && next(n.lastChild);
      default:
        return false;
    }
  };

  const isStrBinding = (name: SyntaxNode, depth: number): boolean => {
    const type = name.nextSibling?.name === "TypeDef" ? name.nextSibling : null;
    const op = type ? type.nextSibling : name.nextSibling;
    const value = /^(?:AssignOp|UpdateOp)$/.test(op?.name ?? "") ? op!.nextSibling : null;
    const parent = name.parent!;
    if (type) {
      if (parent.name === "TypeParam" || bindingsOf(state, tree).has("str")) return false;
      // `*args: str` is a tuple, and `name: str = None` is also None.
      return !name.prevSibling?.name.startsWith("*") && /^:\s*(["']?)str\1$/.test(text(type)) && value?.name !== "None";
    }
    if (!value || !/^(?:AssignStatement|UpdateStatement|NamedExpression)$/.test(parent.name)) return false;
    if (!same(parent.firstChild!, name) || !same(parent.lastChild!, value)) return false;
    return (op!.name === "AssignOp" || text(op!) === "+=") && isStr(value, depth + 1);
  };

  const isBareWalrus = (name: SyntaxNode) => name.parent!.name !== "NamedExpression" && isWalrus(state, name);

  const isStrVariable = (variable: SyntaxNode, depth: number): boolean => {
    // Below the parsed part the variable may get another value.
    if (tree.length < state.doc.length) return false;
    const name = text(variable);
    const all = bindingsOf(state, tree);
    const bindings = all.get(name);
    // A bare `:=` may sit in a comprehension and bind outside it.
    if (!bindings || bindings.some((b) => b.parent!.name === "ScopeStatement" || isBareWalrus(b))) return false;
    let scope = scopeAround(variable);
    for (let inner = true; ; inner = false, scope = scopeAround(scope)) {
      // Functions and comprehensions in a class don't see the names of its body.
      const own =
        scope.name === "ClassDefinition" && !inner ? [] : bindings.filter((b) => same(bindingScope(b), scope));
      if (own.length) {
        // A class body reads the variable outside until it sets its own.
        if (scope.name === "ClassDefinition" && own.length < bindings.length) return false;
        if (scope.name === "Script" && all.has(WILDCARD)) return false;
        const key = `${scope.name} ${scope.from} ${name}`;
        if (known.has(key)) {
          circular ||= !known.get(key);
          return true;
        }
        known.set(key, false);
        // `s = s.strip()` keeps a `str` one, but some other binding has to make it one.
        const outer = circular;
        let grounded = false;
        for (const binding of own) {
          circular = false;
          if (!isStrBinding(binding, depth)) return false;
          grounded ||= !circular;
        }
        circular = outer;
        known.set(key, true);
        return grounded;
      }
      if (scope.name === "Script") return false;
    }
  };

  return isStr(node, 0);
}
