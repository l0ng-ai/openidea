import { StringStream, type StreamParser } from "@codemirror/language";
import { tags } from "@lezer/highlight";

export type InterpolationDialect = "Kotlin" | "Scala" | "Dart" | "Groovy" | "C#";
type Literal = {
  quote: string;
  interpolate: boolean;
  escape: boolean;
  verbatim: boolean;
  multiline: boolean;
  /** How many `{` (C#) or `$` (Kotlin) open an expression: as many as `$` stand before the quote. */
  marks: number;
};
type Frame<S> = {
  code: S;
  literal?: Literal;
  depth: number;
  name?: boolean;
  close?: string;
  doc?: boolean;
  commentDepth?: number;
};
type State<S> = { frames: Frame<S>[]; indentUnit: number };

/** Preserve the stock code tokenizer while suspending strings around embedded code. */
export function interpolationParser<S>(base: StreamParser<S>, dialect: InterpolationDialect): StreamParser<State<S>> {
  const start = (unit: number) => base.startState!(unit);
  const copy = (state: S): S =>
    base.copyState
      ? base.copyState(state)
      : (Object.fromEntries(
          Object.entries(state as object).map(([key, value]) => [key, Array.isArray(value) ? value.slice() : value]),
        ) as S);
  return {
    name: base.name,
    languageData: base.languageData,
    tokenTable: { ...base.tokenTable, templateDelimiter: tags.special(tags.brace), stringRaw: tags.string },
    startState: (indentUnit) => ({ frames: [{ code: start(indentUnit), depth: 0 }], indentUnit }),
    copyState: (state) => ({
      ...state,
      frames: state.frames.map((frame) => ({
        ...frame,
        code: copy(frame.code),
        literal: frame.literal && { ...frame.literal },
      })),
    }),
    indent: (state, text, cx) =>
      state.frames.at(-1)!.literal ? null : (base.indent?.(state.frames.at(-1)!.code, text, cx) ?? null),
    token(stream, state) {
      const frame = state.frames.at(-1)!;
      if (frame.name) {
        if (dialect === "Groovy" && stream.eat(".")) return "punctuation";
        stream.match(/^[\p{L}_][\p{L}\p{N}_]*/u);
        if (dialect !== "Groovy" || !stream.match(/^\.[\p{L}_]/u, false)) state.frames.pop();
        return "variableName";
      }
      const literal = frame.literal;
      if (literal) {
        const marker = () =>
          literal.interpolate &&
          (dialect === "C#"
            ? literal.quote.length >= 3
              ? stream.match("{".repeat(literal.marks), false)
              : stream.match(/^\{(?!\{)/, false)
            : stream.string.startsWith("$".repeat(literal.marks), stream.pos) &&
              /^[\p{L}_{]/u.test(stream.string.slice(stream.pos + literal.marks)));
        if (marker()) {
          stream.pos += literal.marks;
          const expression = dialect === "C#" || !!stream.eat("{");
          state.frames.push({
            code: start(state.indentUnit),
            depth: 0,
            name: !expression,
            close: dialect === "C#" ? "}".repeat(literal.marks) : "}",
          });
          return "templateDelimiter";
        }
        while (!stream.eol()) {
          if (literal.verbatim && stream.match('""')) continue;
          if (stream.match(literal.quote)) {
            // The last three quotes close a raw string, any before them are its text: `"""say "hi""""`.
            if (literal.quote.length === 3 && dialect !== "C#" && dialect !== "Dart")
              stream.eatWhile(literal.quote[0]!);
            frame.literal = undefined;
            break;
          }
          if (dialect === "C#" && literal.quote.length === 1 && (stream.match("{{") || stream.match("}}"))) continue;
          if (dialect === "Scala" && literal.interpolate && stream.match("$$")) continue;
          if (marker()) break;
          if (stream.next() === "\\" && literal.escape) stream.next();
        }
        if (stream.eol() && !literal.multiline) frame.literal = undefined;
        return literal.quote.length > 1 ? "stringRaw" : "string";
      }
      // Probe with a copy so quotes/braces inside comments or characters stay opaque.
      const from = stream.pos;
      const probe = copy(frame.code);
      const style = base.token(stream, probe);
      const end = stream.pos;
      stream.pos = from;
      const text = stream.string.slice(from);
      let opening: string | undefined;
      let quote = '"';
      let interpolate = true;
      let verbatim = false;
      let marks = 1;
      if (dialect === "C#") {
        // Raw `"""` strings too, interpolated or not: the clike mode does not know them.
        const raw = text.match(/^(\$*)("{3,})/);
        opening = raw?.[0] ?? text.match(/^(?:\$@|@\$|\$)"/)?.[0];
        interpolate = !!opening?.includes("$");
        if (raw) {
          quote = raw[2]!;
          marks = raw[1]!.length;
        }
        verbatim = !!opening?.includes("@");
      } else if (
        style === "string" &&
        (text[0] === '"' || (dialect === "Dart" && text[0] === "'") || (dialect === "Groovy" && text.startsWith("'''")))
      ) {
        quote = text.startsWith(text[0]!.repeat(3)) ? text[0]!.repeat(3) : text[0]!;
        opening = quote;
        const prefix = stream.string.slice(0, from).match(/[\p{L}_][\p{L}\p{N}_]*$/u)?.[0];
        interpolate =
          dialect === "Scala"
            ? !!prefix
            : !(dialect === "Dart" && prefix === "r") && !(dialect === "Groovy" && quote === "'''");
        if (dialect === "Kotlin") marks = Math.max(1, /\$*$/.exec(stream.string.slice(0, from))![0].length);
      }
      if (opening && style !== "comment" && style !== "string.special") {
        stream.pos = from + opening.length;
        // Let the base tokenizer see an empty string at the literal's own column: a stream
        // at column 0 would read as a new line and reset the base's line indentation.
        const empty = new StringStream(stream.string.slice(0, from) + '""', 4, state.indentUnit);
        empty.pos = empty.start = from;
        base.token(empty, frame.code);
        frame.literal = {
          quote,
          marks,
          interpolate,
          verbatim,
          escape:
            !verbatim &&
            !(["Kotlin", "Scala", "C#"].includes(dialect) && quote.length >= 3) &&
            !(dialect === "Scala" && stream.string.slice(0, from).endsWith("raw")),
          multiline: quote.length >= 3 || verbatim,
        };
        return quote.length > 1 ? "stringRaw" : "string";
      }
      if (state.frames.length > 1 && style !== "comment" && !style?.startsWith("string") && end === from + 1) {
        if (frame.depth === 0 && stream.match(frame.close ?? "}")) {
          state.frames.pop();
          return "templateDelimiter";
        }
        if (text[0] === "{") frame.depth++;
        if (text[0] === "}") frame.depth--;
      }
      stream.pos = from;
      const result = base.token(stream, frame.code);
      if (dialect === "Kotlin" && result === "comment" && (frame.commentDepth || text.startsWith("/*"))) {
        // Keep the doc flag in the incremental parser state, including through nested comments.
        const doc = frame.commentDepth ? frame.doc : text.startsWith("/**") && !text.startsWith("/**/");
        let depth = frame.commentDepth ?? 0;
        for (const delimiter of stream.string.slice(from, stream.pos).matchAll(/\/\*|\*\//g))
          depth += delimiter[0] === "/*" ? 1 : -1;
        frame.commentDepth = depth;
        frame.doc = depth > 0 && doc;
        return doc ? "docComment" : result;
      }
      if (dialect === "Kotlin" && result === "keyword" && !kotlinKeywordAt(stream.string, from, stream.pos))
        return "variable";
      // The clike modes call these atoms, like enum-ish constants; JetBrains colours them as keywords.
      if (result === "atom") {
        const word = stream.string.slice(from, stream.pos);
        if (word === "true" || word === "false") return "bool";
        if (word === "null") return "null";
      }
      return result;
    },
  };
}

/** Kotlin's hard keywords: never names, wherever they appear (except after a dot). */
const KOTLIN_HARD_KEYWORDS = new Set(
  "as as? break class continue do else false for fun if in !in interface is !is null object package return super this throw true try typealias typeof val var when while".split(
    " ",
  ),
);
/** Soft keywords that open a block or a parameter list rather than precede a name. */
const KOTLIN_BLOCK_SOFT_KEYWORDS = new Set(["catch", "finally", "init", "constructor", "get", "set"]);

/**
 * Whether the word the base mode calls a keyword is one here. A word after `.` is a member or
 * package name (`import a.data.b`, `result.data`). Soft keywords (`data`, `open`, `get`…) are
 * keywords only where they act as one, before a declaration or another modifier (`data class`,
 * `get() = …`); elsewhere they are ordinary names (`val data = …`), as IDEA colours them.
 */
function kotlinKeywordAt(line: string, from: number, to: number): boolean {
  if (/\??\.\s*$/.test(line.slice(0, from))) return false;
  const word = line.slice(from, to);
  if (KOTLIN_HARD_KEYWORDS.has(word)) return true;
  const next = line.slice(to).match(/^\s*(.)/u)?.[1];
  if (next === undefined) return false;
  if (/[\p{L}_`@]/u.test(next)) return true;
  return KOTLIN_BLOCK_SOFT_KEYWORDS.has(word) && (next === "(" || next === "{");
}
