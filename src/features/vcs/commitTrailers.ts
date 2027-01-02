import { wordMatch } from "@/ui/match";

export const AUTHOR_TRAILER_RE = /^(co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by):([ \t]*)/i;

export interface TrailerQuery {
  /** Offset right after the `:` where `" Name <email>"` is inserted. */
  replaceFrom: number;
  /** End of the current line (exclusive of `\n`). */
  replaceTo: number;
  /** Text typed after the trailer prefix and optional spaces, up to the caret. */
  query: string;
}

export interface TrailerAuthorSuggestion {
  author: string;
  match: number[];
}

/**
 * Returns the trailer completion context when the caret sits after a supported trailer
 * key (`Co-authored-by:`, `Signed-off-by:`, `Reviewed-by:`, `Acked-by:`, `Tested-by:`)
 * at the start of the current line; otherwise `null`.
 */
export function trailerAuthorQuery(text: string, caret: number): TrailerQuery | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const lineStart = text.lastIndexOf("\n", safeCaret - 1) + 1;
  const nextNewline = text.indexOf("\n", safeCaret);
  const lineEnd = nextNewline < 0 ? text.length : nextNewline;
  const beforeCaret = text.slice(lineStart, safeCaret);
  const match = AUTHOR_TRAILER_RE.exec(beforeCaret);
  if (!match) return null;
  const key = match[1]!;
  const prefixLen = match[0].length;
  return {
    replaceFrom: lineStart + key.length + 1,
    replaceTo: lineEnd,
    query: beforeCaret.slice(prefixLen),
  };
}

/** Inserts `" Name <email>"` right after the trailer's colon, replacing the rest of that line. */
export function applyTrailerAuthor(
  text: string,
  target: TrailerQuery,
  author: string,
): { text: string; caret: number; insert: string } {
  const insert = ` ${author}`;
  return {
    text: `${text.slice(0, target.replaceFrom)}${insert}${text.slice(target.replaceTo)}`,
    caret: target.replaceFrom + insert.length,
    insert,
  };
}

function matchRank(author: string, query: string, indices: readonly number[]): number {
  const lowerAuthor = author.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerAuthor.startsWith(lowerQuery)) return 0;
  if (lowerAuthor.includes(lowerQuery)) return 1;
  return indices.length > 0 && indices[0] === 0 ? 2 : 3;
}

/** Deduplicates, filters, and ranks repository authors (`Name <email>`) for a trailer query. */
export function matchTrailerAuthors(authors: readonly string[], query: string): TrailerAuthorSuggestion[] {
  const q = query.trim();
  const unique = new Set<string>();
  for (const raw of authors) {
    const trimmed = raw.trim();
    if (trimmed) unique.add(trimmed);
  }
  const sorted = [...unique].sort((a, b) => a.localeCompare(b));
  if (!q) return sorted.map((author) => ({ author, match: [] }));

  const ranked: Array<TrailerAuthorSuggestion & { rank: number }> = [];
  for (const author of sorted) {
    const indices = wordMatch(author, q);
    if (!indices) continue;
    ranked.push({ author, match: indices, rank: matchRank(author, q, indices) });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.author.localeCompare(b.author));
  return ranked.map(({ author, match }) => ({ author, match }));
}
