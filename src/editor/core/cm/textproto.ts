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
  /** The next token is a value: after `:`. */
  value: boolean;
  /** A field name was just read, so `[` opens its list (`items [{ … }]`), not an extension name. */
  named: boolean;
  /** Closing brackets of the open messages and value lists, innermost last. */
  closers: string;
}

const CLOSE: Record<string, string> = { "{": "}", "<": ">", "[": "]" };

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUMBER = /^-?(?:0[xX][0-9a-fA-F]+|0[0-7]*(?![0-9.eEfF])|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fF]?)/;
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
  startState: () => ({ value: false, named: false, closers: "" }),
  copyState: (s) => ({ ...s }),
  token(stream, state) {
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "comment";
    }
    const ch = stream.peek()!;
    const named = state.named;
    state.named = false;
    // Inside a list everything is a value, up to the fields of a message in it.
    const value = state.value || state.closers.endsWith("]");
    if (ch === "[" && !value && !named) {
      // A field name in brackets: an extension or an `Any` type URL.
      stream.next();
      stream.match(/^[^\]\n]*/);
      stream.eat("]");
      state.named = true;
      return "propertyName";
    }
    if (ch === ":") {
      stream.next();
      state.value = true;
      return "punctuation";
    }
    if (!value && stream.match(IDENT)) {
      state.named = true;
      return "propertyName";
    }
    state.value = false;
    if (ch === '"' || ch === "'") {
      stream.next();
      return string(stream, ch);
    }
    if (CLOSE[ch]) {
      stream.next();
      state.closers += CLOSE[ch];
      return "bracket";
    }
    if (ch === "]" || ch === "}" || ch === ">") {
      stream.next();
      // Closes what is still open inside it too; a stray bracket closes nothing.
      const open = state.closers.lastIndexOf(ch);
      if (open >= 0) state.closers = state.closers.slice(0, open);
      return "bracket";
    }
    if (ch === "," || ch === ";") {
      stream.next();
      return "punctuation";
    }
    if (value) {
      if (stream.match(NUMBER)) return "number";
      const word = stream.match(IDENT) as RegExpMatchArray | null;
      if (word) return ATOMS.test(word[0]) ? "atom" : "variableName.special";
      if (stream.match(/^-\s*(?:inf|infinity|nan)\b/i)) return "atom";
      // `- 5`: the number is still to come.
      state.value = true;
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

/** A message or list that opens at the end of a line folds to its closing bracket. */
export function textprotoFold(state: EditorState, lineStart: number, lineEnd: number) {
  // Blank out strings, then drop the comment: a `#` or a bracket in a string is text.
  const text = state.doc
    .sliceString(lineStart, lineEnd)
    .replace(/"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|#.*$/g, (m) => (m[0] === "#" ? "" : "_".repeat(m.length)));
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
