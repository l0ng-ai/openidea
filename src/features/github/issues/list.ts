/**
 * The GitHub Issues list store, paralleling `data/list.ts`: pages of 50, cursor-paged,
 * scrolling past 70% loads the next page, and `reloadIssues()` keeps rows visible until
 * the first page arrives.
 */
import { create } from "zustand";
import { errorMessage } from "../api/client";
import { sameRepository, useGhRepository } from "../data/repository";
import * as api from "./api";
import type { IssueRow } from "./api";
import { sameIssueSearch, type IssueSearchValue } from "./model";

interface IssueListState {
  search: IssueSearchValue;
  items: IssueRow[];
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  loaded: boolean;
  selectedNumber: number | null;
}

export const useGhIssueList = create<IssueListState>(() => ({
  search: {},
  items: [],
  cursor: null,
  hasMore: true,
  loading: false,
  error: null,
  loaded: false,
  selectedNumber: null,
}));

let seq = 0;

function mergeByNumber(previous: readonly IssueRow[], incoming: readonly IssueRow[]): IssueRow[] {
  const seen = new Set(previous.map((i) => i.number));
  const out = [...previous];
  for (const item of incoming) {
    if (seen.has(item.number)) continue;
    seen.add(item.number);
    out.push(item);
  }
  return out;
}

async function fetchPage(reset: boolean): Promise<void> {
  const repo = useGhRepository.getState().connection?.coordinates;
  if (!repo) return;
  const my = ++seq;
  const s = useGhIssueList.getState();
  useGhIssueList.setState({ loading: true, error: null });
  try {
    const page = await api.issueList(repo, s.search, reset ? null : s.cursor);
    if (my !== seq) return;
    useGhIssueList.setState((cur) => ({
      items: reset ? mergeByNumber([], page.items) : mergeByNumber(cur.items, page.items),
      cursor: page.next,
      hasMore: page.next !== null,
      loading: false,
      loaded: true,
    }));
  } catch (e) {
    if (my !== seq) return;
    useGhIssueList.setState({
      loading: false,
      error: errorMessage(e),
      hasMore: false,
      loaded: true,
      ...(reset ? { items: [] } : {}),
    });
  }
}

export function setIssueSearch(search: IssueSearchValue): Promise<void> {
  const same = sameIssueSearch(useGhIssueList.getState().search, search);
  useGhIssueList.setState({ search, ...(same ? {} : { items: [], loaded: false }), cursor: null, hasMore: true });
  return fetchPage(true);
}

export function loadMoreIssues(): Promise<void> {
  const s = useGhIssueList.getState();
  if (s.loading || !s.hasMore || !s.loaded) return Promise.resolve();
  return fetchPage(false);
}

export function reloadIssues(): Promise<void> {
  useGhIssueList.setState({ cursor: null, hasMore: true });
  return fetchPage(true);
}

export function setSelectedIssue(number: number | null) {
  useGhIssueList.setState({ selectedNumber: number });
}

export function clearIssues() {
  seq++;
  useGhIssueList.setState({
    items: [],
    cursor: null,
    hasMore: true,
    loading: false,
    error: null,
    loaded: false,
    selectedNumber: null,
  });
}

useGhRepository.subscribe((s, prev) => {
  const a = s.connection?.coordinates;
  const b = prev.connection?.coordinates;
  if (!sameRepository(a, b ?? null) && (a || b)) {
    clearIssues();
  } else if (
    s.connection &&
    prev.connection &&
    s.connection.currentUser.login !== prev.connection.currentUser.login &&
    useGhIssueList.getState().loaded
  ) {
    void reloadIssues();
  }
});
