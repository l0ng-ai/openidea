import type { ChangeSpec, Text } from "@codemirror/state";
import type { Token, Tokens } from "marked";
import { frontMatter, headingAnchor, markdownTokens } from "./render";

/** The comment IDEA puts on the line before and after a table of contents. */
const MARKER = "<!-- TOC -->";
/** The comment that leaves out the heading below it, or the one it is in; "in" is an older spelling of it. */
const OMIT = /^[ \t]*<!--[ \t]*omit[ \t]+(?:from|in)[ \t]+toc[ \t]*-->$/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;

const bracketsBalance = (text: string) => {
  let depth = 0;
  for (const c of text) {
    if (c === "[") depth++;
    else if (c === "]" && --depth < 0) return false;
  }
  return depth === 0;
};

/** A heading's text as Markdown that can stand inside a link: no links, images or HTML in it. */
function linkText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case "html":
        case "image":
        case "footnoteReference":
          return "";
        case "br":
          return " ";
        case "link":
          return linkText((token as Tokens.Link).tokens);
        case "text":
          return token.raw.replace(/[[\]]|\\(?=\s*$)/g, "\\$&");
        case "strong":
        case "em":
        case "del": {
          const { raw, text, tokens: inner } = token as Tokens.Strong;
          const mark = raw.slice(0, (raw.length - text.length) / 2);
          // What was dropped may leave a space at an end, where the mark would not count as one.
          return linkText(inner).replace(/\S(?:[^]*\S)?/, (content) => mark + content + mark);
        }
        case "inlineMath":
          return bracketsBalance(token.raw)
            ? token.raw
            : token.raw.replace(/[[\]]/g, (c) => (c === "[" ? "\\lbrack " : "\\rbrack "));
        default:
          return token.raw;
      }
    })
    .join("");
}

/** Where the list of a table of contents goes in `doc`: over the old one, or between two markers without one. */
interface Table {
  from: number;
  to: number;
  /** 0-based lines of its markers. */
  start: number;
  end: number;
}

/**
 * The table between the markers on lines `start` and `end`: a list to the end, possibly under a title.
 * Null when it holds something else, as after a marker that lost its pair.
 */
function tableBetween(doc: Text, start: number, end: number): Table | null {
  const lines = Array.from({ length: end - start - 1 }, (_, i) => doc.line(start + 2 + i));
  const first = lines.findIndex((l) => LIST_ITEM.test(l.text));
  const title = lines.slice(0, first < 0 ? undefined : first).some((l) => l.text.trim());
  const list = first < 0 ? [] : lines.slice(first);
  // Lines that continue an item are indented or directly follow it.
  if (list.some((l, i) => /^\S/.test(l.text) && !LIST_ITEM.test(l.text) && !list[i - 1]!.text.trim())) return null;
  if (title && !list.some((l) => l.text.includes("](#"))) return null;
  const from = title ? list[0]!.from : doc.line(start + 1).to + 1;
  return { from, to: doc.line(end + 1).from, start, end };
}

/** Whether HTML ends with that comment on a line of its own. */
export const leavesOut = (html: string) => OMIT.test(html.trimEnd().split("\n").at(-1)!);

interface Block {
  token: Token;
  /** 0-based lines. */
  first: number;
  last: number;
  /** The first line of the HTML with the comment that leaves this heading out. */
  omittedAt: number | null;
}

/** The top-level blocks of `text`. Formatters put a blank line between a comment and the heading below it. */
function* blocksOf(text: string): Generator<Block> {
  let comment: number | null = null;
  for (const { token, line: first } of markdownTokens(text)) {
    const last = first + token.raw.trimEnd().split("\n").length - 1;
    let omittedAt: number | null = null;
    if (token.type === "heading") {
      const inside = (token as Tokens.Heading).tokens.some((t) => t.type === "html" && leavesOut(t.raw));
      omittedAt = comment ?? (inside ? first : null);
    }
    yield { token, first, last, omittedAt };
    if (token.type !== "space") comment = token.type === "html" && leavesOut(token.raw) ? first : null;
  }
}

/** The 0-based first line of the heading at `caret`; null when there is none, or it is left out already. */
export function headingToOmit(doc: Text, caret: number): number | null {
  const line = doc.lineAt(caret).number - 1;
  for (const { token, first, last, omittedAt } of blocksOf(doc.toString()))
    if (line <= last) return token.type === "heading" && first <= line && omittedAt === null ? first : null;
  return null;
}

/** The entries of a list with their depth, however a formatter indents, marks, spaces or wraps them. */
function entriesOf(list: string): string {
  const entries: string[] = [];
  /** Indentation of the entries the current one is nested in. */
  const parents: number[] = [];
  for (const line of list.split("\n")) {
    const text = line.trim();
    if (!LIST_ITEM.test(line)) {
      if (text && entries.length) entries.push(`${entries.pop()!} ${text}`);
      continue;
    }
    const indent = /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;
    while (parents.length && parents.at(-1)! >= indent) parents.pop();
    entries.push(`${parents.push(indent)} ${text.replace(/^\S+\s*/, "")}`);
  }
  return entries.join("\n");
}

/** The headings and tables of `doc`, and what an edit at `caretLine` has to know. */
function survey(doc: Text, text: string, caretLine: number) {
  /** First and last line of the block at the caret; a blank line between blocks is its own. */
  let block = { first: caretLine, last: caretLine };
  const headings: { line: number; depth: number; link: string }[] = [];
  const slugs = new Map<string, number>();
  /** 0-based lines of the markers outside code blocks. */
  const markers: number[] = [];
  /** Last lines of the HTML blocks, which go on until a blank line. */
  const htmlEnds = new Set<number>();
  let omitted = false;
  for (const { token, first: line, last, omittedAt } of blocksOf(text)) {
    if (token.type !== "space" && line <= caretLine && caretLine <= last) block = { first: line, last };
    if (token.type === "html") htmlEnds.add(last);
    if (token.type === "heading") {
      const { depth, tokens } = token as Tokens.Heading;
      const anchor = headingAnchor(slugs, token);
      const label = linkText(tokens).replace(/\s+/g, " ").trim();
      if (omittedAt !== null) {
        omitted = true;
        // The table must not come between the comment and its heading.
        if (omittedAt <= caretLine && caretLine <= last) block = { first: omittedAt, last };
      } else if (anchor && label) headings.push({ line, depth, link: `[${label}](#${anchor})` });
    } else if (token.type !== "code") {
      token.raw.split("\n").forEach((l, i) => {
        if (l.trimEnd() === MARKER) markers.push(line + i);
      });
    }
  }

  const tables: Table[] = [];
  for (let i = 0; i + 1 < markers.length; i++) {
    const table = tableBetween(doc, markers[i]!, markers[i + 1]!);
    if (!table) continue;
    tables.push(table);
    i++;
  }
  /** Levels of the headings the current one is nested in. */
  const parents: number[] = [];
  const items = headings
    .filter(({ line }) => !tables.some((t) => t.start < line && line < t.end))
    .map(({ depth, link }) => {
      while (parents.length && parents.at(-1)! >= depth) parents.pop();
      return `${"  ".repeat(parents.push(depth) - 1)}* ${link}\n`;
    })
    .join("");
  // A title without a list would not be known as a table again.
  const untitled = ({ from, start }: Table) => from === doc.line(start + 2).from;
  const updated = (items ? tables : omitted ? tables.filter(untitled) : []).map((t) => ({ ...t, insert: items }));
  return { block, markers, htmlEnds, items, updated };
}

/** A table that does not list the headings as they are now, with the list it should have. */
export interface OutdatedTable extends Table {
  insert: string;
}

/** The tables of contents of `doc` whose entries differ from its headings. */
export function outdatedTables(doc: Text): OutdatedTable[] {
  return survey(doc, doc.toString(), 0).updated.filter(
    ({ from, to, insert }) => entriesOf(doc.sliceString(from, to)) !== entriesOf(insert),
  );
}

/**
 * The edit that brings the tables of contents of `doc` up to date, or inserts one at `caret` when it
 * has none. Null when it has no heading to list.
 */
export function tableOfContentsChange(doc: Text, caret: number): ChangeSpec[] | null {
  const text = doc.toString();
  const lineAt = (line: number) => doc.line(line + 1);
  const front = frontMatter(text)?.lines ?? 0;
  const at = Math.max(caret, front < doc.lines ? lineAt(front).from : doc.length);
  const { block, markers, htmlEnds, items, updated } = survey(doc, text, doc.lineAt(at).number - 1);
  if (updated.length)
    return updated
      .filter(({ from, to, insert }) => doc.sliceString(from, to) !== insert)
      .map(({ from, to, insert }) => ({ from, to, insert }));
  if (!items) return null;
  const toc = `${MARKER}\n${items}${MARKER}`;
  if (markers.length) {
    const { from, to } = lineAt(markers[0]!);
    return [{ from, to, insert: toc }];
  }
  const { from } = lineAt(block.first);
  const { to } = lineAt(block.last);
  if (!doc.sliceString(from, to).trim())
    return [{ from, to, insert: htmlEnds.has(block.first - 1) ? `\n${toc}` : toc }];
  if (at === from) return [{ from, insert: `${toc}\n` }];
  return [{ from: to, insert: (htmlEnds.has(block.last) ? "\n\n" : "\n") + toc }];
}
