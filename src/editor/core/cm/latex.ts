import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";

/** Not at the end of a group: a macro that only starts the environment, `\def\x{\begin{comment}}`. */
const BEGIN =
  /^(\\begin)(\s*\{)((?:[BL]?Verbatim|verbatim|lstlisting|minted|comment|filecontents)\*?)\}(?!\s*(?:\[[^\]]*\]\s*)?(?:\{[^{}]*\}\s*)?\})/;
/** A command that defines or prints the one after it instead of running it: `\let\verb=\x`. */
const QUOTES_NEXT =
  /\\(?:let|[egx]?def|string|noexpand|meaning|(?:(?:re)?new|(?:Re)?New|[pP]rovide|Declare)[a-zA-Z]*(?:[cC]ommand|cmd))\*?\s*$/;
const INLINE_CODE = /^(\\(?:verb\*?|(?:Verb\*?|lstinline|mintinline)(?![a-zA-Z@])(?:\s*\[[^\]]*\])?))/;
const LINK = /^\\(?:url|nolinkurl|path|href(?:\s*\[[^\]]*\])?)(?=\{)/;

/** The end of the `{…}` at `start`, or -1 when it does not close on this line. */
function groupEnd(line: string, start: number): number {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "{") depth++;
    else if (line[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

interface State {
  inner: unknown;
  /** The environment LaTeX does not interpret the body of; "" outside one. */
  environment: string;
  /**
   * What comes between `\begin{…}` and the body: the brackets open in it, whether a `{…}` is due,
   * and whether a `%` joins the next line to it.
   */
  options: { inner: unknown; open: string; group: boolean; joined: boolean } | null;
  /** The ends and styles of the next tokens on this line. */
  ahead: readonly (readonly [end: number, style: string | null])[];
}

/** The tokens of a command at `start` whose argument LaTeX does not interpret. */
function inlineTokens(line: string, start: number): State["ahead"] | null {
  const rest = line.slice(start);
  const link = LINK.exec(rest);
  if (link) {
    const open = start + link[0].length;
    const end = groupEnd(line, open);
    if (end < 0) return null;
    return [
      [open, "tag"],
      [open + 1, "bracket"],
      [end - 1, "link"],
      [end, "bracket"],
    ];
  }
  const code = INLINE_CODE.exec(rest);
  if (!code) return null;
  let at = start + code[0].length;
  const tokens: [number, string | null][] = [[at, "tag"]];
  if (rest.startsWith("\\mintinline")) {
    if (line[at] !== "{") return null;
    at = groupEnd(line, at);
    if (at < 0) return null;
    tokens.push([at, null]);
  }
  const delimiter = line.charAt(at);
  if (!delimiter || /[a-zA-Z@*\s\\}[]/.test(delimiter) || (delimiter === "{" && rest.startsWith("\\verb"))) return null;
  const end = delimiter === "{" ? groupEnd(line, at) : line.indexOf(delimiter, at + 1) + 1;
  // Either may go on below: a group on the next line, a macro after a comment.
  if (end <= 0 && /[{%]/.test(delimiter)) return null;
  tokens.push([end > 0 ? end : line.length, "monospace"]);
  return tokens;
}

/**
 * LaTeX: CodeMirror's mode, except where LaTeX takes the text as it is, so that a `$` or `%` there
 * starts neither math nor a comment.
 */
const latexParser: StreamParser<State> = {
  name: "latex",
  languageData: stex.languageData,
  startState: (unit) => ({ inner: stex.startState!(unit), environment: "", options: null, ahead: [] }),
  copyState: (state) => ({
    ...state,
    inner: stex.copyState!(state.inner),
    options: state.options && { ...state.options, inner: stex.copyState!(state.options.inner) },
  }),
  blankLine(state, unit) {
    state.ahead = [];
    if (state.environment) state.options = null;
    else stex.blankLine!(state.inner, unit);
  },
  token(stream, state) {
    // CodeMirror stops in the middle of a very long line.
    if (stream.sol()) state.ahead = [];
    const [next, ...ahead] = state.ahead;
    if (next) {
      stream.pos = next[0];
      state.ahead = ahead;
      return next[1];
    }
    if (state.environment) {
      const end = `\\end{${state.environment}}`;
      const { options } = state;
      if (stream.match(end, false)) {
        state.environment = "";
        state.options = null;
        return stex.token(stream, state.inner);
      }
      if (
        options &&
        (options.open ||
          ((options.group || options.joined || !stream.sol()) &&
            stream.match(options.group ? /^\s*[[{%]/ : /^\s*[[%]/, false)))
      ) {
        const style = stex.token(stream, options.inner);
        const token = stream.current();
        options.joined = token.startsWith("%");
        if (token === "{" || (token === "[" && !options.open)) {
          if (token === "{" && !options.open) options.group = false;
          options.open += token;
        } else if ((token === "}" && options.open.endsWith("{")) || (token === "]" && options.open === "["))
          options.open = options.open.slice(0, -1);
        return style;
      }
      state.options = null;
      if (!stream.skipTo(end)) stream.skipToEnd();
      return state.environment.startsWith("comment") ? "comment" : "monospace";
    }
    if (stream.peek() === "\\" && !QUOTES_NEXT.test(stream.string.slice(0, stream.pos))) {
      const begin = BEGIN.exec(stream.string.slice(stream.pos));
      if (begin) {
        const [, command, open, name] = begin as unknown as [string, string, string, string];
        const from = stream.pos + command.length + open.length;
        state.ahead = [
          [from, "bracket"],
          [from + name.length, "atom"],
          [from + name.length + 1, "bracket"],
        ];
        state.environment = name;
        if (!/^(?:verbatim|comment)/.test(name))
          state.options = {
            inner: stex.startState!(stream.indentUnit),
            open: "",
            group: /^(?:minted|filecontents)/.test(name),
            joined: false,
          };
        stream.pos += command.length;
        return "tag";
      }
      const tokens = inlineTokens(stream.string, stream.pos);
      if (tokens) {
        state.ahead = tokens.slice(1);
        stream.pos = tokens[0]![0];
        return tokens[0]![1];
      }
    }
    return stex.token(stream, state.inner);
  },
};

export const latexLanguage = StreamLanguage.define(latexParser);
