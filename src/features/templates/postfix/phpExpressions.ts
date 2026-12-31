/**
 * The PHP expressions before a postfix key. In `$a && $b.if`, PHP reads the dot as a
 * concatenation that goes on into the next line, so the statement is parsed again without it.
 */
import { language as languageFacet, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { PostfixExpressionType, PostfixTarget } from "./model";

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

/** Expression nodes and the kind of their value, where it can be told. */
const EXPRESSIONS: Record<string, PostfixExpressionType | undefined> = {
  VariableName: "identifier",
  DynamicVariable: "identifier",
  Name: undefined,
  QualifiedName: undefined,
  MemberExpression: "member",
  SubscriptExpression: "member",
  ScopedExpression: undefined,
  CallExpression: "call",
  NewExpression: "call",
  String: "string",
  HeredocString: "string",
  ShellExpression: "string",
  Integer: "number",
  Float: "number",
  Boolean: "boolean",
  null: "null",
  ArrayExpression: "array",
  FunctionExpression: "function",
  ArrowFunction: "function",
  ParenthesizedExpression: undefined,
  MatchExpression: undefined,
  ConditionalExpression: undefined,
  AssignmentExpression: undefined,
  BinaryExpression: undefined,
  UnaryExpression: undefined,
  UpdateExpression: undefined,
  CastExpression: undefined,
  CloneExpression: undefined,
};

/** Their last part is no expression of its own: `b` in `$a->b`, `$b` in `A::$b`, `B` in `new B`. */
const WHOLE =
  /^(?:Member|Scoped|Subscript|Call|New|Match|Function|Update)Expression$|^(?:QualifiedName|DynamicVariable)$/;
/** Around `$b` in `A::$b`. */
const MEMBER_NAME = /^(?:Class|Dynamic)MemberName$/;
/** What a statement starts in. */
const STATEMENTS = /^(?:Block|ColonBlock|CaseStatement|DefaultStatement|Template|Program)$/;
/** HTML around the code, and text in which a dot is a dot. */
const NOT_CODE = /^(?:Document|Text)$|String|ShellExpression|Interpolation$|Comment/;

function kindOf(node: SyntaxNode, text: string): PostfixExpressionType | undefined {
  if (/^(?:true|false)$/i.test(text)) return "boolean";
  if (/^null$/i.test(text)) return "null";
  // `A::$cache`, not `A::LIMIT`
  if (node.name === "ScopedExpression") return /::\s*\$\w+$/.test(text) ? "member" : undefined;
  if (node.name === "UnaryExpression") return text.startsWith("!") ? "boolean" : undefined;
  if (node.name === "BinaryExpression")
    for (let c = node.firstChild; c; c = c.nextSibling) if (/^(?:LogicOp|CompareOp)$/.test(c.name)) return "boolean";
  return EXPRESSIONS[node.name];
}

/** The expressions that end at `dot`, innermost first. */
export function phpCandidates(state: EditorState, dot: number): PostfixTarget["candidates"] {
  const parser = state.facet(languageFacet)?.parser;
  let start: number | null = null;
  let inCase = false;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(dot, -1); n; n = n.parent) {
    // A string or a closure's body that ends at the dot is part of the expression.
    if (n.to <= dot || n.from === dot) continue;
    if (NOT_CODE.test(n.name) && n.name !== "TextInterpolation") return [];
    if (start !== null || !STATEMENTS.test(n.name)) continue;
    start = n.childBefore(dot)?.from ?? null;
    inCase = n.name === "CaseStatement" && (n.getChild(":")?.from ?? dot) >= dot;
  }
  if (!parser || start === null) return [];

  const echoed = /<\?=(?:(?!\?>)[^;])*$/.test(state.sliceDoc(Math.max(0, start - 1000), start));
  const open = "<?php ";
  const code = open + state.sliceDoc(start, dot);
  const candidates: PostfixTarget["candidates"] = [];
  let inner: SyntaxNode | null = null;
  for (let n: SyntaxNode | null = parser.parse(code).resolveInner(code.length, -1); n; n = n.parent) {
    // `($a`: its end is missing.
    if (n.to !== code.length || n.lastChild?.type.isError) break;
    if (!(n.name in EXPRESSIONS)) {
      if (inner && !MEMBER_NAME.test(n.name)) break;
      continue;
    }
    const statement = !inCase && !echoed && n.parent?.name === "ExpressionStatement";
    // A class name after `instanceof` is no expression.
    const operator = inner?.prevSibling;
    const instanceOf =
      /^(?:Qualified)?Name$/.test(inner?.name ?? "") &&
      !!operator &&
      /^instanceof$/i.test(code.slice(operator.from, operator.to));
    if (WHOLE.test(n.name) || instanceOf) candidates.length = 0;
    inner = n;
    const text = code.slice(n.from);
    const candidate = { from: start + n.from - open.length, text, statement, expressionType: kindOf(n, text) };
    // The same text in two nodes: `foo` is a `Name` in a `Name`.
    if (candidates.at(-1)?.text === text) candidates.pop();
    candidates.push(candidate);
  }
  return candidates;
}
