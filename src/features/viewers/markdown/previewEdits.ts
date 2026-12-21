import type { ChangeSet, Text } from "@codemirror/state";
import { ANCHOR_PREFIX, slugify, type MarkdownBlock, type MarkdownMarkup } from "./render";

export interface MarkdownEdit {
  before: Text;
  after: Text;
  changes: ChangeSet;
}

export interface RenderedMarkdown {
  source: Text;
  markup: MarkdownMarkup;
}

const prose = /^[\p{L}\p{N}\p{M}\n .,!?:;"'\u2019\u2013\u2014-]*$/u;
const heading = /^(#{1,6}) +(.+)$/u;
const headingIds = new RegExp(`<h[1-6] id="${ANCHOR_PREFIX}([^"]*)"`, "g");

export function changedPreviewBlock(preview: RenderedMarkdown, edit: MarkdownEdit) {
  if (typeof preview.markup === "string" || preview.source !== edit.before || edit.changes.empty) return null;

  let from = edit.before.length;
  let to = 0;
  edit.changes.iterChangedRanges((fromA, toA) => {
    from = Math.min(from, fromA);
    to = Math.max(to, toA);
  });

  const first = edit.before.lineAt(from).number - 1;
  const blocks = preview.markup;
  const index = blocks.findIndex((block) => block.line <= first && first < block.endLine);
  const block = blocks[index];
  if (!block || to > edit.before.line(block.endLine).to) return null;
  if (
    (block.line > 0 && edit.before.line(block.line).length !== 0) ||
    (block.endLine < edit.before.lines && edit.before.line(block.endLine + 1).length !== 0)
  ) {
    return null;
  }

  const lineDelta = edit.after.lines - edit.before.lines;
  const endLine = block.endLine + lineDelta;
  if (endLine <= block.line) return null;

  const before = blockText(edit.before, block.line, block.endLine);
  const after = blockText(edit.after, block.line, endLine);
  const prefix = block.html.startsWith("<p>")
    ? paragraphPrefix(before, after)
    : (diagramPrefix(block.html, before, after) ?? headingPrefix(blocks, index, before, after));
  if (!prefix) return null;

  const boundary = "\n".repeat(Math.min(2, edit.after.lines - endLine));
  return { blocks, index, line: block.line, endLine, lineDelta, prefix, text: after + boundary };
}

function blockText(doc: Text, line: number, endLine: number): string {
  return doc.sliceString(doc.line(line + 1).from, doc.line(endLine).to);
}

const paragraphBoundary = /[[\]<>]|\n[ \t]*\n|^ {0,3}(?:\$\$|\x60{3,}|~{3,})/m;

function paragraphPrefix(before: string, after: string): string | null {
  if (!/^\p{L}/u.test(before) || !/^\p{L}/u.test(after)) return null;
  if (paragraphBoundary.test(before) || paragraphBoundary.test(after)) return null;
  return "<p>";
}

export const MERMAID_BLOCK = '<div data-mermaid="">';
const MATH_BLOCK = '<div data-math="display">';
const FENCE = /^ {0,3}(\x60{3,}|~{3,})[ \t]*(mermaid|math)(?:[ \t].*)?$/i;
const INLINE_DISPLAY = /^ {0,3}(\$\$|\\\[).*(\$\$|\\\])[ \t]*$/;

function diagramPrefix(markup: string, before: string, after: string): string | null {
  const prefix = markup.startsWith(MERMAID_BLOCK) ? MERMAID_BLOCK : markup.startsWith(MATH_BLOCK) ? MATH_BLOCK : null;
  if (!prefix) return null;

  if (prefix === MATH_BLOCK && !before.includes("\n") && !after.includes("\n")) {
    const previous = INLINE_DISPLAY.exec(before);
    const next = INLINE_DISPLAY.exec(after);
    return previous && next && previous[1] === next[1] && previous[2] === next[2] ? prefix : null;
  }

  const previous = before.split("\n");
  const next = after.split("\n");
  const start = previous[0]!;
  const end = previous.at(-1)!;
  if (previous.length < 2 || next.length < 2 || start !== next[0] || end !== next.at(-1)) return null;

  const fence = FENCE.exec(start);
  if (fence) {
    const delimiter = fence[1]!;
    const closing = new RegExp(`^ {0,3}${delimiter[0]}{${delimiter.length},}[ \t]*$`);
    const language = fence[2]!.toLowerCase();
    return closing.test(end) && (language === "mermaid" ? prefix === MERMAID_BLOCK : prefix === MATH_BLOCK)
      ? prefix
      : null;
  }
  if (prefix === MATH_BLOCK) {
    const marker = start.trim();
    if ((marker === "$$" && end.trim() === "$$") || (marker === "\\[" && end.trim() === "\\]")) return prefix;
  }
  return null;
}

function headingPrefix(blocks: readonly MarkdownBlock[], index: number, before: string, after: string): string | null {
  const previous = heading.exec(before);
  const next = heading.exec(after);
  if (!previous || !next || previous[1] !== next[1] || !prose.test(previous[2]!) || !prose.test(next[2]!)) return null;
  const oldSlug = slugify(previous[2]!);
  const newSlug = slugify(next[2]!);
  const depth = previous[1]!.length;
  if (!oldSlug || !newSlug || !blocks[index]!.html.startsWith(`<h${depth} id="${ANCHOR_PREFIX}${oldSlug}">`))
    return null;

  // A numbered heading may free a suffix used to disambiguate another heading.
  if (/-\d+$/.test(oldSlug)) return null;
  const collides = (id: string, slug: string) =>
    id === slug || (id.startsWith(slug + "-") && /^\d+$/.test(id.slice(slug.length + 1)));
  for (let i = 0; i < blocks.length; i++) {
    if (i === index) continue;
    for (const [, id] of blocks[i]!.html.matchAll(headingIds)) {
      if (id && (collides(id, oldSlug) || collides(id, newSlug))) return null;
    }
  }
  return `<h${depth} id="${ANCHOR_PREFIX}${newSlug}">`;
}
