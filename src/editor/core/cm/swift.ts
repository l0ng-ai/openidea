/**
 * Swift: the legacy mode with its own reading of strings. That mode knows no `#` delimiters, so
 * `#"""` ends at the first `"""` in its text and `\(` in `#"\("#` opens interpolation, either of
 * which colours the code below as the wrong thing. The string's token still runs from quote to quote.
 */
import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";
import { swift } from "@codemirror/legacy-modes/mode/swift";

/** The fields of the legacy state used here; `tokenize` is non-empty only inside a comment. */
interface Base {
  indented: number;
  tokenize: unknown[];
}

interface SwiftString {
  quote: string;
  /** The `#`s of the delimiter. */
  hashes: string;
  /** Open parentheses of the interpolation being read, or null in the text. */
  depth: number | null;
}

interface State {
  base: Base;
  strings: SwiftString[];
}

/** Consumes the quote of a string starting here; the legacy mode has read the `#`s before it. */
function stringStart(stream: StringStream): SwiftString | null {
  const start = stream.pos;
  const open = stream.match(/^(?:"""|")/) as RegExpMatchArray | null;
  if (!open) return null;
  const string = { quote: open[0], hashes: "", depth: null };
  // No string can follow these directly: the `#` is a regex literal's (`/#"a"/`).
  const hashes = /(?:^|[^\w`)\]}"'/\\#])(#+)$/.exec(stream.string.slice(0, start))?.[1];
  if (!hashes) return string;
  // `#"""#` and `#"""a"#` are one-line strings that start with quotes.
  if (stream.string.includes(`"${hashes}`, start + 1)) {
    stream.pos = start + 1;
    return { ...string, quote: '"', hashes };
  }
  return open[0] === '"' ? string : { ...string, hashes };
}

const parser: StreamParser<State> = {
  ...swift,
  startState: (unit) => ({ base: swift.startState!(unit) as Base, strings: [] }),
  copyState: ({ base, strings }) => ({
    base: { ...base, tokenize: base.tokenize.slice() },
    strings: strings.map((s) => ({ ...s })),
  }),
  indent: (state, textAfter, context) => swift.indent!(state.base, textAfter, context),
  token(stream, state) {
    let string = state.strings[state.strings.length - 1];
    if (!string || string.depth !== null) {
      if (state.base.tokenize.length > 0) return swift.token(stream, state.base);
      // The legacy mode notes it in the tokens it reads, and a string or `)` may start the line.
      if (stream.sol()) state.base.indented = stream.indentation();
      if (string?.depth === 0 && stream.eat(")")) {
        string.depth = null;
      } else {
        const open = stringStart(stream);
        if (!open) {
          const style = swift.token(stream, state.base);
          if (string && style === "punctuation") {
            if (stream.current().startsWith("(")) string.depth!++;
            else if (stream.current().startsWith(")")) string.depth!--;
          }
          return style;
        }
        string = open;
        state.strings.push(string);
      }
    }
    while (!stream.eol()) {
      if (stream.match(string.quote + string.hashes)) {
        stream.backUp(string.hashes.length);
        state.strings.pop();
        return "string";
      }
      if (stream.match("\\" + string.hashes)) {
        if (stream.next() === "(") {
          string.depth = 0;
          return "string";
        }
      } else stream.next();
    }
    if (string.quote === '"') state.strings.pop();
    return "string";
  },
};

export const swiftLanguage = StreamLanguage.define(parser);
