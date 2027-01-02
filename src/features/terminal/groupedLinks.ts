/**
 * Locations in results grouped under their file, where a row has only the line and column:
 *
 *     /w/src/app.ts                      src/app.ts
 *       12:5  error  Unexpected any      12:const app = createApp();
 *
 * ESLint, Stylelint and `ruff --output-format grouped` indent the rows; ripgrep, ag and
 * `git grep --heading -n` don't.
 */
import { SPACED_PATH_RE, type TerminalLink } from "./links";

const INDENTED_ROW_RE = /^(\s+)(\d+):(\d+)(?=\s)/;
/** `12:text`, or `12:5:text` with columns. A log's `10:32:07` is no row, and in `12:10:32:07 text` it is the text. */
const FLAT_ROW_RE = /^(?!\d\d:\d\d:\d\d(?![:\d]))(\d+):(?:(?!\d\d:\d\d:\d\d\b)(\d+):)?/;
/** Matches, the context (`11-text`) and function (`9=text`) lines around them and the separator of groups. */
const FLAT_GROUP_RE = /^(?:\d+[:=-]|--$)/;
/** An indented line, or the last line of an ESLint message with the rule after it: `text  no-undef`. */
const MESSAGE_END_RE = /^\s+\S|\s{2}\S+$/;
/** What ESLint and Stylelint, and Ruff, print after the results. */
const SUMMARY_RE = /^(?:✖|Found \d+ error)/;
/** `/w/app $ cat notes.txt`: a prompt with its directory reads as a path with spaces. */
const PROMPT_RE = /[$%#>❯➜]\s/;
/** Lines looked through for the file above a row, and how many of them in a row may be a message's own. */
const MAX_GROUP_LINES = 1000;
const MAX_MESSAGE_LINES = 60;

/** The path `text` consists of. Without an extension it may as well be a folder, a branch or a word. */
function headerPath(text: string): string | null {
  const path = text.replace(/:$/, "");
  if (!/\.[A-Za-z]\w*$/.test(path) || path.startsWith('"') || PROMPT_RE.test(path)) return null;
  // `Running src/a.ts` is a sentence, `https://a.dev` a URL.
  if (/\s/.test(path.split(/[\\/]/, 1)[0]!) || path.replace(/^[A-Za-z]:/, "").includes(":")) return null;
  return SPACED_PATH_RE.test(path) ? path : null;
}

/** The file above an indented row. ESLint prints a message of several lines as it is, so any text may be between. */
function indentedHeader(above: () => string | null): string | null {
  let messageLines = 0;
  let nextIsRow = true;
  for (let i = 0; i < MAX_GROUP_LINES && messageLines <= MAX_MESSAGE_LINES; i++) {
    const before = above();
    if (before === null || SUMMARY_RE.test(before)) return null;
    if (nextIsRow) {
      const path = headerPath(before);
      // Not the end of a message: a file whose name isn't recognized, or other output.
      if (path || !MESSAGE_END_RE.test(before)) return path;
    }
    nextIsRow = INDENTED_ROW_RE.test(before);
    messageLines = nextIsRow ? 0 : messageLines + 1;
  }
  return null;
}

function flatHeader(above: () => string | null): string | null {
  for (let i = 0; i < MAX_GROUP_LINES; i++) {
    const before = above();
    if (before === null) return null;
    if (!FLAT_GROUP_RE.test(before)) return headerPath(before);
  }
  return null;
}

/** The location at the start of `text`; `above` returns the line before the last one it returned. */
export function findGroupedLink(
  text: string,
  above: () => string | null,
): Extract<TerminalLink, { kind: "file" }> | null {
  const indented = INDENTED_ROW_RE.exec(text);
  const [, indent, line, col] = indented ?? ["", "", ...(FLAT_ROW_RE.exec(text)?.slice(1) ?? [])];
  if (!line) return null;
  const path = indented ? indentedHeader(above) : flatHeader(above);
  if (!path) return null;
  const start = indent!.length;
  const location = col ? `${line}:${col}` : line;
  return {
    kind: "file",
    start,
    end: start + location.length,
    text: location,
    path,
    line: Number(line),
    col: col ? Number(col) : undefined,
  };
}
