/** Subversion Repository Browser (IDEA's SVN Repositories tool window) & Export dialog. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import type { Commit, SvnDepth, SvnRemoteEntry } from "@/bindings";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  showContextMenu,
  type DialogButton,
  type SelectOption,
} from "@/ui";
import { notifications } from "@/workbench/contributions";
import { confirmDialog, openDialog, promptText } from "./dialogs";
import { formatSize, formatTime } from "./model";
import { errorMessage, logConsole, runOp } from "./ops";
import clsx from "clsx";
import commonStyles from "./common.module.css";
import styles from "./svn.module.css";

const SAVED_REPO_URLS_KEY = "openidea.svn.repoUrls";
const MAX_SAVED_REPO_URLS = 20;

export const SVN_DEPTH_OPTIONS: readonly SelectOption[] = [
  { value: "infinity", label: "Infinity (full recursion)" },
  { value: "immediates", label: "Immediates (direct children)" },
  { value: "files", label: "Files (direct file children)" },
  { value: "empty", label: "Empty (target only)" },
];

export function normalizeSvnUrl(url: string): string {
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

export function joinSvnUrl(base: string, child: string): string {
  const cleanBase = normalizeSvnUrl(base);
  const segments = child
    .trim()
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment));
  if (!segments.length) return cleanBase;
  const encoded = segments.join("/");
  return cleanBase.endsWith("/") ? `${cleanBase}${encoded}` : `${cleanBase}/${encoded}`;
}

function treeCacheKey(url: string, rev: string | null): string {
  return `${normalizeSvnUrl(url)}@@${rev ?? "HEAD"}`;
}

function parentUrl(url: string): string {
  const clean = normalizeSvnUrl(url);
  const idx = clean.lastIndexOf("/");
  if (idx <= clean.indexOf("://") + 2) return clean;
  return clean.slice(0, idx);
}

/** Validates an optional SVN revision (`HEAD`, numeric, or `{YYYY-MM-DD}`). */
export function validateSvnRevision(value: string): string | null {
  const rev = value.trim();
  if (!rev) return null;
  if (/^\d+$/.test(rev) || rev.toUpperCase() === "HEAD") return null;
  if (/^\{\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?Z?\}$/.test(rev)) return null;
  return "Enter HEAD, a numeric revision, or {YYYY-MM-DD}";
}

export function savedSvnRepoUrls(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED_REPO_URLS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const clean = normalizeSvnUrl(item);
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out.slice(0, MAX_SAVED_REPO_URLS);
  } catch {
    return [];
  }
}

export function addSavedSvnRepoUrl(url: string): string[] {
  const clean = normalizeSvnUrl(url);
  const existing = savedSvnRepoUrls();
  if (!clean) return existing;
  const next = [clean, ...existing.filter((u) => u !== clean)].slice(0, MAX_SAVED_REPO_URLS);
  try {
    localStorage.setItem(SAVED_REPO_URLS_KEY, JSON.stringify(next));
  } catch {
    // non-fatal persistence failure
  }
  return next;
}

export function removeSavedSvnRepoUrl(url: string): string[] {
  const clean = normalizeSvnUrl(url);
  const next = savedSvnRepoUrls().filter((u) => u !== clean);
  try {
    localStorage.setItem(SAVED_REPO_URLS_KEY, JSON.stringify(next));
  } catch {
    // non-fatal persistence failure
  }
  return next;
}

export function replaceSavedSvnRepoUrl(oldUrl: string, newUrl: string): string[] {
  const cleanOld = normalizeSvnUrl(oldUrl);
  const cleanNew = normalizeSvnUrl(newUrl);
  const existing = savedSvnRepoUrls();
  if (!cleanNew) return existing;
  const replaced = existing.map((u) => (u === cleanOld ? cleanNew : u));
  if (!replaced.includes(cleanNew)) replaced.unshift(cleanNew);
  const seen = new Set<string>();
  const next = replaced.filter((u) => {
    if (seen.has(u)) return false;
    seen.add(u);
    return true;
  });
  try {
    localStorage.setItem(SAVED_REPO_URLS_KEY, JSON.stringify(next.slice(0, MAX_SAVED_REPO_URLS)));
  } catch {
    // non-fatal persistence failure
  }
  return next.slice(0, MAX_SAVED_REPO_URLS);
}

export function openSvnRepositoryBrowser(initialUrl?: string, initialRevision?: string) {
  openDialog((close) => (
    <SvnRepositoryBrowserDialog initialUrl={initialUrl} initialRevision={initialRevision} onClose={close} />
  ));
}

export interface PickedSvnTarget {
  url: string;
  revision: string | null;
}

export function pickSvnRemoteTarget(initialUrl?: string, initialRevision?: string): Promise<PickedSvnTarget | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: PickedSvnTarget | null, close: () => void) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };
    openDialog((close) => (
      <SvnRepositoryBrowserDialog
        initialUrl={initialUrl}
        initialRevision={initialRevision}
        onPick={(url, revision) => finish({ url, revision }, close)}
        onClose={() => finish(null, close)}
      />
    ));
  });
}

export async function pickSvnRemoteUrl(initialUrl?: string): Promise<string | null> {
  return (await pickSvnRemoteTarget(initialUrl))?.url ?? null;
}

export function openSvnExportDialog(initialSource?: string, initialRevision?: string) {
  openDialog((close) => (
    <SvnExportDialog initialSource={initialSource} initialRevision={initialRevision} onClose={close} />
  ));
}

interface RemoteSelection {
  url: string;
  kind: string;
  name: string;
}

type DetailTab = "history" | "preview";

export function SvnRepositoryBrowserDialog({
  initialUrl,
  initialRevision = "",
  onPick,
  onClose,
}: {
  initialUrl?: string;
  initialRevision?: string;
  onPick?: (url: string, revision: string | null) => void;
  onClose: () => void;
}) {
  const [roots, setRoots] = useState<string[]>(() => {
    const saved = savedSvnRepoUrls();
    const clean = initialUrl ? normalizeSvnUrl(initialUrl) : "";
    return clean ? [clean, ...saved.filter((u) => normalizeSvnUrl(u) !== clean)] : saved;
  });
  const [activeRoot, setActiveRoot] = useState<string>(() => {
    const clean = initialUrl ? normalizeSvnUrl(initialUrl) : "";
    return clean || savedSvnRepoUrls()[0] || "";
  });
  useEffect(() => {
    const trimmed = initialUrl?.trim();
    if (trimmed) addSavedSvnRepoUrl(trimmed);
  }, [initialUrl]);

  const [revision, setRevision] = useState(initialRevision);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const expandedRef = useRef(expanded);
  useEffect(() => {
    expandedRef.current = expanded;
  }, [expanded]);
  const [childrenByUrl, setChildrenByUrl] = useState<Record<string, SvnRemoteEntry[]>>({});
  const [loadingUrls, setLoadingUrls] = useState<Set<string>>(() => new Set());
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const reqSeqRef = useRef(new Map<string, number>());
  const nextSeqRef = useRef(0);
  const [selected, setSelected] = useState<RemoteSelection | null>(() =>
    activeRoot ? { url: activeRoot, kind: "dir", name: activeRoot } : null,
  );
  const [detailTab, setDetailTab] = useState<DetailTab>("history");
  const [reloadTick, setReloadTick] = useState(0);

  const [rootStatus, setRootStatus] = useState<{ key: string; error: string | null }>({
    key: "",
    error: null,
  });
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

  const revInvalid = validateSvnRevision(revision);
  const effectiveRev = !revInvalid && revision.trim() ? revision.trim() : null;
  const isHistorical = Boolean(effectiveRev && effectiveRev.toUpperCase() !== "HEAD");
  const activeClean = normalizeSvnUrl(activeRoot);
  const activeRootKey = activeClean ? treeCacheKey(activeClean, effectiveRev) : "";
  const rootLoadKey = activeClean && !revInvalid ? `${activeClean}::${effectiveRev ?? "HEAD"}::${reloadTick}` : "";

  const fetchDir = useCallback(
    (url: string) => {
      const clean = normalizeSvnUrl(url);
      if (!clean || revInvalid) return;
      const rev = effectiveRev;
      const cacheKey = treeCacheKey(clean, rev);
      const seq = (nextSeqRef.current += 1);
      reqSeqRef.current.set(cacheKey, seq);

      setLoadingUrls((prev) => new Set(prev).add(cacheKey));
      setTreeErrors((prev) => {
        if (!(cacheKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[cacheKey];
        return copy;
      });
      logConsole("cmd", `svn list --xml ${rev ? `-r ${rev} ` : ""}${clean}`);
      void call(commands.svnListUrl(nextRequestId(), clean, rev))
        .then((entries) => {
          if (reqSeqRef.current.get(cacheKey) !== seq) return;
          setChildrenByUrl((prev) => ({ ...prev, [cacheKey]: entries }));
        })
        .catch((e) => {
          if (reqSeqRef.current.get(cacheKey) !== seq) return;
          setTreeErrors((prev) => ({ ...prev, [cacheKey]: errorMessage(e) }));
        })
        .finally(() => {
          if (reqSeqRef.current.get(cacheKey) !== seq) return;
          setLoadingUrls((prev) => {
            if (!prev.has(cacheKey)) return prev;
            const next = new Set(prev);
            next.delete(cacheKey);
            return next;
          });
        });
    },
    [effectiveRev, revInvalid],
  );

  // Load the active repository root (and any expanded subdirectories) whenever activeRoot, revision, or reloadTick changes.
  useEffect(() => {
    if (!rootLoadKey || !activeClean) return;
    let alive = true;
    const rev = effectiveRev;
    const cacheKey = treeCacheKey(activeClean, rev);
    const seq = (nextSeqRef.current += 1);
    reqSeqRef.current.set(cacheKey, seq);
    const req = nextRequestId();
    logConsole("cmd", `svn list --xml ${rev ? `-r ${rev} ` : ""}${activeClean}`);
    void call(commands.svnListUrl(req, activeClean, rev))
      .then((entries) => {
        if (!alive || reqSeqRef.current.get(cacheKey) !== seq) return;
        setExpanded((prev) => new Set(prev).add(activeClean));
        setChildrenByUrl((prev) => ({ ...prev, [cacheKey]: entries }));
        setTreeErrors((prev) => {
          if (!(cacheKey in prev)) return prev;
          const next = { ...prev };
          delete next[cacheKey];
          return next;
        });
        setRootStatus({ key: rootLoadKey, error: null });
      })
      .catch((e) => {
        if (!alive || reqSeqRef.current.get(cacheKey) !== seq) return;
        const msg = errorMessage(e);
        setTreeErrors((prev) => ({ ...prev, [cacheKey]: msg }));
        setRootStatus({ key: rootLoadKey, error: msg });
      });

    for (const expandedUrl of expandedRef.current) {
      const cleanExpanded = normalizeSvnUrl(expandedUrl);
      if (cleanExpanded && cleanExpanded !== activeClean) {
        fetchDir(cleanExpanded);
      }
    }

    return () => {
      alive = false;
    };
  }, [activeClean, effectiveRev, rootLoadKey, fetchDir]);

  const previewKey =
    detailTab === "preview" && selected?.kind === "file" && !revInvalid
      ? `${selected.url}::${effectiveRev ?? "HEAD"}::${reloadTick}`
      : "";
  useEffect(() => {
    if (!previewKey || !selected) return;
    let alive = true;
    const req = nextRequestId();
    logConsole("cmd", `svn cat ${effectiveRev ? `-r ${effectiveRev} ` : ""}${selected.url}`);
    void call(commands.svnCatUrl(req, selected.url, effectiveRev)).then(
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

  const historyKey =
    detailTab === "history" && selected?.url && !revInvalid
      ? `${selected.url}::${effectiveRev ?? "HEAD"}::${reloadTick}`
      : "";
  useEffect(() => {
    if (!historyKey || !selected?.url) return;
    let alive = true;
    const req = nextRequestId();
    logConsole("cmd", `svn log --xml ${effectiveRev ? `-r ${effectiveRev}:1 ` : ""}--limit 100 ${selected.url}`);
    void call(commands.svnRemoteLog(req, selected.url, effectiveRev, 100)).then(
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

  const toggleExpand = (entry: RemoteSelection) => {
    const clean = normalizeSvnUrl(entry.url);
    setSelected({ url: clean, kind: entry.kind, name: entry.name });
    if (entry.kind !== "dir") return;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(clean)) {
        next.delete(clean);
      } else {
        next.add(clean);
        if (!childrenByUrl[treeCacheKey(clean, effectiveRev)]) fetchDir(clean);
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
      validate: (v) => (v.trim().includes("://") ? null : tx("Enter a valid Subversion repository URL")),
    });
    if (!res) return;
    const clean = normalizeSvnUrl(res.value);
    setRoots(addSavedSvnRepoUrl(clean));
    setActiveRoot(clean);
    setSelected({ url: clean, kind: "dir", name: clean });
    setReloadTick((t) => t + 1);
  };

  const removeActiveLocation = () => {
    if (!activeRoot) return;
    const next = removeSavedSvnRepoUrl(activeRoot);
    setRoots(next);
    const fallback = next[0] ?? "";
    setActiveRoot(fallback);
    setSelected(fallback ? { url: fallback, kind: "dir", name: fallback } : null);
  };

  const currentUrl = selected?.url || activeRoot;

  const checkoutTarget = (targetUrl: string) => {
    void import("./clone").then((m) => m.showCloneDialog(targetUrl, "subversion", effectiveRev ?? ""));
  };

  const createRemoteFolder = async (baseUrl: string) => {
    const nameRes = await promptText({
      title: "New Remote Folder",
      label: "Folder name:",
      okLabel: "Create",
      validate: (v) => (v.trim() && !v.trim().startsWith("-") ? null : tx("Enter a folder name")),
    });
    if (!nameRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: tx`Create folder ${nameRes.value.trim()}`,
      okLabel: "Create",
    });
    if (!msgRes) return;
    const targetUrl = joinSvnUrl(baseUrl, nameRes.value.trim());
    logConsole("cmd", `svn mkdir ${targetUrl}`);
    await runOp(tx("New Remote Folder"), () =>
      call(commands.svnRemoteMkdir(nextRequestId(), targetUrl, msgRes.value.trim() || "Create directory")),
    );
    fetchDir(baseUrl);
  };

  const copyRemoteItem = async (sourceUrl: string) => {
    const destRes = await promptText({
      title: "Branch or Tag",
      label: "Destination URL:",
      initial: parentUrl(sourceUrl),
      okLabel: "Copy",
      validate: (v) => (v.trim().includes("://") ? null : tx("Enter a destination URL")),
    });
    if (!destRes) return;
    const msgRes = await promptText({
      title: "Commit Message",
      label: "Message:",
      initial: "Copy in Subversion repository",
      okLabel: "Copy",
    });
    if (!msgRes) return;
    const destUrl = normalizeSvnUrl(destRes.value);
    logConsole("cmd", `svn copy ${sourceUrl} ${destUrl}`);
    await runOp(tx("Branch or Tag"), () =>
      call(commands.svnRemoteCopy(nextRequestId(), sourceUrl, destUrl, effectiveRev, msgRes.value.trim() || "Copy")),
    );
    fetchDir(parentUrl(destUrl));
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
    logConsole("cmd", `svn delete ${targetUrl}`);
    await runOp(tx("Delete from Repository"), () =>
      call(commands.svnRemoteDelete(nextRequestId(), targetUrl, msgRes.value.trim() || "Delete")),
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
      { label: "Export…", run: () => openSvnExportDialog(entry.url, effectiveRev ?? undefined) },
      { kind: "separator" },
      { label: "Branch or Tag…", disabled: isHistorical, run: () => void copyRemoteItem(entry.url) },
      { label: "New Folder…", disabled: isHistorical, run: () => void createRemoteFolder(dirTarget) },
      { label: "Delete…", disabled: isHistorical, run: () => void deleteRemoteItem(entry.url) },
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
    if (!activeClean) return rows;
    const walk = (url: string, depth: number) => {
      if (!expanded.has(url)) return;
      const children = childrenByUrl[treeCacheKey(url, effectiveRev)] ?? [];
      for (const child of children) {
        const clean = joinSvnUrl(url, child.name);
        const revLabel = child.revision !== null ? `r${child.revision}` : "";
        const sizeLabel = child.kind === "file" && child.size !== null ? formatSize(child.size) : "";
        const meta = [revLabel, child.author || "", sizeLabel].filter(Boolean).join(" · ");
        rows.push({
          entry: { url: clean, kind: child.kind, name: child.name },
          depth,
          meta,
        });
        if (child.kind === "dir") walk(clean, depth + 1);
      }
    };
    rows.push({
      entry: { url: activeClean, kind: "dir", name: activeClean },
      depth: 0,
      meta: "",
    });
    walk(activeClean, 1);
    return rows;
  }, [activeClean, expanded, childrenByUrl, effectiveRev]);

  const rootLoading = !!rootLoadKey && rootStatus.key !== rootLoadKey && !childrenByUrl[activeRootKey];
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
            if (currentUrl) onPick(currentUrl, effectiveRev);
          },
        },
      ]
    : [{ label: "Close", role: "cancel" }];

  const selectedDirTarget = selected ? (selected.kind === "dir" ? selected.url : parentUrl(selected.url)) : activeRoot;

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
            aria-label={tx("Repository URL")}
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
            <IconButton icon="trash" size="small" title="Discard Repository Location" onClick={removeActiveLocation} />
          )}
          <Input
            mono
            className={styles.revInput}
            aria-label={tx("Revision")}
            value={revision}
            invalid={!!revInvalid}
            onChange={(e) => setRevision(e.target.value)}
            placeholder="HEAD"
          />
          <Button
            onClick={() => {
              if (activeRoot) {
                setChildrenByUrl({});
                setReloadTick((t) => t + 1);
              }
            }}
            disabled={!activeRoot || !!revInvalid}
          >
            <Icon name="refresh" />
            <T>Refresh</T>
          </Button>
          {currentUrl && !onPick && (
            <>
              <Button onClick={() => checkoutTarget(currentUrl)}>
                <T>Checkout…</T>
              </Button>
              <Button onClick={() => openSvnExportDialog(currentUrl, effectiveRev ?? undefined)}>
                <T>Export…</T>
              </Button>
              <Button disabled={isHistorical} onClick={() => void createRemoteFolder(selectedDirTarget)}>
                <T>New Folder…</T>
              </Button>
            </>
          )}
        </div>
        {revInvalid && <div className={commonStyles.error}>{tx(revInvalid)}</div>}

        <SplitGroup orientation="horizontal" className={styles.browserSplit}>
          <SplitPanel defaultSize={45} minSize={24}>
            <div className={styles.browserPane}>
              <div className={styles.browserTree}>
                {!activeRoot ? (
                  <div className={styles.browserEmpty}>
                    <span>
                      <T>Add a Subversion repository URL to browse its contents</T>
                    </span>
                    <Button onClick={() => void addRepositoryLocation()}>
                      <T>Add Repository URL…</T>
                    </Button>
                  </div>
                ) : rootLoading ? (
                  <div className={styles.browserEmpty}>
                    <Spinner />
                  </div>
                ) : (
                  treeRows.map(({ entry, depth, meta }) => {
                    const isExpanded = expanded.has(entry.url);
                    const entryKey = treeCacheKey(entry.url, effectiveRev);
                    const isLoading = loadingUrls.has(entryKey);
                    const isSelected = selected?.url === entry.url;
                    const err = treeErrors[entryKey];
                    return (
                      <div key={entry.url}>
                        <div
                          role="button"
                          tabIndex={0}
                          className={styles.branchRow}
                          data-selected={isSelected || undefined}
                          style={{ paddingInlineStart: `calc(var(--space-2) + ${depth * 16}px)` }}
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
                                className={styles.disclosure}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleExpand(entry);
                                }}
                              >
                                <Icon name={isExpanded ? "chevron-down" : "chevron-right"} />
                              </span>
                            ) : (
                              <span className={styles.disclosureSpacer} />
                            )}
                            <Icon name={entry.kind === "dir" ? "folder" : "file"} />
                            <span className={styles.path}>{entry.name}</span>
                            {isLoading ? <Spinner /> : meta && <span className={styles.browserMeta}>{meta}</span>}
                          </span>
                        </div>
                        {err && (
                          <div
                            className={commonStyles.error}
                            style={{ paddingInlineStart: `calc(var(--space-4) + ${depth * 16}px)` }}
                          >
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
              <div className={styles.browserTabs}>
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
                  <div className={styles.browserEmpty}>
                    <T>Select a file in the repository tree to preview its contents</T>
                  </div>
                ) : previewLoading ? (
                  <div className={styles.browserEmpty}>
                    <Spinner />
                  </div>
                ) : previewState.error ? (
                  <div className={commonStyles.error}>{previewState.error}</div>
                ) : (
                  <pre className={styles.previewCode}>{previewState.content ?? ""}</pre>
                )
              ) : historyLoading ? (
                <div className={styles.browserEmpty}>
                  <Spinner />
                </div>
              ) : historyState.error ? (
                <div className={commonStyles.error}>{historyState.error}</div>
              ) : historyState.commits.length === 0 ? (
                <div className={styles.browserEmpty}>
                  <T>No revision history loaded</T>
                </div>
              ) : (
                <div className={styles.browserTree}>
                  {historyState.commits.map((c) => (
                    <div key={c.id} className={styles.branchRow}>
                      <span className={styles.browserRow}>
                        <span className={styles.revBadge}>r{c.id}</span>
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

export function SvnExportDialog({
  initialSource = "",
  initialRevision = "",
  onClose,
}: {
  initialSource?: string;
  initialRevision?: string;
  onClose: () => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [dest, setDest] = useState("");
  const [revision, setRevision] = useState(initialRevision);
  const [depth, setDepth] = useState<SvnDepth>("infinity");
  const [ignoreExternals, setIgnoreExternals] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browseRemote = async () => {
    const picked = await pickSvnRemoteTarget(source || undefined, revision.trim() || undefined);
    if (!picked) return;
    setSource(picked.url);
    if (picked.revision) setRevision(picked.revision);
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
    const revError = validateSvnRevision(revision);
    if (revError) {
      setError(tx(revError));
      return;
    }
    const rev = revision.trim() || null;
    setBusy(true);
    setError(null);
    setLog([]);
    logConsole("cmd", `svn export ${src} ${dst}`);
    const req = nextRequestId();
    const channel = new Channel<string>();
    channel.onmessage = (line) => {
      const trimmed = line.trim();
      if (trimmed) setLog((prev) => [...prev, trimmed]);
    };
    try {
      await call(commands.svnExport(req, src, dst, rev, depth, ignoreExternals, overwrite, channel));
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
      onClose={busy ? () => {} : onClose}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: busy ? "Exporting…" : "Export", role: "default", onClick: () => void submit(), disabled: busy },
      ]}
      width={540}
    >
      <div className={commonStyles.form}>
        <div className={clsx(commonStyles.inlinePrompt, styles.fieldRows)}>
          <span className={commonStyles.fieldLabel}>
            <T>From URL / Path</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              mono
              aria-label={tx("From URL / Path")}
              value={source}
              disabled={busy}
              onChange={(e) => setSource(e.target.value)}
              placeholder="https://svn.example.com/repos/project/trunk"
            />
            <Button onClick={() => void browseRemote()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
          <span className={commonStyles.fieldLabel}>
            <T>To directory</T>
          </span>
          <div className={styles.inlineRow}>
            <Input
              className={styles.grow}
              mono
              aria-label={tx("To directory")}
              value={dest}
              disabled={busy}
              onChange={(e) => setDest(e.target.value)}
              placeholder="/path/to/export-dir"
            />
            <Button onClick={() => void browseDest()} disabled={busy}>
              <T>Browse…</T>
            </Button>
          </div>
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
            onChange={(v) => setDepth(v as SvnDepth)}
            options={SVN_DEPTH_OPTIONS}
          />
        </div>
        <Checkbox checked={ignoreExternals} disabled={busy} onChange={setIgnoreExternals} label="Ignore externals" />
        <Checkbox checked={overwrite} disabled={busy} onChange={setOverwrite} label="Overwrite existing files" />
        {log.length > 0 && <div className={styles.logBox}>{log.join("\n")}</div>}
        {error && <div className={commonStyles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}
