import { tx } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import {
  Button,
  EmptyState,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Tabs,
  useFrozenWhileWindowResizes,
} from "@/ui";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { useSelectionVisibility } from "@/ui/useSelectionBoundary";
import { spanStyle } from "@/ui/ansi";
import clsx from "clsx";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LocalChangesView, StashContent, tabItems, useStashTabCounts } from "./CommitView";
import styles from "./GitLog.module.css";
import { WorktreesPanel } from "./WorktreesPanel";
import { gitTabs, shownTab } from "./gitTabs";
import { BranchesPanel } from "./log/BranchesPanel";
import { CommitDetails } from "./log/CommitDetails";
import { CommitList } from "./log/CommitList";
import { FilterBar } from "./log/FilterBar";
import { useLogRepositories, useReadOnlyLog } from "./log/logHooks";
import { PANE_STYLE } from "./log/shared";
import { LogIdContext } from "./logContext";
import { invalidateLogDetails } from "./logDetails";
import { useLogOptions } from "./logOptions";
import { LogScope } from "./LogScope";
import {
  closeLogTab,
  initLogBranchFilter,
  isLogTab,
  logState,
  refsSignature,
  reloadLog,
  selectGitTab,
  useGitLog,
} from "./logStore";
import { branchesByRepo } from "./multiRoot";
import { stripSlash } from "./model";
import { clearConsole, useVcsConsole } from "./ops";
import { hasSvnRepos, isSvnOnly, loadBranches, repoKind, useVcs } from "./store";
import { SvnBranchesPane, SvnIncomingPanel, SvnWorkingCopiesPanel } from "./svn";

/** The Git window's tabs (they depend on the commit interface) and the one shown. */
function useGitTabs() {
  const available = useVcs((s) => s.available);
  const hasSvn = useVcs((s) => hasSvnRepos(s));
  const svnOnly = useVcs((s) => isSvnOnly(s));
  const modal = useWorkflowSettings((s) => !s.vcs.commit.nonModal);
  const combine = useWorkflowSettings((s) => s.vcs.git.combineStashAndShelf);
  const tab = useGitLog((s) => s.tab);
  const logTabs = useGitLog((s) => s.logTabs);
  const counts = useStashTabCounts(available && modal);
  const tabs = gitTabs({ modal, combine, tab, logTabs, hasSvn, isSvnOnly: svnOnly, ...counts });
  return { tabs, shown: shownTab(tab, tabs, combine, svnOnly) };
}

/** Tool window header: [Local Changes / Stash…] Log, log tabs, Console and Worktrees content tabs. */
export function GitTabs() {
  const available = useVcs((s) => s.available);
  const external = useGitLog((s) => s.logTabs.some((t) => t.id === s.tab && t.readOnly));
  const { tabs, shown } = useGitTabs();
  if (!available && !external) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.headerTabs}
      activeId={shown}
      onSelect={selectGitTab}
      onClose={closeLogTab}
      aria-label="Git"
      panelIdPrefix="openidea-git"
      items={tabItems(tabs)}
    />
  );
}

export function GitToolWindow() {
  const { shown } = useGitTabs();
  const available = useVcs((s) => s.available);
  const external = useGitLog((s) => s.logTabs.some((t) => t.id === s.tab && t.readOnly));
  // The log's rows, graph and branch tree are too much for WebKit to relayout at every step of a
  // window drag; they follow the window once it stops.
  const root = useRef<HTMLDivElement>(null);
  useFrozenWhileWindowResizes(root);
  // The last log tab shown stays mounted (hidden, keeping its layout) while another tab is shown,
  // so switching back to it neither rebuilds its rows, graph and branch tree nor reloads it.
  const logTabs = useGitLog((s) => s.logTabs);
  const logShown = isLogTab(shown, logTabs);
  const [lastLog, setLastLog] = useState<string | null>(null);
  if (logShown && lastLog !== shown) setLastLog(shown);
  const keptLog = logShown ? shown : lastLog && isLogTab(lastLog, logTabs) ? lastLog : null;
  const logHost = useRef<HTMLDivElement>(null);
  useSelectionVisibility(logHost, !!keptLog && (available || external));
  if (!available && !external)
    return (
      <EmptyState title="Version control is not configured">
        <T>The project is not under version control.</T>
      </EmptyState>
    );
  return (
    <div
      ref={root}
      className={styles.root}
      role="tabpanel"
      id={`openidea-git-panel-${shown}`}
      aria-labelledby={`openidea-git-tab-${shown}`}
    >
      {shown === "changes" ? (
        <LocalChangesView />
      ) : shown === "shelf" || shown === "stashes" ? (
        <StashContent tab={shown} toolWindow="git" />
      ) : shown === "incoming" ? (
        <SvnIncomingPanel />
      ) : shown === "workingCopies" ? (
        <SvnWorkingCopiesPanel />
      ) : shown === "console" ? (
        <ConsoleView />
      ) : shown === "worktrees" ? (
        <WorktreesPanel className={styles.worktrees} listClassName={styles.worktreeList} />
      ) : null}
      {keptLog && (
        <div ref={logHost} className={clsx(styles.logHost, !logShown && styles.logHidden)} inert={!logShown}>
          {/* Each log tab has its own view (its filters and commits are swapped into the store). */}
          <LogScope id={keptLog}>
            <LogView key={keptLog} />
          </LogScope>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Log

export function LogView() {
  const scope = useContext(LogIdContext);
  const shown = useGitLog((s) => s.shownLog);
  const active = !scope || scope === shown;
  const version = useVcs((s) => s.version);
  const commits = useGitLog((s) => s.commits);
  const selection = useGitLog((s) => s.selection);
  const root = useVcs((s) => s.root);
  const repo = useLogRepositories();
  const readOnly = useReadOnlyLog();
  const shallowRepo = useVcs((s) => (repo.length === 1 && s.heads[repo[0]!]?.shallow ? repo[0] : undefined));
  const remoteBusy = useVcs((s) => !!s.remoteBusy);
  const comparison = useGitLog((s) => !!s.logTabs.find((t) => t.id === (scope ?? s.shownLog))?.comparison);
  const showBranches = useLogOptions((s) => s.showBranches) && !comparison;
  const filters = useGitLog((s) => s.filters);
  const scopedRepos = filters.repositories?.length ? filters.repositories : repo;
  const gitInLog = scopedRepos.some((r) => repoKind(r) !== "svn");
  const svnInLog = scopedRepos.some((r) => repoKind(r) === "svn");
  const svnOnly = useVcs((s) => isSvnOnly(s)) || (scopedRepos.length > 0 && !gitInLog && svnInLog);
  const [branchPaneMode, setBranchPaneMode] = useState<"git" | "svn">("git");
  const showDetails = useLogOptions((s) => s.showDetails);
  const historyPath = useGitLog((s) => {
    const tab = s.logTabs.find((t) => t.id === (scope ?? s.shownLog));
    return tab?.kind === "history" && stripSlash(tab.target) !== tab.repo ? tab.target : null;
  });
  const [filePath, setFilePath] = useState<string | null>(null);
  useEffect(() => {
    if (!historyPath) return;
    let live = true;
    void call(commands.fsEntryKind(historyPath))
      .catch(() => null)
      .then((kind) => {
        if (live) setFilePath(kind === "dir" ? null : historyPath);
      });
    return () => {
      live = false;
    };
  }, [historyPath]);
  const branchesLoaded = useVcs((s) => s.branchesLoaded);
  const lastRefs = useRef<string | null>(null);
  const allRefs = useRef<string | null>(null);
  const externalRefs = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    const gitLogRoots = repo.filter((r) => repoKind(r) !== "svn");
    void Promise.all([
      branchesByRepo(gitLogRoots),
      Promise.all(repo.map(async (root) => [root, await call(commands.vcsLogRefs(root))] as const)),
    ])
      .then(([all, refs]) => {
        if (!live) return;
        const signature = JSON.stringify([all, refs]);
        if (allRefs.current !== null && allRefs.current !== signature) {
          invalidateLogDetails(repo);
          void reloadLog({ preserve: true }, scope ?? undefined);
        }
        allRefs.current = signature;
        if (readOnly) externalRefs.current = JSON.stringify(refs.map(([, value]) => value));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [repo, version, readOnly, scope]);
  useEffect(() => {
    if (!readOnly) return;
    let live = true;
    const timer = setInterval(() => {
      void Promise.all(repo.map((root) => call(commands.vcsLogRefs(root))))
        .then((refs) => {
          if (!live) return;
          const signature = JSON.stringify(refs);
          if (externalRefs.current && externalRefs.current !== signature) {
            invalidateLogDetails(repo);
            void reloadLog({ preserve: true }, scope ?? undefined);
          }
          externalRefs.current = signature;
        })
        .catch(() => undefined);
    }, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [repo, readOnly, scope]);

  // On mount, when the window switches to another project and when another of its
  // repositories is selected (its branches are needed to notice its refs moving).
  const mounted = useRef(false);
  useEffect(() => {
    lastRefs.current = null;
    allRefs.current = null;
    const state = logState(scope ?? undefined);
    if (mounted.current || !state.loading) void reloadLog({ preserve: state.commits.length > 0 }, scope ?? undefined);
    mounted.current = true;
    if (!readOnly) void loadBranches().catch(() => undefined);
  }, [root, repo, readOnly, scope]);

  // Once the repository's branches are known, settle the branch filter (the
  // remembered refs, else the current branch) and load the log with it.
  useEffect(() => {
    if (!active) return;
    if (!branchesLoaded) return;
    // The refs the log is loaded with, so the first checkout or commit after this reloads it.
    const { branch, branches } = useVcs.getState();
    lastRefs.current = refsSignature(branch, branches) + JSON.stringify(useVcs.getState().heads);
    const settled = initLogBranchFilter();
    const { commits, loading } = useGitLog.getState();
    if (settled || (!commits.length && !loading)) void reloadLog();
  }, [root, repo, branchesLoaded, active]);

  // HEAD or a branch tip moved (commit, undo, reset, rebase, fetch…): reload (keeps the selection).
  useEffect(() => {
    if (!active) return;
    const { branch, branches, branchesLoaded } = useVcs.getState();
    if (!branchesLoaded) return;
    const refs = refsSignature(branch, branches) + JSON.stringify(useVcs.getState().heads);
    const previous = lastRefs.current;
    lastRefs.current = refs;
    if (previous !== null && previous !== refs && useGitLog.getState().commits.length)
      void reloadLog({ preserve: true });
  }, [version, active]);

  if (historyPath && historyPath === filePath)
    return (
      <div className={styles.log}>
        <FilterBar fileHistory />
        <SplitGroup
          orientation="vertical"
          id="git-file-history"
          storageKey={`openidea.vcs.fileHistorySplit.${showDetails ? "details" : "noDetails"}`}
          className={styles.split}
        >
          <SplitPanel id="revisions" defaultSize="70%" minSize="25%">
            <CommitList fileHistory />
          </SplitPanel>
          {showDetails && (
            <>
              <SplitHandle aria-label={tx("Details")} />
              <SplitPanel id="details" defaultSize="30%" minSize="20%">
                <CommitDetails key={selection.join(" ") || "none"} commits={commits} fileHistory />
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    );

  return (
    // Its own layout without the Branches pane, so each keeps its sizes.
    <SplitGroup
      key={showBranches ? "branches" : "no-branches"}
      orientation="horizontal"
      id={showBranches ? "git-log" : "git-log-no-branches"}
      storageKey={`openidea.vcs.logSplit.${comparison ? "compare" : showBranches ? "branches" : "noBranches"}.${showDetails ? "details" : "noDetails"}`}
      className={styles.split}
    >
      {showBranches && (
        <>
          <SplitPanel id="branches" style={PANE_STYLE} defaultSize="18%" minSize="120px">
            {svnOnly ? (
              <SvnBranchesPane />
            ) : gitInLog && svnInLog ? (
              <div className={styles.branchesWrap}>
                <div className={styles.branchModeBar} role="tablist" aria-label={tx("VCS branches")}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={branchPaneMode === "git"}
                    className={clsx(styles.branchModeBtn, branchPaneMode === "git" && styles.branchModeActive)}
                    onClick={() => setBranchPaneMode("git")}
                  >
                    <T>Git</T>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={branchPaneMode === "svn"}
                    className={clsx(styles.branchModeBtn, branchPaneMode === "svn" && styles.branchModeActive)}
                    onClick={() => setBranchPaneMode("svn")}
                  >
                    <T>Subversion</T>
                  </button>
                </div>
                {branchPaneMode === "svn" ? <SvnBranchesPane /> : <BranchesPanel />}
              </div>
            ) : (
              <BranchesPanel />
            )}
          </SplitPanel>
          <SplitHandle />
        </>
      )}
      <SplitPanel id="commits" style={PANE_STYLE} defaultSize="54%" minSize="25%">
        <div className={styles.log}>
          <FilterBar />
          {!readOnly && shallowRepo && (
            <div className={styles.shallowHistory}>
              <T>This repository is a shallow clone.</T>
              <Button
                variant="ghost"
                disabled={remoteBusy}
                onClick={() => void executeAction("vcs.unshallow", { repo: shallowRepo })}
              >
                Fetch Full History
              </Button>
            </div>
          )}
          <CommitList />
        </div>
      </SplitPanel>
      {showDetails && (
        <>
          <SplitHandle />
          <SplitPanel id="details" style={PANE_STYLE} defaultSize="28%" minSize="15%">
            <CommitDetails key={selection.join(" ") || "none"} commits={commits} />
          </SplitPanel>
        </>
      )}
    </SplitGroup>
  );
}

// ---------------------------------------------------------------------------
// Console

function ConsoleView() {
  const lines = useVcsConsole((s) => s.lines);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div className={styles.consoleWrap}>
      <div className={styles.consoleBar}>
        <IconButton icon="trash" title="Clear All" size="small" onClick={clearConsole} />
      </div>
      <div
        ref={ref}
        className={styles.console}
        tabIndex={0}
        role="log"
        onKeyDown={copySelectionOnKeyDown}
        aria-label={tx("Git console")}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
        }}
      >
        {!lines.length && (
          <div className={styles.muted}>
            <T>Version control commands run by the IDE appear here.</T>
          </div>
        )}
        {lines.map((l) => (
          <div key={l.id} className={clsx(styles.line, styles[`line-${l.kind}`])}>
            {l.kind === "cmd" && (
              <span className={styles.time}>{new Date(l.time).toLocaleTimeString(undefined, { hour12: false })} </span>
            )}
            {l.spans
              ? l.spans.map((s, i) => (
                  // A background without a colour of its own keeps the default text colour, as in
                  // a terminal, not the red of an error line.
                  <span
                    // oxlint-disable-next-line react/no-array-index-key -- ANSI spans repeat; position in an immutable line is stable
                    key={i}
                    style={s.bg && !s.fg ? { ...spanStyle(s), color: "var(--fg)" } : spanStyle(s)}
                  >
                    {s.text}
                  </span>
                ))
              : l.text}
          </div>
        ))}
      </div>
    </div>
  );
}
