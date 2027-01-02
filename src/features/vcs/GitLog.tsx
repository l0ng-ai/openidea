import { tx } from "@/platform/i18n";
import { isOpenable } from "@/platform/openUrl";
import { findOutputLinks } from "@/platform/outputLinks";
import { executeAction } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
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
  lazyComponent,
  Tabs,
  useFrozenWhileWindowResizes,
} from "@/ui";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { useSelectionVisibility } from "@/ui/useSelectionBoundary";
import { spanStyle } from "@/ui/ansi";
import { segmentSpans } from "@/ui/spanSegments";
import { usePaneShown } from "@/workbench/contributions";
import clsx from "clsx";
import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { tabItems, useStashTabCounts } from "./contentTabs";
import styles from "./GitLog.module.css";
import { closeSvnUpdate, isSvnUpdateTab, SvnUpdateInfo, useSvnUpdates } from "./svnUpdateInfo";

/** Closes a Subversion update's Update Info tab, showing the Log if it was shown. */
function closeSvnUpdateTab(id: string) {
  if (useGitLog.getState().tab === id) selectGitTab("log");
  closeSvnUpdate(id);
}
import { gitTabs, shownTab } from "./gitTabs";
import { BranchesPanel } from "./log/BranchesPanel";
import { CommitDetails, useDiffLocation } from "./log/CommitDetails";
import { CommitList } from "./log/CommitList";
import { FileHistoryDiffPreview } from "./log/FileHistoryDiffPreview";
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
  logBranchFilterPending,
  isLogTab,
  logState,
  refsSignature,
  reloadLog,
  selectGitTab,
  useGitLog,
} from "./logStore";
import { branchesByRepo } from "./multiRoot";
import { stripSlash } from "./model";
import { VcsLink } from "./issueLinks";
import { clearConsole, useVcsConsole, type ConsoleLine } from "./ops";
import { loadBranches, refreshNow, useAnyGit, useVcs, vcsKindOf } from "./store";
import { UnavailableReposBanner } from "./UnavailableReposBanner";

// Panels of the tabs beside the log: each loads when its tab is first selected.
const LocalChangesView = lazyComponent(() => import("./CommitView").then((m) => m.LocalChangesView));
const StashContent = lazyComponent(() => import("./CommitView").then((m) => m.StashContent));
const WorktreesPanel = lazyComponent(() => import("./WorktreesPanel").then((m) => m.WorktreesPanel));
const SvnIncomingPanel = lazyComponent(() => import("./svnIncoming").then((m) => m.SvnIncomingPanel));
const SvnWorkingCopiesPanel = lazyComponent(() => import("./svnWorkingCopies").then((m) => m.SvnWorkingCopiesPanel));

/** Tab between the log's main widgets. Fields, toolbars and the ends keep native traversal. */
function onLogTab(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "Tab" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
  const panes = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>(
      `.${styles.branchTree} [role="tree"], [data-vcs-log-commits], .${styles.fileTree} [role="tree"]`,
    ),
  );
  const index = panes.findIndex((pane) => pane === e.target);
  if (index < 0) return;
  const next = panes[index + (e.shiftKey ? -1 : 1)];
  if (!next) return;
  e.preventDefault();
  e.stopPropagation();
  next.focus({ preventScroll: true });
}

/** The Git window's tabs (they depend on the commit interface) and the one shown. */
function useGitTabs() {
  const available = useVcs((s) => s.available);
  const modal = useWorkflowSettings((s) => !s.vcs.commit.nonModal);
  const anyGit = useAnyGit();
  const hasSvn = useVcs((s) => s.roots.some((r) => s.kinds[r] === "subversion"));
  const combine = useWorkflowSettings((s) => s.vcs.git.combineStashAndShelf) && anyGit;
  const tab = useGitLog((s) => s.tab);
  const logTabs = useGitLog((s) => s.logTabs);
  const counts = useStashTabCounts(available && modal);
  const svnUpdates = useSvnUpdates((s) => s.updates);
  const tabs = gitTabs({
    modal,
    combine,
    tab,
    logTabs,
    ...counts,
    noGit: !anyGit,
    workingCopies: hasSvn,
    hasSvn,
    svnUpdates,
  });
  const shown = shownTab(tab, tabs, combine);
  return { tabs, shown, canOpenLog: available && anyGit && isLogTab(shown, logTabs) };
}

/** Tool window header: [Local Changes / Stash…] Log, log tabs, Console and Worktrees content tabs. */
export function GitTabs() {
  const available = useVcs((s) => s.available);
  const external = useGitLog((s) => s.logTabs.some((t) => t.id === s.tab && t.readOnly));
  const { tabs, shown, canOpenLog } = useGitTabs();
  const system = useConsoleSystem();
  if (!available && !external) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.headerTabs}
      activeId={shown}
      onSelect={selectGitTab}
      onClose={(id) => (isSvnUpdateTab(id) ? closeSvnUpdateTab(id) : closeLogTab(id))}
      aria-label={system === "git" ? "Git" : system === "subversion" ? "Subversion" : tx("Version Control")}
      panelIdPrefix="openidea-git"
      items={tabItems(tabs)}
      trailing={canOpenLog && <IconButton icon="plus" size="small" action="vcs.log.newTab" actionArg={shown} />}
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
        <T>The project is not a Git repository.</T>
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
      ) : shown === "console" ? (
        <ConsoleView />
      ) : shown === "incoming" ? (
        <SvnIncomingPanel />
      ) : shown === "worktrees" ? (
        <WorktreesPanel className={styles.worktrees} listClassName={styles.worktreeList} />
      ) : shown === "svnInfo" ? (
        <SvnWorkingCopiesPanel />
      ) : isSvnUpdateTab(shown) ? (
        <SvnUpdateInfo key={shown} id={shown} />
      ) : null}
      {keptLog && (
        <div
          ref={logHost}
          className={clsx(styles.logHost, !logShown && styles.logHidden)}
          inert={!logShown}
          data-kept-hidden={logShown ? undefined : ""}
        >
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
  const paneShown = usePaneShown();
  const active = (!scope || scope === shown) && paneShown;
  const version = useVcs((s) => s.version);
  const refsVersion = useVcs((s) => s.refsVersion);
  const commits = useGitLog((s) => s.commits);
  const selection = useGitLog((s) => s.selection);
  const root = useVcs((s) => s.root);
  const repo = useLogRepositories();
  const readOnly = useReadOnlyLog();
  const shallowRepo = useVcs((s) => (repo.length === 1 && s.heads[repo[0]!]?.shallow ? repo[0] : undefined));
  const unavailableRoots = useVcs((s) => s.unavailableRoots);
  const vcsLoading = useVcs((s) => s.unavailableRoots.length > 0 && s.loading);
  const remoteBusy = useVcs((s) => !!s.remoteBusy);
  const comparison = useGitLog((s) => !!s.logTabs.find((t) => t.id === (scope ?? s.shownLog))?.comparison);
  const showBranches = useLogOptions((s) => s.showBranches) && !comparison;
  const showDetails = useLogOptions((s) => s.showDetails);
  // IDEA's file history shows the file's diff beside the revisions; "Editor" opens it in a tab instead.
  const diffPreview = useLogOptions((s) => s.diffPreview);
  const diffLocation = useDiffLocation(true);
  const historyDiff = diffPreview && diffLocation !== "editor" ? diffLocation : null;
  const historyPath = useGitLog((s) => {
    const tab = s.logTabs.find((t) => t.id === (scope ?? s.shownLog));
    return tab?.kind === "history" && stripSlash(tab.target) !== tab.repo ? tab.target : null;
  });
  // History Up to Here is a file's, whatever is at its path now.
  const upToCommit = useGitLog((s) => !!s.logTabs.find((t) => t.id === (scope ?? s.shownLog))?.revision);
  const [filePath, setFilePath] = useState<string | null>(null);
  useEffect(() => {
    if (!historyPath || upToCommit) return;
    let live = true;
    void call(commands.fsEntryKind(historyPath))
      .catch(() => null)
      .then((kind) => {
        if (live) setFilePath(kind === "dir" ? null : historyPath);
      });
    return () => {
      live = false;
    };
  }, [historyPath, upToCommit]);
  const branchesLoaded = useVcs((s) => s.branchesLoaded);
  const statusLoaded = useVcs((s) => s.statusLoaded);
  const storeLoading = useVcs((s) => s.loading);
  const serverRefsKeys = useVcs((s) => s.serverRefsKeys);
  const repoRefsVersion = useVcs((s) => s.repoRefsVersion);
  const kinds = useVcs((s) => s.kinds);
  const heads = useVcs((s) => s.heads);
  const gitRepos = repo.filter((r) => (kinds[r] ?? vcsKindOf(r)) === "git");
  const trackedByServer = !readOnly && gitRepos.length > 0 && gitRepos.every((r) => serverRefsKeys[r] !== undefined);
  const serverRefsToken = trackedByServer
    ? repo
        .map((r) =>
          (kinds[r] ?? vcsKindOf(r)) === "git"
            ? `${r}:${serverRefsKeys[r]}#${repoRefsVersion[r] ?? 0}`
            : `${r}:head=${heads[r]?.head ?? ""}`,
        )
        .join("\n")
    : null;
  const repoKey = `${root ?? ""}\0${repo.join("\n")}`;
  const lastRefs = useRef<string | null>(null);
  const allRefs = useRef<string | null>(null);
  const lastServerToken = useRef<{ repoKey: string; token: string } | null>(null);
  const externalRefs = useRef<string | null>(null);
  useEffect(() => {
    if (readOnly) {
      allRefs.current = null;
      lastServerToken.current = null;
      return;
    }
    if (serverRefsToken !== null) {
      allRefs.current = null;
      const prev = lastServerToken.current;
      if (prev && prev.repoKey === repoKey && prev.token !== serverRefsToken) {
        const { branch, branches, heads } = useVcs.getState();
        lastRefs.current = refsSignature(branch, branches) + JSON.stringify(heads);
        invalidateLogDetails(repo);
        void reloadLog({ preserve: true }, scope ?? undefined);
      }
      lastServerToken.current = { repoKey, token: serverRefsToken };
      return;
    }
    lastServerToken.current = null;
    // Wait for the initial vcsRoots scan so we do not issue legacy vcsLogRefs before refsVersion arrives.
    if (!statusLoaded && storeLoading) return;
    let live = true;
    void Promise.all([
      branchesByRepo(repo),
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
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [repo, repoKey, refsVersion, serverRefsToken, readOnly, scope, statusLoaded, storeLoading]);
  useEffect(() => {
    if (!readOnly || !active) return;
    let live = true;
    let externalVersion: string | null = null;
    let refsVersionSupported = typeof commands.vcsRefsVersion === "function";
    externalRefs.current = null;
    const poll = async () => {
      if (refsVersionSupported) {
        let unsupported = false;
        const versions = await Promise.all(
          repo.map((root) =>
            call(commands.vcsRefsVersion(root)).catch(() => {
              unsupported = true;
              return null;
            }),
          ),
        );
        if (!live) return;
        if (!unsupported && versions.every((v) => v !== null)) {
          const sig = JSON.stringify(versions);
          if (externalVersion !== null && externalVersion !== sig) {
            invalidateLogDetails(repo);
            void reloadLog({ preserve: true }, scope ?? undefined);
          }
          externalVersion = sig;
          return;
        }
        if (unsupported) refsVersionSupported = false;
      }
      const refs = await Promise.all(repo.map((root) => call(commands.vcsLogRefs(root))));
      if (!live) return;
      const signature = JSON.stringify(refs);
      if (externalRefs.current !== null && externalRefs.current !== signature) {
        invalidateLogDetails(repo);
        void reloadLog({ preserve: true }, scope ?? undefined);
      }
      externalRefs.current = signature;
    };
    void poll().catch(() => undefined);
    const timer = setInterval(() => {
      void poll().catch(() => undefined);
    }, 5000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [repo, readOnly, scope, active]);

  // On mount, when the window switches to another project and when another of its
  // repositories is selected (its branches are needed to notice its refs moving).
  const mounted = useRef(false);
  useEffect(() => {
    lastRefs.current = null;
    allRefs.current = null;
    if (!scope || scope === useGitLog.getState().shownLog) initLogBranchFilter();
    const state = logState(scope ?? undefined);
    if (mounted.current || !state.loading) void reloadLog({ preserve: state.commits.length > 0 }, scope ?? undefined);
    mounted.current = true;
    // On a phone only a remembered branch needs the list, to confirm it exists; the Branches panel reads its own.
    const needed = useFormFactor.getState().formFactor !== "phone" || logBranchFilterPending();
    if (!readOnly && needed) void loadBranches(false).catch(() => undefined);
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
    if (serverRefsToken !== null) return;
    const { branch, branches, branchesLoaded } = useVcs.getState();
    if (!branchesLoaded) return;
    const refs = refsSignature(branch, branches) + JSON.stringify(useVcs.getState().heads);
    const previous = lastRefs.current;
    lastRefs.current = refs;
    if (previous !== null && previous !== refs && useGitLog.getState().commits.length)
      void reloadLog({ preserve: true });
  }, [version, active, serverRefsToken]);

  if (historyPath && (upToCommit || historyPath === filePath))
    return (
      // Its own layout per preview location, so each keeps its sizes (IDEA: vcs.history.diff.splitter.proportion).
      <SplitGroup
        key={historyDiff ?? "none"}
        orientation={historyDiff === "bottom" ? "vertical" : "horizontal"}
        id={`git-file-history-diff-${historyDiff ?? "none"}`}
        storageKey={`openidea.vcs.fileHistoryDiffSplit.${historyDiff ?? "none"}`}
        className={styles.split}
      >
        <SplitPanel id="history" style={PANE_STYLE} defaultSize="70%" minSize="25%">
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
        </SplitPanel>
        {historyDiff && (
          <>
            <SplitHandle aria-label={tx("Diff")} />
            <SplitPanel id="diff" lazy style={PANE_STYLE} defaultSize="30%" minSize="15%">
              <FileHistoryDiffPreview commits={commits} target={historyPath} />
            </SplitPanel>
          </>
        )}
      </SplitGroup>
    );

  return (
    // Its own layout without the Branches pane, so each keeps its sizes.
    <SplitGroup
      key={showBranches ? "branches" : "no-branches"}
      orientation="horizontal"
      onKeyDown={onLogTab}
      id={showBranches ? "git-log" : "git-log-no-branches"}
      storageKey={`openidea.vcs.logSplit.${comparison ? "compare" : showBranches ? "branches" : "noBranches"}.${showDetails ? "details" : "noDetails"}`}
      className={clsx(styles.split, styles.logPanes)}
    >
      {showBranches && (
        <>
          <SplitPanel id="branches" lazy style={PANE_STYLE} defaultSize="18%" minSize="120px">
            <BranchesPanel />
          </SplitPanel>
          <SplitHandle />
        </>
      )}
      <SplitPanel id="commits" first style={PANE_STYLE} defaultSize="54%" minSize="25%">
        <div className={styles.log}>
          <FilterBar />
          {!readOnly && repo.length > 0 && <UnavailableReposBanner />}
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
          {!readOnly && repo.length === 0 && unavailableRoots.length > 0 ? (
            <EmptyState
              icon="warning"
              title={unavailableRoots.length > 1 ? "Repositories are unavailable" : "Repository is unavailable"}
              actions={
                <>
                  <Button
                    disabled={vcsLoading}
                    onClick={() => {
                      void refreshNow();
                      // Drops worktrees Git removed; the backend's VcsChanged refreshes again when it does.
                      void call(commands.vcsRefreshRoots()).catch(() => undefined);
                      void executeAction("project.refresh");
                    }}
                  >
                    <T>Retry</T>
                  </Button>
                  <Button variant="ghost" onClick={() => void executeAction("file.settings", "vcs.mappings")}>
                    <T>Directory Mappings…</T>
                  </Button>
                </>
              }
            >
              <T>
                {unavailableRoots.length > 1
                  ? "Make sure the repository directories are accessible and retry."
                  : "Make sure the repository directory is accessible and retry."}
              </T>
            </EmptyState>
          ) : (
            <CommitList />
          )}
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

/** The systems whose commands the console shows: the project's roots' (IntelliJ's console names none). */
function useConsoleSystem(): "git" | "subversion" | "mixed" {
  return useVcs((s) => {
    const kinds = new Set(s.roots.map((root) => s.kinds[root] ?? "git"));
    if (kinds.size > 1) return "mixed";
    return kinds.has("subversion") ? "subversion" : kinds.has("git") || !kinds.size ? "git" : "mixed";
  });
}

/** Console lines are immutable. Only scan newly appended output for web links. */
const ConsoleText = memo(function ConsoleText({ line }: { line: ConsoleLine }) {
  const { text, spans } = line;
  const links = text.includes("://")
    ? findOutputLinks(text).filter((link) => link.kind === "url" && isOpenable(link.url))
    : [];
  if (!spans && !links.length) return text;
  const parts = segmentSpans(spans ?? [{ text }], links);
  return parts.map(({ text: part, style, link }, i) => {
    if (link?.kind === "url") {
      // An ANSI colour change inside a URL must not create a second focus or click target.
      if (parts[i - 1]?.link === link) return null;
      return <VcsLink key={link.start} url={link.url} text={link.url} />;
    }
    // A background alone keeps the default foreground even on an error line.
    return (
      <span
        // oxlint-disable-next-line react/no-array-index-key -- positions in an immutable line are stable
        key={`text-${i}`}
        style={style.bg && !style.fg ? { ...spanStyle(style), color: "var(--fg)" } : spanStyle(style)}
      >
        {part}
      </span>
    );
  });
});

function ConsoleView() {
  const lines = useVcsConsole((s) => s.lines);
  const system = useConsoleSystem();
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
        aria-label={
          system === "git"
            ? tx("Git console")
            : system === "subversion"
              ? tx("Subversion console")
              : tx("Version control console")
        }
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
        }}
      >
        {!lines.length && (
          <div className={styles.muted}>
            {system === "git" ? (
              <T>Git commands run by the IDE appear here.</T>
            ) : system === "subversion" ? (
              <T>Subversion commands run by the IDE appear here.</T>
            ) : (
              <T>Version control commands run by the IDE appear here.</T>
            )}
          </div>
        )}
        {lines.map((l) => (
          <div key={l.id} className={clsx(styles.line, styles[`line-${l.kind}`])}>
            {l.kind === "cmd" && (
              <span className={styles.time}>{new Date(l.time).toLocaleTimeString(undefined, { hour12: false })} </span>
            )}
            <ConsoleText line={l} />
          </div>
        ))}
      </div>
    </div>
  );
}
