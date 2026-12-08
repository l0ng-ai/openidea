/**
 * Documentation from the comments above a declaration, for servers that describe a symbol
 * without them: tsserver and vtsls report a `/** … *\/` block in the hover documentation and
 * ignore `//` lines, so those are read here (issue #8541).
 */
import { readFileLines } from "./files";

/** Strips the comment markers of `lines` and joins what is left; null when nothing is. */
function commentBody(lines: readonly string[]): string | null {
  const out = lines.map((line) =>
    line
      .trim()
      // `/**`, `/*`, `*/` and the `*` column of a block comment.
      .replace(/^\/\*+|\*+\/$/g, "")
      .replace(/^\*(?!\/)\s?/, "")
      .replace(/^\/\/\s?/, "")
      .trimEnd(),
  );
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  // `/** text */` on one line keeps the space the star left behind.
  return out.length ? out.join("\n").trimStart() : null;
}

/**
 * The comment block directly above line `line` (0-based): contiguous `//` lines, or a `/* … *\/`
 * block whose last line is the one above. Nothing else separates them from the line, so a file
 * header or another declaration's comment above a blank line is not taken for this one's.
 */
export function commentsAbove(lines: readonly string[], line: number): string | null {
  let end = line - 1;
  if (end < 0) return null;
  if (lines[end]!.trim().endsWith("*/")) {
    const block: string[] = [];
    for (; end >= 0; end--) {
      block.unshift(lines[end]!);
      if (lines[end]!.includes("/*")) return commentBody(block);
    }
    // An unterminated `/* …` above: not a comment block that documents this line.
    return null;
  }
  const run: string[] = [];
  for (; end >= 0 && lines[end]!.trim().startsWith("//"); end--) run.unshift(lines[end]!);
  return run.length ? commentBody(run) : null;
}

/** {@link commentsAbove} for `line` of the file at `path` (an open editor's text when there is one). */
export async function commentsAboveLine(path: string, line: number): Promise<string | null> {
  const lines = await readFileLines(path);
  return lines ? commentsAbove(lines, line) : null;
}
