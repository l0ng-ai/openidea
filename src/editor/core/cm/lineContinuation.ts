import type { EditorState, Line } from "@codemirror/state";
import { lineLiteralAt } from "./literals";
import { documentLanguage } from "./renderedDocs";

/**
 * What a `\` at the end of a line leaves between the two parts: `splice` nothing, so the parts are
 * one word unless there is a space on either side; `token` the end of a token; `value` nothing, and
 * the next line's indent goes too.
 */
const CONTINUATION: Record<string, "splice" | "token" | "value"> = {
  shellscript: "splice",
  fish: "splice",
  dockerfile: "splice",
  c: "splice",
  cpp: "splice",
  python: "token",
  properties: "value",
};

/** The end of the code before a line-continuation backslash, and what Join Lines puts after it. */
interface Continuation {
  from: number;
  /** Null for the usual separator. */
  separator: string | null;
}

const endsInBackslash = (text: string) => /\\*$/.exec(text)![0].length % 2 === 1;

/** Whether `line` is a comment of a `.properties` file; in a continued value `#fff` is text. */
function isPropertiesComment(state: EditorState, line: Line): boolean {
  let first = line.number;
  while (first > 1 && endsInBackslash(state.doc.line(first - 1).text)) first--;
  let comment = false;
  let continued = false;
  for (let n = first; n <= line.number; n++) {
    const { text } = state.doc.line(n);
    comment = !continued && /^\s*[#!]/.test(text);
    continued = !comment && endsInBackslash(text);
  }
  return comment;
}

/** Whether `line` is file content in the heredoc of a Dockerfile's `COPY` or `ADD`. */
function inCopiedHeredoc(state: EditorState, line: Line): boolean {
  const below = new Set<string>();
  for (let n = line.number - 1; n >= 1; n--) {
    const { text } = state.doc.line(n);
    const heredoc = /^\s*(\w+)\s.*<<-?(["']?)(\w+)\2/.exec(text);
    if (heredoc && !below.has(heredoc[3]!)) return /^(?:copy|add)$/i.test(heredoc[1]!);
    below.add(text.trim());
  }
  return false;
}

/** Whether a quote opened on the line is still open at its end: the C parser sees no strings in a `#define`. */
const inQuotes = (text: string) => /["']/.test(text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ""));

/**
 * The backslash that continues `line` on `next`, or null. Not an escaped one (`\\`), and not one in
 * a comment or a string.
 */
export function lineContinuation(state: EditorState, line: Line, next: Line): Continuation | null {
  const language = state.facet(documentLanguage);
  const kind = CONTINUATION[language];
  // Docker allows spaces after the backslash.
  const text = language === "dockerfile" ? line.text.trimEnd() : line.text;
  if (!kind || !endsInBackslash(text)) return null;
  const at = line.from + text.length - 1;
  if (kind === "value") return isPropertiesComment(state, line) ? null : { from: at, separator: "" };
  if (lineLiteralAt(state, at)) return null;
  const before = text.slice(0, -1);
  if ((language === "c" || language === "cpp") && inQuotes(before)) return null;
  // Docker drops a comment line between the parts; on the joined line it would take the rest.
  if (language === "dockerfile" && (/^\s*#/.test(next.text) || inCopiedHeredoc(state, line))) return null;
  const indented = /^[ \t]/.test(next.text);
  let code = before.trimEnd();
  if (!code) return { from: at, separator: kind === "splice" && !before && indented ? " " : "" };
  // The space of an escaped space (`a\ `) belongs to the word.
  if (code !== before && endsInBackslash(code)) code = before.slice(0, code.length + 1);
  const from = line.from + code.length;
  if (kind === "token")
    return { from, separator: /(?:\d|\bfrom)$/.test(code) && /^\s*\./.test(next.text) ? " " : null };
  return { from, separator: (from < at || indented) && next.text.trim() ? " " : "" };
}
