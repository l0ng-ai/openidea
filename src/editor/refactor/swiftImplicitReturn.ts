/**
 * Swift returns the value of a body without `return` only while that body is one expression:
 * `xs.map { $0.a + 1 }`, `var next: Int { index + 1 }`. A declaration put before the
 * expression makes it need `return`.
 */
import type { SyntaxNode } from "@/bindings";

const EXPRESSION =
  /_(expression|literal)$|^(simple_identifier|bitwise_operation|macro_invocation|(if|switch)_statement)$/;
const BRANCHING = /^(if|switch)_statement$/;
const BRANCH = /^(if_statement|switch_entry)$/;

/** `defer` (a call to the grammar), and calls whose trailing closure usually returns nothing: `queue.asyncAfter(deadline: t) { … }`. */
const CALLBACK_CALL =
  /\b(?:defer|forEach|async|asyncAfter|notify|addOperation|scheduledTimer|animate|performBatchUpdates|sink|Button|Thread|UIAction|UIAlertAction|on[A-Z]\w*)\s*(?:\(\s*\)\s*)?$/;
/** Arguments and properties that usually hold such a closure: `onChange: { … }`. */
const CALLBACK_NAME =
  /\b(?:action|animations|block|completion|completionHandler|execute|handler|perform|receiveCompletion|receiveValue|using|on[A-Z]\w*)\s*[:=]\s*$/;

/** A body SwiftUI or an attribute makes a result builder: it takes declarations and needs no `return`. */
const BUILDER =
  /^(?:(?!\b(?:func|var|subscript)\b)[\s\S])*@\w*Builder\b|\bvar\s+(?:body|previews)\s*:\s*some\b|\bfunc\s+(?:body\s*\(\s*content\b|makeBody\s*\()/;

export interface SwiftCode {
  /** The code from the start of one node to the start of another, or to its own end, without strings and comments. */
  text: (node: SyntaxNode, until?: SyntaxNode) => string;
  /** Whether a `return` in `node` leaves the body `node` is in, not a closure or function inside it. */
  returns: (node: SyntaxNode) => Promise<boolean>;
}

type Result = "value" | "nothing" | "builder" | "unknown";

/** Calls that never return; Swift takes them for any result, but not after `return`. */
const NEVER = /^\s*(?:(?:try|await)\b[?!]?\s*)*(?:fatalError|preconditionFailure)\s*\(/;

/** `code` with everything inside brackets blanked: `f(a: 1) { b }` → `f(    ) {   }`. */
function outline(code: string): string {
  let depth = 0;
  let out = "";
  for (const c of code) {
    if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    out += depth === 0 ? c : " ".repeat(c.length);
    if ("([{".includes(c)) depth++;
  }
  return out;
}

/** What follows `->` in a header (`func f(g: () -> Int) -> [T] where …`), null without one of its own. */
function resultType(header: string): string | null {
  const arrow = outline(header).indexOf("->");
  return arrow < 0 ? null : header.slice(arrow + 2);
}

const isVoid = (type: string) =>
  /^\s*(?:(?:Swift\s*\.\s*)?Void\b(?!\s*[?!.])|\(\s*\)(?!\s*(?:[?!]|->|async|throws)))/.test(type);

function resultOfClosure(chain: SyntaxNode[], block: number, code: SwiftCode): Result {
  const closure = chain[block + 1]!;
  let type = resultType(code.text(closure, chain[block]).slice(1));
  const holder = chain.slice(block + 2).find((n) => /^(call_expression|property_declaration|assignment)$/.test(n.kind));
  const before = holder ? code.text(holder, closure) : "";
  if (type === null && chain[block + 2]?.kind === "property_declaration") {
    // `let done: (Int) -> Void = { … }`, `var done: (() -> Void)? = { … }`
    const colon = outline(before).indexOf(":");
    const declared = colon < 0 ? "" : before.slice(colon + 1).replace(/=\s*$/, "");
    type = resultType(/^\s*\(([\s\S]*)\)\s*[?!]\s*$/.exec(declared)?.[1] ?? declared);
  }
  if (type !== null) return isVoid(type) ? "nothing" : "value";
  return CALLBACK_CALL.test(outline(before)) || CALLBACK_NAME.test(before) ? "nothing" : "unknown";
}

/** What the body whose `statements` are `chain[block]` gives. */
function resultOf(chain: SyntaxNode[], block: number, code: SwiftCode): Result {
  const owner = chain[block + 1];
  if (owner?.kind === "lambda_literal") return resultOfClosure(chain, block, code);
  const declaration = chain[block + (owner?.kind === "computed_getter" ? 3 : 2)];
  if (!owner || !declaration) return "nothing";
  const header = code.text(declaration, owner);
  if (owner.kind === "function_body") {
    const type = declaration.kind === "function_declaration" ? resultType(header) : null;
    if (type === null || isVoid(type)) return "nothing";
  } else if (owner.kind !== "computed_getter" && owner.kind !== "computed_property") {
    return "nothing";
  }
  if (BUILDER.test(header)) return "builder";
  // `var appShortcuts: [AppShortcut] { AppShortcut(…) }`: only a builder makes an array of that.
  const element = /(?::|->)\s*\[\s*([\w.]+)\s*\]\s*(?:\{\s*get\s*)?$/.exec(header)?.[1];
  const body = code.text(chain[block]!).trimStart();
  return element && body.startsWith(`${element}(`) ? "builder" : "value";
}

/** The code of each branch of an `if` or `switch`. */
function branchesOf(branching: SyntaxNode, text: string): string[] {
  const blocks = [...outline(text).matchAll(/\{(\s*)\}/g)].map((m) =>
    text.slice(m.index + 1, m.index + m[0].length - 1),
  );
  if (branching.kind === "if_statement") return blocks;
  const cases = blocks.at(-1) ?? "";
  const labels = [...outline(cases).matchAll(/\b(?:case\b[^:]*|default\s*):/g)];
  return labels.map((m, i) => cases.slice(m.index + m[0].length, labels[i + 1]?.index));
}

/** Whether an `if` or `switch` in a body with a result is that result. */
async function givesValue(branching: SyntaxNode, code: SwiftCode): Promise<boolean> {
  const text = code.text(branching);
  if (branching.kind === "if_statement" && !/\belse\b/.test(text)) return false;
  const leaves = (branch: string) => /\bthrow\b/.test(outline(branch)) || NEVER.test(branch);
  return !branchesOf(branching, text).every(leaves) && !(await code.returns(branching));
}

/**
 * What a declaration put before `statement` asks for: `return` before the statement, nothing
 * (null), or giving up, as a branch of an `if` or `switch` used as a value can't have both.
 */
export async function implicitReturn(
  chain: SyntaxNode[],
  statement: SyntaxNode,
  code: SwiftCode,
): Promise<"return" | "refuse" | null> {
  const block = chain.findIndex((n) => n.kind === "statements");
  if (block < 0 || !EXPRESSION.test(statement.kind) || !isOnly(chain[block]!, statement, code)) return null;
  if (NEVER.test(code.text(statement))) return null;
  // `try x = f()` is an expression to the grammar.
  if (chain.slice(0, block).some((n) => n.kind === "assignment")) return null;

  let i = block;
  let top: SyntaxNode | null = null;
  while (BRANCH.test(chain[i + 1]?.kind ?? "")) {
    i++;
    while (BRANCH.test(chain[i]?.kind ?? "") || BRANCHING.test(chain[i]?.kind ?? "")) top = chain[i++]!;
    // The file itself: a script.
    if (i >= chain.length - 1 || chain[i]!.kind === "ERROR") return null;
    // A value where it stands: `let x = if …`, `return switch …`.
    if (chain[i]!.kind !== "statements") return "refuse";
    if (!isOnly(chain[i]!, top!, code)) return null;
  }
  const result = resultOf(chain, i, code);
  const branching = top ?? (BRANCHING.test(statement.kind) ? statement : null);
  if (!branching) return result === "value" || result === "unknown" ? "return" : null;
  // A closure without a written type may as well return nothing.
  if (result !== "value" || !(await givesValue(branching, code))) return null;
  return top ? "refuse" : "return";
}

/** `statement` is all the code of `block`. */
function isOnly(block: SyntaxNode, statement: SyntaxNode, code: SwiftCode): boolean {
  if (code.text(block, statement).trim()) return false;
  const bare = (node: SyntaxNode) =>
    code
      .text(node)
      .replace(/[\s;]+$/, "")
      .trim();
  return bare(block) === bare(statement);
}
