import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";

/** The legacy state with the one field read here. */
interface Base {
  tokenize: unknown;
}

/** `'` and `"` are strings, `@'` and `@"` here-strings, a number the open parentheses of a `$( … )`. */
type Frame = "'" | '"' | "@'" | '@"' | number;

interface State {
  base: Base;
  frames: Frame[];
}

/** PowerShell reads typographic quotes as plain ones. */
const QUOTES = { "'": "'‘’‚‛", '"': '"“”„' };
const kindOf = (ch: string) => (QUOTES["'"].includes(ch) ? "'" : '"');
const start = (unit: number) => powerShell.startState!(unit) as Base;
/** Where CodeMirror stops reading a line. */
const LONG_LINE = 10_000;
/** The legacy tokenizer outside comments and `${ … }`. */
const code = start(4).tokenize;

/** A variable in a string: `$name`, `$env:name`, `${any name}`, `$?`. */
const VARIABLE = /^\$(?:\{(?:[^`{}]|`.)*\}|(?:\w+:)?[\w?]+|[$^])/;
/** After `--%` a native command gets its arguments as typed, up to a pipe. */
const VERBATIM = /^--%(?!\S)(?:"[^"]*"?|&(?!&)|[^"&|])*/;
/** A path: `.\C`, `~/c`, `C:\c`, `$root\c`. */
const PATH = /^(?:\.{0,2}|~|\p{L}:|\$[\w:.]+)[\\/](?:.*[\\/])?\.?\p{L}/u;

/** Whether a `#` after `before` belongs to a word: to a path or to a command's argument, as in `echo C#`. */
function inWord(before: string): boolean {
  const word = /[^\s"'“”„‘’‚‛(){};|&,=\]]*$/.exec(before.slice(-256))![0];
  if (PATH.test(word)) return true;
  // Not the names in `enum E { A; B# comment` and `[Parameter(Mandatory# comment`.
  return /^[\p{L}_]/u.test(word) && /[^\s;{(,|&]\s$/.test(before.slice(0, -word.length));
}

const parser: StreamParser<State> = {
  name: powerShell.name,
  languageData: powerShell.languageData,
  startState: (unit) => ({ base: start(unit), frames: [] }),
  copyState: (state) => ({ base: { ...state.base }, frames: state.frames.slice() }),
  token(stream, state) {
    const { frames } = state;
    const top = frames.length - 1;
    const frame = frames[top];
    if (typeof frame === "string") {
      const quote = QUOTES[frame.at(-1) as "'" | '"'];
      const here = frame.length === 2;
      if (here && stream.sol() && quote.includes(stream.peek()!) && stream.string[1] === "@") {
        stream.pos = 2;
        frames.pop();
        return "string";
      }
      const expands = quote === QUOTES['"'];
      if (expands && stream.match("$(")) {
        frames.push(1);
        return "punctuation";
      }
      if (expands && stream.match(VARIABLE)) return "variable";
      while (!stream.eol()) {
        const ch = stream.next()!;
        if (expands && ch === "`") stream.next();
        else if (!here && quote.includes(ch) && !(stream.peek() && quote.includes(stream.peek()!) && stream.next())) {
          frames.pop();
          break;
        }
        if (expands && (stream.match("$(", false) || stream.match(VARIABLE, false))) break;
      }
      return "string";
    }
    if (state.base.tokenize === code) {
      // An escaped quote, parenthesis or `#` is text.
      if (stream.match(/^`[^\w\s]/)) return "punctuation";
      if (stream.match("${", false) && stream.match(VARIABLE)) return "variable";
      // The end of a here-string that began before the parsed part of the document.
      if (stream.sol() && stream.match(/^["'“”„‘’‚‛]@(?=[\s).|;,]|$)/)) return "string";
      const open = stream.match(/^(@?)(["'“”„‘’‚‛])/, false) as RegExpMatchArray | null;
      if (open) {
        const kind = kindOf(open[2]!);
        const here = open[1] && !stream.string.slice(stream.pos + 2).trim();
        stream.pos += open[0].length;
        if (here) stream.skipToEnd();
        frames.push(here ? `@${kind}` : kind);
        return "string";
      }
      if (/\s/.test(stream.string.charAt(stream.pos - 1)) && stream.match(VERBATIM)) return null;
      if (stream.peek() === "#" && inWord(stream.string.slice(0, stream.pos))) {
        stream.next();
        return null;
      }
    }
    const style = powerShell.token(stream, state.base);
    if (typeof frame === "number" && style === "punctuation") {
      // `(`, `@(` or `)`.
      const last = stream.string[stream.pos - 1];
      if (last === "(") frames[top] = frame + 1;
      else if (last === ")" && frame === 1) frames.pop();
      else if (last === ")") frames[top] = frame - 1;
    }
    return style;
  },
};

/** A string goes on over line breaks to its quote; the legacy mode ends it with the line. */
export const powershellLanguage = StreamLanguage.define({
  ...parser,
  token(stream, state) {
    const style = parser.token(stream, state);
    if (stream.start <= LONG_LINE || stream.eol()) return style;
    // CodeMirror drops the rest of a very long line, perhaps with a quote that starts or ends a string.
    while (!stream.eol()) {
      if (!state.frames.length && state.base.tokenize === code) stream.match(/^[^"'“”„‘’‚‛`#@<]+/);
      if (!stream.eol()) parser.token(stream, state);
    }
    return null;
  },
});
