/**
 * PyCharm's "Too complex chained comparisons": an `and` chain of comparisons that share an
 * operand, such as `a < b and b < c`, which can be written as one comparison chain (`a < b < c`).
 * Syntax only: existing chains are flattened and operators are inverted when the common operand
 * is on the left. Chains whose shared operand is a constant are reported unless the inspection's
 * `ignoreConstantInTheMiddle` option is on.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  PYTHON_CHAINED_COMPARISONS_INSPECTION,
  PYTHON_CHAINED_COMPARISONS_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";
const IGNORE_CONSTANT = "ignoreConstantInTheMiddle";
const SOURCE = "Python";

/** Operators PyChainedComparisonsInspection simplifies (`RELATIONAL_OPERATIONS` and `EQUALITY_OPERATIONS`). */
const COMPARISON_OPS = new Set(["<", ">", "<=", ">=", "==", "!="]);
/** PSI `PyLiteralExpression` nodes: a constant the `ignoreConstantInTheMiddle` option looks for. */
const LITERAL_NODES = new Set(["Number", "String", "FormatString", "Boolean", "None", "Ellipsis"]);

export interface ChainedComparisonOptions {
  ignoreConstantInTheMiddle?: boolean;
}

export interface ChainedComparisonFinding {
  from: number;
  to: number;
  replacement: string;
}

interface Operand {
  node: SyntaxNode;
  text: string;
}

interface ComparisonChain {
  operands: Operand[];
  ops: string[];
}

function binaryParts(node: SyntaxNode): { left: SyntaxNode; op: SyntaxNode; right: SyntaxNode } | null {
  if (node.name !== "BinaryExpression") return null;
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  if (children.length !== 3) return null;
  return { left: children[0]!, op: children[1]!, right: children[2]! };
}

function operandOf(state: EditorState, node: SyntaxNode): Operand {
  return { node, text: state.sliceDoc(node.from, node.to).trim() };
}

/** A comparison node (`<`, `>`, `<=`, `>=`, `==`, `!=`) flattened into its operands and operators. */
function comparisonChain(state: EditorState, node: SyntaxNode): ComparisonChain | null {
  const parts = binaryParts(node);
  if (!parts || parts.op.name !== "CompareOp") return null;
  const op = state.sliceDoc(parts.op.from, parts.op.to);
  if (!COMPARISON_OPS.has(op)) return null;
  const left = comparisonChain(state, parts.left);
  if (left) return { operands: [...left.operands, operandOf(state, parts.right)], ops: [...left.ops, op] };
  return { operands: [operandOf(state, parts.left), operandOf(state, parts.right)], ops: [op] };
}

/** Unparenthesized `and` operands flattened left to right. */
function flattenAnd(state: EditorState, node: SyntaxNode, out: SyntaxNode[]): void {
  const parts = binaryParts(node);
  if (parts && state.sliceDoc(parts.op.from, parts.op.to) === "and") {
    flattenAnd(state, parts.left, out);
    flattenAnd(state, parts.right, out);
    return;
  }
  out.push(node);
}

/**
 * Whether a `not` applies to the first `and` operand of `node`: `not a < b and b < c` is
 * `(not a < b) and b < c`, but the parser puts the whole `and` expression under the `not`.
 */
function firstOperandNegated(node: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent?.name === "BinaryExpression" && parent.from === node.from) parent = parent.parent;
  return parent?.name === "UnaryExpression" && parent.firstChild?.name === "not";
}

/** `a in b`, `a is b` and their negations. As an operand, one is the start of a longer comparison chain. */
function isMembershipOrIdentity(node: SyntaxNode): boolean {
  return node.name === "BinaryExpression" && !!(node.getChild("in") ?? node.getChild("is"));
}

function segmentText(chain: ComparisonChain, start: number, end: number): string {
  let text = chain.operands[start]!.text;
  for (let i = start; i < end; i++) text += ` ${chain.ops[i]!} ${chain.operands[i + 1]!.text}`;
  return text;
}

function chainText(chain: ComparisonChain): string {
  return segmentText(chain, 0, chain.operands.length - 1);
}

function isOpposite(a: string, b: string): boolean {
  const greater = (op: string) => op === ">" || op === ">=";
  const less = (op: string) => op === "<" || op === "<=";
  return (greater(a) && less(b)) || (greater(b) && less(a));
}

function invertOperator(op: string): string {
  if (op === "<") return ">";
  if (op === ">") return "<";
  if (op === "<=") return ">=";
  if (op === ">=") return "<=";
  return op;
}

/** `getLeftExpression(rightExpression, isRight)` of PyChainedComparisonsInspection. */
function leftExpressionText(right: ComparisonChain, isRight: boolean, myOp: string): string {
  for (let end = right.ops.length; end >= 1; end--) {
    const opposite = isOpposite(right.ops[end - 1]!, myOp);
    if ((isRight && opposite) || (!isRight && !opposite)) return segmentText(right, 0, end);
  }
  return right.operands[0]!.text;
}

/** `getSmallestRight(rightExpression, isRight)` of PyChainedComparisonsInspection. */
function smallestRightText(right: ComparisonChain, isRight: boolean, myOp: string): string {
  const opposite = isOpposite(right.ops[right.ops.length - 1]!, myOp);
  if ((isRight && !opposite) || (!isRight && opposite)) return segmentText(right, 0, right.operands.length - 1);
  return right.operands[right.operands.length - 1]!.text;
}

function invertChain(chain: ComparisonChain): ComparisonChain {
  return {
    operands: [...chain.operands].reverse(),
    ops: [...chain.ops].reverse().map(invertOperator),
  };
}

/**
 * Builds the merged comparison chain from `ChainedComparisonsQuickFix.applyFix`, or null when the
 * chains don't meet at the same operand: a shared prefix such as `a > b` in `a > b <= a and a > b`
 * is not a common operand, and joining there would change the result.
 */
function combineChains(
  left: ComparisonChain,
  right: ComparisonChain,
  commonLeft: boolean,
  commonRight: boolean,
): ComparisonChain | null {
  const newLeft = commonLeft ? invertChain(left) : left;
  const shared = right.operands[commonRight ? 0 : right.operands.length - 1]!;
  if (newLeft.operands[newLeft.operands.length - 1]!.text !== shared.text) return null;
  if (commonRight) {
    return {
      operands: [...newLeft.operands, ...right.operands.slice(1)],
      ops: [...newLeft.ops, ...right.ops],
    };
  }
  const topOp = right.ops[right.ops.length - 1]!;
  const inner = invertChain({ operands: right.operands.slice(0, -1), ops: right.ops.slice(0, -1) });
  return {
    operands: [...newLeft.operands, ...inner.operands],
    ops: [...newLeft.ops, invertOperator(topOp), ...inner.ops],
  };
}

/** `isLeftSimplified(leftExpression, rightExpression)`, trying the left prefixes innermost first. */
function leftSimplifiedMatch(left: ComparisonChain, right: ComparisonChain): ComparisonChain | null {
  const attempt = (opCount: number): ComparisonChain | null => {
    if (opCount >= 2 && COMPARISON_OPS.has(left.ops[opCount - 2]!)) {
      const inner = attempt(opCount - 1);
      if (inner) return inner;
    }
    const op = left.ops[opCount - 1]!;
    if (!COMPARISON_OPS.has(op)) return null;
    const leftText = opCount === 1 ? left.operands[0]!.text : segmentText(left, 0, opCount - 1);
    if (leftText === leftExpressionText(right, false, op)) return combineChains(left, right, true, true);
    if (leftText === smallestRightText(right, false, op)) return combineChains(left, right, true, false);
    return null;
  };
  return attempt(left.ops.length);
}

/** `isRightSimplified(leftExpression, rightExpression)`. */
function rightSimplifiedMatch(left: ComparisonChain, right: ComparisonChain): ComparisonChain | null {
  const op = left.ops[left.ops.length - 1]!;
  if (!COMPARISON_OPS.has(op)) return null;
  const last = left.operands[left.operands.length - 1]!;
  if (last.text === leftExpressionText(right, true, op)) return combineChains(left, right, false, true);
  if (last.text === smallestRightText(right, true, op)) return combineChains(left, right, false, false);
  return null;
}

/**
 * `isRightSimplified(leftExpression, rightExpression) || isLeftSimplified(leftExpression, rightExpression)`,
 * unless it moves a comparison such as `a in b` from the start of a chain, where it means something else.
 */
function matchChains(left: ComparisonChain, right: ComparisonChain): ComparisonChain | null {
  const merged = rightSimplifiedMatch(left, right) ?? leftSimplifiedMatch(left, right);
  return merged?.operands.slice(1).some((operand) => isMembershipOrIdentity(operand.node)) ? null : merged;
}

function hasConstantInMiddle(chain: ComparisonChain): boolean {
  return chain.operands.slice(1, -1).some((operand) => LITERAL_NODES.has(operand.node.name));
}

/** Whether an `and` chain carries a comment, line break or syntax error the rewrite would lose. */
function unsupportedChain(state: EditorState, node: SyntaxNode): boolean {
  const text = state.sliceDoc(node.from, node.to);
  if (text.includes("\n") || text.includes("\r")) return true;
  let bad = false;
  node.cursor().iterate((n) => {
    if (n.type.isError || n.name === "Comment") {
      bad = true;
      return false;
    }
    return !bad;
  });
  return bad;
}

function findingForAnd(state: EditorState, node: SyntaxNode, ignoreConstant: boolean): ChainedComparisonFinding | null {
  if (unsupportedChain(state, node)) return null;
  const conjuncts: SyntaxNode[] = [];
  flattenAnd(state, node, conjuncts);
  const first = firstOperandNegated(node) ? 1 : 0;
  if (conjuncts.length - first < 2) return null;
  const leftComparison = comparisonChain(state, conjuncts[conjuncts.length - 2]!);
  const rightComparison = comparisonChain(state, conjuncts[conjuncts.length - 1]!);
  if (!leftComparison || !rightComparison) return null;
  let merged = matchChains(leftComparison, rightComparison);
  if (!merged) return null;
  let start = conjuncts.length - 2;
  // Flatten a longer `and` chain when the comparison before the matched pair continues it.
  while (start > first) {
    const before = comparisonChain(state, conjuncts[start - 1]!);
    if (!before) break;
    const combined = matchChains(before, merged);
    if (!combined) break;
    merged = combined;
    start--;
  }
  if (ignoreConstant && hasConstantInMiddle(merged)) return null;
  const prefix = state.sliceDoc(node.from, conjuncts[start]!.from);
  const suffix = state.sliceDoc(conjuncts[conjuncts.length - 1]!.to, node.to);
  return { from: node.from, to: node.to, replacement: `${prefix}${chainText(merged)}${suffix}` };
}

/** `and` chains of comparisons in `state` that can be written as one comparison chain. */
export function chainedComparisonFindings(
  state: EditorState,
  options: ChainedComparisonOptions = {},
  tree?: Tree,
): ChainedComparisonFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const ignoreConstant = options.ignoreConstantInTheMiddle ?? false;
  const out: ChainedComparisonFinding[] = [];
  for (const node of nodesNamed(tree, "BinaryExpression")) {
    const parts = binaryParts(node);
    if (!parts || state.sliceDoc(parts.op.from, parts.op.to) !== "and") continue;
    const finding = findingForAnd(state, node, ignoreConstant);
    if (finding) out.push(finding);
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_CHAINED_COMPARISONS_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_CHAINED_COMPARISONS_INSPECTION);

const findingsFor = (state: EditorState, profile: ProfileOverrides, tree?: Tree) =>
  chainedComparisonFindings(
    state,
    {
      ignoreConstantInTheMiddle: inspectionOption(profile, PYTHON_CHAINED_COMPARISONS_INSPECTION, IGNORE_CONSTANT),
    },
    tree,
  );

/** Reports complex chained comparisons in Python documents and simplifies them from `Alt+Enter`. */
export function pythonChainedComparisonsExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonChainedComparisonsInspection]);
}

export const pythonChainedComparisonsInspection = pythonSyntaxInspection<ChainedComparisonFinding>({
  producer: PYTHON_CHAINED_COMPARISONS_PRODUCER,
  debugName: "pythonChainedComparisons",
  isOn,
  find: (state, tree, profile) => findingsFor(state, profile, tree),
  report: (doc: Text, findings: readonly ChainedComparisonFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: ChainedComparisonFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Simplify chained comparison`,
        source: SOURCE,
        code: PYTHON_CHAINED_COMPARISONS_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_CHAINED_COMPARISONS_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<ChainedComparisonFinding>(view, PYTHON_CHAINED_COMPARISONS_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(doc, pos)) continue;
        out.push({
          id: `python.simplifyChainedComparison:${finding.from}:${finding.to}`,
          label: tx`Simplify chained comparison`,
          quickFix: true,
          run: () => {
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = findingsFor(view.state, now).find(
              (f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement,
            );
            if (!still || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.from, to: still.to, insert: still.replacement },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_CHAINED_COMPARISONS_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
