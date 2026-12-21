/**
 * Pure rules of the GitHub Issues list, paralleling `list/model.ts` and `data/model.ts`:
 * Quick Filters, State/Sort chip options, search query serialization, history text and
 * row presentation helpers.
 */
import { tx } from "@/platform/i18n";
import type { GHRepositoryCoordinates } from "../api/types";
import type { PrSearchSort } from "../data/model";
import { sortText, type ChipOption } from "../list/model";

export type IssueSearchState = "OPEN" | "CLOSED";
export type IssueSearchSort = PrSearchSort;

/** The issue list filter: free text (or `#number`) plus chips. Unset = absent. */
export interface IssueSearchValue {
  searchQuery?: string;
  state?: IssueSearchState;
  author?: string;
  label?: string;
  assignee?: string;
  sort?: IssueSearchSort;
}

export const DEFAULT_ISSUE_SEARCH: IssueSearchValue = { state: "OPEN" };

const ISSUE_SEARCH_KEYS = ["searchQuery", "state", "author", "label", "assignee", "sort"] as const;

const ISSUE_STATE_TERMS: Record<IssueSearchState, string> = {
  OPEN: "is:open",
  CLOSED: "is:closed",
};

const ISSUE_SORT_TERMS: Record<IssueSearchSort, string> = {
  NEWEST: "sort:created-desc",
  OLDEST: "sort:created-asc",
  MOST_COMMENTED: "sort:comments-desc",
  LEAST_COMMENTED: "sort:comments-asc",
  RECENTLY_UPDATED: "sort:updated-desc",
  LEAST_RECENTLY_UPDATED: "sort:updated-asc",
};

export type IssueQuickFilterId = "OPEN" | "YOURS" | "ASSIGNED";

export interface IssueQuickFilter {
  id: IssueQuickFilterId;
  title: string;
  filter: IssueSearchValue;
}

export function issueQuickFilters(login: string): IssueQuickFilter[] {
  return [
    { id: "OPEN", title: "Open", filter: { state: "OPEN" } },
    { id: "YOURS", title: "Your issues", filter: { state: "OPEN", author: login } },
    { id: "ASSIGNED", title: "Assigned to you", filter: { state: "OPEN", assignee: login } },
  ];
}

export const defaultIssueFilter = (): IssueSearchValue => ({ state: "OPEN" });

export function issueFilterCount(v: IssueSearchValue): number {
  return ISSUE_SEARCH_KEYS.filter((k) => v[k] !== undefined).length;
}

export function sameIssueSearch(a: IssueSearchValue, b: IssueSearchValue): boolean {
  return ISSUE_SEARCH_KEYS.every((k) => a[k] === b[k]);
}

export const isIssueQuickFilterSelected = (search: IssueSearchValue, q: IssueQuickFilter) =>
  sameIssueSearch(search, q.filter);

export function normalizeIssueSearch(v: unknown): IssueSearchValue | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" && x !== "" ? x : undefined);
  const oneOf = <T extends string>(x: unknown, all: Record<T, unknown>) =>
    typeof x === "string" && x in all ? (x as T) : undefined;
  const out: IssueSearchValue = {
    searchQuery: str(r.searchQuery),
    state: oneOf(r.state, ISSUE_STATE_TERMS),
    author: str(r.author),
    label: str(r.label),
    assignee: str(r.assignee),
    sort: oneOf(r.sort, ISSUE_SORT_TERMS),
  };
  for (const k of ISSUE_SEARCH_KEYS) if (out[k] === undefined) delete out[k];
  return out;
}

export const ISSUE_STATE_OPTIONS: ChipOption<IssueSearchState>[] = [
  { value: "OPEN", text: "Open" },
  { value: "CLOSED", text: "Closed" },
];

export const issueStateText = (v: IssueSearchState) => tx(ISSUE_STATE_OPTIONS.find((o) => o.value === v)?.text ?? v);

export function withIssueQuery(v: IssueSearchValue, text: string): IssueSearchValue {
  const { searchQuery: _, ...rest } = v;
  const trimmed = text.trim();
  return trimmed ? { ...rest, searchQuery: trimmed } : rest;
}

/** Whether `text` is an exact `#number` issue lookup (e.g. `#42`). */
export const isExactIssueNumberQuery = (text: string | undefined): boolean => /^#\d+$/.test((text ?? "").trim());

export function issueSearchTerms(v: IssueSearchValue): string | null {
  const terms: string[] = [];
  const text = v.searchQuery?.trim();
  if (text) terms.push(`(${text})`);
  if (v.state) terms.push(ISSUE_STATE_TERMS[v.state]);
  if (v.assignee !== undefined) terms.push(`assignee:${v.assignee}`);
  if (v.author !== undefined) terms.push(`author:${v.author}`);
  if (v.label !== undefined) terms.push(`label:"${v.label.replace(/"/g, '\\"')}"`);
  if (v.sort) terms.push(ISSUE_SORT_TERMS[v.sort]);
  return terms.length ? terms.join(" ") : null;
}

export function issueSearchQuery(repo: GHRepositoryCoordinates, v: IssueSearchValue): string {
  const terms = issueSearchTerms(v);
  return [`type:issue repo:${repo.owner}/${repo.name}`, terms].filter(Boolean).join(" ");
}

export function issueSearchHistoryText(v: IssueSearchValue): string {
  const parts: string[] = [];
  if (v.searchQuery !== undefined) parts.push(`"${v.searchQuery}"`);
  if (v.state) parts.push(`state:"${issueStateText(v.state)}"`);
  if (v.label !== undefined) parts.push(`label:${v.label}`);
  if (v.assignee !== undefined) parts.push(`assignee:${v.assignee}`);
  if (v.author !== undefined) parts.push(`author:${v.author}`);
  if (v.sort) parts.push(`sort:"${sortText(v.sort)}"`);
  return parts.join(" ");
}

export function issueCommentsTooltip(count: number): string {
  if (count === 0) return tx("No comments");
  return count === 1 ? tx`${count} comment` : tx`${count} comments`;
}
