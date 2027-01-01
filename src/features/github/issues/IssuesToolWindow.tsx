/**
 * The GitHub Issues tool window, matching `PullRequestsToolWindow` and `ListPanel`:
 * repository tab and account/create/refresh actions in the tool window header, shared
 * search field with history, Quick Filters + horizontally scrolling FilterChips,
 * 2-line issue rows, 70% scroll paging, top progress stripe, and right-click menu.
 */
import { useCallback, useEffect, useRef, type MouseEvent } from "react";
import { useTx } from "@/platform/i18n";
import { EmptyState, IconButton, List, ProgressBar, T, Tabs, showContextMenu, type MenuItem } from "@/ui";
import { repositoryDisplayName } from "../data/model";
import { nameWithOwner, repositoryKey, useGhRepository } from "../data/repository";
import {
  createSearchHistoryRecorder,
  pastThreshold,
  SORT_OPTIONS,
  sortText,
  type SearchHistoryRecorder,
} from "../list/model";
import {
  AssigneeChooser,
  AuthorChooser,
  ChipsRow,
  FilterChip,
  LabelChooser,
  OptionChip,
  QuickFilterButton,
  SearchTextField,
} from "../list/SearchPanel";
import listStyles from "../list/List.module.css";
import { GithubConnectionGate } from "../toolwindow/GithubConnectionGate";
import { GithubAccountBadge, TitleTab, useOnShown } from "../toolwindow/PullRequestsToolWindow";
import toolWindowStyles from "../toolwindow/ToolWindow.module.css";
import { openIssue } from "./actions";
import type { IssueRow } from "./api";
import { IssueRowView } from "./IssueRow";
import { loadMoreIssues, reloadIssues, setIssueSearch, setSelectedIssue, useGhIssueList } from "./list";
import {
  defaultIssueFilter,
  ISSUE_STATE_OPTIONS,
  isExactIssueNumberQuery,
  isIssueQuickFilterSelected,
  issueFilterCount,
  issueQuickFilters,
  issueSearchHistoryText,
  issueStateText,
  sameIssueSearch,
  withIssueQuery,
  type IssueSearchValue,
} from "./model";
import { initialIssueSearch, loadIssueSearchHistory, rememberIssueSearch, saveLastIssueSearch } from "./searchHistory";

/** Row height: 4px + the 24px first line + the 16px info line + 5px (same as `PullRequestRow`). */
const ROW_HEIGHT = 49;

function contextMenu(issue: IssueRow, repoKey: string): MenuItem[] {
  return [
    { kind: "action", action: "github.issue.show", arg: issue },
    {
      kind: "action",
      action: "github.issue.createBranch",
      arg: { repository: repoKey, number: issue.number, title: issue.title, state: issue.state },
    },
    { kind: "action", action: "github.issue.openInBrowser", arg: issue },
    { kind: "action", action: "github.issue.copyUrl", arg: issue },
    { kind: "separator" },
    { kind: "action", action: "github.issue.refresh", label: "Refresh List" },
  ];
}

function useApplyIssueSearch(repoKey: string | undefined, login: string | undefined): (v: IssueSearchValue) => void {
  const recorder = useRef<SearchHistoryRecorder<IssueSearchValue> | null>(null);
  useEffect(() => {
    if (!repoKey || !login) return;
    const defaultSearch = defaultIssueFilter();
    const r = createSearchHistoryRecorder<IssueSearchValue>({
      defaultSearch,
      saveLast: (v) => saveLastIssueSearch(v),
      remember: (v) => rememberIssueSearch(v, undefined, defaultSearch),
      countFilters: issueFilterCount,
      isSame: sameIssueSearch,
    });
    recorder.current = r;
    const initial = initialIssueSearch();
    r.onChange(initial);
    void setIssueSearch(initial);
    return () => {
      r.dispose();
      if (recorder.current === r) recorder.current = null;
    };
  }, [repoKey, login]);
  return useCallback((v: IssueSearchValue) => {
    recorder.current?.onChange(v);
    void setIssueSearch(v);
  }, []);
}

function IssueSearchPanel({
  search,
  apply,
  login,
}: {
  search: IssueSearchValue;
  apply: (v: IssueSearchValue) => void;
  login: string;
}) {
  const exactNumber = isExactIssueNumberQuery(search.searchQuery);
  const disabledTooltip = "Filters are ignored for #number lookup";
  const patch = (p: Partial<IssueSearchValue>) => {
    const next: IssueSearchValue = { ...search, ...p };
    for (const k of Object.keys(p) as (keyof IssueSearchValue)[]) if (next[k] === undefined) delete next[k];
    apply(next);
  };
  return (
    <div className={listStyles.search}>
      <SearchTextField
        value={search.searchQuery ?? ""}
        onApply={(text) => apply(withIssueQuery(search, text))}
        loadHistory={loadIssueSearchHistory}
        formatHistory={issueSearchHistoryText}
        onSelectHistory={apply}
        ariaLabel="Search issues"
        placeholder="Title or #number"
      />
      <div className={listStyles.filterRow}>
        <QuickFilterButton
          quickItems={issueQuickFilters(login).map((q) => ({
            id: q.id,
            title: q.title,
            selected: isIssueQuickFilterSelected(search, q),
            run: () => apply(q.filter),
          }))}
          count={issueFilterCount(search)}
          onClear={() => apply({})}
        />
        <ChipsRow>
          <OptionChip
            title="State"
            options={ISSUE_STATE_OPTIONS}
            value={search.state}
            text={issueStateText}
            onChange={(state) => patch({ state })}
            disabled={exactNumber}
            disabledTooltip={disabledTooltip}
          />
          <FilterChip
            title="Author"
            value={search.author}
            onChange={(author) => patch({ author })}
            popup={(anchor, done) => <AuthorChooser anchor={anchor} done={done} />}
            disabled={exactNumber}
            disabledTooltip={disabledTooltip}
          />
          <FilterChip
            title="Label"
            value={search.label}
            onChange={(label) => patch({ label })}
            popup={(anchor, done) => <LabelChooser anchor={anchor} done={done} />}
            disabled={exactNumber}
            disabledTooltip={disabledTooltip}
          />
          <FilterChip
            title="Assignee"
            value={search.assignee}
            onChange={(assignee) => patch({ assignee })}
            popup={(anchor, done) => <AssigneeChooser anchor={anchor} done={done} />}
            disabled={exactNumber}
            disabledTooltip={disabledTooltip}
          />
          <OptionChip
            title="Sort"
            options={SORT_OPTIONS}
            value={search.sort}
            text={sortText}
            onChange={(sort) => patch({ sort })}
            disabled={exactNumber}
            disabledTooltip={disabledTooltip}
          />
        </ChipsRow>
      </div>
    </div>
  );
}

function ErrorState({ error }: { error: string }) {
  return (
    <div className={listStyles.error}>
      <EmptyState
        title="Can't load issues"
        actions={
          <button type="button" className={listStyles.emptyLink} onClick={() => void reloadIssues()}>
            <T>Retry</T>
          </button>
        }
      >
        <div className={listStyles.errorBody}>{error}</div>
      </EmptyState>
    </div>
  );
}

function IssuesListPanel() {
  const t = useTx();
  const connection = useGhRepository((s) => s.connection);
  const login = connection?.currentUser.login;
  const repoKey = connection ? repositoryKey(connection.coordinates) : undefined;
  const { search, items, loading, error, loaded, hasMore, selectedNumber } = useGhIssueList();
  const apply = useApplyIssueSearch(repoKey, login);
  const body = useRef<HTMLDivElement>(null);

  const checkScroll = useCallback(() => {
    const list = body.current?.querySelector<HTMLElement>("[role=listbox]");
    if (!list || list.offsetParent === null) return;
    if (pastThreshold(list.scrollTop, list.clientHeight, list.scrollHeight)) void loadMoreIssues();
  }, []);

  useEffect(() => {
    if (loaded && !loading && hasMore && !error) {
      const id = requestAnimationFrame(checkScroll);
      return () => cancelAnimationFrame(id);
    }
  }, [items.length, loaded, loading, hasMore, error, checkScroll]);

  if (!connection || !login || !repoKey) return null;
  const activeIndex = items.length
    ? Math.max(
        0,
        items.findIndex((i) => i.number === selectedNumber),
      )
    : -1;

  const onContextMenu = (issue: IssueRow, _i: number, e: MouseEvent) => {
    e.preventDefault();
    setSelectedIssue(issue.number);
    showContextMenu(e, contextMenu(issue, repoKey));
  };

  const empty = loading ? (
    <EmptyState title="Loading…" />
  ) : issueFilterCount(search) === 0 ? (
    <EmptyState title={t`No issues in ${connection.coordinates.name}`} />
  ) : (
    <EmptyState
      title="No issues matching filters"
      actions={
        <button type="button" className={listStyles.emptyLink} onClick={() => apply({})}>
          <T>Clear filters</T>
        </button>
      }
    />
  );

  return (
    <div className={listStyles.panel}>
      <IssueSearchPanel search={search} apply={apply} login={login} />
      <div ref={body} className={listStyles.body} onScrollCapture={checkScroll}>
        {loading && <ProgressBar className={listStyles.stripe} aria-label="Loading…" />}
        {error ? (
          <ErrorState error={error} />
        ) : (
          <List<IssueRow>
            items={items}
            getKey={(i) => String(i.number)}
            rowHeight={ROW_HEIGHT}
            activeIndex={activeIndex}
            onActiveChange={(i) => setSelectedIssue(items[i]?.number ?? null)}
            onActivate={(row, _i, e) => {
              if (e.type === "click" && (e as MouseEvent).detail !== 2) return;
              void openIssue(row);
            }}
            onContextMenu={onContextMenu}
            aria-label="GitHub Issues"
            className={listStyles.list}
            empty={empty}
            renderItem={(issue) => <IssueRowView issue={issue} />}
          />
        )}
      </div>
    </div>
  );
}

function Connected() {
  const listRef = useRef<HTMLDivElement>(null);
  useOnShown(listRef, () => {
    if (useGhIssueList.getState().loaded) void reloadIssues();
  });
  return (
    <div className={toolWindowStyles.root}>
      <div ref={listRef} className={`${toolWindowStyles.content} ${toolWindowStyles.listTab}`}>
        <IssuesListPanel />
      </div>
    </div>
  );
}

export function IssuesToolWindow() {
  return (
    <GithubConnectionGate issues>
      <Connected />
    </GithubConnectionGate>
  );
}

/** Header content: the repository tab, matching `PullRequestsTabs`. */
export function IssuesHeaderTabs() {
  const connection = useGhRepository((s) => s.connection);
  const remotes = useGhRepository((s) => s.remotes);
  if (!connection) return <TitleTab title="GitHub Issues" />;
  const repo = repositoryDisplayName(remotes, connection.coordinates);
  return (
    <Tabs
      variant="compact"
      layout="fit"
      className={toolWindowStyles.tabs}
      aria-label="GitHub Issues repository"
      activeId="list"
      onSelect={() => {}}
      items={[
        { id: "list", label: repo, verbatim: true, tooltip: nameWithOwner(connection.coordinates), closable: false },
      ]}
    />
  );
}

/** Header actions: account switcher (when multi-account), New Issue (+) and Refresh List. */
export function IssuesHeaderActions() {
  const connection = useGhRepository((s) => s.connection);
  if (!connection) return null;
  return (
    <>
      <GithubAccountBadge />
      <IconButton icon="plus" size="small" iconSize={16} action="github.issue.create" />
      <IconButton icon="refresh" size="small" iconSize={16} action="github.issue.refresh" />
    </>
  );
}
