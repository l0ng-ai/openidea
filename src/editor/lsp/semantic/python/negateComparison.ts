/** PyCharm's Negate comparison: `a < b` at the caret becomes `not a >= b`, and `not a >= b` becomes `a < b`. */
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { comparisonAt, isParsedPast } from "./flipComparison";

const NEGATED: Record<string, string> = {
  "==": "!=",
  "!=": "==",
  "<>": "==",
  "<": ">=",
  ">": "<=",
  "<=": ">",
  ">=": "<",
};

const WORD_END = /[\w\P{ASCII}]$/u;
const WORD_START = /^[\w\P{ASCII}]/u;

interface Negation {
  changes: ChangeSpec[];
  operator: string;
  negated: string;
}

/** The `not` whose whole operand is `operand`. */
function notBefore(operand: SyntaxNode): SyntaxNode | null {
  let node = operand;
  // The parser reads `not a < b and c` as `not (a < b and c)`.
  while (node.parent?.name === "BinaryExpression" && node.parent.firstChild!.from === node.from) {
    if (!node.parent.getChild("and") && !node.parent.getChild("or")) return null;
    node = node.parent;
  }
  const keyword = node.parent?.name === "UnaryExpression" ? node.parent.firstChild! : null;
  return keyword?.name === "not" ? keyword : null;
}

/** The changes that negate the comparison at `pos`, or null when there is none to negate. */
function negateAt(state: EditorState, pos: number): Negation | null {
  const node = comparisonAt(state, pos);
  if (!node) return null;
  const { from, to } = node.getChild("CompareOp")!;
  const operator = state.sliceDoc(from, to);
  const negated = NEGATED[operator];
  if (!negated) return null;
  const change = { from, to, insert: negated };

  let operand = node;
  while (operand.parent?.name === "ParenthesizedExpression") operand = operand.parent;
  const not = notBefore(operand);
  if (!not) {
    // `if(a)<b`
    const space = WORD_END.test(state.sliceDoc(Math.max(0, node.from - 1), node.from)) ? " " : "";
    return { changes: [{ from: node.from, insert: `${space}not ` }, change], operator, negated };
  }
  if (hasError(operand) || !isParsedPast(state, operand)) return null;

  // A line break would end the statement without the parentheses.
  const kept = state.sliceDoc(operand.from, operand.to).includes("\n") ? operand : node;
  const gap = /^[ \t]*/.exec(state.sliceDoc(not.to, operand.from))![0].length;
  // `{{` in an f-string is a brace.
  const braces = state.sliceDoc(not.from - 1, not.from) + state.sliceDoc(kept.from, kept.from + 1) === "{{";
  const changes: ChangeSpec[] = [{ from: not.from, to: not.to + gap, insert: braces ? " " : "" }, change];
  if (kept !== operand) {
    // `not (a < b)if c else d`
    const space =
      WORD_END.test(state.sliceDoc(node.to - 1, node.to)) &&
      WORD_START.test(state.sliceDoc(operand.to, operand.to + 1));
    changes.push({ from: operand.from, to: node.from }, { from: node.to, to: operand.to, insert: space ? " " : "" });
  }
  return { changes, operator, negated };
}

export function pythonNegateComparisonIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  const negation = negateAt(state, state.selection.main.head);
  if (!negation) return [];
  return [
    {
      id: "python.negateComparison",
      label: tx`Negate '${negation.operator}' to '${negation.negated}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = negateAt(view.state, view.state.selection.main.head)?.changes;
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
