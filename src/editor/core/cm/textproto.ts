/**
 * Protocol Buffers text format (`.txtpb`, `.textproto`, `.pbtxt`, `.textpb`), as the text format
 * specification tokenizes it: `#` comments, field names before `:` / `{` / `<`, `[extension]` and
 * `[type.googleapis.com/Any]` names, strings, numbers and identifier values (enums, `true`).
 */
import {
  LanguageSupport,
  StreamLanguage,
  foldService,
  type StreamParser,
  type StringStream,
} from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

interface TextprotoState {
  /** The next token is a value: after `:` or inside a `[...]` list. */
  value: boolean;
  /** Open `[` brackets of value lists (`tags: ["a", "b"]`). */
  lists: number;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUMBER = /^-?(?:0[xX][0-9a-fA-F]+|0[0-7]*(?![0-9.eE])|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fF]?)/;
const ATOMS = /^(?:-?(?:inf|infinity|nan)|true|false|True|False|t|f)$/i;

function string(stream: StringStream, quote: string): string {
  let escaped = false;
  let ch: string | void;
  while ((ch = stream.next()) != null) {
    if (ch === quote && !escaped) break;
    escaped = !escaped && ch === "\\";
  }
  return "string";
}

const parser: StreamParser<TextprotoState> = {
  name: "textproto",
  startState: () => ({ value: false, lists: 0 }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    const ch = stream.peek()!;
    if (ch === '"' || ch === "'") {
      stream.next();
      if (state.lists === 0) state.value = false;
      return string(stream, ch);
    }
    if (!state.value && state.lists === 0 && ch === "[") {
      // A field name in brackets: an extension or an `Any` type URL.
      stream.next();
      stream.match(/^[^\]\n]*/);
      stream.eat("]");
      return "propertyName";
    }
    if (ch === "[") {
      stream.next();
      state.lists++;
      return "bracket";
    }
    if (ch === "]") {
      stream.next();
      state.lists = Math.max(0, state.lists - 1);
      if (state.lists === 0) state.value = false;
      return "bracket";
    }
    if (ch === "{" || ch === "<" || ch === "}" || ch === ">") {
      stream.next();
      state.value = false;
      return "bracket";
    }
    if (ch === ":") {
      stream.next();
      state.value = true;
      return "punctuation";
    }
    if (ch === "," || ch === ";") {
      stream.next();
      if (state.lists === 0) state.value = false;
      return "punctuation";
    }
    if (state.value || state.lists > 0) {
      const number = stream.match(NUMBER);
      if (number) {
        if (state.lists === 0) state.value = false;
        return "number";
      }
      const word = stream.match(IDENT) as RegExpMatchArray | null;
      if (word) {
        if (state.lists === 0) state.value = false;
        return ATOMS.test(word[0]) ? "atom" : "variableName.special";
      }
      if (stream.match(/^-\s*(?:inf|infinity|nan)\b/i)) {
        if (state.lists === 0) state.value = false;
        return "atom";
      }
    } else if (stream.match(IDENT)) {
      return "propertyName";
    }
    stream.next();
    return null;
  },
  languageData: {
    commentTokens: { line: "#" },
    closeBrackets: { brackets: ["(", "[", "{", "<", "'", '"'] },
  },
};

export const textprotoLanguage = StreamLanguage.define(parser);

const CLOSE: Record<string, string> = { "{": "}", "<": ">", "[": "]" };

/** A message or list that opens at the end of a line folds to its closing bracket. */
export function textprotoFold(state: EditorState, lineStart: number, lineEnd: number) {
  const text = state.doc.sliceString(lineStart, lineEnd).replace(/\s*#.*$/, "");
  const open = /[{<[]\s*$/.exec(text);
  if (!open) return null;
  const opener = open[0][0]!;
  const closer = CLOSE[opener]!;
  const from = lineStart + open.index + 1;
  // The matching bracket, outside strings and comments.
  let depth = 1;
  let quote: string | null = null;
  const doc = state.doc.sliceString(from);
  for (let i = 0; i < doc.length; i++) {
    const ch = doc[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote || ch === "\n") quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") {
      const end = doc.indexOf("\n", i);
      if (end < 0) break;
      i = end;
    } else if (ch === opener) depth++;
    else if (ch === closer && --depth === 0) {
      const to = from + i;
      return to > lineEnd ? { from, to } : null;
    }
  }
  return null;
}

export function textprotoSupport(): LanguageSupport {
  return new LanguageSupport(textprotoLanguage, [foldService.of(textprotoFold)]);
}
