/**
 * IDEA's "Convert text to CDATA" and "Convert CDATA to text" (⌥↵ in the text of an XML
 * element), from the syntax tree. The element's character data stays the same.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

const OPEN = "<![CDATA[";
const CLOSE = "]]>";
const NAMED: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" };
const ESCAPED: Record<string, string> = { "<": "&lt;", ">": "&gt;", "&": "&amp;" };

type Convert = (state: EditorState) => ChangeSpec[] | null;
type Test = (state: EditorState, node: SyntaxNode) => boolean;

/** Text, a reference, or bare `&`s, which the parser marks as an error. */
const isText: Test = (state, node) =>
  /^(Text|EntityReference|CharacterReference)$/.test(node.name) ||
  (node.type.isError && /^&+$/.test(state.sliceDoc(node.from, node.to)));

const isCdata: Test = (state, node) => node.name === "Cdata" && state.sliceDoc(node.from, node.to).endsWith(CLOSE);

/** The adjacent siblings around the caret that pass `test`; null outside an element or when it is not closed. */
function runAtCaret(state: EditorState, test: Test): SyntaxNode[] | null {
  const pos = state.selection.main.head;
  const node = ([1, -1] as const)
    .map((side) => syntaxTree(state).resolveInner(pos, side))
    .find((n) => test(state, n) && n.parent?.name === "Element");
  if (!node) return null;
  const run = [node];
  for (let prev = node.prevSibling; prev && test(state, prev); prev = prev.prevSibling) run.unshift(prev);
  let next = node.nextSibling;
  for (; next && test(state, next); next = next.nextSibling) run.push(next);
  return next && !next.type.isError ? run : null;
}

/**
 * The character a reference stands for. Null for an entity the DTD declares, for a number that
 * is no XML character, and for a carriage return, which a parser reads as a line feed in CDATA.
 */
function dereference(reference: string): string | null {
  const named = NAMED[reference];
  if (named) return named;
  const number = /^&#(?:x([\da-fA-F]+)|(\d+));$/.exec(reference);
  if (!number) return null;
  const code = number[1] ? parseInt(number[1], 16) : parseInt(number[2]!, 10);
  if (code > 0x10ffff) return null;
  const char = String.fromCodePoint(code);
  return /^[\t\n\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]$/u.test(char) ? char : null;
}

const toCdata: Convert = (state) => {
  const run = runAtCaret(state, isText);
  if (!run) return null;
  const from = run[0]!.from;
  const to = run.at(-1)!.to;
  if (!state.sliceDoc(from, to).trim()) return null;

  const changes: ChangeSpec[] = [{ from, insert: OPEN }];
  let before = "";
  for (const node of run) {
    const source = state.sliceDoc(node.from, node.to);
    const isReference = node.name.endsWith("Reference");
    const text = isReference ? dereference(source) : source;
    if (text === null) return null;
    // `]]>` would end the section, so another one starts before its `>`.
    for (const { index } of (before + text).matchAll(/\]\]>/g))
      changes.push({ from: node.from + index + 2 - before.length, insert: CLOSE + OPEN });
    if (isReference) changes.push({ from: node.from, to: node.to, insert: text });
    before = (before + text).slice(-2);
  }
  return [...changes, { from: to, insert: CLOSE }];
};

const toText: Convert = (state) => {
  const run = runAtCaret(state, isCdata);
  if (!run) return null;
  const changes: ChangeSpec[] = [];
  let before = state.sliceDoc(Math.max(0, run[0]!.from - 2), run[0]!.from);
  for (const { from, to } of run) {
    const start = from + OPEN.length;
    const end = to - CLOSE.length;
    const text = state.sliceDoc(start, end);
    changes.push({ from, to: start });
    for (const { 0: char, index } of text.matchAll(/[<>&]/g))
      changes.push({ from: start + index, to: start + index + 1, insert: ESCAPED[char] });
    changes.push({ from: end, to });
    before = (before + text).slice(-2);
  }
  // `]]` may now meet a `>` in the text after the section, and text must not have `]]>`.
  const after = run.at(-1)!.to;
  const end = (before + state.sliceDoc(after, after + 2)).indexOf(CLOSE);
  if (end >= 0) {
    const at = after + end + 2 - before.length;
    changes.push({ from: at, to: at + 1, insert: ESCAPED[">"] });
  }
  return changes;
};

export function cdataIntentions(view: EditorView): ContributedIntention[] {
  const intention = (id: string, label: string, convert: Convert): ContributedIntention[] =>
    convert(view.state)
      ? [
          {
            id: `cdata.${id}`,
            label,
            icon: "bulb",
            run: () => {
              // The document may have changed while the popup waited for the language server.
              const changes = convert(view.state);
              if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
            },
          },
        ]
      : [];

  if (view.state.readOnly || !view.state.selection.main.empty) return [];
  return [
    ...intention("fromText", tx("Convert text to CDATA"), toCdata),
    ...intention("toText", tx("Convert CDATA to text"), toText),
  ];
}

export const cdata = intentionProviders.of(cdataIntentions);
