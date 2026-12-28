/**
 * Session Pull Requests and Resources (created Issues, Websites, Files) surfaced as compact
 * controls in the session header instead of stacked pills above the composer.
 * References (mentioned issues/commits/discussions) are no longer auto-collected as pills.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentEntry, AgentTask, PullRequestSummary } from "@/bindings";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { openWithSystemApp } from "@/platform/fileManager";
import { tx, useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { editorService, notifications, usePaneShown } from "@/workbench/contributions";
import { Icon, IconButton, Popup, copyText, fileIconName, type IconName } from "@/ui";
import { branchPrRefresh, concernsRepo } from "./branchPrRefresh";
import { mentionOf, type FileRef } from "./composerModel";
import { useAgentsHomeDir } from "./home";
import {
  knownGitVcsRoots,
  originRemoteUrl,
  ownerRepoRoot,
  resetOriginRemoteCacheForTests,
  type GitVcsRoot,
} from "./originRemote";
import { branchLabel, isBusy } from "./model";
import { isWorktreeSession } from "./worktreePath";
import {
  collectGhCdDirs,
  extractSessionAssets,
  isFeatureBranch,
  loadTaskDismissed,
  parseRemoteCoordinates,
  saveTaskDismissed,
  type RemoteItemMeta,
  type SessionArtifact,
  type SessionIssue,
  type SessionPullRequest,
} from "./sessionAssetsModel";
import {
  fetchGithubMeta,
  getResolvedMeta,
  issueIcon,
  openGithubItem,
  prIcon,
  resetGithubMetaCacheForTests,
  snapshotResolvedMeta,
} from "./ghMeta";
import { composerDraft, updateComposer, useAgents } from "./store";
import styles from "./SessionAssets.module.css";

const MAX_REMOTE_FETCHES = 10;
const NO_BRANCH_PRS: readonly PullRequestSummary[] = [];
/** Minimum interval between asset rescans while text/tool output streams in place. */
const STREAM_ASSET_SCAN_MS = 1000;

type CategoryId = "prs" | "resources";

interface PopupItem {
  key: string;
  icon: IconName;
  idLabel?: string;
  title: string;
  tooltip: string;
  copyValue: string;
  isFile?: boolean;
  onOpen: () => void;
  onInsert: () => void;
}

interface PopupSection {
  id: string;
  header: string;
  items: PopupItem[];
}

export function resetSessionAssetsCacheForTests() {
  resetGithubMetaCacheForTests();
  resetOriginRemoteCacheForTests();
}

async function openFileArtifact(artifact: Extract<SessionArtifact, { kind: "file" }>) {
  try {
    if (artifact.externalBinary && (await openWithSystemApp(artifact.path))) return;
    await editorService().openFile(artifact.path, { focus: true });
  } catch (error) {
    notifications().notify({
      level: "warning",
      title: tx`Cannot open file`,
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

function insertTextIntoComposer(taskId: string, token: string, fileRef?: FileRef) {
  const current = composerDraft(taskId);
  const glue = current.text && !/\s$/.test(current.text) ? " " : "";
  const files =
    fileRef && !current.files.some((f) => f.path === fileRef.path) ? [...current.files, fileRef] : current.files;
  updateComposer(taskId, {
    text: `${current.text}${glue}${token} `,
    files,
  });
}

export interface SessionAssetsProps {
  task: AgentTask;
  entries: readonly AgentEntry[] | null;
  /** Bumped when `entries` was grown in place (streamed text). */
  entriesRevision?: number;
  head: string | null;
  onFocusComposer?: () => void;
  /** Popup placement when rendered inside the session header (default) vs above the composer. */
  placement?: "bottom-end" | "top-start";
}

/** Subscribes to in-place entry revisions only for this popover while its tab is shown. */
export function LiveSessionAssets(props: SessionAssetsProps) {
  const shown = usePaneShown();
  const held = useRef<number | null>(null);
  const liveRevision = useAgents((s) => {
    if (shown || held.current === null) held.current = s.entryRevisions.get(props.task.id) ?? 0;
    return held.current;
  });
  return <SessionAssets {...props} entriesRevision={props.entriesRevision ?? liveRevision} />;
}

export function SessionAssets({
  task,
  entries,
  entriesRevision = 0,
  head,
  onFocusComposer,
  placement = "bottom-end",
}: SessionAssetsProps) {
  const tx = useTx();
  const workspace = useProject((s) => !!s.project?.workspace);
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const legacyRepoRoot = workspace ? (task.projectRoot ?? projectRoot) : null;
  const windowRoot = projectRoot ?? task.projectRoot ?? task.cwd;
  const busy = isBusy(task.status);

  // `undefined`: loading VCS roots; `null`: `vcsRoots` unavailable (legacy fallback).
  const [gitRoots, setGitRoots] = useState<readonly GitVcsRoot[] | null | undefined>(() =>
    isTauri() ? undefined : null,
  );
  const [legacyRemoteUrl, setLegacyRemoteUrl] = useState<string | null>(null);
  const [repoRemotes, setRepoRemotes] = useState<ReadonlyMap<string, string | null> | undefined>(undefined);
  const [branchPrs, setBranchPrs] = useState<readonly PullRequestSummary[]>([]);
  const [remoteMeta, setRemoteMeta] = useState<ReadonlyMap<string, RemoteItemMeta>>(snapshotResolvedMeta);
  const [dismissedState, setDismissedState] = useState<{ taskId: string; keys: Set<string> }>(() => ({
    taskId: task.id,
    keys: loadTaskDismissed(task.id),
  }));
  const dismissed = useMemo(
    () => (dismissedState.taskId === task.id ? dismissedState.keys : loadTaskDismissed(task.id)),
    [dismissedState, task.id],
  );
  const [openCategory, setOpenCategory] = useState<CategoryId | null>(null);

  const prsAnchor = useRef<HTMLButtonElement>(null);
  const resourcesAnchor = useRef<HTMLButtonElement>(null);

  const home = useAgentsHomeDir();

  const [settledRevision, setSettledRevision] = useState(entriesRevision);
  const latestRevision = useRef(entriesRevision);
  useEffect(() => {
    latestRevision.current = entriesRevision;
  }, [entriesRevision]);
  const pendingScan = busy && entriesRevision !== settledRevision;
  useEffect(() => {
    if (!pendingScan) return;
    const timer = window.setTimeout(() => setSettledRevision(latestRevision.current), STREAM_ASSET_SCAN_MS);
    return () => window.clearTimeout(timer);
  }, [pendingScan]);
  const effectiveRevision = busy ? settledRevision : entriesRevision;

  // Discover the window's Git roots so a non-git parent folder with multiple sibling repos
  // never falls back to `repos.primary()`.
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const load = () => {
      void knownGitVcsRoots(windowRoot).then((roots) => {
        if (alive) setGitRoots(roots);
      });
    };
    load();
    const offRoots = typeof onIdeEvent === "function" ? onIdeEvent("projectRootsChanged", load) : () => {};
    const offVcs = typeof onIdeEvent === "function" ? onIdeEvent("vcsChanged", load) : () => {};
    return () => {
      alive = false;
      offRoots();
      offVcs();
    };
  }, [windowRoot]);

  const rootPaths = useMemo(() => (gitRoots ? gitRoots.map((r) => r.root) : null), [gitRoots]);
  const isWorktree = isWorktreeSession(task, windowRoot);
  const taskRepoRoot = useMemo(() => {
    if (gitRoots === undefined) return undefined;
    if (gitRoots === null) return legacyRepoRoot;
    if (rootPaths!.length === 0) return null;
    if (rootPaths!.length === 1) return rootPaths![0]!;
    return ownerRepoRoot(task.cwd, rootPaths!) ?? (isWorktree ? ownerRepoRoot(task.projectRoot, rootPaths!) : null);
  }, [gitRoots, isWorktree, legacyRepoRoot, rootPaths, task.cwd, task.projectRoot]);

  const canQueryTaskRepo = gitRoots === null || (gitRoots !== undefined && taskRepoRoot !== null);
  const activeBranch = useMemo(() => {
    if (isWorktree) return branchLabel(task.branch) || task.branch;
    if (gitRoots === undefined) return null;
    if (gitRoots === null) return head;
    if (!taskRepoRoot) return null;
    const matched = gitRoots.find((r) => r.root === taskRepoRoot);
    return matched && matched.head !== undefined ? matched.head : head;
  }, [gitRoots, head, isWorktree, task.branch, taskRepoRoot]);

  const cdDirs = useMemo(
    () => collectGhCdDirs(entries, task.cwd, home),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `effectiveRevision` marks settled in-place appends
    [entries, effectiveRevision, task.cwd, home],
  );

  const neededRootsKey = useMemo(() => {
    if (!rootPaths) return null;
    const roots = new Set<string>();
    if (taskRepoRoot) roots.add(taskRepoRoot);
    for (const dir of cdDirs) {
      const owner = ownerRepoRoot(dir, rootPaths);
      if (owner) roots.add(owner);
    }
    return [...roots].sort().join("\0");
  }, [cdDirs, rootPaths, taskRepoRoot]);

  // Read `origin` (with any `~/.ssh/config` host alias resolved) only for the task's own repo
  // and any window repo targeted by a leading `cd <path> && gh …` command.
  useEffect(() => {
    if (!isTauri() || gitRoots === undefined) return;
    let alive = true;
    if (gitRoots === null) {
      setRepoRemotes(undefined);
      void originRemoteUrl(legacyRepoRoot).then((url) => {
        if (alive) setLegacyRemoteUrl(url);
      });
      return () => {
        alive = false;
      };
    }
    const roots = neededRootsKey ? neededRootsKey.split("\0") : [];
    if (!roots.length) {
      setRepoRemotes(undefined);
      return;
    }
    void Promise.all(roots.map(async (root) => [root, await originRemoteUrl(root)] as const)).then((pairs) => {
      if (alive) setRepoRemotes(new Map<string, string | null>(pairs));
    });
    return () => {
      alive = false;
    };
  }, [gitRoots, legacyRepoRoot, neededRootsKey, task.id]);

  const effectiveRepoRemotes = useMemo(() => {
    if (!gitRoots) return undefined;
    const map = new Map<string, string | null>();
    if (neededRootsKey) {
      for (const root of neededRootsKey.split("\0")) map.set(root, repoRemotes?.get(root) ?? null);
    }
    return map;
  }, [gitRoots, neededRootsKey, repoRemotes]);

  const remoteUrl =
    gitRoots === undefined
      ? null
      : gitRoots === null
        ? legacyRemoteUrl
        : taskRepoRoot
          ? (effectiveRepoRemotes?.get(taskRepoRoot) ?? null)
          : null;

  // Read through a ref: `rootPaths` is rebuilt on every `vcsChanged`, and as a dependency of
  // the effect below it would restart it, and so read at once, on each event.
  const knownRoots = useRef(rootPaths);
  useEffect(() => {
    knownRoots.current = rootPaths;
  }, [rootPaths]);

  // Discover PRs opened from the session's current feature branch (`head:<branch>`).
  useEffect(() => {
    if (!isTauri() || !canQueryTaskRepo || !isFeatureBranch(activeBranch)) return;
    const repo = taskRepoRoot ?? null;
    let alive = true;
    const loadBranchPrs = () =>
      call(
        commands.ghPrList(repo, {
          state: "all",
          authorMe: false,
          reviewRequested: false,
          assigneeMe: false,
          search: `head:${activeBranch}`,
          limit: 5,
        }),
      )
        .then((list) => {
          if (alive) setBranchPrs(list);
        })
        .catch(() => {
          if (alive) setBranchPrs([]);
        });
    const refresh = branchPrRefresh(loadBranchPrs);
    refresh.now();
    const off =
      typeof onIdeEvent === "function"
        ? onIdeEvent("vcsChanged", (e) => {
            if (concernsRepo(e.root, repo, knownRoots.current, windowRoot)) refresh.schedule();
          })
        : () => {};
    return () => {
      alive = false;
      off();
      refresh.dispose();
    };
  }, [canQueryTaskRepo, taskRepoRoot, activeBranch, busy, windowRoot]);

  const effectiveBranchPrs = canQueryTaskRepo && isFeatureBranch(activeBranch) ? branchPrs : NO_BRANCH_PRS;

  const assets = useMemo(
    () =>
      extractSessionAssets({
        task,
        entries,
        home,
        remoteUrl,
        repoRemotes: effectiveRepoRemotes,
        branchPullRequests: effectiveBranchPrs,
        remoteMeta,
        dismissed,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `effectiveRevision` marks settled in-place appends
    [
      task,
      entries,
      effectiveRevision,
      home,
      remoteUrl,
      effectiveRepoRemotes,
      effectiveBranchPrs,
      remoteMeta,
      dismissed,
    ],
  );

  const githubRepoToRoot = useMemo(() => {
    const map = new Map<string, string>();
    if (!effectiveRepoRemotes) return map;
    for (const [root, url] of effectiveRepoRemotes) {
      const parsed = parseRemoteCoordinates(url);
      if (parsed?.kind === "github") map.set(parsed.repo.toLowerCase(), root);
    }
    return map;
  }, [effectiveRepoRemotes]);

  const prCount = assets.pullRequests.length;
  const resourceCount = assets.createdIssues.length + assets.artifacts.length;
  const activeCategory =
    (openCategory === "prs" && prCount > 0) || (openCategory === "resources" && resourceCount > 0)
      ? openCategory
      : null;

  // Enrich GitHub PRs and Issues whose title or state wasn't present in the conversation text,
  // only when their popup is open or a single PR's state/title is shown directly on the pill.
  useEffect(() => {
    if (!isTauri() || gitRoots === undefined) return;
    const enrichPrs = activeCategory === "prs" || assets.pullRequests.length === 1;
    const enrichIssues = activeCategory === "resources";
    if (!enrichPrs && !enrichIssues) return;
    let alive = true;
    const targets: Array<{ key: string; repo: string; kind: "pr" | "issue"; number: number }> = [];
    if (enrichPrs) {
      for (const pr of assets.pullRequests) {
        if (pr.githubRepo && (!pr.hasExplicitTitle || !pr.hasExplicitState) && getResolvedMeta(pr.key) === undefined) {
          targets.push({ key: pr.key, repo: pr.githubRepo, kind: "pr", number: pr.number });
        }
      }
    }
    if (enrichIssues) {
      for (const issue of assets.createdIssues) {
        if (
          issue.githubRepo &&
          issue.number !== null &&
          (!issue.hasExplicitTitle || !issue.hasExplicitState) &&
          getResolvedMeta(issue.key) === undefined
        ) {
          targets.push({ key: issue.key, repo: issue.githubRepo, kind: "issue", number: issue.number });
        }
      }
    }
    const batch = targets.slice(0, MAX_REMOTE_FETCHES);
    if (!batch.length) return;
    const fallbackRepo = taskRepoRoot ?? null;
    void Promise.all(
      batch.map((t) =>
        fetchGithubMeta(githubRepoToRoot.get(t.repo.toLowerCase()) ?? fallbackRepo, t.key, t.repo, t.kind, t.number),
      ),
    ).then((results) => {
      if (alive && results.some((r) => r !== null)) {
        setRemoteMeta(snapshotResolvedMeta());
      }
    });
    return () => {
      alive = false;
    };
  }, [activeCategory, assets.pullRequests, assets.createdIssues, gitRoots, githubRepoToRoot, taskRepoRoot]);

  const dismissItem = useCallback(
    (key: string) => {
      const next = new Set(dismissed);
      next.add(key);
      saveTaskDismissed(task.id, next);
      setDismissedState({ taskId: task.id, keys: next });
    },
    [dismissed, task.id],
  );

  const insertAndFocus = useCallback(
    (token: string, fileRef?: FileRef) => {
      insertTextIntoComposer(task.id, token, fileRef);
      setOpenCategory(null);
      onFocusComposer?.();
    },
    [task.id, onFocusComposer],
  );

  const currentOwnerRepo = useMemo(() => {
    const parsed = parseRemoteCoordinates(remoteUrl);
    return parsed?.kind === "github" ? parsed.repo : null;
  }, [remoteUrl]);

  const prItem = (pr: SessionPullRequest): PopupItem => ({
    key: pr.key,
    icon: prIcon(pr.state),
    idLabel: pr.idLabel,
    title: pr.title,
    tooltip: `${pr.repo}${pr.idLabel} — ${pr.title}\n${pr.url}`,
    copyValue: pr.url,
    onOpen: () => {
      setOpenCategory(null);
      void openGithubItem({ kind: "pr", number: pr.number, ownerRepo: pr.githubRepo, url: pr.url }, currentOwnerRepo);
    },
    onInsert: () => insertAndFocus(pr.url),
  });

  const issueItem = (issue: SessionIssue): PopupItem => ({
    key: issue.key,
    icon: issueIcon(issue.state),
    idLabel: issue.idLabel,
    title: issue.title,
    tooltip: `${issue.repo}${issue.number !== null ? issue.idLabel : ` ${issue.idLabel}`} — ${issue.title}\n${issue.url}`,
    copyValue: issue.url,
    onOpen: () => {
      setOpenCategory(null);
      if (issue.number !== null) {
        void openGithubItem(
          { kind: "issue", number: issue.number, ownerRepo: issue.githubRepo, url: issue.url },
          currentOwnerRepo,
        );
      } else {
        void openExternalUrl(issue.url);
      }
    },
    onInsert: () => insertAndFocus(issue.url),
  });

  const artifactItem = (artifact: SessionArtifact): PopupItem => {
    if (artifact.kind === "website") {
      return {
        key: artifact.key,
        icon: "web",
        title: artifact.title,
        tooltip: `${artifact.title}\n${artifact.url}`,
        copyValue: artifact.url,
        onOpen: () => {
          setOpenCategory(null);
          void openExternalUrl(artifact.url);
        },
        onInsert: () => insertAndFocus(artifact.url),
      };
    }
    const canMention = !!artifact.rel && !/\s/.test(artifact.rel);
    return {
      key: artifact.key,
      icon: fileIconName(artifact.name, artifact.path),
      title: artifact.name,
      tooltip: artifact.path,
      copyValue: artifact.path,
      isFile: true,
      onOpen: () => {
        setOpenCategory(null);
        void openFileArtifact(artifact);
      },
      onInsert: () =>
        canMention
          ? insertAndFocus(mentionOf(artifact.rel!), { path: artifact.path, rel: artifact.rel! })
          : insertAndFocus(artifact.path),
    };
  };

  if (prCount === 0 && resourceCount === 0) return null;

  const prSections: PopupSection[] =
    activeCategory === "prs"
      ? [{ id: "prs", header: tx("Pull Requests"), items: assets.pullRequests.map(prItem) }]
      : [];

  let resourceSections: PopupSection[] = [];
  if (activeCategory === "resources") {
    const createdIssueItems = assets.createdIssues.map(issueItem);
    const websites = assets.artifacts
      .filter((a): a is Extract<SessionArtifact, { kind: "website" }> => a.kind === "website")
      .map(artifactItem);
    const files = assets.artifacts
      .filter((a): a is Extract<SessionArtifact, { kind: "file" }> => a.kind === "file")
      .map(artifactItem);
    resourceSections = [
      ...(createdIssueItems.length > 0 ? [{ id: "issues", header: tx("Issues"), items: createdIssueItems }] : []),
      ...(websites.length > 0 ? [{ id: "websites", header: tx("Websites"), items: websites }] : []),
      ...(files.length > 0 ? [{ id: "files", header: tx("Files"), items: files }] : []),
    ];
  }

  const toggle = (cat: CategoryId) => setOpenCategory((prev) => (prev === cat ? null : cat));

  const prPillLabel =
    prCount === 1 ? assets.pullRequests[0]!.idLabel : tx("{count} Pull Requests").replace("{count}", String(prCount));
  const prAriaLabel =
    prCount === 1 ? tx("1 Pull Request") : tx("{count} Pull Requests").replace("{count}", String(prCount));
  const resourceAriaLabel =
    resourceCount === 1 ? tx("1 Resource") : tx("{count} Resources").replace("{count}", String(resourceCount));

  return (
    <div className={styles.bar} role="toolbar" aria-label={tx("Session resources")}>
      {prCount > 0 && (
        <>
          <button
            ref={prsAnchor}
            type="button"
            className={styles.pill}
            aria-label={prAriaLabel}
            aria-haspopup="dialog"
            aria-expanded={activeCategory === "prs"}
            title={
              prCount === 1 ? `${assets.pullRequests[0]!.idLabel} — ${assets.pullRequests[0]!.title}` : prAriaLabel
            }
            onClick={() => toggle("prs")}
          >
            <Icon name={prCount === 1 ? prIcon(assets.pullRequests[0]!.state) : "github-pr-open"} size={13} />
            <span className={styles.pillLabel}>{prPillLabel}</span>
            <Icon name="chevron-down" size={11} className={styles.chevron} />
          </button>
          {activeCategory === "prs" && (
            <AssetPopup
              open
              anchor={prsAnchor}
              placement={placement}
              label={tx("Pull Requests")}
              sections={prSections}
              onDismiss={dismissItem}
              onClose={() => setOpenCategory(null)}
            />
          )}
        </>
      )}

      {resourceCount > 0 && (
        <>
          <button
            ref={resourcesAnchor}
            type="button"
            className={styles.pill}
            aria-label={resourceAriaLabel}
            aria-haspopup="dialog"
            aria-expanded={activeCategory === "resources"}
            title={resourceAriaLabel}
            onClick={() => toggle("resources")}
          >
            <Icon name="resources" size={13} className={styles.pillIcon} />
            <span className={styles.pillLabel}>{tx("Resources")}</span>
            <span className={styles.pillCount}>{resourceCount}</span>
          </button>
          {activeCategory === "resources" && (
            <AssetPopup
              open
              anchor={resourcesAnchor}
              placement={placement}
              label={tx("Resources")}
              sections={resourceSections}
              onDismiss={dismissItem}
              onClose={() => setOpenCategory(null)}
            />
          )}
        </>
      )}
    </div>
  );
}

function AssetPopup({
  open,
  anchor,
  placement,
  label,
  sections,
  onDismiss,
  onClose,
}: {
  open: boolean;
  anchor: React.RefObject<HTMLElement | null>;
  placement: "bottom-end" | "top-start";
  label: string;
  sections: readonly PopupSection[];
  onDismiss: (key: string) => void;
  onClose: () => void;
}) {
  return (
    <Popup
      open={open}
      anchor={anchor}
      placement={placement}
      offset={6}
      aria-label={label}
      className={styles.popup}
      onClose={onClose}
    >
      {sections.map((section) => (
        <div key={section.id} className={styles.section}>
          <div className={styles.sectionHeader}>{section.header}</div>
          {section.items.map((item) => (
            <div key={item.key} className={styles.row}>
              <button type="button" className={styles.rowMain} title={item.tooltip} onClick={item.onOpen}>
                <Icon name={item.icon} size={14} className={styles.rowIcon} />
                {item.idLabel && <span className={styles.rowId}>{item.idLabel}</span>}
                <span className={styles.rowTitle}>{item.title}</span>
              </button>
              <span className={styles.rowActions}>
                <IconButton
                  size="small"
                  icon="copy"
                  title={item.isFile ? "Copy Path" : "Copy Link"}
                  onClick={() => void copyText(item.copyValue)}
                />
                <IconButton size="small" icon="plus" title="Add to Message" onClick={item.onInsert} />
                <IconButton size="small" icon="close" title="Remove" onClick={() => onDismiss(item.key)} />
              </span>
            </div>
          ))}
        </div>
      ))}
    </Popup>
  );
}
