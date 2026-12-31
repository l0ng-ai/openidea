/**
 * Whether code can see the collection of a `for` loop that an exception stopped halfway. The loop
 * leaves the items added so far; a comprehension leaves the name unbound, or with its old value.
 */
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { alwaysBinds, isRebound, outerReads, scopeAround, sharedLoop } from "./loopVariables";

/** Context managers that swallow exceptions, so the code after the `with` runs. */
const SUPPRESSES = /\b(?:suppress|raises|assertRaises\w*|subTest|move_on_(?:after|at))\s*\(/;
const LOOP = /^(?:For|While)Statement$/;
const BRANCHES = /^(?:If|Match|For|While)Statement$/;
const LEAVES = /^(?:Return|Raise|Continue|Break)Statement$/;
const EXITS = /^(?:(?:sys\s*\.\s*)?exit|quit|os\s*\.\s*_exit)\s*\(/;

const sameNode = (a: SyntaxNode, b: SyntaxNode) => a.from === b.from && a.to === b.to && a.name === b.name;

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

/** Whether control never passes the end of `body`. */
function leaves(state: EditorState, body: SyntaxNode): boolean {
  let last = body.lastChild;
  while (last?.name === "Comment") last = last.prevSibling;
  if (!last) return false;
  return (
    LEAVES.test(last.name) || (last.name === "ExpressionStatement" && EXITS.test(state.sliceDoc(last.from, last.to)))
  );
}

/** The `break` and `continue` statements in `body` that act on a loop around it, with the end of that loop's body. */
function jumpsOut(body: SyntaxNode): { jump: SyntaxNode; to: number }[] {
  const found: { jump: SyntaxNode; to: number }[] = [];
  body.cursor().iterate((ref) => {
    if (ref.name === "FunctionDefinition" || ref.name === "ClassDefinition") return false;
    if (ref.name !== "BreakStatement" && ref.name !== "ContinueStatement") return;
    let child = ref.node;
    let loop = child.parent;
    // `else` of a loop is outside it: the first `Body` is the one that repeats.
    while (loop && !(LOOP.test(loop.name) && sameNode(loop.getChild("Body")!, child))) {
      child = loop;
      loop = loop.parent;
    }
    if (loop && loop.from < body.from) found.push({ jump: ref.node, to: child.to });
  });
  return found;
}

/** Whether a round of the loop around both that reaches `read` has always run `target` before it. */
function runsBefore(target: SyntaxNode, read: SyntaxNode): boolean {
  if (read.from < target.from) return false;
  for (let child = target, up = target.parent; up; child = up, up = up.parent) {
    const shared = read.from >= up.from && read.to <= up.to;
    if (shared && LOOP.test(up.name)) return true;
    if (BRANCHES.test(up.name)) return false;
    // The code after a `try` also runs when its handlers or `else` did not.
    if (!shared && up.name === "TryStatement" && !sameNode(up.getChild("Body")!, child)) return false;
  }
  return false;
}

/** Whether `loop` mentions the function or class of the module that `read` is in. */
function usesDefinition(state: EditorState, loop: SyntaxNode, read: SyntaxNode, module: SyntaxNode): boolean {
  let statement = read;
  while (statement.parent && !sameNode(statement.parent, module)) statement = statement.parent;
  if (statement.name === "DecoratedStatement") statement = statement.lastChild!;
  const name = statement.getChild("VariableName");
  if (!name || !/^(?:Function|Class)Definition$/.test(statement.name)) return false;
  let found = false;
  loop.cursor().iterate((ref) => {
    if (ref.name === "VariableName" && state.sliceDoc(ref.from, ref.to) === state.sliceDoc(name.from, name.to))
      found = true;
    return !found;
  });
  return found;
}

/** Whether code that runs after an exception in `loop` reads `name`, which `init` just above it creates. */
export function partialResultSeen(state: EditorState, init: SyntaxNode, loop: SyntaxNode, name: string): boolean {
  const scope = scopeAround(loop);
  const { reads, bindingsOf, declared } = outerReads(state, scope, loop, new Set([name]));
  const own = bindingsOf(name);

  /** Whether the code from `from` to `to` reads the name before giving it a new value. */
  const readIn = (from: number, to: number) =>
    reads.some(({ node }) => node.from >= from && node.to <= to && !isRebound(node, from, own, scope));
  // A function from before the loop, or from an earlier round of a loop around it, may be a callback
  // that runs during the loop, or after the exception.
  const callable = reads.filter(
    ({ node, deferred }) => deferred && (node.from < init.from || sharedLoop(loop, node, scope)),
  );
  if (callable.some(({ node }) => scope.name !== "Script" || usesDefinition(state, loop, node, scope))) return true;
  /** Whether the name is read once the code goes on at `from` after the exception. */
  const readFrom = (from: number) =>
    // Other modules can import the name.
    scope.name === "Script" ||
    declared ||
    readIn(from, scope.to) ||
    reads.some(({ node, deferred }) => {
      if (deferred) return true;
      const around = sharedLoop(loop, node, scope);
      return !!around && !runsBefore(loop, node) && !isRebound(node, around.from, own, scope);
    });

  for (let child = loop, up = loop.parent; up && !sameNode(child, scope); child = up, up = up.parent) {
    if (up.name === "WithStatement") {
      if (SUPPRESSES.test(state.sliceDoc(up.from, child.from)) && readFrom(up.to)) return true;
      continue;
    }
    if (up.name !== "TryStatement") continue;
    let clause: SyntaxNode | null = null;
    const inTry = sameNode(up.getChild("Body")!, child);
    for (let part = child.nextSibling; part; part = part.nextSibling) {
      if (/^(?:except|else|finally)$/.test(part.name)) clause = part;
      if (part.name !== "Body" || !clause || clause.name === "else") continue;
      if (clause.name === "except" && !inTry) continue;
      if (callable.length || declared || readIn(clause.from, part.to)) return true;
      const { from } = clause;
      if (jumpsOut(part).some(({ jump, to }) => !isRebound(jump, from, own, scope) && readFrom(to))) return true;
      if (clause.name === "finally") continue;
      const rebound = childrenOf(part).some((statement) => alwaysBinds(statement, own));
      if (!rebound && !leaves(state, part) && readFrom(up.to)) return true;
    }
  }
  return false;
}
