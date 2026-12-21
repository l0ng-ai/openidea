/**
 * Per-project search history for the GitHub Issues list, paralleling `data/searchHistory.ts`:
 * keeps the last 10 searches (newest first) and restores the last search used.
 */
import { useProject } from "@/platform/project";
import {
  DEFAULT_ISSUE_SEARCH,
  issueFilterCount,
  normalizeIssueSearch,
  sameIssueSearch,
  type IssueSearchValue,
} from "./model";

const MAX_HISTORY = 10;
const historyKey = (root: string) => `openidea.github.issueSearchHistory.v1:${root}`;
const lastKey = (root: string) => `openidea.github.issueLastSearch.v1:${root}`;
const projectRoot = () => useProject.getState().project?.root ?? null;

function load(key: string): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function save(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

export function withIssueSearch(
  history: readonly IssueSearchValue[],
  v: IssueSearchValue,
  defaultSearch: IssueSearchValue = DEFAULT_ISSUE_SEARCH,
): IssueSearchValue[] {
  if (issueFilterCount(v) === 0 || sameIssueSearch(v, defaultSearch)) return [...history];
  return [v, ...history.filter((h) => !sameIssueSearch(h, v))].slice(0, MAX_HISTORY);
}

export function loadIssueSearchHistory(root = projectRoot()): IssueSearchValue[] {
  if (!root) return [];
  const v = load(historyKey(root));
  return Array.isArray(v) ? v.flatMap((x) => normalizeIssueSearch(x) ?? []) : [];
}

export function rememberIssueSearch(
  v: IssueSearchValue,
  root = projectRoot(),
  defaultSearch: IssueSearchValue = DEFAULT_ISSUE_SEARCH,
) {
  if (root) save(historyKey(root), withIssueSearch(loadIssueSearchHistory(root), v, defaultSearch));
}

export function loadLastIssueSearch(root = projectRoot()): IssueSearchValue | null {
  return root ? normalizeIssueSearch(load(lastKey(root))) : null;
}

export function saveLastIssueSearch(v: IssueSearchValue, root = projectRoot()) {
  if (root) save(lastKey(root), v);
}

export function initialIssueSearch(root = projectRoot()): IssueSearchValue {
  return loadLastIssueSearch(root) ?? { state: "OPEN" };
}
