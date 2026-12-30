/** Filtering the Agents task list (Layer 1): fuzzy & typo-tolerant on title, word starts on folder/branch. */
import type { AgentTask } from "@/bindings";
import { fuzzyMatch, wordMatch } from "@/ui";
import { basename } from "@/platform/project";
import { taskDisplayTitle } from "./model";

export interface ParsedTaskQuery {
  /** Free-text portion after removing structured operators and quotes. */
  plain: string;
  /** True when the query contains conversation-body-only operators (`from:`, `file:`, `in:`). */
  bodyOnly: boolean;
  /** Explicit archived filter (`is:archived` -> true, `is:active`/`-is:archived` -> false). */
  archived: boolean | null;
  /** Explicit `branch:<fragment>` filters. */
  branches: string[];
}

/** Splits structured search operators (`from:`, `file:`, `branch:`, `is:`, `in:`) from plain query text. */
export function parseTaskSearchQuery(raw: string): ParsedTaskQuery {
  const plainParts: string[] = [];
  const branches: string[] = [];
  let bodyOnly = false;
  let archived: boolean | null = null;

  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length) break;
    if (raw[i] === '"') {
      i++;
      const start = i;
      while (i < raw.length && raw[i] !== '"') i++;
      const phrase = raw.slice(start, i).trim();
      if (i < raw.length && raw[i] === '"') i++;
      if (phrase) plainParts.push(phrase);
      continue;
    }
    const start = i;
    while (i < raw.length && !/\s/.test(raw[i]!)) i++;
    const tok = raw.slice(start, i);
    const colon = tok.indexOf(":");
    if (colon > 0) {
      const prefix = tok.slice(0, colon).toLowerCase();
      const val = tok.slice(colon + 1).replace(/^"|"$/g, "");
      const lowerVal = val.toLowerCase();
      if ((prefix === "from" || prefix === "file" || prefix === "path") && val) {
        bodyOnly = true;
        continue;
      }
      if (
        prefix === "in" &&
        (lowerVal === "tools" || lowerVal === "tool" || lowerVal === "thoughts" || lowerVal === "thinking")
      ) {
        bodyOnly = true;
        continue;
      }
      if (prefix === "branch" && val) {
        branches.push(val);
        continue;
      }
      if (prefix === "is" && lowerVal === "archived") {
        archived = true;
        continue;
      }
      if ((prefix === "is" && lowerVal === "active") || (prefix === "-is" && lowerVal === "archived")) {
        archived = false;
        continue;
      }
    }
    plainParts.push(tok);
  }

  return { plain: plainParts.join(" "), bodyOnly, archived, branches };
}

/** Restricted Damerau-Levenshtein distance check (adjacent transpositions cost 1). */
function damerauWithin(a: string, b: string, maxDist: number): boolean {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return false;
  if (m === 0 || n === 0) return Math.max(m, n) <= maxDist;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev1 = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(prev1[j]! + 1, curr[j - 1]! + 1, prev1[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, prev2[j - 2]! + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return false;
    [prev2, prev1, curr] = [prev1, curr, prev2];
  }
  return prev1[n]! <= maxDist;
}

/** Matches typo-tolerant words in `title` (distance 1 for len 4-6, distance 2 for len >= 7). */
function typoTitleMatch(title: string, query: string): number[] | null {
  const qWords = query
    .toLowerCase()
    .split(/[\s/_.:-]+/)
    .filter(Boolean);
  if (!qWords.length) return null;

  const titleWords: { word: string; start: number; end: number }[] = [];
  const re = /[a-z0-9]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(title)) !== null) {
    titleWords.push({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  }
  if (!titleWords.length) return null;

  const indices: number[] = [];
  for (const q of qWords) {
    const maxDist = q.length <= 3 ? 0 : q.length <= 6 ? 1 : 2;
    let matched: { start: number; end: number } | null = null;
    for (const tw of titleWords) {
      if (tw.word === q || (q.length >= 2 && tw.word.startsWith(q))) {
        matched = { start: tw.start, end: tw.start + Math.min(q.length, tw.word.length) };
        break;
      }
      if (maxDist > 0 && damerauWithin(q, tw.word, maxDist)) {
        matched = { start: tw.start, end: tw.end };
        break;
      }
    }
    if (!matched) return null;
    for (let idx = matched.start; idx < matched.end; idx++) indices.push(idx);
  }
  return indices;
}

/** Indices of `query` in the task's displayed title to highlight ([] when another field matched), or null when it doesn't match. */
export function matchTask(task: AgentTask, query: string, extra: readonly (string | null)[] = []): number[] | null {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const parsed = parseTaskSearchQuery(trimmed);
  if (parsed.bodyOnly) return null;
  if (parsed.archived !== null && (task.status === "archived") !== parsed.archived) return null;
  if (parsed.branches.length > 0) {
    if (!task.branch || !parsed.branches.every((b) => wordMatch(task.branch!, b))) return null;
  }
  const q = parsed.plain.trim();
  if (!q) return [];
  const display = taskDisplayTitle(task);
  const title = fuzzyMatch(display, q);
  if (title) return title;
  const others = [
    task.projectRoot ? basename(task.projectRoot) : null,
    task.branch,
    task.automation ? `#${task.automation.runNumber}` : null,
    task.automation?.automationName ?? null,
    ...extra,
  ];
  if (others.some((text) => text && wordMatch(text, q))) return [];
  return typoTitleMatch(display, q);
}
