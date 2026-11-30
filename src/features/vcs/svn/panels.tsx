/** Subversion tool window panels & popups: Working Copies Info, Incoming Changes, Log Branches Pane, and Status Bar Popup. */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { SvnBranchLayout, SvnIncomingChange, SvnInfo } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { Button, Checkbox, Icon, Input, Select, Spinner, T, showContextMenu } from "@/ui";
import { Popup, type PopupAnchor } from "@/ui/Popup";
import { editorService, notifications } from "@/workbench/contributions";
import { openDiff } from "../diffInput";
import { KIND_COLOR, formatTime } from "../model";
import { errorMessage, runOp } from "../ops";
import { refreshNow, repoKind, repoName, selectRepo, useVcs } from "../store";
import commonStyles from "../common.module.css";
import styles from "../svn.module.css";
import { openSvnExportDialog, openSvnRepositoryBrowser } from "./browser";
import {
  openSvnBranchOrTagDialog,
  openSvnCleanupDialog,
  openSvnCompareWithBranchDialog,
  openSvnConfigureBranchesDialog,
  openSvnMergeDialog,
  openSvnRelocateDialog,
  openSvnSwitchDialog,
  openSvnUpdateDialog,
} from "./dialogs";
import { activeSvnRepo, logSvnCommand, svnChannel, urlName } from "./shared";

// ---------------------------------------------------------------------------
// Subversion Working Copies Information tab

export function SvnWorkingCopiesPanel() {
  const roots = useVcs((s) => s.roots);
  const rootKinds = useVcs((s) => s.rootKinds);
  const svnInfos = useVcs((s) => s.svnInfos);
  const svnRootList = useMemo(() => roots.filter((r) => rootKinds[r] === "svn"), [roots, rootKinds]);
  const [freshInfos, setFreshInfos] = useState<Record<string, SvnInfo>>({});
  const [busy, setBusy] = useState(false);

  const reloadInfos = useCallback(() => {
    if (!svnRootList.length) return;
    setBusy(true);
    void Promise.all(
      svnRootList.map(async (r) => {
        const info = await call(commands.vcsSvnInfo(r, null)).catch(() => null);
        return [r, info] as const;
      }),
    )
      .then((entries) => {
        const next: Record<string, SvnInfo> = {};
        for (const [r, info] of entries) {
          if (info) next[r] = info;
        }
        setFreshInfos(next);
      })
      .finally(() => setBusy(false));
  }, [svnRootList]);

  useEffect(() => {
    if (!svnRootList.length) return;
    let alive = true;
    void Promise.all(
      svnRootList.map(async (r) => {
        const info = await call(commands.vcsSvnInfo(r, null)).catch(() => null);
        return [r, info] as const;
      }),
    ).then((entries) => {
      if (!alive) return;
      const next: Record<string, SvnInfo> = {};
      for (const [r, info] of entries) {
        if (info) next[r] = info;
      }
      setFreshInfos(next);
    });
    return () => {
      alive = false;
    };
  }, [svnRootList]);

  if (!svnRootList.length) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copies detected in the project</T>
      </div>
    );
  }

  return (
    <div className={styles.wcWrap}>
      <div className={styles.wcToolbar}>
        <Button onClick={reloadInfos} disabled={busy}>
          <Icon name="refresh" />
          <T>Refresh</T>
        </Button>
        <Button onClick={() => openSvnConfigureBranchesDialog(activeSvnRepo())}>
          <T>Configure Branches…</T>
        </Button>
        <Button
          onClick={() => {
            const active = activeSvnRepo();
            const info = active ? freshInfos[active] : undefined;
            const meta = active ? svnInfos[active] : undefined;
            openSvnRepositoryBrowser(info?.repoRootUrl ?? info?.url ?? meta?.url);
          }}
        >
          <T>Browse Subversion Repository…</T>
        </Button>
        <Button onClick={() => openSvnUpdateDialog(activeSvnRepo())}>
          <Icon name="git-pull" />
          <T>Update Project…</T>
        </Button>
        <Button onClick={() => openSvnCleanupDialog(activeSvnRepo())}>
          <T>Cleanup…</T>
        </Button>
        {busy && <Spinner size={12} />}
      </div>

      <div className={styles.wcList}>
        {svnRootList.map((r) => {
          const info = freshInfos[r] ?? null;
          const fallback = svnInfos[r];
          const url = info?.url ?? fallback?.url ?? "";
          const revBadge = info ? `r${info.revision}` : fallback?.revision ? `r${fallback.revision}` : "";
          return (
            <div key={r} className={styles.wcCard}>
              <div className={styles.wcHeader}>
                <div className={styles.wcTitle}>
                  <Icon name="folder" size={14} />
                  <span>{repoName(r)}</span>
                  <span className={styles.metaCell}>{r}</span>
                </div>
                <div className={styles.wcBadges}>
                  {info?.wcFormat && <span className={styles.pill}>{info.wcFormat}</span>}
                  {info?.depth && <span className={styles.pill}>{info.depth}</span>}
                  {revBadge && <span className={styles.pill}>{revBadge}</span>}
                </div>
              </div>

              {info ? (
                <table className={styles.table}>
                  <tbody>
                    <tr>
                      <th>
                        <T>URL</T>
                      </th>
                      <td>
                        <div className={styles.inlineRow}>
                          <span className={styles.grow}>{info.url}</span>
                          <button
                            type="button"
                            className={styles.linkBtn}
                            onClick={() => {
                              void writeClipboardText(info.url);
                              notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
                            }}
                          >
                            <T>Copy URL</T>
                          </button>
                        </div>
                      </td>
                    </tr>
                    <tr>
                      <th>
                        <T>Repository Root</T>
                      </th>
                      <td>{info.repoRootUrl}</td>
                    </tr>
                    {info.uuid && (
                      <tr>
                        <th>
                          <T>UUID</T>
                        </th>
                        <td>{info.uuid}</td>
                      </tr>
                    )}
                    {info.schedule && info.schedule !== "normal" && (
                      <tr>
                        <th>
                          <T>Schedule</T>
                        </th>
                        <td>{info.schedule}</td>
                      </tr>
                    )}
                    {info.lastChangedRev !== null && (
                      <tr>
                        <th>
                          <T>Last Changed</T>
                        </th>
                        <td>
                          r{info.lastChangedRev}
                          {info.lastChangedAuthor ? ` · ${info.lastChangedAuthor}` : ""}
                          {info.lastChangedTimeMs !== null ? ` · ${formatTime(info.lastChangedTimeMs)}` : ""}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              ) : url ? (
                <div className={styles.popupMeta}>{url}</div>
              ) : (
                <div className={styles.metaCell}>
                  <T>Loading working copy metadata…</T>
                </div>
              )}

              <div className={styles.wcActions}>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnUpdateDialog(r)}>
                  <T>Update…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnConfigureBranchesDialog(r)}>
                  <T>Configure Branches…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnSwitchDialog(r)}>
                  <T>Switch…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnBranchOrTagDialog(r)}>
                  <T>Branch or Tag…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnMergeDialog(r)}>
                  <T>Merge From…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnCleanupDialog(r)}>
                  <T>Cleanup…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnRelocateDialog(r)}>
                  <T>Relocate…</T>
                </button>
                <button type="button" className={styles.linkBtn} onClick={() => openSvnExportDialog(url || r)}>
                  <T>Export…</T>
                </button>
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => openSvnRepositoryBrowser(info?.repoRootUrl ?? (url || undefined))}
                >
                  <T>Browse Repository…</T>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Incoming Repository Changes Panel

export function SvnIncomingPanel() {
  const roots = useVcs((s) => s.roots);
  const rootKinds = useVcs((s) => s.rootKinds);
  const globalRepo = useVcs((s) => s.repo);
  const svnRootList = useMemo(() => roots.filter((r) => rootKinds[r] === "svn"), [roots, rootKinds]);
  const defaultRepo = (globalRepo && rootKinds[globalRepo] === "svn" ? globalRepo : null) ?? svnRootList[0] ?? null;

  const [pickedRepo, setPickedRepo] = useState<string | null>(null);
  const repo = pickedRepo && svnRootList.includes(pickedRepo) ? pickedRepo : defaultRepo;

  const [refreshTick, setRefreshTick] = useState(0);
  const [groupByRev, setGroupByRev] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [state, setState] = useState<{ key: string; changes: SvnIncomingChange[]; error: string | null }>({
    key: "",
    changes: [],
    error: null,
  });

  const fetchKey = repo ? `${repo}::${refreshTick}` : "";
  const loading = !!repo && state.key !== fetchKey;
  const changes = useMemo(() => (state.key === fetchKey ? state.changes : []), [state, fetchKey]);
  const error = state.key === fetchKey ? state.error : null;

  useEffect(() => {
    if (!repo) return;
    let alive = true;
    const req = nextRequestId();
    const key = `${repo}::${refreshTick}`;
    logSvnCommand(`status --show-updates --xml ${repo}`);
    void call(commands.vcsSvnIncoming(repo, req))
      .then((res) => {
        if (alive) setState({ key, changes: res, error: null });
      })
      .catch((e) => {
        if (alive) setState({ key, changes: [], error: errorMessage(e) });
      });
    return () => {
      alive = false;
    };
  }, [repo, refreshTick]);

  const selected = useMemo(() => changes.find((c) => c.path === selectedPath) ?? null, [changes, selectedPath]);

  const showDiff = (c: SvnIncomingChange) => {
    const rev = c.remoteRev !== null ? `r${c.remoteRev}` : "REMOTE_HEAD";
    void openDiff(
      {
        path: c.path,
        left: { type: "worktree", label: tx("Local") },
        right: { type: "rev", rev, label: c.remoteRev !== null ? `r${c.remoteRev}` : tx("Repository") },
      },
      { preview: true },
    );
  };

  const updateSelected = async (c: SvnIncomingChange) => {
    if (!repo) return;
    logSvnCommand(`update ${c.path}`);
    const res = await runOp(tx`Update ${c.relPath}`, () =>
      call(
        commands.vcsSvnUpdate(
          repo,
          nextRequestId(),
          {
            revision: null,
            depth: null,
            ignoreExternals: null,
            force: false,
            paths: [c.path],
          },
          svnChannel(),
        ),
      ),
    );
    if (!res) return;
    await refreshNow();
    setRefreshTick((n) => n + 1);
  };

  const grouped = useMemo(() => {
    if (!groupByRev) return [{ label: "", items: changes }];
    const map = new Map<string, SvnIncomingChange[]>();
    for (const c of changes) {
      const revKey = c.remoteRev !== null ? `r${c.remoteRev}` : tx("Pending Repository Changes");
      const list = map.get(revKey) ?? [];
      list.push(c);
      map.set(revKey, list);
    }
    return [...map.entries()].map(([label, items]) => ({ label, items }));
  }, [changes, groupByRev]);

  const openMenu = (e: React.MouseEvent, c: SvnIncomingChange) => {
    e.preventDefault();
    setSelectedPath(c.path);
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Show Diff", run: () => showDiff(c) },
      { label: "Update Selected", run: () => void updateSelected(c) },
      { label: "Open File", run: () => void editorService().openFile(c.path, { preview: true }) },
    ]);
  };

  if (!repo) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copy selected</T>
      </div>
    );
  }

  return (
    <div className={styles.incomingWrap}>
      <div className={styles.incomingToolbar}>
        {svnRootList.length > 1 && (
          <Select
            value={repo}
            onChange={(v) => setPickedRepo(v)}
            options={svnRootList.map((r) => ({ value: r, label: repoName(r) }))}
          />
        )}
        <Button onClick={() => setRefreshTick((n) => n + 1)} disabled={loading}>
          <Icon name="refresh" />
          <T>Refresh</T>
        </Button>
        <Button onClick={() => openSvnUpdateDialog(repo)}>
          <Icon name="git-pull" />
          <T>Update Project…</T>
        </Button>
        <Button onClick={() => selected && void updateSelected(selected)} disabled={!selected}>
          <T>Update Selected</T>
        </Button>
        <Button onClick={() => selected && showDiff(selected)} disabled={!selected}>
          <T>Show Diff</T>
        </Button>
        <Checkbox checked={groupByRev} onChange={setGroupByRev} label="Group by Revision" />
        <span className={styles.metaCell}>{changes.length > 0 ? tx`${changes.length} incoming changes` : ""}</span>
      </div>
      {error && <div className={commonStyles.error}>{error}</div>}
      {loading && changes.length === 0 ? (
        <div className={styles.empty}>
          <Spinner />
        </div>
      ) : changes.length === 0 ? (
        <div className={styles.empty}>
          <span>
            <T>Working copy is up to date with the repository</T>
          </span>
        </div>
      ) : (
        <div className={styles.incomingList}>
          {grouped.map((group) => (
            <div key={group.label || "__flat__"}>
              {group.label && <div className={styles.incomingRevGroup}>{group.label}</div>}
              {group.items.map((c) => {
                const isSelected = selectedPath === c.path;
                const badgeChar = c.kind[0]?.toUpperCase() ?? "M";
                return (
                  <div
                    key={c.path}
                    role="button"
                    tabIndex={0}
                    className={styles.incomingRow}
                    style={{ background: isSelected ? "var(--bg-selected)" : undefined }}
                    onClick={() => setSelectedPath(c.path)}
                    onDoubleClick={() => showDiff(c)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        showDiff(c);
                      } else if (e.key === " ") {
                        e.preventDefault();
                        setSelectedPath(c.path);
                      }
                    }}
                    onContextMenu={(e) => openMenu(e, c)}
                  >
                    <span className={styles.badge} style={{ color: KIND_COLOR[c.kind] ?? "var(--fg-secondary)" }}>
                      {badgeChar}
                    </span>
                    <span className={styles.path} title={c.path}>
                      {c.relPath}
                    </span>
                    <span className={styles.metaCell}>{c.remoteRev !== null ? `r${c.remoteRev}` : ""}</span>
                    <span className={styles.metaCell}>{c.author ?? ""}</span>
                    <span className={styles.metaCell}>
                      {c.localKind ? (
                        <span className={styles.pill} style={{ color: KIND_COLOR.conflicted }}>
                          <T>Conflict Risk</T>
                        </span>
                      ) : c.timeMs ? (
                        formatTime(c.timeMs)
                      ) : (
                        ""
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subversion Left Branches Pane in Log/Repository tab

export function SvnBranchesPane() {
  const repo = useVcs((s) =>
    s.repo && s.rootKinds[s.repo] === "svn" ? s.repo : (s.roots.find((r) => s.rootKinds[r] === "svn") ?? null),
  );
  const svnInfos = useVcs((s) => s.svnInfos);
  const [filter, setFilter] = useState("");
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; layout: SvnBranchLayout | null }>({
    key: "",
    layout: null,
  });

  const key = repo ? `${repo}::${tick}` : "";
  useEffect(() => {
    if (!repo) return;
    let alive = true;
    const req = nextRequestId();
    void call(commands.vcsSvnListBranches(repo, req))
      .then((layout) => {
        if (alive) setState({ key, layout });
      })
      .catch(() => {
        if (alive) setState({ key, layout: null });
      });
    return () => {
      alive = false;
    };
  }, [repo, key]);

  const loading = !!key && state.key !== key;
  const layout = state.key === key ? state.layout : null;
  const info = repo ? svnInfos[repo] : undefined;
  const wcUrl = info?.url ?? "";
  const query = filter.trim().toLowerCase();

  if (!repo) {
    return (
      <div className={styles.empty}>
        <T>No Subversion working copy selected</T>
      </div>
    );
  }

  const branchContextMenu = (e: React.MouseEvent, targetUrl: string) => {
    e.preventDefault();
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Switch…", run: () => openSvnSwitchDialog(repo, targetUrl) },
      { label: "Merge From…", run: () => openSvnMergeDialog(repo, targetUrl) },
      { label: "Compare with Current…", run: () => openSvnCompareWithBranchDialog(repo, repo, targetUrl) },
      { kind: "separator" },
      { label: "Branch or Tag…", run: () => openSvnBranchOrTagDialog(repo) },
      { label: "Browse Subversion Repository…", run: () => openSvnRepositoryBrowser(targetUrl) },
      {
        label: "Copy URL",
        run: () => {
          void writeClipboardText(targetUrl);
          notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
        },
      },
    ]);
  };

  const branches = (layout?.branches ?? []).filter((b) => !query || urlName(b, "branch").toLowerCase().includes(query));
  const tags = (layout?.tags ?? []).filter((t) => !query || urlName(t, "tag").toLowerCase().includes(query));
  const showTrunk = !!layout?.trunkUrl && (!query || "trunk".includes(query));

  return (
    <div className={styles.branchesPane}>
      <div className={styles.branchesPaneHeader}>
        <span className={styles.popupTitle}>
          <Icon name="branch" size={14} />
          <span>{repoName(repo)}</span>
        </span>
        <div className={styles.branchActions}>
          <Button onClick={() => setTick((t) => t + 1)} title="Refresh Branches" disabled={loading}>
            <Icon name="refresh" />
          </Button>
          <Button onClick={() => openSvnConfigureBranchesDialog(repo)} title="Configure Branches…">
            <Icon name="settings" />
          </Button>
        </div>
      </div>
      {wcUrl && (
        <div className={styles.popupMeta} title={wcUrl}>
          {wcUrl}
        </div>
      )}
      <div className={styles.popupSearch}>
        <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter branches & tags…" />
      </div>

      <div className={styles.browserTree}>
        {loading && !layout ? (
          <div className={styles.empty}>
            <Spinner />
          </div>
        ) : (
          <>
            {showTrunk && layout?.trunkUrl && (
              <>
                <div className={styles.section}>trunk</div>
                <div
                  role="button"
                  tabIndex={0}
                  className={styles.branchRow}
                  onContextMenu={(e) => branchContextMenu(e, layout.trunkUrl!)}
                  onDoubleClick={() => openSvnSwitchDialog(repo, layout.trunkUrl!)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openSvnSwitchDialog(repo, layout.trunkUrl!);
                    }
                  }}
                >
                  <span className={styles.branchName}>
                    <Icon name={wcUrl === layout.trunkUrl ? "check" : "branch"} size={13} />
                    <span>trunk</span>
                  </span>
                </div>
              </>
            )}

            {branches.length > 0 && (
              <>
                <div className={styles.section}>branches/</div>
                {branches.map((b) => {
                  const name = urlName(b, "branch");
                  return (
                    <div
                      key={b.url}
                      role="button"
                      tabIndex={0}
                      className={styles.branchRow}
                      onContextMenu={(e) => branchContextMenu(e, b.url)}
                      onDoubleClick={() => openSvnSwitchDialog(repo, b.url)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openSvnSwitchDialog(repo, b.url);
                        }
                      }}
                    >
                      <span className={styles.branchName}>
                        <Icon name={wcUrl === b.url ? "check" : "branch"} size={13} />
                        <span>{name}</span>
                      </span>
                      {b.revision !== null && <span className={styles.metaCell}>r{b.revision}</span>}
                    </div>
                  );
                })}
              </>
            )}

            {tags.length > 0 && (
              <>
                <div className={styles.section}>tags/</div>
                {tags.map((t) => {
                  const name = urlName(t, "tag");
                  return (
                    <div
                      key={t.url}
                      role="button"
                      tabIndex={0}
                      className={styles.branchRow}
                      onContextMenu={(e) => branchContextMenu(e, t.url)}
                      onDoubleClick={() => openSvnSwitchDialog(repo, t.url)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openSvnSwitchDialog(repo, t.url);
                        }
                      }}
                    >
                      <span className={styles.branchName}>
                        <Icon name={wcUrl === t.url ? "check" : "tag"} size={13} />
                        <span>{name}</span>
                      </span>
                      {t.revision !== null && <span className={styles.metaCell}>r{t.revision}</span>}
                    </div>
                  );
                })}
              </>
            )}

            {!showTrunk && branches.length === 0 && tags.length === 0 && (
              <div className={styles.empty}>
                <span>
                  <T>No branches or tags found</T>
                </span>
                <Button onClick={() => openSvnConfigureBranchesDialog(repo)}>
                  <T>Configure Branches…</T>
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status bar SVN Branch / Working Copy Popup

export function SvnBranchPopup({
  anchor,
  repo: explicitRepo,
  onSelectRepo,
  onClose,
}: {
  anchor: PopupAnchor;
  repo?: string | null;
  onSelectRepo?: (root: string) => void;
  onClose: () => void;
}) {
  const repo = explicitRepo && repoKind(explicitRepo) === "svn" ? explicitRepo : activeSvnRepo();
  const roots = useVcs((s) => s.roots);
  const rootKinds = useVcs((s) => s.rootKinds);
  const svnInfos = useVcs((s) => s.svnInfos);
  const branch = useVcs((s) => s.branch);
  const [filter, setFilter] = useState("");
  const [state, setState] = useState<{ repo: string | null; layout: SvnBranchLayout | null }>({
    repo: null,
    layout: null,
  });
  const loading = !!repo && state.repo !== repo;
  const layout = state.repo === repo ? state.layout : null;

  useEffect(() => {
    if (!repo) return;
    let alive = true;
    const req = nextRequestId();
    void call(commands.vcsSvnListBranches(repo, req))
      .then((res) => {
        if (alive) setState({ repo, layout: res });
      })
      .catch(() => {
        if (alive) setState({ repo, layout: null });
      });
    return () => {
      alive = false;
    };
  }, [repo]);

  if (!repo) return null;
  const info = svnInfos[repo];
  const revLabel = info?.revision ? `r${info.revision}` : (branch?.headCommit ?? "");

  const closeAnd = (fn: () => void) => {
    onClose();
    fn();
  };

  const query = filter.trim().toLowerCase();
  const showTrunk = !!layout?.trunkUrl && (!query || "trunk".includes(query));
  const filteredBranches = (layout?.branches ?? []).filter(
    (b) => !query || `branches/${urlName(b, "branch")}`.toLowerCase().includes(query),
  );
  const filteredTags = (layout?.tags ?? []).filter(
    (t) => !query || `tags/${urlName(t, "tag")}`.toLowerCase().includes(query),
  );

  return (
    <Popup open anchor={anchor} onClose={onClose} aria-label="Subversion Branches">
      <div className={styles.popup}>
        <div className={styles.popupHeader}>
          <div className={styles.popupTitle}>
            <Icon name="branch" size={14} />
            <span>{branch?.head ?? "Subversion"}</span>
            {revLabel && <span className={styles.metaCell}>{revLabel}</span>}
          </div>
          <div className={styles.branchActions}>
            {loading && <Spinner size={12} />}
            {info?.url && (
              <Button
                onClick={() => {
                  if (!info.url) return;
                  void writeClipboardText(info.url);
                  notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
                }}
              >
                <T>Copy URL</T>
              </Button>
            )}
          </div>
        </div>
        {info?.url && (
          <div className={styles.popupMeta} title={info.url}>
            {info.url}
          </div>
        )}
        <div className={styles.popupSearch}>
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search branches & tags…" />
        </div>

        {roots.length > 1 && (
          <>
            <div className={styles.section}>
              <T>Repositories</T>
            </div>
            {roots.map((r) => (
              <button
                key={r}
                type="button"
                className={styles.actionRow}
                onClick={() => (onSelectRepo ? onSelectRepo(r) : void selectRepo(r))}
              >
                <Icon name={r === repo ? "check" : "folder"} size={14} />
                <span
                  className={styles.branchName}
                >{`${repoName(r)} (${rootKinds[r] === "svn" ? "SVN" : "Git"})`}</span>
              </button>
            ))}
          </>
        )}

        <div className={styles.divider} />
        <button type="button" className={styles.actionRow} onClick={() => closeAnd(() => openSvnUpdateDialog(repo))}>
          <Icon name="git-pull" size={14} />
          <span>
            <T>Update Project…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => void executeAction("vcs.commit"))}
        >
          <Icon name="check" size={14} />
          <span>
            <T>Commit…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => void executeAction("vcs.svn.incoming"))}
        >
          <Icon name="refresh" size={14} />
          <span>
            <T>Incoming Changes</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => openSvnRepositoryBrowser(info?.url))}
        >
          <Icon name="folder" size={14} />
          <span>
            <T>Browse Subversion Repository…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => void executeAction("vcs.svn.workingCopies"))}
        >
          <Icon name="info" size={14} />
          <span>
            <T>Working Copies Information</T>
          </span>
        </button>

        <div className={styles.divider} />
        <button type="button" className={styles.actionRow} onClick={() => closeAnd(() => openSvnSwitchDialog(repo))}>
          <Icon name="branch" size={14} />
          <span>
            <T>Switch…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => openSvnBranchOrTagDialog(repo))}
        >
          <Icon name="plus" size={14} />
          <span>
            <T>Branch or Tag…</T>
          </span>
        </button>
        <button type="button" className={styles.actionRow} onClick={() => closeAnd(() => openSvnMergeDialog(repo))}>
          <Icon name="merge" size={14} />
          <span>
            <T>Merge From…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => openSvnConfigureBranchesDialog(repo))}
        >
          <Icon name="settings" size={14} />
          <span>
            <T>Configure Branches…</T>
          </span>
        </button>
        <button type="button" className={styles.actionRow} onClick={() => closeAnd(() => openSvnCleanupDialog(repo))}>
          <Icon name="refresh" size={14} />
          <span>
            <T>Cleanup…</T>
          </span>
        </button>
        <button type="button" className={styles.actionRow} onClick={() => closeAnd(() => openSvnRelocateDialog(repo))}>
          <Icon name="link" size={14} />
          <span>
            <T>Relocate…</T>
          </span>
        </button>
        <button
          type="button"
          className={styles.actionRow}
          onClick={() => closeAnd(() => openSvnExportDialog(info?.url ?? repo))}
        >
          <Icon name="folder-open" size={14} />
          <span>
            <T>Export…</T>
          </span>
        </button>

        {layout && (showTrunk || filteredBranches.length > 0 || filteredTags.length > 0) && (
          <>
            <div className={styles.divider} />
            <div className={styles.section}>
              <T>Branches & Tags</T>
            </div>
            <div className={styles.popupScroll}>
              {showTrunk && layout.trunkUrl && (
                <div className={styles.branchRow}>
                  <span className={styles.branchName}>trunk</span>
                  <div className={styles.branchActions}>
                    <Button onClick={() => closeAnd(() => openSvnSwitchDialog(repo, layout.trunkUrl!))}>Switch</Button>
                    <Button onClick={() => closeAnd(() => openSvnMergeDialog(repo, layout.trunkUrl!))}>Merge</Button>
                  </div>
                </div>
              )}
              {filteredBranches.map((b) => (
                <div key={b.url} className={styles.branchRow}>
                  <span className={styles.branchName}>{`branches/${urlName(b, "branch")}`}</span>
                  <div className={styles.branchActions}>
                    <Button onClick={() => closeAnd(() => openSvnSwitchDialog(repo, b.url))}>Switch</Button>
                    <Button onClick={() => closeAnd(() => openSvnMergeDialog(repo, b.url))}>Merge</Button>
                  </div>
                </div>
              ))}
              {filteredTags.map((t) => (
                <div key={t.url} className={styles.branchRow}>
                  <span className={styles.branchName}>{`tags/${urlName(t, "tag")}`}</span>
                  <div className={styles.branchActions}>
                    <Button onClick={() => closeAnd(() => openSvnSwitchDialog(repo, t.url))}>Switch</Button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Popup>
  );
}
