/** Smart Keys › JSON: the comma Enter adds after a property, and the quotes `:` puts around its name. */
import { insertNewlineKeepIndent } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, Prec, type EditorState, type Extension, type Transaction } from "@codemirror/state";
import { EditorView, type Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { newlineAndIndent } from "./newline";

export const JSON_LANGUAGES: ReadonlySet<string> = new Set(["json", "jsonc"]);

const TOKEN = /"(?:[^"\\\n]|\\.)*"?|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|\S/g;
const TRIVIA = /(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*/y;
const BARE_NAME = /(?:^|[\s{,])([\p{L}_$][\p{L}\p{N}_$-]*)$/u;

interface JsonContext {
  /** The innermost bracket still open, `{` or `[`. */
  container: string | undefined;
  /** The token before, comments aside; only the last character of a number or a word. */
  previous: string;
  inStringOrComment: boolean;
}

/** What is open at each of `positions` (ascending); the grammar has no comments, so it is read from the text. */
function contextsAt(text: string, positions: readonly number[]): JsonContext[] {
  const found: JsonContext[] = [];
  const open: string[] = [];
  let previous = "";
  const reach = (before: number, inStringOrComment: boolean) => {
    while (found.length < positions.length && positions[found.length]! < before)
      found.push({ container: open.at(-1), previous, inStringOrComment });
  };
  for (const { 0: token, index } of text.slice(0, positions.at(-1)).matchAll(TOKEN)) {
    const end = index + token.length;
    const comment = /^\/[/*]/.test(token);
    const closed = comment ? /^\/\*[^]*\*\/$/.test(token) : token[0] !== '"' || /^"(?:[^"\\]|\\.)*"$/.test(token);
    reach(index + 1, false);
    reach(closed ? end : end + 1, true);
    if (comment) continue;
    if (token === "{" || token === "[") open.push(token);
    else if (token === "}" || token === "]") open.pop();
    previous = token;
  }
  reach(Infinity, false);
  return found;
}

/** Whether the value of a property ends at `end`. */
function endsProperty(state: EditorState, end: number): boolean {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(end, -1);
  while (node && node.to === end && node.name !== "Property") node = node.parent;
  const value = node?.to === end ? node.lastChild : null;
  return !!value && !value.type.isError && value.name !== ":" && value.name !== "PropertyName";
}

interface LineBreak {
  at: number;
  /** The property lacks its comma, which goes to `at`. */
  comma: boolean;
}

/** For each caret, where Enter breaks the line after the property the caret follows. */
function breaksAfterProperties(state: EditorState, carets: readonly number[]): (LineBreak | null)[] {
  const ends = carets.map((pos) => {
    const line = state.doc.lineAt(pos);
    const end = line.from + line.text.slice(0, pos - line.from).trimEnd().length;
    return end > line.from && endsProperty(state, end) ? end : null;
  });
  if (ends.every((end) => end === null)) return ends as null[];
  const text = state.doc.toString();
  const contexts = contextsAt(
    text,
    ends.map((end, i) => end ?? carets[i]!),
  );
  return carets.map((pos, i) => {
    const end = ends[i]!;
    if (end === null || contexts[i]!.inStringOrComment) return null;
    TRIVIA.lastIndex = pos;
    const next = pos + TRIVIA.exec(text)![0].length;
    const char = text[next] ?? "";
    const sameLine = next <= state.doc.lineAt(pos).to;
    if (char === "," && sameLine) return { at: next + 1, comma: false };
    return /["\p{L}_$]/u.test(char) || (char === "}" && !sameLine) ? { at: end, comma: true } : null;
  });
}

/** Enter after a property's value: the new line starts after the comma, which is added when missing. */
export function enterAfterJsonProperty(smartIndent: boolean): Command {
  return (view) => {
    const { state } = view;
    const { ranges, mainIndex } = state.selection;
    if (state.readOnly || ranges.some((r) => !r.empty)) return false;
    const breaks = breaksAfterProperties(
      state,
      ranges.map((r) => r.head),
    );
    const places = breaks.flatMap((b) => (b ? [b.at] : []));
    if (!places.length || new Set(places).size !== places.length) return false;
    const commas = state.changes(breaks.flatMap((b) => (b?.comma ? [{ from: b.at, insert: "," }] : [])));
    const carets = ranges.map((r, i) => EditorSelection.cursor(commas.mapPos(breaks[i]?.at ?? r.head, 1)));
    // Unfiltered: a filter's own edits belong to the transaction dispatched below.
    const after = state.update({
      changes: commas,
      selection: EditorSelection.create(carets, mainIndex),
      filter: false,
    }).state;
    let newline: Transaction | undefined;
    (smartIndent ? newlineAndIndent : insertNewlineKeepIndent)({
      state: after,
      dispatch: (tr) => (newline = tr),
    });
    if (!newline) return false;
    view.dispatch({
      changes: commas.compose(newline.changes),
      selection: newline.newSelection,
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
}

/** For each caret, the property name without quotes that a `:` typed there ends. */
function bareNames(state: EditorState, carets: readonly number[]): ({ from: number; to: number } | null)[] {
  const names = carets.map((pos) => {
    const line = state.doc.lineAt(pos);
    const before = line.text.slice(0, pos - line.from).trimEnd();
    const name = BARE_NAME.exec(before)?.[1];
    if (!name) return null;
    const from = before.length - name.length;
    return { from: line.from + from, to: line.from + before.length, startsLine: !before.slice(0, from).trim() };
  });
  if (!names.some(Boolean)) return names;
  const contexts = contextsAt(
    state.sliceDoc(0, carets.at(-1)),
    names.map((name, i) => name?.from ?? carets[i]!),
  );
  return names.map((name, i) => {
    const { container, previous, inStringOrComment } = contexts[i]!;
    if (!name || container !== "{" || previous === ":" || inStringOrComment) return null;
    return name.startsLine || previous === "{" || previous === "," ? name : null;
  });
}

/** Typing `:` after a property name without quotes puts it in quotes. */
const quoteJsonName = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main, ranges, mainIndex } = state.selection;
  if (text !== ":" || state.readOnly || view.composing || from !== main.from || to !== main.to) return false;
  if (ranges.some((r) => !r.empty)) return false;
  const names = bareNames(
    state,
    ranges.map((r) => r.head),
  );
  if (!names.some(Boolean)) return false;
  const changes = state.changes(
    ranges.flatMap(({ head }, i) => {
      const name = names[i];
      const quotes = name ? [name.from, name.to].map((at) => ({ from: at, insert: '"' })) : [];
      return [...quotes, { from: head, insert: ":" }];
    }),
  );
  view.dispatch({
    changes,
    selection: EditorSelection.create(
      ranges.map((r) => EditorSelection.cursor(changes.mapPos(r.head, 1))),
      mainIndex,
    ),
    scrollIntoView: true,
    userEvent: "input.type",
  });
  return true;
});

/** After the input handlers that only watch typing: a macro being recorded must see the `:`. */
export const jsonNameQuotes: Extension = Prec.low(quoteJsonName);
