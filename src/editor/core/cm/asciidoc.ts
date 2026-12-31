/** AsciiDoc headings, blocks, lists and inline formatting, split where Asciidoctor splits them. */
import { StreamLanguage, type StreamParser, type StringStream } from "@codemirror/language";

interface State {
  /** The delimiter line that ends the open listing, literal, passthrough or comment block. */
  verbatim: string | null;
  /** Delimiters of the open blocks whose content is formatted as usual, innermost last. */
  blocks: string[];
  /** The previous line belongs to a paragraph or list item. */
  paragraph: boolean;
  /** The previous line, when it is a title if this one underlines it. */
  title: string | null;
  /** The previous line is blank. */
  blank: boolean;
  /** A list is open: its items and the text attached to them can't be titles. */
  list: boolean;
  /** The previous line is an attribute entry continued by a trailing backslash. */
  entry: boolean;
  /** Where the closing marks of the open curved quotes (`"\`…\`"`) start in the line, innermost last. */
  quoteEnds: number[];
}

const VERBATIM = /^(?:-{4,}|\.{4,}|\+{4,}|\/{4,}|`{3}[^`]*)$/;
const BLOCK = /^(?:={4,}|\*{4,}|_{4,}|--|[|,:!]={3,})$/;
/** Block attributes (`[source,java]`) or an anchor (`[[id]]`): they end a paragraph. */
const BLOCK_ATTRIBUTES = /^\[(?:[\p{L}\p{N}_.#%{,"'].*|\[.*\])?\]$/u;
/** A block title (`.Title`) or a block macro. */
const ONE_LINE = /^(?:\.\.?[^\s.].*|(?:image|video|audio|toc)::.*\])$/;
/** A thematic break or a page break. */
const BREAK = /^(?:'{3,}|<{3,}|([-*_])( *)\1\2\1)$/;
/** Lines the preprocessor takes out before blocks are read. */
const DIRECTIVE = /^(?:ifn?def|ifeval|endif|include)::/;
/** An item of any list, also `term::` and `<1>`. */
const LIST_ITEM =
  /^(?:\s*(?:\*+|-|•|\.+|\d+\.|[A-Za-z]\.|[ivxIVX]+\))\s+\S|<(?:\d+|\.)>\s+\S|\s*[^\s/].*?(?::{2,4}|;;)(?:\s|$))/;
/** The start of an item whose marker could be read as formatting, with the box of a checklist item (`* [*] done`). */
const LIST_MARKER = /^\s*(?:\*+|-|\.+|\d+\.)\s+(?:\[[ x*]\]\s+)?(?=\S)/;

/** `mark` twice, anywhere; or once around text that no word touches, so `snake_case_name` stays plain. */
const INLINE = [
  {
    mark: "*",
    style: "strong",
    double: /^\*\*.+?\*\*/,
    notAfter: /[\p{L}\p{N}_;:}]/u,
    single: /^\*(?:\S|\S.*?\S)\*(?![\p{L}\p{N}_])/u,
  },
  {
    mark: "_",
    style: "emphasis",
    double: /^__.+?__/,
    notAfter: /[\p{L}\p{N}_;:}]/u,
    single: /^_(?:\S|\S.*?\S)_(?![\p{L}\p{N}_])/u,
  },
  {
    mark: "`",
    style: "monospace",
    double: /^``.+?``/,
    notAfter: /[\p{L}\p{N}_;:}"'`]/u,
    single: /^`(?:\S|\S.*?\S)`(?![\p{L}\p{N}_"'`])/u,
  },
];

/** A curved quote: `"\`text\`"` or `'\`text\`'`. */
const CURVED = /^(["'])`(?:\S|\S.*?\S)`\1(?![\p{L}\p{N}_])/u;

/** Whether `line` underlines `title` (`Title` over `-----`) rather than opening a block. */
function isUnderline(line: string, title: string): boolean {
  return (
    /^(?:=+|-+|~+|\^+|\++)$/.test(line) &&
    /^(?!\.).*[\p{L}\p{N}]/u.test(title) &&
    Math.abs([...title].length - line.length) < 2
  );
}

/** The style of a line that is one token, `undefined` for a line of text. */
function wholeLine(stream: StringStream, state: State): string | undefined {
  const line = stream.string.trimEnd();
  if (state.verbatim) {
    const comment = state.verbatim.startsWith("/");
    if (line !== state.verbatim) return comment ? "comment" : "monospace";
    state.verbatim = null;
    return comment ? "comment" : "meta";
  }
  const { paragraph, title, blank, entry } = state;
  state.paragraph = false;
  state.title = null;
  state.blank = !line;
  state.entry = false;
  if (!line) return undefined;
  if (entry || /^:!?[\w-]+!?:/.test(line)) {
    state.paragraph = paragraph;
    state.entry = !paragraph && line.endsWith(" \\");
    return "attributeName";
  }
  if (title !== null && isUnderline(line, title)) {
    state.list = false;
    return "heading";
  }
  // Without a `+` line, a block next to an item or after a blank line is outside the list.
  const endList = (ends: boolean) => {
    if (ends && !state.blocks.length) state.list = false;
  };
  if (VERBATIM.test(line)) {
    endList(blank || paragraph);
    state.verbatim = line.startsWith("`") ? "```" : line;
    return line.startsWith("/") ? "comment" : "meta";
  }
  if (BLOCK.test(line)) {
    endList(blank || paragraph);
    const open = state.blocks.lastIndexOf(line);
    if (open < 0) state.blocks.push(line);
    else state.blocks.length = open;
    return "meta";
  }
  if (/^={1,6}\s+\S/.test(line) || (!paragraph && /^#{1,6}\s+\S/.test(line))) {
    state.paragraph = paragraph;
    endList(!paragraph);
    return "heading";
  }
  const comment = /^\s*\/\/(?!\/)/.test(line);
  if (comment || DIRECTIVE.test(line)) {
    state.paragraph = paragraph;
    endList(comment && blank);
    return comment ? "comment" : undefined;
  }
  if (line === "+") return undefined;
  if (BLOCK_ATTRIBUTES.test(line)) {
    endList(blank || paragraph);
    return undefined;
  }
  if (!paragraph && (BREAK.test(line) || ONE_LINE.test(line))) {
    endList(blank);
    return BREAK.test(line) ? "meta" : undefined;
  }
  const item = LIST_ITEM.test(line);
  if (!item) endList(blank && /^\S/.test(line));
  if (!paragraph && !state.blocks.length && !state.list) state.title = line;
  if (item && !paragraph && !state.blocks.length) state.list = true;
  state.paragraph = true;
  return undefined;
}

const parser: StreamParser<State> = {
  startState: () => ({
    verbatim: null,
    blocks: [],
    paragraph: false,
    title: null,
    blank: true,
    list: false,
    entry: false,
    quoteEnds: [],
  }),
  copyState: (state) => ({ ...state, blocks: state.blocks.slice(), quoteEnds: state.quoteEnds.slice() }),
  blankLine(state) {
    state.paragraph = false;
    state.title = null;
    state.entry = false;
    state.blank = true;
  },
  token(stream, state) {
    if (stream.sol()) {
      state.quoteEnds = [];
      const style = wholeLine(stream, state);
      if (style) {
        stream.skipToEnd();
        return style;
      }
      if (stream.match(LIST_MARKER)) return null;
    }
    if (stream.eatSpace()) return null;
    if (stream.match(/^https?:\/\/[^\s[\]<>]+/)) return "link";
    if (stream.pos === state.quoteEnds.at(-1)) {
      state.quoteEnds.pop();
      stream.pos += 2;
      return null;
    }
    const before = stream.string.charAt(stream.pos - 1);
    const curved = !/[\p{L}\p{N}_;:}`]/u.test(before) && (stream.match(CURVED, false) as RegExpMatchArray | null);
    if (curved) {
      state.quoteEnds.push(stream.pos + curved[0].length - 2);
      stream.pos += 2;
      return null;
    }
    const escaped = stream.match(/^\\+(?=[*_`])/);
    const inline = INLINE.find(({ mark }) => mark === stream.peek());
    if (escaped) {
      // The whole span stays plain, or its closing mark would open another one.
      if (inline && !stream.match(inline.double)) stream.match(inline.single);
      return null;
    }
    if (inline) {
      if (stream.match(inline.double)) return inline.style;
      if (!inline.notAfter.test(before) && stream.match(inline.single)) return inline.style;
    }
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "//" } },
};

export const asciidocLanguage = StreamLanguage.define(parser);
