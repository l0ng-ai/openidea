/**
 * Output filters of external tools, as in IDEA: regular expressions in which `$FILE_PATH$`,
 * `$LINE$` and `$COLUMN$` stand for a location. What a filter matches links to the file.
 */
import type { FileTarget, OutputLink } from "./outputLinks";

export type OutputFilter = RegExp;

/** Matching a path that may hold spaces takes at least quadratic time in the length of the line. */
const MAX_LINE = 500;
/** A filter that took this long on several lines is not used again: it would freeze the console. */
const SLOW_MS = 200;
const SLOW_LINES = 3;
const slowLines = new WeakMap<OutputFilter, number>();

const NAME = "[^\\s:*?\"'`<>|]+";
// A quote belongs to the path only inside a name: `/home/o'brien/a.c`, but not `'src/a.c'`.
const WORD = `${NAME}(?:['\`]${NAME})*`;
const MACROS: Record<string, string> = {
  // As few words as the rest of the filter allows: a path may hold spaces, but text mostly follows it.
  FILE_PATH: `(?<filterPath>(?:[A-Za-z]:(?=\\\\|/(?!/)))?${WORD}(?: +${WORD})*?)`,
  LINE: "(?<filterLine>\\d+)",
  COLUMN: "(?<filterColumn>\\d+)",
};

/** Null for an invalid regular expression and for one without `$FILE_PATH$`, which has nothing to open. */
export function compileOutputFilter(pattern: string): OutputFilter | null {
  if (!pattern.includes("$FILE_PATH$")) return null;
  const source = pattern
    // A leading `.*` adds nothing to a search, and a greedy one leaves only the path's last letter.
    .replace(/^\^?\.[*+]\??(?=\$FILE_PATH\$)/, "")
    .replace(/(^|[^\\])\.([*+])(?=(?:\)|\((?:\?:)?|\\b)*\$FILE_PATH\$)/g, "$1.$2?")
    .replace(/\$(FILE_PATH|LINE|COLUMN)\$/g, (_, name: string) => MACROS[name]!);
  try {
    return new RegExp(source, "g");
  } catch {
    return null;
  }
}

export function compileOutputFilters(patterns: readonly string[]): OutputFilter[] {
  return patterns.map(compileOutputFilter).filter((f) => f !== null);
}

const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

/** Drops the sentence's punctuation after a path and closing brackets that belong around it: `(src/a.c).` */
function withoutPunctuation(matched: string): string {
  let text = matched.replace(/[.,;]+$/, "");
  const word = () => text.slice(text.lastIndexOf(" ") + 1);
  while (/[)\]}]$/.test(text) && (/^[([{]/.test(word()) || count(text, /[)\]}]/g) > count(text, /[([{]/g)))
    text = text.slice(0, -1);
  return text || matched;
}

const ROOTED_RE = /(?:^|[\s([{=])((?:[A-Za-z]:[\\/]|~?\/|\.{1,2}[\\/]).*)$/;

/**
 * The path in the text `$FILE_PATH$` matched, and where it starts. Paths may hold spaces, so the match
 * also takes the words before the path (`Error in src/a.c`): start at the first clear path prefix, with
 * the last word as the second choice.
 */
function pathIn(matched: string): { start: number; target: Pick<FileTarget, "path" | "fallbackPath"> } {
  const text = withoutPunctuation(matched);
  const word = text.slice(text.lastIndexOf(" ") + 1);
  const last = word.replace(/^[([{]+(?=[^)\]}]*$)/, "");
  const path = ROOTED_RE.exec(text)?.[1] ?? (text === word ? last : text);
  if (!last || last === path) return { start: text.length - path.length, target: { path } };
  return { start: text.length - (path === text ? last : path).length, target: { path, fallbackPath: last } };
}

/** Adds what `filters` match in `text` to its `links`, replacing the links they overlap. Earlier filters win. */
export function applyOutputFilters(text: string, links: OutputLink[], filters: readonly OutputFilter[]): OutputLink[] {
  if (filters.length === 0 || text.length > MAX_LINE) return links;
  const added: OutputLink[] = [];
  const overlaps = (list: readonly OutputLink[], start: number, end: number) =>
    list.some((l) => start < l.end && l.start < end);
  // The console's URLs stay links: `$FILE_PATH$` must not start inside one. `<` is never part of a path.
  let searched = text;
  for (const { kind, start, end } of links)
    if (kind === "url" || text.startsWith("file:", start))
      searched = searched.slice(0, start) + "<".repeat(end - start) + searched.slice(end);
  for (const filter of filters) {
    const slow = slowLines.get(filter) ?? 0;
    if (slow >= SLOW_LINES) continue;
    const started = performance.now();
    for (const match of searched.matchAll(filter)) {
      const { filterPath, filterLine, filterColumn } = match.groups!;
      // An optional part of the filter may hold the path.
      if (!filterPath) continue;
      const { start: skipped, target } = pathIn(filterPath);
      // The words before the path are not part of the link, unless the filter itself names them.
      const start = match.index + (match[0].startsWith(filterPath) ? skipped : 0);
      const end = match.index + match[0].length;
      if (overlaps(added, start, end)) continue;
      added.push({
        kind: "file",
        start,
        end,
        target: {
          ...target,
          ...(filterLine ? { line: Number(filterLine) } : {}),
          ...(filterColumn ? { col: Number(filterColumn) } : {}),
          resolve: "path",
        },
      });
    }
    if (performance.now() - started > SLOW_MS) slowLines.set(filter, slow + 1);
  }
  if (added.length === 0) return links;
  return [...links.filter((l) => !overlaps(added, l.start, l.end)), ...added].sort((a, b) => a.start - b.start);
}
