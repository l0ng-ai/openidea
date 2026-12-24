import { type StreamParser, type StringStream } from "@codemirror/language";

type Dialect = "OCaml" | "F#";

interface State {
  /** Depth of nested comments. */
  comments: number;
  /** What closes the open string: `"` with backslash escapes, `""` for F#'s verbatim strings, else the text itself. */
  string: string | null;
}

const CHAR = {
  OCaml: /^'(?:[^\\'\r\n]|\\(?:[\\'"ntbr ]|\d{3}|o[0-3][0-7]{2}|x[\da-fA-F]{2}))'/,
  "F#": /^'(?:[^\\\r\n]|\\(?:[\\'"abfnrtv]|\d{3}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}))'/,
};
/** `{|`, `{id|`, `{%ext|` and `{%ext id|`; the id closes the string. */
const QUOTED_STRING = /^\{(?:%%?[A-Za-z_][\w']*(?:\.[A-Za-z_][\w']*)*(?:\s+(?=[a-z_|]))?)?([a-z_]*)\|/;
/** The operators that do not take a following `@` along (`x::@"a"`), as others do (`x @@"a"`). */
const SEPARATE_OPERATOR = /^[?.:]*:(?:[=>]|\?>?)?$/;

/** Whether the `@` or `$` at the stream's position is the end of an operator. */
function endsOperator(stream: StringStream): boolean {
  const sign = stream.peek();
  if (sign !== "@" && sign !== "$") return false;
  const text = stream.string;
  let from = stream.pos;
  while (from > 0 && /[!$%&*+\-./<=>?@^|~:]/.test(text[from - 1]!)) from--;
  const before = text[from - 1] ?? "";
  // The `!` of `return!` belongs to the word.
  if (text[from] === "!" && /[\w\xa1-\uffff']/.test(before)) from++;
  const operator = text.slice(from, stream.pos);
  // `[|` and `{|` are brackets.
  if (!operator || (operator === "|" && /[[{]/.test(before))) return false;
  if (operator === "=" && stream.match(/^(?:\$|@\$")/, false)) return false;
  return !SEPARATE_OPERATOR.test(operator);
}

/** Reads the opening of a string and returns what closes it. */
function openString(stream: StringStream, dialect: Dialect, comment: boolean): string | null {
  if (dialect === "OCaml") {
    const quoted = stream.match(QUOTED_STRING) as RegExpMatchArray | null;
    if (quoted) return `|${quoted[1]}}`;
  } else if (comment) {
    if (stream.match('@"')) return '""';
    if (stream.match('"""')) return '"""';
  } else if (!endsOperator(stream)) {
    if (stream.match(/^(?:@\$?|\$@)"/)) return '""';
    if (stream.match(/^\$*"""/)) return '"""';
    if (stream.match('$"')) return '"';
  }
  return stream.eat('"') ? '"' : null;
}

/** Reads to the end of the string or of the line. */
function readString(stream: StringStream, state: State) {
  const close = state.string!;
  let closed: unknown;
  if (close === '"') closed = stream.match(/^[^"\\]*(?:\\.[^"\\]*)*"/);
  else if (close === '""') closed = stream.match(/^[^"]*(?:""[^"]*)*"(?!")/);
  else if (stream.skipTo(close)) closed = stream.match(close);
  if (closed) state.string = null;
  else stream.skipToEnd();
}

/**
 * The stock ML mode takes the quote in `'"'` for the start of a string, ends a comment inside
 * its strings, and knows neither `{id|…|id}` nor F#'s verbatim and triple-quoted strings, so
 * the code below changes places with the strings. Literals and comments are read here.
 */
export function mlLiterals<S>(base: StreamParser<S>, dialect: Dialect): StreamParser<State> {
  const char = CHAR[dialect];
  // The stock mode changes its state only in strings and comments, which never reach it.
  const code = base.startState!(0);
  return {
    name: base.name,
    languageData: base.languageData,
    startState: () => ({ comments: 0, string: null }),
    token(stream, state) {
      if (state.comments) {
        while (state.comments && !stream.eol()) {
          if (state.string !== null) readString(stream, state);
          else if (stream.match("*)")) state.comments--;
          else if (dialect === "F#" && stream.match("(*)")) continue;
          else if (stream.match("(*")) state.comments++;
          else if (stream.match(char)) continue;
          else {
            state.string = openString(stream, dialect, true);
            if (state.string !== null) continue;
            // OCaml reads whole names here too: the prime in `don't` opens no character.
            if (dialect === "F#" || !stream.match(/^[A-Za-z_\xa1-\uffff][\w\xa1-\uffff']*/)) stream.next();
          }
        }
        return "comment";
      }
      if (state.string === null) {
        if (stream.eatSpace()) return null;
        if (stream.match(char)) return "string";
        if (stream.match(dialect === "F#" ? /^\(\*(?!\))/ : "(*")) {
          state.comments = 1;
          return "comment";
        }
        if (dialect === "F#") {
          if (stream.match(/^``.+?``/)) return "variable";
          // `{| Name = "x" |}` is an anonymous record.
          if (stream.match(/^\{(?=\|)/)) return null;
        }
        state.string = openString(stream, dialect, false);
      }
      if (state.string !== null) {
        readString(stream, state);
        return "string";
      }
      const style = base.token(stream, code);
      // `let'` is a name, not a keyword; a label or a variant (`~f'`) keeps its own style.
      const name = /^([~?`]?)[A-Za-z_\xa1-\uffff]/.exec(stream.current());
      return name && stream.match(/^'[\w\xa1-\uffff']*/) && !name[1] ? "variable" : style;
    },
  };
}
