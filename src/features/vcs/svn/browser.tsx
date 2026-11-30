/** Subversion Repository Browser (IDEA's SVN Repositories tool window/dialog) & Export dialog. */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Commit, SvnDepth, SvnRemoteEntry } from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  Input,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  showContextMenu,
  type DialogButton,
} from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirmDialog, openDialog, promptText } from "../dialogs";
import { formatTime } from "../model";
import { errorMessage, runOp } from "../ops";
import commonStyles from "../common.module.css";
import styles from "../svn.module.css";
import {
  EXPLICIT_DEPTH_OPTIONS,
  addSavedRepoUrl,
  formatSvnSize,
  joinSvnUrl,
  logSvnCommand,
  normalizeSvnUrl,
  removeSavedRepoUrl,
  savedRepoUrls,
  svnChannel,
} from "./shared";

export function openSvnRepositoryBrowser(initialUrl?: string) {
  openDialog((close) => <SvnRepositoryBrowserDialog initialUrl={initialUrl} onClose={close} />);
}

export function pickSvnRemoteUrl(initialUrl?: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null, close: () => void) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };
    openDialog((close) => (
      <SvnRepositoryBrowserDialog
        initialUrl={initialUrl}
        onPick={(url) => finish(url, close)}
        onClose={() => finish(null, close)}
      />
    ));
  });
}

export function openSvnExportDialog(initialSource?: string) {
  openDialog((close) => <SvnExportDialog initialSource={initialSource} onClose={close} />);
}

interface RemoteSelection {
  url: string;
  kind: string;
  name: string;
}

type DetailTab = "preview" | "history";

function parentUrl(url: string): string {
  const clean = normalizeSvnUrl(url);
  const idx = clean.lastIndexOf("/");
  if (idx <= clean.indexOf("://") + 2) return clean;
  return clean.slice(0, idx);
}

export function SvnRepositoryBrowserDialog({
  initialUrl,
  onPick,
  onClose,
}: {
  initialUrl?: string;
  onPick?: (url: string) => void;
  onClose: () => void;
}) {
  const [roots, setRoots] = useState<string[]>(() => {
    const initial = initialUrl?.trim() ? addSavedRepoUrl(initialUrl) : savedRepoUrls();
    return initial;
  });
  const [activeRoot, setActiveRoot] = useState<string>(() => {
    const clean = initialUrl ? normalizeSvnUrl(initialUrl) : "";
    return clean || savedRepoUrls()[0] || "";
  });
  const [revision, setRevision] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [childrenByUrl, setChildrenByUrl] = useState<Record<string, SvnRemoteEntry[]>>({});
  const [loadingUrls, setLoadingUrls] = useState<Set<string>>(() => new Set());
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<RemoteSelection | null>(() =>
    activeRoot ? { url: activeRoot, kind: "dir", name: activeRoot } : null,
  );
  const [detailTab, setDetailTab] = useState<DetailTab>("history");
  const [reloadTick, setReloadTick] = useState(0);

  const [previewState, setPreviewState] = useState<{
    key: string;
    content: string | null;
    error: string | null;
  }>({ key: "", content: null, error: null });

  const [historyState, setHistoryState] = useState<{
    key: string;
    commits: Commit[];
    error: string | null;
  }>({ key: "", commits: [], error: null });

  const effectiveRev = revision.trim() || null;

  const fetchDir = useCallback(
    (url: string) => {
      const clean = normalizeSvnUrl(url);
      if (!clean) return;
      setLoadingUrls((prev) => new Set(prev).add(clean));
      setTreeErrors((prev) => {
        if (!(clean in prev)) return prev;
        const copy = { ...prev };
        delete copy[clean];
        return copy;
      });
      logSvnCommand(`list --xml ${effectiveRev ? `-r ${effectiveRev} ` : ""}${clean}`);
      void call(commands.vcsSvnListUrl(nextRequestId(), clean, effectiveRev))
        .then((entries) => {
          setChildrenByUrl((prev) => ({ ...prev, [clean]: entries }));
        })
        .catch((e) => {
          setTreeErrors((prev) => ({ ...prev, [clean]: errorMessage(e) }));
        })
        .finally(() => {
          setLoadingUrls((prev) => {
            if (!prev.has(clean)) return prev;
            const next = new Set(prev);
            next.delete(clean);
            return next;
          });
        });
    },
    [effectiveRev],
  );

  // Load the root URL whenever activeRoot, revision, or reloadTick changes.
  useEffect(() => {
    const clean = normalizeSvnUrl(activeRoot);
    if (!clean) return;
    let alive = true;
    const req = nextRequestId();
    logSvnCommand(`list --xml ${effectiveRev ? `-r ${effectiveRev} ` : ""}${clean}`);
    void call(commands.vcsSvnListUrl(req, clean, effectiveRev))
      .then((entries) => {
        if (!alive) return;
        setExpanded((prev) => new Set(prev).add(clean));
        setChildrenByUrl((prev) => ({ ...prev, [clean]: entries }));
        setTreeErrors((prev) => {
          if (!(clean in prev)) return prev;
          const next = { ...prev };
          delete next[clean];
          return next;
        });
      })
      .catch((e) => {
        if (!alive) return;
        setTreeErrors((prev) => ({ ...prev, [clean]: errorMessage(e) }));
      });
    return () => {
      alive = false;
    };
  }, [activeRoot, effectiveRev, reloadTick]);

  // Load file preview when Preview tab is active for a file entry.
  const previewKey =
    detailTab === "preview" && selected && selected.kind === "file"
      ? `${selected.url}::${effectiveRev ?? "HEAD"}::${reloadTick}`
      : "";
  useEffect(() => {
    if (!previewKey || !selected) return;
    let alive = true;
    const req = nextRequestId();
    logSvnCommand(`cat ${effectiveRev ? `-r ${effectiveRev} ` : ""}${selected.url}`);
    void call(commands.vcsSvnCatUrl(req, selected.url, effectiveRev)).then(
      (content) => {
        if (alive) setPreviewState({ key: previewKey, content, error: null });
      },
      (e) => {
        if (alive) setPreviewState({ key: previewKey, content: null, error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [previewKey, selected, effectiveRev]);

  // Load remote history when History tab is active.
  const historyKey =
    detailTab === "history" && selected?.url ? `${selected.url}::${effectiveRev ?? "HEAD"}::${reloadTick}` : "";
  useEffect(() => {
    if (!historyKey || !selected?.url) return;
    let alive = true;
    const req = nextRequestId();
    logSvnCommand(`log --xml ${effectiveRev ? `-r ${effectiveRev}:1 ` : ""}-l 100 ${selected.url}`);
    void call(commands.vcsSvnRemoteLog(req, selected.url, effectiveRev, 100)).then(
      (commits) => {
        if (alive) setHistoryState({ key: historyKey, commits, error: null });
      },
      (e) => {
        if (alive) setHistoryState({ key: historyKey, commits: [], error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [historyKey, selected?.url, effectiveRev]);

  const toggleExpand = (entry: { url: string; kind: string; name: string }) => {
    const clean = normalizeSvnUrl(entry.url);
    setSelected({ url: clean, kind: entry.kind, name: entry.name });
    if (entry.kind !== "dir") return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(clean)) {
        next.delete(clean);
      } else {
        next.add(clean);
        if (!childrenByUrl[clean]) fetchDir(clean);
      }
      return next;
    });
  };

  const addRepositoryLocation = async () => {
    const res = await promptText({
      title: "New Repository Location",
      label: "Repository URL:",
      initial: activeRoot || "https://",
      placeholder: "https://svn.example.com/repos/project",
      okLabel: "Add",
      validate: (v) => (v.trim() ? null : tx("Enter a repository URL")),
    });
    if (!res) return;
    const clean = normalizeSvnUrl(res.value);
    setRoots(addSavedRepoUrl(clean));
    setActiveRoot(clean);
    setSelected({ url: clean, kind: "dir", name: clean });
    setReloadTick((t) => t + 1);
  };

  const removeActiveLocation = () => {
    if (!activeRoot) return;
    const next = removeSavedRepoUrl(activeRoot);
    setRoots(next);
    const fallback = next[0] ?? "";
    setActiveRoot(fallback);
    setSelected(fallback ? { url: fallback, kind: "dir", name: fallback } : null);
  };

  const currentUrl = selected?.url || activeRoot;

  const checkoutTarget = (targetUrl: string) => {
    void import("../clone").then((m) => m.showCloneDialog(targetUrl, "svn"));
  };

  const createRemoteFolder = async (baseUrl: string) => {
    const nameRes = await promptText({
      title: "New Remote Folder",
      label: "Folder name:",
      okLabel: "Create",
      validate: (v) => (v.trim() ? null : tx("Enter a folder name")),
    });
    if (!nameRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: tx`Create folder ${nameRes.value.trim()}`,
      okLabel: "OK",
    });
    if (!msgRes) return;
    const targetUrl = joinSvnUrl(baseUrl, nameRes.value.trim());
    logSvnCommand(`mkdir ${targetUrl}`);
    await runOp(tx("New Remote Folder"), () =>
      call(commands.vcsSvnRemoteMkdir(targetUrl, msgRes.value.trim() || "Create folder")),
    );
    fetchDir(baseUrl);
  };

  const copyRemoteItem = async (sourceUrl: string) => {
    const destRes = await promptText({
      title: "Branch or Tag",
      label: "Destination URL:",
      initial: parentUrl(sourceUrl),
      okLabel: "Copy",
      validate: (v) => (v.trim() ? null : tx("Enter a destination URL")),
    });
    if (!destRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: "Copy in Subversion repository",
      okLabel: "OK",
    });
    if (!msgRes) return;
    logSvnCommand(`copy ${sourceUrl} ${destRes.value.trim()}`);
    await runOp(tx("Branch or Tag"), () =>
      call(
        commands.vcsSvnRemoteCopy(
          sourceUrl,
          destRes.value.trim(),
          effectiveRev,
          msgRes.value.trim() || "Copy in repository",
        ),
      ),
    );
    fetchDir(parentUrl(destRes.value.trim()));
  };

  const deleteRemoteItem = async (targetUrl: string) => {
    const ok = await confirmDialog({
      title: "Delete from Repository",
      message: tx`Delete ${targetUrl} from the Subversion repository?`,
      okLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: tx`Delete ${targetUrl.split("/").pop() ?? targetUrl}`,
      okLabel: "Delete",
    });
    if (!msgRes) return;
    logSvnCommand(`delete ${targetUrl}`);
    await runOp(tx("Delete from Repository"), () =>
      call(commands.vcsSvnRemoteDelete(targetUrl, msgRes.value.trim() || "Delete remote item")),
    );
    const parent = parentUrl(targetUrl);
    if (normalizeSvnUrl(targetUrl) === normalizeSvnUrl(activeRoot)) {
      removeActiveLocation();
    } else {
      fetchDir(parent);
    }
  };

  const openEntryContextMenu = (e: React.MouseEvent, entry: RemoteSelection) => {
    e.preventDefault();
    setSelected(entry);
    const dirTarget = entry.kind === "dir" ? entry.url : parentUrl(entry.url);
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Checkout…", run: () => checkoutTarget(entry.url) },
      { label: "Export…", run: () => openSvnExportDialog(entry.url) },
      { kind: "separator" },
      { label: "Branch or Tag…", run: () => void copyRemoteItem(entry.url) },
      { label: "New Folder…", run: () => void createRemoteFolder(dirTarget) },
      { label: "Delete…", run: () => void deleteRemoteItem(entry.url) },
      { kind: "separator" },
      {
        label: "Copy URL",
        run: () => {
          void writeClipboardText(entry.url);
          notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL") });
        },
      },
      { label: "Refresh", run: () => fetchDir(dirTarget) },
    ]);
  };

  const treeRows = useMemo(() => {
    const rows: { entry: RemoteSelection; depth: number; meta: string }[] = [];
    const rootClean = normalizeSvnUrl(activeRoot);
    if (!rootClean) return rows;
    const walk = (url: string, depth: number) => {
      if (!expanded.has(url)) return;
      const children = childrenByUrl[url] ?? [];
      for (const child of children) {
        const clean = normalizeSvnUrl(child.url);
        const revLabel = child.revision !== null ? `r${child.revision}` : "";
        const sizeLabel = child.kind === "file" ? formatSvnSize(child.size) : "";
        const meta = [revLabel, child.author ?? "", sizeLabel].filter(Boolean).join(" · ");
        rows.push({
          entry: { url: clean, kind: child.kind, name: child.name },
          depth,
          meta,
        });
        if (child.kind === "dir") walk(clean, depth + 1);
      }
    };
    rows.push({
      entry: { url: rootClean, kind: "dir", name: rootClean },
      depth: 0,
      meta: "",
    });
    walk(rootClean, 1);
    return rows;
  }, [activeRoot, expanded, childrenByUrl]);

  const previewLoading = !!previewKey && previewState.key !== previewKey;
  const historyLoading = !!historyKey && historyState.key !== historyKey;

  const buttons: DialogButton[] = onPick
    ? [
        { label: "Cancel", role: "cancel" },
        {
          label: "Select",
          role: "default",
          disabled: !currentUrl,
          onClick: () => {
            if (currentUrl) onPick(currentUrl);
          },
        },
      ]
    : [{ label: "Close", role: "cancel" }];

  return (
    <Dialog
      open
      title={onPick ? tx("Select Subversion URL") : tx("Browse Subversion Repository")}
      onClose={onClose}
      buttons={buttons}
      width="min(940px, calc(100vw - 48px))"
      resizable="both"
    >
      <div className={styles.browserWrap}>
        <div className={styles.browserBar}>
          <Select
            className={styles.grow}
            value={activeRoot}
            options={
              roots.length
                ? roots.map((u) => ({ value: u, label: u }))
                : [{ value: "", label: tx("No repository locations configured") }]
            }
            onChange={(v) => {
              setActiveRoot(v);
              setSelected(v ? { url: v, kind: "dir", name: v } : null);
            }}
          />
          <Button onClick={() => void addRepositoryLocation()}>
            <Icon name="plus" />
            <T>Add URL…</T>
          </Button>
          {activeRoot && (
            <Button onClick={removeActiveLocation} title="Discard Repository Location">
              <Icon name="trash" />
            </Button>
          )}
          <Input
            value={revision}
            onChange={(e) => setRevision(e.target.value)}
            placeholder="HEAD"
            style={{ width: 92 }}
          />
          <Button
            onClick={() => {
              if (activeRoot) {
                fetchDir(activeRoot);
                setReloadTick((t) => t + 1);
              }
            }}
            disabled={!activeRoot}
          >
            <Icon name="refresh" />
            <T>Refresh</T>
          </Button>
          {currentUrl && !onPick && (
            <>
              <Button onClick={() => checkoutTarget(currentUrl)}>
                <T>Checkout…</T>
              </Button>
              <Button onClick={() => openSvnExportDialog(currentUrl)}>
                <T>Export…</T>
              </Button>
            </>
          )}
        </div>

        <SplitGroup orientation="horizontal" className={styles.browserSplit}>
          <SplitPanel defaultSize={45} minSize={24}>
            <div className={styles.browserPane}>
              <div className={styles.browserTree}>
                {!activeRoot ? (
                  <div className={styles.empty}>
                    <span>
                      <T>Add a Subversion repository URL to browse its contents</T>
                    </span>
                    <Button onClick={() => void addRepositoryLocation()}>
                      <T>Add Repository URL…</T>
                    </Button>
                  </div>
                ) : (
                  treeRows.map(({ entry, depth, meta }) => {
                    const isExpanded = expanded.has(entry.url);
                    const isLoading = loadingUrls.has(entry.url);
                    const isSelected = selected?.url === entry.url;
                    const err = treeErrors[entry.url];
                    return (
                      <div key={entry.url}>
                        <div
                          role="button"
                          tabIndex={0}
                          className={styles.branchRow}
                          style={{
                            paddingLeft: 10 + depth * 16,
                            background: isSelected ? "var(--bg-selected)" : undefined,
                          }}
                          onClick={() => setSelected(entry)}
                          onDoubleClick={() => toggleExpand(entry)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              toggleExpand(entry);
                            }
                          }}
                          onContextMenu={(e) => openEntryContextMenu(e, entry)}
                        >
                          <span className={styles.browserRow}>
                            {entry.kind === "dir" ? (
                              <span
                                role="button"
                                tabIndex={-1}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleExpand(entry);
                                }}
                                style={{ display: "inline-flex", alignItems: "center" }}
                              >
                                <Icon name={isExpanded ? "chevron-down" : "chevron-right"} />
                              </span>
                            ) : (
                              <span style={{ width: 14 }} />
                            )}
                            <Icon name={entry.kind === "dir" ? "folder" : "file"} />
                            <span className={styles.path}>{entry.name}</span>
                            {isLoading ? <Spinner /> : meta && <span className={styles.browserMeta}>{meta}</span>}
                          </span>
                        </div>
                        {err && (
                          <div className={commonStyles.error} style={{ paddingLeft: 26 + depth * 16 }}>
                            {err}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </SplitPanel>

          <SplitHandle />

          <SplitPanel defaultSize={55} minSize={25}>
            <div className={styles.browserPane}>
              <div className={styles.modeTabs}>
                <Button
                  variant={detailTab === "history" ? "primary" : undefined}
                  onClick={() => setDetailTab("history")}
                >
                  <T>History</T>
                </Button>
                <Button
                  variant={detailTab === "preview" ? "primary" : undefined}
                  onClick={() => setDetailTab("preview")}
                >
                  <T>Preview</T>
                </Button>
                {selected && (
                  <span className={styles.branchesPaneUrl} title={selected.url}>
                    {selected.url}
                  </span>
                )}
              </div>

              {detailTab === "preview" ? (
                selected?.kind !== "file" ? (
                  <div className={styles.empty}>
                    <T>Select a file in the repository tree to preview its contents</T>
                  </div>
                ) : previewLoading ? (
                  <div className={styles.empty}>
                    <Spinner />
                  </div>
                ) : previewState.error ? (
                  <div className={commonStyles.error}>{previewState.error}</div>
                ) : (
                  <pre className={styles.previewCode}>{previewState.content ?? ""}</pre>
                )
              ) : historyLoading ? (
                <div className={styles.empty}>
                  <Spinner />
                </div>
              ) : historyState.error ? (
                <div className={commonStyles.error}>{historyState.error}</div>
              ) : historyState.commits.length === 0 ? (
                <div className={styles.empty}>
                  <T>No revision history loaded</T>
                </div>
              ) : (
                <div className={styles.browserTree}>
                  {historyState.commits.map((c) => (
                    <div key={c.id} className={styles.branchRow}>
                      <span className={styles.browserRow}>
                        <span className={styles.badge}>{c.id}</span>
                        <span className={styles.path}>{c.summary || tx("(no comment)")}</span>
                        <span className={styles.metaCell}>{c.author}</span>
                        <span className={styles.metaCell}>{formatTime(c.timeMs)}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </SplitPanel>
        </SplitGroup>
      </div>
    </Dialog>
  );
}

function SvnExportDialog({ initialSource = "", onClose }: { initialSource?: string; onClose: () => void }) {
  const [source, setSource] = useState(initialSource);
  const [dest, setDest] = useState("");
  const [revision, setRevision] = useState("");
  const [depth, setDepth] = useState<SvnDepth>("infinity");
  const [ignoreExternals, setIgnoreExternals] = useState(() => workflowSettings().vcs.svn.ignoreExternals);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browseRemote = async () => {
    const picked = await pickSvnRemoteUrl(source || undefined);
    if (picked) setSource(picked);
  };

  const browseDest = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Select Export Destination Directory",
      defaultPath: dest || undefined,
    });
    const dir = Array.isArray(picked) ? picked[0] : picked;
    if (dir) setDest(dir);
  };

  const submit = async () => {
    if (busy) return;
    const src = source.trim();
    const dst = dest.trim();
    if (!src) {
      setError(tx("Enter a Subversion URL or working copy path to export"));
      return;
    }
    if (!dst) {
      setError(tx("Select a destination directory"));
      return;
    }
    const rev = revision.trim() || null;
    if (rev && !/^\d+$/.test(rev) && rev.toUpperCase() !== "HEAD") {
      setError(tx("Enter HEAD or a numeric revision"));
      return;
    }
    setBusy(true);
    setError(null);
    setLog([]);
    logSvnCommand(`export ${src} ${dst}`);
    const req = nextRequestId();
    const channel = svnChannel((line) => setLog((prev) => [...prev, line]));
    try {
      await call(commands.vcsSvnExport(req, src, dst, rev, depth, ignoreExternals, channel));
      notifications().notify({
        group: "vcs",
        level: "info",
        title: tx`Exported Subversion tree to ${dst}`,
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
      title="Export from Subversion"
      onClose={onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Exporting…" : "Export", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={520}
    >
      <div className={commonStyles.form}>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>From URL / Path</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="https://svn.example.com/repos/project/trunk"
            />
            <Button onClick={() => void browseRemote()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>To directory</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              value={dest}
              onChange={(e) => setDest(e.target.value)}
              placeholder="/path/to/export-dir"
            />
            <Button onClick={() => void browseDest()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Revision</T>
          </span>
          <Input value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="HEAD" />
        </div>
        <div className={commonStyles.inlinePrompt}>
          <span className={commonStyles.fieldLabel}>
            <T>Depth</T>
          </span>
          <Select value={depth} onChange={(v) => setDepth(v as SvnDepth)} options={EXPLICIT_DEPTH_OPTIONS} />
        </div>
        <Checkbox checked={ignoreExternals} onChange={setIgnoreExternals} label="Ignore externals" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
