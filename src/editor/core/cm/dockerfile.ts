import { StreamLanguage, type StreamParser } from "@codemirror/language";

const INSTRUCTION =
  /^(?:add|arg|cmd|copy|entrypoint|env|expose|from|healthcheck|label|maintainer|onbuild|run|shell|stopsignal|user|volume|workdir)(?=\s|$)/i;
/** What a shell or a JSON parser reads, where a backslash escapes whatever `# escape=` says. */
const SHELL_FORM = /^(?:onbuild\s+)?(?:cmd|entrypoint|healthcheck|run|shell)(?=\s|$)/i;

interface State {
  /** The line-continuation character, which `# escape=` sets at the top of the file. */
  escape: "\\" | "`";
  /** Only parser directives (`# syntax=`, `# escape=`) so far. */
  directives: boolean;
  /** The previous line ended in the escape character. */
  continued: boolean;
  /** What the rest of the instruction is; `plain` after a shell comment and outside instructions. */
  mode: "start" | "plain" | "arguments" | "comment only" | "from" | "stage" | "expose";
  /** The character that escapes a quote in this instruction. */
  quoteEscape: string;
  /** The open quote (`$'` for Bash's string with escapes), which only a continued line carries over. */
  quote: string;
}

/**
 * Dockerfile. An instruction, with any string in it, goes on to the next line only after the escape
 * character; blank and comment lines in between belong to no string.
 */
export const dockerfileParser: StreamParser<State> = {
  name: "dockerfile",
  languageData: { commentTokens: { line: "#" } },
  startState: () => ({
    escape: "\\",
    directives: true,
    continued: false,
    mode: "plain",
    quoteEscape: "\\",
    quote: "",
  }),
  blankLine(state) {
    state.directives = false;
  },
  token(stream, state) {
    if (stream.sol()) {
      if (/^\s*#/.test(stream.string)) {
        const directive = state.directives && /^\s*#\s*([a-z][a-z0-9]*)\s*=\s*(.+?)\s*$/i.exec(stream.string);
        if (!directive) state.directives = false;
        else if (directive[1]!.toLowerCase() === "escape" && /^[\\`]$/.test(directive[2]!))
          state.escape = directive[2] as State["escape"];
        stream.skipToEnd();
        return "comment";
      }
      state.directives = false;
      if (!stream.string.trim()) {
        stream.skipToEnd();
        return null;
      }
      if (!state.continued) {
        state.mode = "start";
        state.quote = "";
      }
      state.continued = (state.escape === "`" ? /(?:^|[^`])`[ \t]*$/ : /(?:^|[^\\])\\[ \t]*$/).test(stream.string);
    }
    if (!state.quote && stream.eatSpace()) return null;
    if (stream.peek() === state.escape && !stream.string.slice(stream.pos + 1).trim()) {
      stream.skipToEnd();
      return null;
    }
    if (state.mode === "start") {
      state.quoteEscape = stream.match(SHELL_FORM, false) ? "\\" : state.escape;
      const instruction = stream.match(INSTRUCTION) as RegExpMatchArray | null;
      const name = instruction?.[0].toLowerCase();
      state.mode = !name ? "plain" : name === "from" || name === "expose" ? name : "arguments";
      if (stream.match(/^\s+#/, false)) state.mode = "comment only";
      if (name) return "keyword";
    }
    if (state.mode === "plain") {
      stream.skipToEnd();
      return null;
    }
    if (state.quote) {
      while (!stream.eol()) {
        const ch = stream.peek();
        if (ch === state.escape && !stream.string.slice(stream.pos + 1).trim()) break;
        stream.next();
        if (ch === state.quote.at(-1)) {
          state.quote = "";
          break;
        }
        if (ch === state.quoteEscape && state.quote !== "'") stream.next();
      }
      return "string";
    }
    const before = stream.string.charAt(stream.pos - 1);
    if (stream.peek() === "#" && /[\s;&|()]/.test(before)) {
      const style = state.mode === "comment only" ? "invalid" : null;
      state.mode = "plain";
      stream.skipToEnd();
      return style;
    }
    if (state.mode === "expose") {
      if (stream.match(/^\d+/)) return "number";
      stream.match(/^[^\d\s]+/);
      return null;
    }
    if (state.mode === "from" || state.mode === "stage") {
      const word = (stream.match(/^\S+/) as RegExpMatchArray)[0];
      if (state.mode === "from") {
        if (!word.startsWith("--")) state.mode = "stage";
        return null;
      }
      state.mode = "arguments";
      return word.toLowerCase() === "as" ? "keyword" : null;
    }
    const ch = stream.next()!;
    if (ch === '"' || ch === "'") {
      state.quote = ch === "'" && before === "$" ? "$'" : ch;
      return "string";
    }
    if (ch === state.quoteEscape) stream.next();
    else if (!/[;&|()]/.test(ch)) stream.match(/^[^\s"'\\`;&|()]+/);
    return null;
  },
};

export const dockerfileLanguage = StreamLanguage.define(dockerfileParser);
