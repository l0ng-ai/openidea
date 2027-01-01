/**
 * T4 text templates (`.tt`, `.ttinclude`): plain text outside the blocks, C# inside `<# … #>`
 * (statements), `<#= … #>` (expressions) and `<#+ … #>` (class features), and `<#@ … #>` directives
 * with `name="value"` attributes. Each region is tokenized by its own mode on a sub-stream bounded at
 * the next delimiter, as in ERB.
 */
import { LanguageSupport, StreamLanguage, StringStream, type StreamParser } from "@codemirror/language";
import { tags } from "@lezer/highlight";

type Block = "code" | "directive" | null;
type State<C> = { csharp: C; block: Block };

const OPEN = /<#[@=+]?/;
const CLOSE = /#>/;
const DIRECTIVE_TOKEN = /^(?:"[^"]*"?|'[^']*'?|[A-Za-z_][\w.-]*(?=\s*=)|[A-Za-z_][\w.-]*|=|\s+|.)/;

export function t4Parser<C>(csharp: StreamParser<C>): StreamParser<State<C>> {
  const copy = (state: C): C =>
    csharp.copyState
      ? csharp.copyState(state)
      : (Object.fromEntries(
          Object.entries(state as object).map(([k, v]) => [k, Array.isArray(v) ? v.slice() : v]),
        ) as C);

  /** Runs the C# mode on `stream` cut at `end`, then advances `stream` to where it stopped. */
  const within = (stream: StringStream, end: number, state: C): string | null => {
    const sub = new StringStream(stream.string.slice(0, end), 4, stream.indentUnit);
    sub.pos = stream.pos;
    sub.start = stream.start;
    const style = csharp.token(sub, state);
    stream.pos = Math.max(sub.pos, stream.pos + (sub.pos === stream.pos ? 1 : 0));
    return style;
  };

  return {
    name: "t4",
    languageData: { ...csharp.languageData, commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
    tokenTable: { ...csharp.tokenTable, t4Delimiter: tags.special(tags.brace) },
    startState: (indentUnit) => ({ csharp: csharp.startState!(indentUnit), block: null }),
    copyState: (s) => ({ ...s, csharp: copy(s.csharp) }),
    blankLine: (s, unit) => (s.block === "code" ? csharp.blankLine?.(s.csharp, unit) : undefined),
    indent: (s, text, cx) => (s.block === "code" ? csharp.indent?.(s.csharp, text, cx) : null) ?? null,
    token(stream, state) {
      const rest = stream.string.slice(stream.pos);
      if (!state.block) {
        const open = OPEN.exec(rest);
        if (open?.index === 0) {
          stream.pos += open[0].length;
          state.block = open[0] === "<#@" ? "directive" : "code";
          return "t4Delimiter";
        }
        stream.pos = open ? stream.pos + open.index : stream.string.length;
        return null;
      }
      const close = CLOSE.exec(rest);
      if (close?.index === 0) {
        stream.pos += close[0].length;
        state.block = null;
        return "t4Delimiter";
      }
      if (state.block === "code")
        return within(stream, close ? stream.pos + close.index : stream.string.length, state.csharp);
      const end = close ? stream.pos + close.index : stream.string.length;
      const token = DIRECTIVE_TOKEN.exec(stream.string.slice(stream.pos, end))![0];
      stream.pos += token.length;
      if (/^["']/.test(token)) return "string";
      if (/^[A-Za-z_]/.test(token)) {
        const isName = /^\s*=/.test(stream.string.slice(stream.pos, end));
        // The first word after `<#@` is the directive's name; the rest are attribute names.
        return isName ? "attribute" : "keyword";
      }
      return token === "=" ? "operator" : null;
    },
  };
}

export async function t4(): Promise<LanguageSupport> {
  const { csharp } = await import("@codemirror/legacy-modes/mode/clike");
  return new LanguageSupport(StreamLanguage.define(t4Parser(csharp)));
}
