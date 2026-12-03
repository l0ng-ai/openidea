/**
 * Subversion Panels & Dialogs:
 * - Incoming Changes tab (`SvnIncomingPanel`)
 * - Working Copies Information tab (`SvnWorkingCopiesPanel`)
 * - Configure Branches dialog (`SvnConfigureBranchesDialog`)
 * - Compare with Branch dialog (`SvnCompareWithBranchDialog`)
 * - Switch to URL dialog (`SvnSwitchUrlDialog`)
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  SvnBranchCompareEntry,
  SvnBranchLayout,
  SvnDepth,
  SvnIncomingChange,
  SvnWorkingCopyInfo,
} from "@/bindings";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { useWorkflowSettings, workflowSettings, type SvnBranchConfigValid } from "@/platform/workflowSettings";
import { Button, Checkbox, Dialog, Icon, IconButton, Input, Select, Spinner, T, type SelectOption } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { openDialog } from "./dialogs";
import { selectGitTab, setLogFilters } from "./logStore";
import { formatTime } from "./model";
import { errorMessage, logConsole } from "./ops";
import { saveVcsSettingOrThrow } from "./settingsUi";
import {
  notifySvnProjectUpdated,
  notifySvnWorkingCopiesChanged,
  otherSystemLines,
  refreshNow,
  repoName,
  repoOf,
  rootOfKind,
  useSvnPanelRefresh,
  useVcs,
} from "./store";
import { svnCleanup, svnRelocate } from "./svn";
import commonStyles from "./common.module.css";
import styles from "./svn.module.css";

const EXPLICIT_DEPTH_OPTIONS: readonly SelectOption[] = [
  { value: "infinity", label: "Infinity (full recursion)" },
  { value: "immediates", label: "Immediates (direct children)" },
  { value: "files", label: "Files (direct file children)" },
  { value: "empty", label: "Empty (target only)" },
];

const SWITCH_DEPTH_OPTIONS: readonly SelectOption[] = [
  { value: "working", label: "Working copy depth (keep current)" },
  ...EXPLICIT_DEPTH_OPTIONS,
];

function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  const schemeEnd = trimmed.indexOf("://");
  const minLength = trimmed.startsWith("file:///")
    ? 8
    : schemeEnd >= 0
      ? schemeEnd + 3
      : trimmed.startsWith("/")
        ? 1
        : 0;
  let end = trimmed.length;
  while (end > minLength && trimmed[end - 1] === "/") {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

function validateOptionalRevision(value: string): string | null {
  const rev = value.trim();
  if (!rev) return null;
  if (/^\d+$/.test(rev) || rev.toUpperCase() === "HEAD") return null;
  if (/^\{\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?Z?\}$/.test(rev)) return null;
  return "Enter HEAD, a numeric revision, or {YYYY-MM-DD}";
}

function resolveSvnRepo(repo?: string | null): string | null {
  if (repo) {
    const enclosing = repoOf(repo);
    return rootOfKind(enclosing ?? repo, "subversion") ?? enclosing ?? repo;
  }
  return rootOfKind(null, "subversion");
}

function configForRepo(
  configs: Record<string, SvnBranchConfigValid>,
  wcRoot?: string | null,
  currentUrl?: string | null,
  repoRootUrl?: string | null,
): SvnBranchConfigValid | null {
  // Check explicit per-working-copy keys before falling back to URL or repository-root keys.
  const candidates = [wcRoot, currentUrl, repoRootUrl].map((v) => (v ? normalizeUrl(v) : "")).filter(Boolean);
  const entries = Object.entries(configs).map(([k, cfg]) => [normalizeUrl(k), cfg] as const);
  for (const candidate of candidates) {
    const hit = entries.find(([key]) => key === candidate);
    if (hit) return hit[1];
  }
  return null;
}

function defaultLayoutBase(currentUrl?: string | null, repoRootUrl?: string | null): string {
  const url = currentUrl ? normalizeUrl(currentUrl) : "";
  if (url) {
    const root = repoRootUrl ? normalizeUrl(repoRootUrl) : "";
    const rel = root && url.startsWith(root) ? url.slice(root.length) : url;
    const match = rel.match(/\/(trunk|branches|tags)(\/|$)/);
    if (match && match.index !== undefined) {
      const prefixLen = url.length - rel.length + match.index;
      return normalizeUrl(url.slice(0, prefixLen));
    }
  }
  return repoRootUrl ? normalizeUrl(repoRootUrl) : "";
}

function relativeDisplayPath(repo: string, path?: string | null): string | null {
  if (!path) return null;
  const normRepo = normalizeUrl(repo);
  const normPath = normalizeUrl(path);
  if (!normPath || normPath === normRepo) return null;
  if (normPath.startsWith(`${normRepo}/`)) return normPath.slice(normRepo.length + 1);
  return normPath;
}

function branchChoiceOptions(layout: SvnBranchLayout | null): SelectOption[] {
  if (!layout) return [];
  const opts: SelectOption[] = [];
  if (layout.trunkUrl) {
    opts.push({ value: layout.trunkUrl, label: tx`trunk (${layout.trunkUrl})` });
  }
  for (const b of layout.branches) {
    const prefix = b.kind === "tag" ? "tag" : "branch";
    opts.push({ value: b.url, label: `${prefix}: ${b.name}` });
  }
  return opts;
}

function statusBadge(item: string, props: string): string {
  switch (item) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "modified":
      return "M";
    case "replaced":
      return "R";
    default:
      return props !== "none" && props !== "normal" ? "P" : "•";
  }
}

function compareKindClass(item: string): string | undefined {
  switch (item) {
    case "added":
      return styles.statusAdded;
    case "deleted":
      return styles.statusDeleted;
    case "modified":
    case "replaced":
      return styles.statusModified;
    default:
      return undefined;
  }
}

export function openSvnConfigureBranchesDialog(repo?: string | null) {
  const targetRepo = resolveSvnRepo(repo);
  if (!targetRepo) return;
  openDialog((close) => <SvnConfigureBranchesDialog repo={targetRepo} onClose={close} />);
}

export function openSvnCompareWithBranchDialog(repo?: string | null, path?: string | null) {
  const targetRepo = resolveSvnRepo(repo ?? path);
  if (!targetRepo) return;
  const targetPath = path && normalizeUrl(path) !== normalizeUrl(targetRepo) ? path : null;
  openDialog((close) => <SvnCompareWithBranchDialog repo={targetRepo} path={targetPath} onClose={close} />);
}

export function openSvnSwitchUrlDialog(repo?: string | null, initialUrl?: string | null) {
  const vcsRoot = resolveSvnRepo(repo);
  if (!vcsRoot) return;
  const targetPath = repo && normalizeUrl(repo) !== normalizeUrl(vcsRoot) ? repo : null;
  openDialog((close) => (
    <SvnSwitchUrlDialog repo={vcsRoot} targetPath={targetPath} initialUrl={initialUrl} onClose={close} />
  ));
}

// ---------------------------------------------------------------------------
// Incoming Panel

export function SvnIncomingPanel() {
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  const selectedRepo = useVcs((s) => s.repo);
  const incomingVersion = useSvnPanelRefresh((s) => s.incomingVersion);
  const svnRoots = useMemo(() => roots.filter((r) => kinds[r] === "subversion"), [roots, kinds]);
  const defaultRepo =
    (selectedRepo && kinds[selectedRepo] === "subversion" ? selectedRepo : null) ?? svnRoots[0] ?? null;

  const [pickedRepo, setPickedRepo] = useState<string | null>(null);
  const repo = pickedRepo && svnRoots.includes(pickedRepo) ? pickedRepo : defaultRepo;

  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; changes: SvnIncomingChange[]; error: string | null }>({
    key: "",
    changes: [],
    error: null,
  });

  const fetchKey = repo ? `${repo}::${tick}::${incomingVersion}` : "";
  const loading = !!fetchKey && state.key !== fetchKey;
  const changes = useMemo(() => (state.key === fetchKey ? state.changes : []), [state, fetchKey]);
  const error = state.key === fetchKey ? state.error : null;

  useEffect(() => {
    if (!repo || !fetchKey) return;
    let alive = true;
    logConsole("cmd", `svn status -u --xml ${repo}`);
    void call(commands.svnIncoming(nextRequestId(), repo))
      .then((res) => {
        if (alive) setState({ key: fetchKey, changes: res, error: null });
      })
      .catch((e) => {
        if (alive) setState({ key: fetchKey, changes: [], error: errorMessage(e) });
      });
    return () => {
      alive = false;
    };
  }, [repo, fetchKey]);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  if (!svnRoots.length) {
    return (
      <div className={styles.panelEmpty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  return (
    <div className={styles.panelWrap}>
      <div className={styles.panelToolbar}>
        {svnRoots.length > 1 && (
          <Select
            aria-label={tx("Working copy")}
            value={repo ?? ""}
            onChange={(v) => setPickedRepo(v || null)}
            options={svnRoots.map((r) => ({ value: r, label: repoName(r) }))}
          />
        )}
        <Button onClick={reload} disabled={loading || !repo}>
          <Icon name="refresh" />
          <T>Refresh</T>
        </Button>
        <Button onClick={() => void executeAction("vcs.update")} disabled={!repo}>
          <T>Update Project…</T>
        </Button>
        <span className={styles.toolbarCount}>
          {loading ? tx("Checking remote changes…") : tx`${changes.length} incoming change(s)`}
        </span>
      </div>

      {error && <div className={commonStyles.error}>{error}</div>}

      {loading && changes.length === 0 ? (
        <div className={styles.panelEmpty}>
          <Spinner />
        </div>
      ) : !error && changes.length === 0 ? (
        <div className={styles.panelEmpty}>
          <T>No incoming changes</T>
        </div>
      ) : (
        <div className={styles.panelList}>
          {changes.map((c) => {
            const badge = statusBadge(c.item, c.props);
            return (
              <div key={c.path} className={styles.panelRow}>
                <span className={compareKindClass(c.item) ?? styles.statusBadge}>{badge}</span>
                <span className={styles.path} title={c.path}>
                  {c.relPath}
                </span>
                {c.hasLocalChange && (
                  <span className={styles.conflictTag}>
                    <T>Local edits</T>
                  </span>
                )}
                {c.lockedBy && (
                  <span className={styles.metaCell} title={c.lockedBy}>
                    {tx`Locked by ${c.lockedBy}`}
                  </span>
                )}
                {c.revision !== null && <span className={styles.revBadge}>r{c.revision}</span>}
                {c.author && <span className={styles.metaCell}>{c.author}</span>}
                {(c.timeMs ?? 0) > 0 && <span className={styles.metaCell}>{formatTime(c.timeMs)}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Working Copies Information Panel

export function SvnWorkingCopiesPanel() {
  const roots = useVcs((s) => s.roots);
  const kinds = useVcs((s) => s.kinds);
  const heads = useVcs((s) => s.heads);
  const wcInfoVersion = useSvnPanelRefresh((s) => s.wcInfoVersion);
  const svnRoots = useMemo(() => roots.filter((r) => kinds[r] === "subversion"), [roots, kinds]);
  const headSignature = useMemo(
    () => svnRoots.map((r) => `${r}=${heads[r]?.head ?? ""}@${heads[r]?.headCommit ?? ""}`).join("\0"),
    [svnRoots, heads],
  );
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; infos: SvnWorkingCopyInfo[]; error: string | null }>({
    key: "",
    infos: [],
    error: null,
  });

  const fetchKey = svnRoots.length ? `${svnRoots.join("\0")}::${headSignature}::${tick}::${wcInfoVersion}` : "";
  const loading = !!fetchKey && state.key !== fetchKey;
  const infos = state.key === fetchKey ? state.infos : [];
  const error = state.key === fetchKey ? state.error : null;

  useEffect(() => {
    if (!fetchKey) return;
    let alive = true;
    void call(commands.svnWorkingCopyInfo(null))
      .then((res) => {
        if (alive) setState({ key: fetchKey, infos: res, error: null });
      })
      .catch((e) => {
        if (alive) setState({ key: fetchKey, infos: [], error: errorMessage(e) });
      });
    return () => {
      alive = false;
    };
  }, [fetchKey]);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  if (!svnRoots.length) {
    return (
      <div className={styles.panelEmpty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  return (
    <div className={styles.panelWrap}>
      <div className={styles.panelToolbar}>
        <Button onClick={reload} disabled={loading}>
          <Icon name="refresh" />
          <T>Refresh</T>
        </Button>
        <Button onClick={() => openSvnConfigureBranchesDialog(svnRoots[0])}>
          <T>Configure Branches…</T>
        </Button>
      </div>

      {error && <div className={commonStyles.error}>{error}</div>}

      {loading && infos.length === 0 ? (
        <div className={styles.panelEmpty}>
          <Spinner />
        </div>
      ) : (
        <div className={styles.panelList}>
          {infos.map((info) => (
            <div key={info.root} className={styles.wcCard}>
              <div className={styles.wcHeader}>
                <span className={styles.wcTitle}>{repoName(info.root)}</span>
                <span className={styles.branchesPaneUrl} title={info.root}>
                  {info.root}
                </span>
                {info.revision !== null && <span className={styles.revBadge}>r{info.revision}</span>}
                {info.format && <span className={styles.metaCell}>{tx`Format ${info.format}`}</span>}
                {info.depth && <span className={styles.metaCell}>{tx`Depth: ${info.depth}`}</span>}
                {info.isSwitched && (
                  <span className={styles.conflictTag}>
                    <T>Switched</T>
                  </span>
                )}
              </div>
              <div className={styles.wcMetaLine}>
                <span className={styles.metaLabel}>
                  <T>URL:</T>
                </span>
                <span className={styles.branchesPaneUrl} title={info.url}>
                  {info.url}
                </span>
              </div>
              <div className={styles.wcActions}>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() => {
                    setLogFilters({ repositories: [resolveSvnRepo(info.root) ?? info.root] });
                    selectGitTab("log");
                  }}
                >
                  <T>Show Log</T>
                </button>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() => void executeAction("vcs.update", { repo: resolveSvnRepo(info.root) ?? info.root })}
                >
                  <T>Update Project…</T>
                </button>
                <button type="button" className={commonStyles.linkButton} onClick={() => svnCleanup(info.root)}>
                  <T>Cleanup</T>
                </button>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() =>
                    void svnRelocate(info.root).then(() => {
                      reload();
                      notifySvnWorkingCopiesChanged();
                    })
                  }
                >
                  <T>Relocate…</T>
                </button>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() => openSvnSwitchUrlDialog(info.root, info.url)}
                >
                  <T>Switch to URL…</T>
                </button>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() =>
                    openSvnCompareWithBranchDialog(
                      resolveSvnRepo(info.root) ?? info.root,
                      info.isSwitched ? info.root : null,
                    )
                  }
                >
                  <T>Compare with Branch…</T>
                </button>
                <button
                  type="button"
                  className={commonStyles.linkButton}
                  onClick={() => openSvnConfigureBranchesDialog(resolveSvnRepo(info.root) ?? info.root)}
                >
                  <T>Configure Branches…</T>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Configure Branches Dialog

export function SvnConfigureBranchesDialog({ repo, onClose }: { repo: string; onClose: () => void }) {
  const branchConfigurations = useWorkflowSettings((s) => s.vcs.svn.branchConfigurations);
  const [infoState, setInfoState] = useState<{ key: string; info: SvnWorkingCopyInfo | null }>({
    key: "",
    info: null,
  });

  useEffect(() => {
    let alive = true;
    void call(commands.svnWorkingCopyInfo(repo))
      .then((list) => {
        if (alive) setInfoState({ key: repo, info: list[0] ?? null });
      })
      .catch(() => {
        if (alive) setInfoState({ key: repo, info: null });
      });
    return () => {
      alive = false;
    };
  }, [repo]);

  const info = infoState.key === repo ? infoState.info : null;
  const savedCfg = configForRepo(branchConfigurations, repo, info?.url, info?.repositoryRoot);
  const rootBase = defaultLayoutBase(info?.url, info?.repositoryRoot);

  const defaultTrunk = savedCfg?.trunkUrl || (rootBase ? `${rootBase}/trunk` : "");
  const defaultLocations = useMemo(
    () =>
      savedCfg?.branchLocations?.length
        ? savedCfg.branchLocations
        : rootBase
          ? [`${rootBase}/branches`, `${rootBase}/tags`]
          : [],
    [savedCfg, rootBase],
  );

  const [trunkDraft, setTrunkDraft] = useState<string | null>(null);
  const [locationsDraft, setLocationsDraft] = useState<string[] | null>(null);
  const [newLocation, setNewLocation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trunkUrl = trunkDraft ?? defaultTrunk;
  const locations = locationsDraft ?? defaultLocations;

  const addLocation = () => {
    const clean = normalizeUrl(newLocation);
    if (!clean || locations.includes(clean)) return;
    setLocationsDraft([...locations, clean]);
    setNewLocation("");
  };

  const removeLocation = (loc: string) => {
    setLocationsDraft(locations.filter((item) => item !== loc));
  };

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const key = normalizeUrl(repo);
      const existing = { ...workflowSettings().vcs.svn.branchConfigurations };
      existing[key] = {
        trunkUrl: normalizeUrl(trunkUrl),
        branchLocations: locations,
      };
      await saveVcsSettingOrThrow("vcs.svn.branchConfigurations", existing);
      otherSystemLines.delete(repo);
      await refreshNow();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Saved Subversion branch configuration for ${repoName(repo)}`,
      });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Configure Subversion Branches (${repoName(repo)})`}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: "Save", role: "default", onClick: () => void save(), disabled: busy },
      ]}
      width={540}
    >
      <div className={commonStyles.form}>
        <div className={clsx(commonStyles.inlinePrompt, styles.fieldRows)}>
          <span className={commonStyles.fieldLabel}>
            <T>Trunk URL</T>
          </span>
          <Input
            mono
            aria-label={tx("Trunk URL")}
            value={trunkUrl}
            disabled={busy}
            onChange={(e) => setTrunkDraft(e.target.value)}
            placeholder="https://svn.example.com/repos/project/trunk"
          />
          <span className={commonStyles.fieldLabel}>
            <T>Branch Locations</T>
          </span>
          <div className={styles.locationColumn}>
            {locations.map((loc) => (
              <div key={loc} className={styles.inlineRow}>
                <Input mono className={styles.grow} value={loc} readOnly />
                <IconButton
                  icon="trash"
                  size="small"
                  title="Remove Location"
                  disabled={busy}
                  onClick={() => removeLocation(loc)}
                />
              </div>
            ))}
            <div className={styles.inlineRow}>
              <Input
                mono
                className={styles.grow}
                aria-label={tx("New branch location URL")}
                value={newLocation}
                disabled={busy}
                onChange={(e) => setNewLocation(e.target.value)}
                placeholder="https://svn.example.com/repos/project/branches"
              />
              <Button onClick={addLocation} disabled={busy || !newLocation.trim()}>
                <T>Add</T>
              </Button>
            </div>
          </div>
        </div>

        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Compare with Branch Dialog

export function SvnCompareWithBranchDialog({
  repo,
  path,
  onClose,
}: {
  repo: string;
  path?: string | null;
  onClose: () => void;
}) {
  const [layoutState, setLayoutState] = useState<{ key: string; layout: SvnBranchLayout | null }>({
    key: "",
    layout: null,
  });
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [results, setResults] = useState<SvnBranchCompareEntry[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.svnBranchLayout(nextRequestId(), repo))
      .then((res) => {
        if (alive) setLayoutState({ key: repo, layout: res });
      })
      .catch(() => {
        if (alive) setLayoutState({ key: repo, layout: null });
      });
    return () => {
      alive = false;
    };
  }, [repo]);

  const layout = layoutState.key === repo ? layoutState.layout : null;
  const choices = useMemo(() => branchChoiceOptions(layout), [layout]);
  const branchUrl = urlDraft ?? choices[0]?.value ?? "";
  const compareTargetDisplay = relativeDisplayPath(repo, path);
  const compareTargetArg = compareTargetDisplay && path ? path : null;

  const compare = async () => {
    if (busy) return;
    const target = branchUrl.trim();
    if (!target) {
      setError(tx("Enter or choose a Subversion branch URL"));
      return;
    }
    setBusy(true);
    setError(null);
    logConsole("cmd", `svn diff --summarize --xml ${compareTargetArg ?? repo} ${target}`);
    try {
      const entries = await call(commands.svnCompareWithUrl(nextRequestId(), repo, target, compareTargetArg));
      setResults(entries);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const filtered = useMemo(() => {
    if (!results) return [];
    const q = filter.trim().toLowerCase();
    return q ? results.filter((r) => r.path.toLowerCase().includes(q)) : results;
  }, [results, filter]);

  return (
    <Dialog
      open
      title={tx`Compare with Branch (${repoName(repo)})`}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Close", role: "cancel", disabled: busy },
        { label: busy ? "Comparing…" : "Compare", role: "default", onClick: () => void compare(), disabled: busy },
      ]}
      width={640}
      resizable="both"
    >
      <div className={commonStyles.form}>
        <div className={clsx(commonStyles.inlinePrompt, styles.fieldRows)}>
          {compareTargetDisplay && (
            <>
              <span className={commonStyles.fieldLabel}>
                <T>Target</T>
              </span>
              <span className={styles.branchesPaneUrl} title={path ?? compareTargetDisplay}>
                {compareTargetDisplay}
              </span>
            </>
          )}
          {layout?.currentUrl && (
            <>
              <span className={commonStyles.fieldLabel}>
                <T>Current URL</T>
              </span>
              <span className={styles.branchesPaneUrl} title={layout.currentUrl}>
                {layout.currentUrl}
              </span>
            </>
          )}
          {choices.length > 0 && (
            <>
              <span className={commonStyles.fieldLabel}>
                <T>Known Branches</T>
              </span>
              <Select
                aria-label={tx("Known Branches")}
                value={choices.some((c) => c.value === branchUrl) ? branchUrl : ""}
                disabled={busy}
                onChange={(v) => {
                  if (v) {
                    setUrlDraft(v);
                    setResults(null);
                  }
                }}
                options={choices}
              />
            </>
          )}
          <span className={commonStyles.fieldLabel}>
            <T>Target URL</T>
          </span>
          <Input
            mono
            aria-label={tx("Target URL")}
            value={branchUrl}
            disabled={busy}
            onChange={(e) => {
              setUrlDraft(e.target.value);
              setResults(null);
            }}
            placeholder="https://svn.example.com/repos/project/branches/feature"
          />
        </div>

        {error && <div className={commonStyles.error}>{error}</div>}

        {results !== null && (
          <div className={styles.compareResultsWrap}>
            <div className={styles.inlineRow}>
              <Input
                className={styles.grow}
                aria-label={tx("Filter changed paths")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={tx("Filter changed paths…")}
              />
              <span className={styles.metaCell}>{tx`${filtered.length} path(s)`}</span>
            </div>
            {filtered.length === 0 ? (
              <div className={styles.browserEmpty}>
                <T>No differences found</T>
              </div>
            ) : (
              <div className={styles.compareList}>
                {filtered.map((entry) => (
                  <div key={entry.path} className={styles.panelRow}>
                    <span className={compareKindClass(entry.item) ?? styles.statusBadge}>
                      {statusBadge(entry.item, entry.props)}
                    </span>
                    <span className={styles.path}>{entry.path}</span>
                    <span className={styles.metaCell}>{entry.kind}</span>
                    <IconButton
                      icon="copy"
                      size="small"
                      title="Copy Path"
                      onClick={() => {
                        void writeClipboardText(entry.path);
                        notifications().notify({ group: "vcs", level: "info", title: tx("Copied path") });
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Switch to URL Dialog

export function SvnSwitchUrlDialog({
  repo,
  targetPath,
  initialUrl,
  onClose,
}: {
  repo: string;
  targetPath?: string | null;
  initialUrl?: string | null;
  onClose: () => void;
}) {
  const [layoutState, setLayoutState] = useState<{ key: string; layout: SvnBranchLayout | null }>({
    key: "",
    layout: null,
  });
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [revision, setRevision] = useState("");
  const [depth, setDepth] = useState<string>("working");
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void call(commands.svnBranchLayout(nextRequestId(), repo))
      .then((res) => {
        if (alive) setLayoutState({ key: repo, layout: res });
      })
      .catch(() => {
        if (alive) setLayoutState({ key: repo, layout: null });
      });
    return () => {
      alive = false;
    };
  }, [repo]);

  const layout = layoutState.key === repo ? layoutState.layout : null;
  const choices = useMemo(() => branchChoiceOptions(layout), [layout]);
  const url = urlDraft ?? initialUrl ?? layout?.currentUrl ?? "";
  const switchTarget = targetPath ?? repo;

  const submit = async () => {
    if (busy) return;
    const targetUrl = url.trim();
    if (!targetUrl || !targetUrl.includes("://")) {
      setError(tx("Enter a valid Subversion repository URL"));
      return;
    }
    const revError = validateOptionalRevision(revision);
    if (revError) {
      setError(tx(revError));
      return;
    }
    setBusy(true);
    setError(null);
    const rev = revision.trim() || null;
    const setDepth: SvnDepth | null = depth === "working" ? null : (depth as SvnDepth);
    logConsole("cmd", `svn switch ${targetUrl}`);
    try {
      await call(commands.svnSwitchUrl(nextRequestId(), switchTarget, targetUrl, rev, setDepth, ignoreAncestry));
      otherSystemLines.delete(repo);
      await refreshNow();
      notifySvnProjectUpdated();
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Switched ${repoName(switchTarget)} to ${targetUrl}`,
      });
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx`Switch Working Copy URL (${repoName(repo)})`}
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Switching…" : "Switch", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={540}
    >
      <div className={commonStyles.form}>
        <div className={clsx(commonStyles.inlinePrompt, styles.fieldRows)}>
          {choices.length > 0 && (
            <>
              <span className={commonStyles.fieldLabel}>
                <T>Known Branches</T>
              </span>
              <Select
                aria-label={tx("Known Branches")}
                value={choices.some((c) => c.value === url) ? url : ""}
                disabled={busy}
                onChange={(v) => {
                  if (v) setUrlDraft(v);
                }}
                options={choices}
              />
            </>
          )}
          <span className={commonStyles.fieldLabel}>
            <T>To URL</T>
          </span>
          <Input
            mono
            aria-label={tx("To URL")}
            value={url}
            disabled={busy}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://svn.example.com/repos/project/branches/feature"
          />
          <span className={commonStyles.fieldLabel}>
            <T>Revision</T>
          </span>
          <Input
            mono
            aria-label={tx("Revision")}
            value={revision}
            disabled={busy}
            onChange={(e) => setRevision(e.target.value)}
            placeholder="HEAD"
          />
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select
            aria-label={tx("Depth")}
            value={depth}
            disabled={busy}
            onChange={setDepth}
            options={SWITCH_DEPTH_OPTIONS}
          />
        </div>
        <Checkbox checked={ignoreAncestry} disabled={busy} onChange={setIgnoreAncestry} label="Ignore ancestry" />
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
