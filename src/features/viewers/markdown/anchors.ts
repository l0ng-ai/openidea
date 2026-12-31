import type { Tokens } from "marked";
import { isMarkdownPath, isMdxPath } from "../fileKinds";

/** A code fence, on its own or as the start of a list item. */
const FENCE = /^(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/;

/**
 * MDX as Markdown with the same lines: Markdown under a JSX tag, indented or not, is still Markdown,
 * while Markdown alone takes it for part of the tag's HTML block or for a code block. The first `front`
 * lines, the front matter, stay as they are.
 */
function withoutJsx(text: string, front: number): string {
  let open: { mark: string; indent: number } | null = null;
  return text
    .split("\n")
    .map((line, n) => {
      if (n < front) return line;
      const source = line.trimStart();
      const indent = line.length - source.length;
      if (open) {
        const inBlock = line.slice(Math.min(indent, open.indent));
        const end = source.trimEnd();
        if (end.startsWith(open.mark) && !end.replaceAll(open.mark[0]!, "")) open = null;
        return inBlock;
      }
      const mark = FENCE.exec(source)?.[1];
      if (mark) open = { mark, indent };
      return /^<\/?[a-z>]/i.test(source) ? "" : source;
    })
    .join("\n");
}

/** The anchor of tools that drop underscores and emoji and join words with one dash: `a-b` for `A & B`. */
const plainAnchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");

/**
 * The line of the heading a link's `#anchor` names in a Markdown file: the one with that anchor in the
 * preview, else one with that {@link plainAnchor}.
 */
export async function markdownAnchorLine(path: string, text: string, anchor: string): Promise<number | null> {
  if (!isMarkdownPath(path, "source")) return null;
  const { ANCHOR_PREFIX, frontMatter, headingAnchor, markdownTokens } = await import("./render");
  const want = (anchor.startsWith(ANCHOR_PREFIX) ? anchor.slice(ANCHOR_PREFIX.length) : anchor).toLowerCase();
  if (!want) return null;
  // A slug can itself start with the prefix: heading "User Content Guide" has the GitHub slug
  // `user-content-guide`, which is not a prefixed link to a heading called Guide. When nothing
  // matched after stripping, try the anchor as it was written.
  const raw = anchor.toLowerCase();
  const source = isMdxPath(path) ? withoutJsx(text, frontMatter(text)?.lines ?? 0) : text;
  const slugs = new Map<string, number>();
  let similar: number | null = null;
  let unstripped: number | null = null;
  for (const { token, line } of markdownTokens(source)) {
    if (token.type !== "heading") continue;
    const got = headingAnchor(slugs, token);
    if (got === want) return line;
    if (raw !== want && got === raw) unstripped ??= line;
    if (plainAnchor((token as Tokens.Heading).text) === want) similar ??= line;
  }
  return unstripped ?? similar;
}
