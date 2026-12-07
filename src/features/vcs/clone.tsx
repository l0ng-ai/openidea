/**
 * Get from VCS: clone a repository into a new folder and open it as a project. In the desktop app
 * the dialog has its own native window (`clone-<parent>`, see `cloneWindow.tsx`), which hands the
 * cloned folder back to its project window to open; remote windows show it in the page.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Channel } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { logError } from "@/platform/errorLog";
import { tx } from "@/platform/i18n";
import { call, callDesktop, commands, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import { openProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  ProgressBar,
  Select,
  T,
  showContextMenu,
  type DialogButton,
} from "@/ui";
import { cloneSourceList, notifications, useCloneSources } from "@/workbench/contributions";
import { windowBackgroundHex } from "@/workbench/theme";
import { WindowDialogFrame } from "@/workbench/WindowDialogFrame";
import { openDialog } from "./dialogs";
import { progressFraction } from "./model";
import {
  SVN_DEPTH_OPTIONS,
  addSavedSvnRepoUrl,
  normalizeSvnUrl,
  pickSvnRemoteTarget,
  removeSavedSvnRepoUrl,
  replaceSavedSvnRepoUrl,
  savedSvnRepoUrls,
  validateSvnRevision,
} from "./svnBrowser";
import logo from "@/assets/openidea-logo.png";
import styles from "./clone.module.css";

const PARENT_KEY = "openidea.vcs.cloneParent";
const RECENT_URLS_KEY = "openidea.vcs.cloneRecentUrls";
const MAX_RECENT_URLS = 10;

/** Folder name git would pick for `url` (`https://h/o/repo.git` → `repo`, `git@h:o/r` → `r`). */
export function cloneDirName(url: string): string {
  let u = url.trim().replace(/[?#].*$/, "");
  u = u
    .replace(/[/\\]+$/, "")
    .replace(/\.git$/i, "")
    .replace(/[/\\]+$/, "");
  const name =
    u
      .split(/[/\\:]/)
      .filter(Boolean)
      .pop() ?? "";
  return name.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "");
}

/** The directory a Subversion checkout of `url` gets: the project, not its `trunk`. */
export function checkoutDirName(url: string): string {
  const u = url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/[/\\]+$/, "");
  const project = u.replace(/\/(trunk|branches\/[^/]+|tags\/[^/]+)$/, "");
  return cloneDirName(project);
}

/** Joins a parent directory and a child name with one separator. */
export function joinPath(parent: string, name: string): string {
  if (!parent) return name;
  return name ? `${parent.replace(/[/\\]+$/, "")}/${name}` : parent;
}

/** Validates the clone form; null when it can be submitted. */
export function validateClone(url: string, dir: string): string | null {
  const u = url.trim();
  if (!u) return "Enter a repository URL";
  if (/\s/.test(u)) return "The URL must not contain spaces";
  if (u.startsWith("-")) return "Invalid repository URL";
  if (!dir.trim()) return "Choose a directory";
  if (!dir.trim().startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(dir.trim()))
    return "The directory must be an absolute path";
  return null;
}

const HTTPS_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"]);

/** The HTTPS address of an SSH `url` on a hosting service that serves both, or null. */
export function httpsCloneUrl(url: string): string | null {
  const u = url.trim();
  const m = /^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(u) ?? /^[\w.-]+@([\w.-]+):(.+)$/.exec(u);
  if (!m) return null;
  const host = (m[1] ?? "").toLowerCase();
  const path = (m[2] ?? "").replace(/^\/+/, "");
  return HTTPS_HOSTS.has(host) && path ? `https://${host}/${path}` : null;
}

/** Whether git's `message` says the SSH key it used was refused or cannot see the repository. */
export function isSshAccessError(message: string): boolean {
  return /Repository not found|Permission denied \(publickey|Could not read from remote repository/i.test(message);
}

/** A valid `git clone --depth` value, or null while the field is invalid. */
export function parseCloneDepth(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const depth = Number(text);
  return Number.isSafeInteger(depth) && depth > 0 && depth <= 4_294_967_295 ? depth : null;
}

function readParent(): string {
  try {
    return localStorage.getItem(PARENT_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeParent(path: string) {
  try {
    localStorage.setItem(PARENT_KEY, path);
  } catch {
    // remembering the folder is a convenience only
  }
}

function readRecentUrls(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_URLS_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string").slice(0, MAX_RECENT_URLS)
      : [];
  } catch {
    return [];
  }
}

function rememberUrl(url: string) {
  try {
    const urls = [url, ...readRecentUrls().filter((item) => item !== url)].slice(0, MAX_RECENT_URLS);
    localStorage.setItem(RECENT_URLS_KEY, JSON.stringify(urls));
  } catch {
    // URL history is a convenience only
  }
}

const parentOf = (p: string) => p.replace(/[/\\]+$/, "").replace(/[/\\][^/\\]*$/, "");

async function defaultParent(): Promise<string> {
  const saved = readParent();
  if (saved) return saved;
  try {
    const recent = await commands.recentProjects();
    if (recent[0]?.path) return parentOf(recent[0].path);
  } catch {
    // no recents
  }
  return "";
}

/** Sent by the Get from VCS window to its project window with the cloned folder. */
export const CLONED = "openidea://clone/cloned";

export function showCloneDialog(initialUrl = "", initialSystem?: "git" | "subversion", initialRevision = "") {
  if (!isTauri()) {
    notifications().notify({
      group: "vcs",
      level: "warning",
      title: "Cloning requires the desktop app",
    });
    return;
  }
  const inPage = () =>
    openDialog((close) => (
      <CloneDialog
        onClose={close}
        initialUrl={initialUrl}
        initialSystem={initialSystem}
        initialRevision={initialRevision}
      />
    ));
  if (isRemoteWindow() || initialSystem === "subversion") {
    inPage();
    return;
  }
  void call(commands.windowOpenClone(initialUrl || null, windowBackgroundHex())).catch((e: unknown) => {
    logError("cannot open the Get from VCS window", e);
    inPage();
  });
}

/** Opens a cloned folder as this window's project. */
async function openCloned(dir: string) {
  try {
    await openProject(dir);
  } catch (e) {
    notifications().notify({
      group: "vcs",
      level: "error",
      title: "Cloned, but the project could not be opened",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Opens what the Get from VCS window cloned, here in its project window. */
export function installCloneHandoff(): () => void {
  if (!isTauri()) return () => {};
  let self: ReturnType<typeof getCurrentWebviewWindow>;
  try {
    self = getCurrentWebviewWindow();
  } catch {
    return () => {}; // Not a desktop window (tests).
  }
  let disposed = false;
  let off: (() => void) | undefined;
  void self
    .listen<{ dir: string }>(CLONED, ({ payload }) => {
      void self.setFocus().catch(() => {});
      void openCloned(payload.dir);
    })
    .then((u) => (disposed ? u() : (off = u)));
  return () => {
    disposed = true;
    off?.();
  };
}

interface FrameProps {
  standalone: boolean;
  onCancel: () => void;
  buttons: readonly DialogButton[];
  children: ReactNode;
  /** The clone sources; the window shows them full height. */
  sidebar: ReactNode;
}

function Frame({ standalone, onCancel, buttons, children, sidebar }: FrameProps) {
  if (standalone)
    return (
      <WindowDialogFrame
        title="Get from Version Control"
        buttons={buttons}
        onCancel={onCancel}
        sidebar={sidebar}
        bodyClassName={styles.windowBody}
      >
        {children}
      </WindowDialogFrame>
    );
  return (
    <Dialog
      open
      title={
        <span className={styles.dialogTitle}>
          <img src={logo} alt="" draggable={false} />
          <T>Clone Repository</T>
        </span>
      }
      aria-label="Clone Repository"
      onClose={onCancel}
      width="min(920px, calc(100vw - 48px))"
      resizable="both"
      className={styles.dialog}
      buttons={buttons}
    >
      {children}
    </Dialog>
  );
}

/**
 * `standalone`: fills the Get from VCS window; the cloned folder goes to `onCloned` (its project
 * window) instead of opening here.
 */
export function CloneDialog({
  onClose,
  initialUrl,
  initialSystem,
  initialRevision = "",
  standalone = false,
  onCloned,
}: {
  onClose: () => void;
  initialUrl: string;
  initialSystem?: "git" | "subversion";
  initialRevision?: string;
  standalone?: boolean;
  onCloned?: (dir: string) => Promise<void>;
}) {
  /** Sidebar selection: "url" (Repository URL) or a contributed source's id; each keeps its own URL. */
  const [sourceId, setSourceId] = useState("url");
  const [urls, setUrls] = useState<Record<string, string>>({ url: initialUrl });
  const url = urls[sourceId] ?? "";
  const setUrl = (value: string) => setUrls((m) => ({ ...m, [sourceId]: value }));
  const [parent, setParent] = useState("");
  /** Directory edited by hand: stop deriving it from the URL. */
  const [customDir, setCustomDir] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Version control of the Repository URL pane: `git clone`, or `svn checkout`. */
  const [system, setSystem] = useState<"git" | "subversion">(
    () => initialSystem ?? (/^svn(\+ssh)?:\/\//i.test(initialUrl) ? "subversion" : "git"),
  );
  const svn = system === "subversion" && sourceId === "url";
  const [shallow, setShallow] = useState(false);
  const [depthInput, setDepthInput] = useState("1");
  const [svnRevision, setSvnRevision] = useState(initialRevision);
  const [svnDepth, setSvnDepth] = useState<"infinity" | "immediates" | "files" | "empty">("infinity");
  const [svnIgnoreExternals, setSvnIgnoreExternals] = useState(false);
  const [progress, setProgress] = useState<{
    line: string;
    fraction: number | null;
  }>({ line: "", fraction: null });
  const [error, setError] = useState<string | null>(null);
  const [httpsRetry, setHttpsRetry] = useState<string | null>(null);
  const request = useRef<number | null>(null);
  const urlField = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [recentUrls, setRecentUrls] = useState(readRecentUrls);
  const [svnRepos, setSvnRepos] = useState(savedSvnRepoUrls);
  const [selectedRepo, setSelectedRepo] = useState<string | null>(() => {
    const clean = initialUrl ? normalizeSvnUrl(initialUrl) : "";
    const saved = savedSvnRepoUrls();
    return clean && saved.includes(clean) ? clean : (saved[0] ?? null);
  });
  const [repoDraft, setRepoDraft] = useState<{
    mode: "add" | "edit";
    original?: string;
    value: string;
    error: string | null;
  } | null>(null);
  const sources = cloneSourceList(useCloneSources((s) => s.sources));
  const source = sources.find((s) => s.id === sourceId);

  useEffect(() => {
    let alive = true;
    void defaultParent().then((p) => alive && setParent((cur) => cur || p));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const el = layout.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width;
      if (width) setCompact(width < 580);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const dirName = svn ? checkoutDirName : cloneDirName;
  const dir = customDir ?? joinPath(parent, dirName(url));
  const depth = shallow && !svn ? parseCloneDepth(depthInput) : null;
  const svnRevInvalid = svn ? validateSvnRevision(svnRevision) : null;
  const invalid =
    validateClone(url, dir) ??
    (shallow && !svn && depth === null ? "Enter a positive number of commits" : null) ??
    svnRevInvalid;

  const showUrlHistory = () => {
    const rect = urlField.current?.getBoundingClientRect();
    if (!rect || !recentUrls.length) return;
    showContextMenu(
      { x: rect.left, y: rect.bottom },
      recentUrls.map((item) => ({
        label: item,
        verbatim: true,
        run: () => setUrl(item),
      })),
    );
  };

  const browse = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Directory to Clone Into",
      defaultPath: parent || undefined,
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    setParent(path);
    setCustomDir(null);
  };

  const cancel = () => {
    const id = request.current;
    if (id === null) onClose();
    else void callDesktop("cancel_request", { id });
  };

  useEffect(() => {
    if (!standalone || !isTauri()) return;
    // Closing the window stops a clone in progress instead of leaving it running unseen.
    let disposed = false;
    let off: (() => void) | undefined;
    void getCurrentWebviewWindow()
      .onCloseRequested(() => {
        const id = request.current;
        if (id !== null) void callDesktop("cancel_request", { id });
      })
      .then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, [standalone]);

  const validateRepoUrl = (raw: string): string | null => {
    const clean = normalizeSvnUrl(raw);
    if (!clean || /\s/.test(clean) || clean.startsWith("-") || !clean.includes("://")) {
      return "Enter a valid Subversion repository URL";
    }
    return null;
  };

  const selectSvnRepo = (repoUrl: string) => {
    setSelectedRepo(repoUrl);
    setUrl(repoUrl);
    setCustomDir(null);
  };

  const browseSvnRepo = (seedUrl?: string) => {
    void pickSvnRemoteTarget(seedUrl || url || undefined, svnRevision.trim() || undefined).then((picked) => {
      if (!picked) return;
      const clean = normalizeSvnUrl(picked.url);
      if (clean) {
        setSvnRepos(addSavedSvnRepoUrl(clean));
        setSelectedRepo(clean);
      }
      setUrl(picked.url);
      if (picked.revision) setSvnRevision(picked.revision);
    });
  };

  const startAddRepo = () => {
    const seed = normalizeSvnUrl(url);
    setRepoDraft({
      mode: "add",
      value: seed && !svnRepos.includes(seed) ? seed : "https://",
      error: null,
    });
  };

  const startEditRepo = () => {
    if (!selectedRepo) return;
    setRepoDraft({ mode: "edit", original: selectedRepo, value: selectedRepo, error: null });
  };

  const commitRepoDraft = () => {
    if (!repoDraft) return;
    const err = validateRepoUrl(repoDraft.value);
    if (err) {
      setRepoDraft({ ...repoDraft, error: err });
      return;
    }
    const clean = normalizeSvnUrl(repoDraft.value);
    const next =
      repoDraft.mode === "edit" && repoDraft.original
        ? replaceSavedSvnRepoUrl(repoDraft.original, clean)
        : addSavedSvnRepoUrl(clean);
    setSvnRepos(next);
    selectSvnRepo(clean);
    setRepoDraft(null);
  };

  const removeSelectedRepo = () => {
    if (!selectedRepo) return;
    const next = removeSavedSvnRepoUrl(selectedRepo);
    setSvnRepos(next);
    setSelectedRepo(next[0] ?? null);
  };

  const clone = async (picked?: string) => {
    const cloneUrl = picked ?? url;
    const target = (customDir ?? joinPath(parent, dirName(cloneUrl))).trim();
    if (validateClone(cloneUrl, target) || (shallow && !svn && depth === null) || svnRevInvalid || busy) return;
    if (svn) {
      const clean = normalizeSvnUrl(cloneUrl);
      if (clean) {
        setSvnRepos(addSavedSvnRepoUrl(clean));
        setSelectedRepo(clean);
      }
    }
    setBusy(true);
    setError(null);
    setHttpsRetry(null);
    const id = nextRequestId();
    request.current = id;
    const channel = new Channel<string>();
    channel.onmessage = (line) => {
      const text = line.trim();
      if (text) setProgress({ line: text, fraction: progressFraction(text) });
    };
    try {
      if (svn)
        await callDesktop("svn_checkout", {
          request: id,
          url: cloneUrl.trim(),
          dest: target,
          onOutput: channel,
          revision: svnRevision.trim() || null,
          depth: svnDepth,
          ignoreExternals: svnIgnoreExternals,
        });
      else
        await callDesktop("vcs_clone", {
          request: id,
          url: cloneUrl.trim(),
          dest: target,
          depth,
          onOutput: channel,
        });
      writeParent(parentOf(target));
      rememberUrl(cloneUrl.trim());
      setRecentUrls(readRecentUrls());
      if (onCloned) {
        await onCloned(target);
        return;
      }
      onClose();
      await openCloned(target);
    } catch (e) {
      if (isCancelled(e)) setError("Clone cancelled");
      else {
        const message = e instanceof Error ? e.message : String(e);
        setError(message);
        if (!svn && isSshAccessError(message)) setHttpsRetry(httpsCloneUrl(cloneUrl));
      }
    } finally {
      request.current = null;
      setBusy(false);
      setProgress({ line: "", fraction: null });
    }
  };

  const buttons: DialogButton[] = [
    {
      label: svn ? "Checkout" : "Clone",
      role: "default",
      disabled: !!invalid || busy,
      onClick: () => void clone(),
    },
    { label: "Cancel", role: "cancel", onClick: cancel },
  ];
  const sourceList = (
    <aside className={standalone ? styles.windowSources : styles.sidebar} aria-label={tx("Clone source")}>
      {[{ id: "url", label: "Repository URL", icon: "branch" }, ...sources].map((s) => (
        <button
          key={s.id}
          type="button"
          className={styles.sourceItem}
          data-selected={s.id === sourceId ? "" : undefined}
          aria-pressed={s.id === sourceId}
          disabled={busy}
          onClick={() => setSourceId(s.id)}
        >
          <Icon name={s.icon} size={16} />
          <span className={styles.sourceName}>
            <T>{s.label}</T>
          </span>
        </button>
      ))}
    </aside>
  );
  const formView = (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        void clone();
      }}
    >
      {source ? (
        <div className={styles.sourcePane}>
          <source.component url={url} onUrl={setUrl} onClone={(u) => void clone(u)} disabled={busy} />
        </div>
      ) : (
        <>
          <div className={styles.fieldRow}>
            <label htmlFor="vcs-clone-version">
              <T>Version control:</T>
            </label>
            <Select
              id="vcs-clone-version"
              aria-label="Version control"
              className={styles.versionSelect}
              value={system}
              options={[
                { value: "git", label: "Git" },
                { value: "subversion", label: "Subversion" },
              ]}
              onChange={(value) => setSystem(value === "subversion" ? "subversion" : "git")}
              disabled={busy}
            />
          </div>

          <div className={styles.fieldRow}>
            <label htmlFor="vcs-clone-url">
              <T>URL:</T>
            </label>
            {svn ? (
              <div className={styles.urlRow}>
                <Input
                  id="vcs-clone-url"
                  data-autofocus
                  className={styles.growInput}
                  value={url}
                  disabled={busy}
                  placeholder="https://svn.example.com/repos/project/trunk"
                  onChange={(e) => setUrl(e.target.value)}
                />
                <Button disabled={busy} onClick={() => browseSvnRepo()}>
                  <T>Browse…</T>
                </Button>
              </div>
            ) : (
              <div ref={urlField} className={styles.comboField}>
                <Input
                  id="vcs-clone-url"
                  data-autofocus
                  variant="bare"
                  className={styles.fieldInput}
                  value={url}
                  disabled={busy}
                  placeholder="https://github.com/user/repository.git"
                  onChange={(e) => setUrl(e.target.value)}
                />
                <IconButton
                  icon="chevron-down"
                  size="normal"
                  className={styles.fieldButton}
                  title={recentUrls.length ? "Recent repository URLs" : "No recent repository URLs"}
                  disabled={busy || !recentUrls.length}
                  onClick={showUrlHistory}
                />
              </div>
            )}
          </div>

          {svn && (
            <div className={`${styles.fieldRow} ${styles.repoRow}`}>
              <label>
                <T>Repositories:</T>
              </label>
              <div className={styles.svnRepoBox}>
                <div className={styles.svnRepoToolbar} role="toolbar" aria-label={tx("Subversion repositories")}>
                  <IconButton
                    icon="plus"
                    size="small"
                    title="Add Repository Location"
                    disabled={busy}
                    onClick={startAddRepo}
                  />
                  <IconButton
                    icon="edit"
                    size="small"
                    title="Edit Repository Location"
                    disabled={busy || !selectedRepo}
                    onClick={startEditRepo}
                  />
                  <IconButton
                    icon="minus"
                    size="small"
                    title="Remove Repository Location"
                    disabled={busy || !selectedRepo}
                    onClick={removeSelectedRepo}
                  />
                </div>
                {repoDraft && (
                  <>
                    <div className={styles.svnRepoEditor}>
                      <Input
                        aria-label={tx("Repository URL")}
                        className={styles.svnRepoEditorInput}
                        value={repoDraft.value}
                        autoFocus
                        invalid={!!repoDraft.error}
                        placeholder="https://svn.example.com/repos/project"
                        onChange={(e) => setRepoDraft({ ...repoDraft, value: e.target.value, error: null })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                            commitRepoDraft();
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setRepoDraft(null);
                          }
                        }}
                      />
                      <IconButton icon="check" size="small" title="Save" onClick={commitRepoDraft} />
                      <IconButton icon="close" size="small" title="Cancel" onClick={() => setRepoDraft(null)} />
                    </div>
                    {repoDraft.error && (
                      <div className={styles.svnRepoEditorError}>
                        <T>{repoDraft.error}</T>
                      </div>
                    )}
                  </>
                )}
                <div className={styles.svnRepoBody}>
                  <table className={styles.svnRepoTable} aria-label={tx("Repositories")}>
                    <thead>
                      <tr>
                        <th scope="col">
                          <T>Repository URL</T>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {svnRepos.length === 0 ? (
                        <tr>
                          <td className={styles.svnRepoEmpty}>
                            <T>No repository locations added. Click + to add one.</T>
                          </td>
                        </tr>
                      ) : (
                        svnRepos.map((repoUrl) => {
                          const isSelected = selectedRepo === repoUrl || normalizeSvnUrl(url) === repoUrl;
                          return (
                            <tr
                              key={repoUrl}
                              className={styles.svnRepoRow}
                              data-selected={isSelected || undefined}
                              aria-selected={isSelected}
                              tabIndex={0}
                              onClick={() => !busy && selectSvnRepo(repoUrl)}
                              onDoubleClick={() => !busy && browseSvnRepo(repoUrl)}
                              onKeyDown={(e) => {
                                if (busy) return;
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  selectSvnRepo(repoUrl);
                                }
                              }}
                            >
                              <td>
                                <div className={styles.svnRepoCell} title={repoUrl}>
                                  <Icon name="branch" size={14} />
                                  <span className={styles.svnRepoUrl}>{repoUrl}</span>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <div className={styles.fieldRow}>
        <label htmlFor="vcs-clone-dir">
          <T>Directory:</T>
        </label>
        <div className={styles.comboField}>
          <Input
            id="vcs-clone-dir"
            variant="bare"
            className={styles.fieldInput}
            value={dir}
            disabled={busy}
            onChange={(e) => setCustomDir(e.target.value)}
          />
          <IconButton
            icon="folder-open"
            size="normal"
            className={styles.fieldButton}
            title="Browse…"
            disabled={busy}
            onClick={() => void browse()}
          />
        </div>
      </div>

      {svn && (
        <>
          <div className={styles.fieldRow}>
            <label htmlFor="vcs-svn-revision">
              <T>Revision:</T>
            </label>
            <Input
              id="vcs-svn-revision"
              mono
              value={svnRevision}
              disabled={busy}
              invalid={!!svnRevInvalid}
              placeholder="HEAD"
              onChange={(e) => setSvnRevision(e.target.value)}
            />
          </div>
          <div className={styles.fieldRow}>
            <label htmlFor="vcs-svn-depth">
              <T>Depth:</T>
            </label>
            <Select
              id="vcs-svn-depth"
              aria-label="Checkout depth"
              value={svnDepth}
              disabled={busy}
              options={SVN_DEPTH_OPTIONS}
              onChange={(v) => setSvnDepth(v as "infinity" | "immediates" | "files" | "empty")}
            />
          </div>
          <div className={styles.shallowRow}>
            <Checkbox
              checked={svnIgnoreExternals}
              disabled={busy}
              onChange={setSvnIgnoreExternals}
              label={<T>Ignore externals</T>}
            />
          </div>
        </>
      )}

      {!svn && (
        <div className={styles.shallowRow}>
          <Checkbox
            checked={shallow}
            disabled={busy}
            onChange={setShallow}
            label={<T>Shallow clone with a history truncated to</T>}
          />
          <div className={styles.depthGroup}>
            <Input
              aria-label="Clone depth"
              className={styles.depthInput}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={depthInput}
              disabled={busy || !shallow}
              invalid={shallow && depth === null}
              onChange={(e) => setDepthInput(e.target.value)}
            />
            <T>commits</T>
          </div>
        </div>
      )}

      <div className={styles.feedback}>
        {busy && (
          <div className={styles.progress} aria-live="polite">
            <ProgressBar value={progress.fraction} aria-label="Clone progress" />
            <span className={styles.hint}>{progress.line || tx("Cloning…")}</span>
          </div>
        )}
        {error && <div className={styles.error}>{error}</div>}
        {!busy && error && httpsRetry && httpsRetry === httpsCloneUrl(url) && (
          <div className={styles.httpsRetry}>
            <span className={styles.hint}>
              <T>
                The SSH key may belong to another account. HTTPS uses the credentials of your Git credential helper,
                such as GitHub CLI.
              </T>
            </span>
            <Button size="small" onClick={() => void clone(httpsRetry)}>
              <T>Clone with HTTPS</T>
            </Button>
          </div>
        )}
        {!busy && !error && url.trim() && invalid && (
          <div className={styles.hint}>
            <T>{invalid}</T>
          </div>
        )}
      </div>
    </form>
  );

  return (
    <Frame standalone={standalone} onCancel={cancel} buttons={buttons} sidebar={sourceList}>
      {standalone ? (
        formView
      ) : (
        <div ref={layout} className={styles.layout} data-compact={compact || undefined}>
          {sourceList}
          {formView}
        </div>
      )}
    </Frame>
  );
}
