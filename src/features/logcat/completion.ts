/**
 * Autocomplete suggestions for the Logcat filter bar: filter keys (`tag:`, `package:`, `line:`, …)
 * and dynamic values observed in the current log buffer.
 */
import type { LogcatLine } from "@/platform/ipc";
import type { LineSequence } from "./lines";
import { packageOf, tagParts } from "./query";

export interface LogcatCompletion {
  /** Text displayed as the primary suggestion label. */
  label: string;
  /** Short hint shown alongside the label. */
  detail?: string;
  /** Replacement text written into `[replaceFrom, replaceTo]`. */
  insert: string;
  kind: "key" | "value";
  replaceFrom: number;
  replaceTo: number;
  /** The part of `label` matching what was typed, for the popup to highlight. */
  highlight?: { start: number; length: number };
}

interface KeySpec {
  key: string;
  detail: string;
  /** The field accepts `key~:value` (regular expression): offer that spelling too. */
  regex?: boolean;
}

const FILTER_KEYS: readonly KeySpec[] = [
  { key: "tag:", detail: "Log tag", regex: true },
  { key: "package:", detail: "App package or mine", regex: true },
  { key: "line:", detail: "Whole log line", regex: true },
  { key: "message:", detail: "Log message", regex: true },
  { key: "level:", detail: "Minimum or exact level" },
  { key: "process:", detail: "Process name", regex: true },
  { key: "subsystem:", detail: "iOS subsystem", regex: true },
  { key: "pid:", detail: "Process or thread id" },
  { key: "age:", detail: "Recent window (e.g. 5m)" },
  { key: "is:", detail: "crash or stacktrace" },
];

/** The part of `label` matching `typed`, case-insensitively, or `undefined` when empty/absent. */
function highlightMatch(label: string, typed: string): { start: number; length: number } | undefined {
  if (!typed) return undefined;
  const start = label.toLowerCase().indexOf(typed.toLowerCase());
  return start >= 0 ? { start, length: typed.length } : undefined;
}

const LEVEL_VALUES: readonly string[] = ["verbose", "debug", "info", "warn", "error", "fatal"];
const IS_VALUES: readonly string[] = ["crash", "stacktrace"];
const AGE_VALUES: readonly string[] = ["30s", "1m", "5m", "15m", "1h", "1d"];
const MAX_DYNAMIC_VALUES = 50;

/** Wraps a completion value in quotes when it contains whitespace or filter operators. */
function quoteIfNeeded(value: string): string {
  if (!/[\s()|&"']/.test(value)) return value;
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

/** Collects distinct non-empty values from `lines`, most recent first, up to `limit`. */
function collectRecentValues(
  lines: LineSequence<LogcatLine>,
  extract: (line: LogcatLine) => string | null | undefined,
  limit = MAX_DYNAMIC_VALUES,
): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const raw = extract(lines.at(index)!);
    if (!raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    collected.push(raw);
    if (collected.length >= limit) break;
  }
  return collected;
}

interface ActiveToken {
  start: number;
  end: number;
  text: string;
}

/** Finds the unquoted filter token ending at `cursor`, or `null` inside a standalone quoted string. */
function activeTokenAt(query: string, cursor: number): ActiveToken | null {
  const clamped = Math.max(0, Math.min(cursor, query.length));
  let quote: string | null = null;
  let tokenStart = 0;
  let tokenHasColon = false;
  for (let index = 0; index < clamped; index++) {
    const character = query[index]!;
    if (quote) {
      if (character === "\\" && index + 1 < clamped) {
        index++;
        continue;
      }
      if (character === quote) quote = null;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/[\s()|&]/.test(character)) {
      tokenStart = index + 1;
      tokenHasColon = false;
      continue;
    }
    if (character === ":") tokenHasColon = true;
  }
  // Inside a standalone quoted phrase (not `key:"..."`), do not offer filter completions.
  if (quote && !tokenHasColon) return null;
  return { start: tokenStart, end: clamped, text: query.slice(tokenStart, clamped) };
}

/** Computes filter key or value completions for `query` at `cursor`. */
export function logcatCompletions(
  query: string,
  cursor: number,
  lines: LineSequence<LogcatLine>,
  mine: readonly string[],
  explicit = false,
): LogcatCompletion[] {
  const token = activeTokenAt(query, cursor);
  if (!token) return [];

  const colonIndex = token.text.indexOf(":");
  if (colonIndex >= 0) {
    let field = token.text.slice(0, colonIndex).toLowerCase();
    if (field.startsWith("-")) field = field.slice(1);
    if (field.endsWith("~")) field = field.slice(0, -1);
    const rawValue = token.text.slice(colonIndex + 1);
    const unquoted = rawValue.startsWith('"') || rawValue.startsWith("'") ? rawValue.slice(1) : rawValue;
    const prefix = unquoted.toLowerCase();
    const replaceFrom = token.start + colonIndex + 1;
    const replaceTo = token.end;

    const toValueItems = (
      values: readonly { value: string; detail?: string }[],
      matchMode: "includes" | "startsWith" = "includes",
    ): LogcatCompletion[] => {
      const matched = values
        .filter((entry) => {
          const candidate = entry.value.toLowerCase();
          return matchMode === "startsWith" ? candidate.startsWith(prefix) : candidate.includes(prefix);
        })
        .sort((left, right) => {
          const leftStarts = left.value.toLowerCase().startsWith(prefix) ? 0 : 1;
          const rightStarts = right.value.toLowerCase().startsWith(prefix) ? 0 : 1;
          return leftStarts - rightStarts;
        })
        .map((entry) => ({
          label: entry.value,
          detail: entry.detail,
          insert: quoteIfNeeded(entry.value),
          kind: "value" as const,
          replaceFrom,
          replaceTo,
          highlight: highlightMatch(entry.value, prefix),
        }));
      // Do not block Enter when the typed value already matches a suggestion verbatim.
      if (!explicit && matched.some((item) => item.insert.toLowerCase() === rawValue.toLowerCase())) {
        return [];
      }
      return matched;
    };

    if (field === "level") {
      // Support comma-separated exact level lists (`level:warn,e` → completes the segment after the last comma).
      const lastComma = rawValue.lastIndexOf(",");
      const segmentFrom = lastComma >= 0 ? replaceFrom + lastComma + 1 : replaceFrom;
      const segmentPrefix = (lastComma >= 0 ? rawValue.slice(lastComma + 1) : rawValue).toLowerCase();
      const matched = LEVEL_VALUES.filter((value) => value.startsWith(segmentPrefix)).map((value) => ({
        label: value,
        insert: value,
        kind: "value" as const,
        replaceFrom: segmentFrom,
        replaceTo,
        highlight: highlightMatch(value, segmentPrefix),
      }));
      if (!explicit && matched.some((item) => item.insert === segmentPrefix)) return [];
      return matched;
    }
    if (field === "is")
      return toValueItems(
        IS_VALUES.map((value) => ({ value })),
        "startsWith",
      );
    if (field === "age")
      return toValueItems(
        AGE_VALUES.map((value) => ({ value })),
        "startsWith",
      );
    if (field === "package") {
      const entries: Array<{ value: string; detail?: string }> = [];
      if (mine.length) entries.push({ value: "mine", detail: mine.join(", ") });
      for (const value of collectRecentValues(lines, packageOf)) entries.push({ value });
      return toValueItems(entries);
    }
    if (field === "tag") {
      return toValueItems(collectRecentValues(lines, (line) => line.tag).map((value) => ({ value })));
    }
    if (field === "process") {
      return toValueItems(
        collectRecentValues(lines, (line) => line.processName ?? tagParts(line.tag)[0]).map((value) => ({ value })),
      );
    }
    if (field === "subsystem") {
      return toValueItems(collectRecentValues(lines, (line) => tagParts(line.tag)[1]).map((value) => ({ value })));
    }
    return [];
  }

  const prefix = token.text.toLowerCase();
  if (!prefix && !explicit) return [];
  const withoutSign = prefix.replace(/^-/, "");
  const typedNegative = prefix.startsWith("-");
  const candidates = FILTER_KEYS.flatMap((spec) => {
    const forms = spec.regex ? [spec.key, spec.key.replace(/:$/, "~:")] : [spec.key];
    return [false, true].flatMap((negated) =>
      forms.map((key) => ({
        key: negated ? `-${key}` : key,
        negated,
        detail: spec.detail,
      })),
    );
  });
  return candidates
    .filter(({ key }) => key.toLowerCase().replace(/^-/, "").replace(/:$/, "").startsWith(withoutSign))
    .sort((left, right) => Number(left.negated !== typedNegative) - Number(right.negated !== typedNegative))
    .map(({ key, detail }) => ({
      label: key,
      detail,
      insert: key,
      kind: "key" as const,
      replaceFrom: token.start,
      replaceTo: token.end,
      highlight: highlightMatch(key, prefix) ?? highlightMatch(key, withoutSign),
    }));
}

/** Applies a chosen completion and returns the updated query string and caret offset. */
export function applyLogcatCompletion(query: string, item: LogcatCompletion): { query: string; cursor: number } {
  const before = query.slice(0, item.replaceFrom);
  const after = query.slice(item.replaceTo);
  const trailingSpace = item.kind === "value" && (!after || !/^\s/.test(after)) ? " " : "";
  const nextQuery = `${before}${item.insert}${trailingSpace}${after}`;
  return { query: nextQuery, cursor: before.length + item.insert.length + trailingSpace.length };
}
