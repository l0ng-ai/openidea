import { wordMatch } from "@/ui/match";

/** Characters that make up a file path fragment worth completing (no spaces). */
const PATH_CHAR_RE = /[\p{L}\p{N}\p{M}._/-]/u;

/** A fragment this long is prose, not a path being typed: no list. */
const MAX_QUERY_LENGTH = 200;

export interface FilePathQuery {
  /** Start of the path fragment before the caret, where the completion is inserted. */
  replaceFrom: number;
  /** The caret (end of the fragment). */
  replaceTo: number;
  /** The fragment typed so far; may be empty (complete every included file). */
  query: string;
}

export interface FilePathSuggestion {
  /** The repository-relative path inserted on accept. */
  path: string;
  /** Indices of the matched characters, for highlighting. */
  match: number[];
}

/**
 * The path fragment immediately before the caret (path characters only, so it stops at
 * whitespace and at the line start). An empty fragment is still a query: Ctrl+Space
 * with nothing typed lists every included file. `null` when the fragment is prose-length.
 */
export function filePathQuery(text: string, caret: number): FilePathQuery | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  let from = safeCaret;
  while (from > 0 && PATH_CHAR_RE.test(text[from - 1]!)) from--;
  if (safeCaret - from > MAX_QUERY_LENGTH) return null;
  return { replaceFrom: from, replaceTo: safeCaret, query: text.slice(from, safeCaret) };
}

/** Replaces the query fragment with the completed path and puts the caret after it. */
export function applyFilePath(
  text: string,
  target: FilePathQuery,
  path: string,
): { text: string; caret: number; insert: string } {
  return {
    text: `${text.slice(0, target.replaceFrom)}${path}${text.slice(target.replaceTo)}`,
    caret: target.replaceFrom + path.length,
    insert: path,
  };
}

function matchRank(path: string, query: string, indices: readonly number[]): number {
  const lowerPath = path.toLowerCase();
  const lowerBase = lowerPath.slice(lowerPath.lastIndexOf("/") + 1);
  const lowerQuery = query.toLowerCase();
  if (lowerBase.startsWith(lowerQuery)) return 0;
  if (lowerBase.includes(lowerQuery)) return 1;
  if (lowerPath.includes(lowerQuery)) return 2;
  return indices.length > 0 && indices[0] === 0 ? 2 : 3;
}

/** Filters and ranks included file paths for a fragment (file-name hits first). */
export function matchFilePaths(paths: readonly string[], query: string, automatic = false): FilePathSuggestion[] {
  if (automatic) {
    const prefix = query.toLowerCase();
    paths = paths
      .map((path) => path.slice(path.lastIndexOf("/") + 1))
      .filter((name) => name.toLowerCase().startsWith(prefix));
  }
  const unique = [...new Set(paths)];
  const sorted = unique.sort((a, b) => {
    const baseA = a.slice(a.lastIndexOf("/") + 1);
    const baseB = b.slice(b.lastIndexOf("/") + 1);
    return baseA.localeCompare(baseB) || a.localeCompare(b);
  });
  const q = query.trim();
  if (!q) return sorted.map((path) => ({ path, match: [] }));

  const ranked: Array<FilePathSuggestion & { rank: number }> = [];
  for (const path of sorted) {
    const indices = wordMatch(path, q);
    if (!indices) continue;
    ranked.push({ path, match: indices, rank: matchRank(path, q, indices) });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
  return ranked.map(({ path, match }) => ({ path, match }));
}
