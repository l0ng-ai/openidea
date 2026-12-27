/** Logcat tool window: filtering and formatting, independent of React. */
import type { LogcatLevel, LogcatLine } from "@/platform/ipc";
import type { LineSequence } from "./lines";
import { compileQuery } from "./query";

/** Severity order of the level filter, least severe first. `unknown` sits last so
 * lines logcat prints outside its message format are never filtered away. */
export const LEVELS: readonly LogcatLevel[] = ["verbose", "debug", "info", "warn", "error", "fatal", "unknown"];

/** The levels the filter offers as a minimum; `unknown` always shows, so it is not one. */
export const FILTER_LEVELS = LEVELS.filter((level) => level !== "unknown");

/** Row style per level, matching the classes in `Logcat.module.css`. */
export const LEVEL_CLASS: Record<LogcatLevel, string> = {
  verbose: "levelV",
  debug: "levelD",
  info: "levelI",
  warn: "levelW",
  error: "levelE",
  fatal: "levelF",
  unknown: "levelU",
};

/** "11-04 12:52:39.123" → "12:52:39.123": the date is the same for the whole session. */
export function shortTime(time: string): string {
  return time.length > 6 ? time.slice(6) : time;
}

/** Formats one logcat row as plain text for Copy / Copy All. */
export function formatLogcatLine(line: LogcatLine): string {
  const parts: string[] = [];
  const time = shortTime(line.time);
  if (time) parts.push(time);
  if (line.pid) parts.push(String(line.pid));
  if (line.tag) parts.push(line.tag);
  if (line.processName) parts.push(line.processName);
  parts.push(line.message);
  return parts.join(" ");
}

/**
 * Lines at or above `min`, then only those the query accepts (see `query.ts`); `mine` is `package:mine`,
 * and `age:` counts back from `at`.
 */
export function filterLines<T extends LogcatLine>(
  lines: LineSequence<T>,
  min: LogcatLevel,
  query: string,
  mine: readonly string[] = [],
  at = Date.now(),
): LineSequence<T> {
  const floor = LEVELS.indexOf(min);
  const filter = compileQuery(query, mine);
  if (floor === 0 && !query.trim()) return lines;
  const kept: T[] = [];
  for (const line of lines) {
    if (LEVELS.indexOf(line.level) >= floor && filter.test(line, at)) kept.push(line);
  }
  return kept;
}
