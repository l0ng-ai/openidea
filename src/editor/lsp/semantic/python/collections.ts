/**
 * PyCharm's "Convert list to tuple" and its siblings on the list, tuple or set literal at the caret:
 * the brackets change, the elements with their line breaks and comments stay as written.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

type Kind = "list" | "tuple" | "set";

const KINDS: Record<string, Kind> = { ArrayExpression: "list", TupleExpression: "tuple", SetExpression: "set" };
const BRACKETS: Record<Kind, string> = { list: "[]", tuple: "()", set: "{}" };
const TARGETS: Record<Kind, [to: Kind, label: string][]> = {
  list: [
    ["tuple", "Convert list to tuple"],
    ["set", "Convert list to set"],
  ],
  tuple: [
    ["list", "Convert tuple to list"],
    ["set", "Convert tuple to set"],
  ],
  set: [
    ["list", "Convert set to list"],
    ["tuple", "Convert set to tuple"],
  ],
};
/** The innermost list, tuple or set literal around `pos`; a dictionary or comprehension in between hides it. */
function literalAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (KINDS[node.name]) return node;
      if (/^(?:Dictionary|\w*Comprehension)Expression$/.test(node.name)) break;
    }
  }
  return null;
}

/** `literal`, or the outermost of the parentheses and literals of `kinds` it is nested in. */
function outermost(literal: SyntaxNode, kinds: Kind[]): SyntaxNode {
  let node = literal;
  for (let up = node.parent; up; up = up.parent) {
    if (up.name !== "ParenthesizedExpression" && !kinds.includes(KINDS[up.name]!)) break;
    node = up;
  }
  return node;
}

/** Whether `literal` is what an assignment, `for`, `with … as` or `del` binds or deletes. */
function isTarget(state: EditorState, literal: SyntaxNode): boolean {
  const node = outermost(literal, ["list", "tuple"]);
  const statement = node.parent?.name ?? "";
  if (statement === "DeleteStatement") return true;
  // Read from the text: the parser doesn't take `with a as (b, c):` for a `with` item.
  if (/\bas\s*$/.test(state.sliceDoc(Math.max(0, node.from - 20), node.from))) return true;
  if (statement === "AssignStatement" || statement === "UpdateStatement")
    for (let next = node.nextSibling; next; next = next.nextSibling)
      if (next.name === "AssignOp" || next.name === "UpdateOp") return true;
  for (let prev = node.prevSibling; prev; prev = prev.prevSibling) {
    if (prev.name === "for") return true;
    if (prev.name === "in") return false;
  }
  return false;
}

/** Whether another kind of literal would be wrong here: in a type, `except (A, B)` or `with (a, b)`. */
function needsItsKind(state: EditorState, literal: SyntaxNode): boolean {
  if (/^(?:Try|With)Statement$/.test(outermost(literal, ["tuple"]).parent?.name ?? "")) return true;
  const callee = literal.parent?.name === "MemberExpression" ? literal.parent.firstChild! : null;
  if (callee && /\bCallable$/.test(state.sliceDoc(callee.from, callee.to))) return true;
  for (let up = literal.parent; up; up = up.parent) if (/^TypeDef(?:inition)?$/.test(up.name)) return true;
  return false;
}

/** Whether `literal` is, or is part of, a dictionary key or a set element. */
function mustHash(literal: SyntaxNode): boolean {
  const node = outermost(literal, ["tuple"]);
  if (literal.prevSibling?.name === "*") return false;
  if (node.parent?.name === "SetExpression") return node.prevSibling?.name !== "*";
  return node.parent?.name === "DictionaryExpression" && node.nextSibling?.name === ":";
}

/** Whether `element` can be in a set, as far as its literals tell. */
function hashable(element: SyntaxNode): boolean {
  if (element.prevSibling?.name === "*") return true;
  if (/^(?:Array|Set|Dictionary)(?:Comprehension)?Expression$/.test(element.name)) return false;
  if (!/^(?:Tuple|Parenthesized)Expression$/.test(element.name)) return true;
  for (let child = element.firstChild; child; child = child.nextSibling) if (!hashable(child)) return false;
  return true;
}

interface Conversion {
  literal: SyntaxNode;
  kind: Kind;
  elements: SyntaxNode[];
  targets: [to: Kind, label: string][];
}

function conversionAt(view: EditorView): Conversion | null {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return null;
  const literal = literalAt(state, state.selection.main.head);
  if (!literal || isTarget(state, literal) || needsItsKind(state, literal)) return null;
  const kind = KINDS[literal.name]!;
  const elements: SyntaxNode[] = [];
  for (let child = literal.firstChild; child; child = child.nextSibling) {
    if (child.type.isError) return null;
    if (!/^(?:[[\](){},*]|Comment)$/.test(child.name)) elements.push(child);
  }
  // `{}` is a dictionary, and in an f-string `{{` is a brace.
  const set = elements.length > 0 && elements.every(hashable) && state.sliceDoc(literal.from - 1, literal.from) !== "{";
  const tupleOnly = mustHash(literal);
  const targets = TARGETS[kind].filter(([to]) => to === "tuple" || (!tupleOnly && (to === "list" || set)));
  return { literal, kind, elements, targets };
}

/** Swaps the brackets; a lone element gains the comma that makes a tuple, or loses it. */
function convert(view: EditorView, { literal, kind, elements }: Conversion, to: Kind): void {
  const { from, to: end } = literal;
  const changes = [
    { from, to: from + 1, insert: BRACKETS[to][0]! },
    { from: end - 1, to: end, insert: BRACKETS[to][1]! },
  ];
  if (elements.length === 1) {
    const after = elements[0]!.to;
    const comma = literal.getChild(",");
    if (to === "tuple" && !comma) changes.push({ from: after, to: after, insert: "," });
    // A comma that ends its line stays, as in any list written one element per line.
    else if (kind === "tuple" && comma && /^\s*,[ \t]*$/.test(view.state.sliceDoc(after, end - 1)))
      changes.push({ from: after, to: end - 1, insert: "" });
  }
  view.dispatch({ changes, userEvent: "input" });
}

export function pythonCollectionIntentions(view: EditorView): ContributedIntention[] {
  const listed = conversionAt(view);
  if (!listed) return [];
  return listed.targets.map(([to, label]) => ({
    id: `python.convertCollection.${to}`,
    label: tx(label),
    icon: "bulb",
    run: () => {
      // The document or caret may have moved since the list was shown: convert only the literal it named.
      const now = conversionAt(view);
      if (
        now?.kind !== listed.kind ||
        now.literal.from !== listed.literal.from ||
        !now.targets.some(([kind]) => kind === to)
      )
        return;
      convert(view, now, to);
    },
  }));
}
