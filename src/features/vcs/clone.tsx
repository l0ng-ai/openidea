/**
 * Get from VCS: clone a repository into a new folder and open it as a project. In the desktop app
 * the dialog has its own native window (`clone-<parent>`, see `cloneWindow.tsx`), which hands the
 * cloned folder back to its project window to open; remote windows show it in the page.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Channel } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { executeAction } from "@/platform/actions";
import { logError } from "@/platform/errorLog";
import { tx } from "@/platform/i18n";
import { call, callDesktop, commands, isCancelled, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { openProject, useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { commandSession } from "@/platform/hostCommands";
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
import { openRemoteProject } from "@/workbench/projectWindow";
import { windowBackgroundHex } from "@/workbench/theme";
import { WindowDialogFrame } from "@/workbench/WindowDialogFrame";
import { openDialog } from "./dialogs";
import { baseName, progressFraction } from "./model";
import {
  SvnCheckoutOptionsDialog,
  SvnRepositoryTree,
  chooseCheckoutDirectory,
  relativePathOf,
  type SvnCheckoutPlan,
  type SvnTreeSelection,
} from "./svnCheckout";
import { useAppIcon } from "@/platform/appIcon";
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
  if (!isAbsolutePath(dir.trim())) return "The directory must be an absolute path";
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

export function showCloneDialog(initialUrl = "", initialSystem?: "git" | "subversion") {
  if (!isTauri()) {
    notifications().notify({
      group: "vcs",
      level: "warning",
      title: "Cloning requires the desktop app",
    });
    return;
  }
  const inPage = () =>
    openDialog((close) => <CloneDialog onClose={close} initialUrl={initialUrl} initialSystem={initialSystem} />);
  if (commandSession() || initialSystem === "subversion") {
    inPage();
    return;
  }
  void call(commands.windowOpenClone(initialUrl || null, windowBackgroundHex())).catch((e: unknown) => {
    logError("cannot open the Get from VCS window", e);
    inPage();
  });
}

/**
 * Runs a Subversion checkout chosen outside Get from VCS (the repository browser's Checkout…):
 * the dialog shows its progress and Cancel, then opens the working copy.
 */
export function runSvnCheckout(plan: SvnCheckoutPlan) {
  openDialog((close) => <CloneDialog onClose={close} initialUrl="" initialSystem="subversion" svnCheckout={plan} />);
}

/**
 * Opens a cloned folder as File › Open does, following "Open project in". `remote`: the host it
 * was cloned on, from a remote window.
 */
async function openCloned(dir: string, remote = useRemote.getState().session?.target) {
  const failed = (e: unknown) => {
    if (isCancelled(e)) return;
    notifications().notify({
      group: "vcs",
      level: "error",
      title: "Cloned, but the project could not be opened",
      body: e instanceof Error ? e.message : String(e),
    });
  };
  try {
    // A folder in a WSL distro's share is that distro's project: the remote host knows it by its Linux path.
    const wsl = remote ? await commands.wslResolve(dir).catch(() => null) : null;
    // The phone has one window: the clone opens in it.
    if (import.meta.env.VITE_OPENIDEA_PHONE) await openProject(dir);
    else if (wsl) await openRemoteProject(wsl.target, wsl.path);
    else if (remote) await openRemoteProject(remote, dir);
    else await executeAction("file.openProjectPath", { path: dir, onFailed: failed });
  } catch (e) {
    failed(e);
  }
}

/** Notifies once a clone/checkout that was moved to background finishes. */
export function installCloneFinishedEvents(): () => void {
  return onIdeEvent("cloneFinished", ({ dest, vcs, error, cancelled }) => {
    if (cancelled) return;
    const name = baseName(dest) || dest;
    if (error) {
      notifications().notify({
        group: "vcs",
        level: "error",
        title: vcs === "subversion" ? tx("Checkout failed") : tx("Clone failed"),
        body: error,
      });
      return;
    }
    writeParent(parentOf(dest));
    // Where it was cloned, however the window has changed by the time Open is picked.
    const remote = useRemote.getState().session?.target;
    notifications().notify({
      group: "vcs",
      level: "info",
      title: vcs === "subversion" ? tx`Checked out ${name}` : tx`Cloned ${name}`,
      body: dest,
      actions: [
        {
          label: tx("Open"),
          run: () => {
            const { project, lightEdit } = useProject.getState();
            // On a phone, as a recent project opens there.
            if (import.meta.env.VITE_OPENIDEA_PHONE && (project || lightEdit))
              void executeAction("file.openRecentProject", { path: dest, window: "new" });
            else void openCloned(dest, remote);
          },
        },
      ],
    });
  });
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
  const logo = useAppIcon();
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
  standalone = false,
  onCloned,
  svnCheckout,
}: {
  onClose: () => void;
  initialUrl: string;
  initialSystem?: "git" | "subversion";
  standalone?: boolean;
  onCloned?: (dir: string) => Promise<void>;
  /** A checkout chosen already: runs as the dialog opens. */
  svnCheckout?: SvnCheckoutPlan;
}) {
  /** Sidebar selection: "url" (Repository URL) or a contributed source's id; each keeps its own URL. */
  const [sourceId, setSourceId] = useState("url");
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  // A remote window can list the server's gh accounts, but callDesktop clones on this machine.
  const localGithub = sourceId === "github" && !useRemote.getState().session?.commands.includes("gh_account_repos");
  const loadingAccount = localGithub && !githubLogin;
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
  // Subversion: a repository location or one of its folders, then Destination Directory and
  // SVN Checkout Options, as IntelliJ's Get from VCS.
  const [svnSelected, setSvnSelected] = useState<SvnTreeSelection | null>(null);
  const [svnOptions, setSvnOptions] = useState<{ url: string; dir: string; relativePath: string } | null>(null);
  const [progress, setProgress] = useState<{ line: string; fraction: number | null }>({ line: "", fraction: null });
  const [error, setError] = useState<string | null>(null);
  const [httpsRetry, setHttpsRetry] = useState<string | null>(null);
  const request = useRef<number | null>(null);
  const backgrounded = useRef(false);
  const urlField = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [recentUrls] = useState(readRecentUrls);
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

  const dir = customDir ?? joinPath(parent, cloneDirName(url));
  const depth = shallow ? parseCloneDepth(depthInput) : null;
  const invalid = validateClone(url, dir) ?? (shallow && depth === null ? "Enter a positive number of commits" : null);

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
    setParent(ipcPath(path));
    setCustomDir(null);
  };

  const moveToBackground = () => {
    const id = request.current;
    if (id !== null && !backgrounded.current) {
      backgrounded.current = true;
      void callDesktop("vcs_clone_background", { request: id });
    }
    onClose();
  };

  const handleClose = () => {
    if (request.current !== null) moveToBackground();
    else onClose();
  };

  const cancel = () => {
    const id = request.current;
    if (id === null) onClose();
    else void callDesktop("cancel_request", { id });
  };

  useEffect(() => {
    return () => {
      if (isTauri() && request.current !== null && !backgrounded.current) {
        backgrounded.current = true;
        void callDesktop("vcs_clone_background", { request: request.current });
      }
    };
  }, []);

  useEffect(() => {
    if (!standalone || !isTauri()) return;
    // Closing the window moves a running clone/checkout to the background instead of cancelling it.
    let disposed = false;
    let off: (() => void) | undefined;
    void getCurrentWebviewWindow()
      .onCloseRequested(() => {
        const id = request.current;
        if (id !== null && !backgrounded.current) {
          backgrounded.current = true;
          void callDesktop("vcs_clone_background", { request: id });
        }
      })
      .then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
  }, [standalone]);

  /**
   * Runs `start` under a cancellable request, showing its output, then remembers `parentDir`
   * and opens `target` unless the operation was moved to the background.
   */
  const run = async (
    target: string,
    parentDir: string,
    start: (request: number, onOutput: Channel<string>) => Promise<unknown>,
  ) => {
    backgrounded.current = false;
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
      await start(id, channel);
      if (backgrounded.current) return;
      writeParent(parentDir);
      if (onCloned) {
        await onCloned(target);
        return;
      }
      onClose();
      await openCloned(target);
    } catch (e) {
      if (backgrounded.current) return;
      if (isCancelled(e)) setError(tx("Clone cancelled"));
      else {
        const message = e instanceof Error ? e.message : String(e);
        setError(message);
        if (!svn && isSshAccessError(message)) setHttpsRetry(httpsCloneUrl(url));
      }
    } finally {
      request.current = null;
      setBusy(false);
      setProgress({ line: "", fraction: null });
    }
  };

  const clone = async (picked?: string) => {
    const cloneUrl = picked ?? url;
    const target = (customDir ?? joinPath(parent, cloneDirName(cloneUrl))).trim();
    if (loadingAccount || validateClone(cloneUrl, target) || (shallow && depth === null) || busy) return;
    await run(target, parentOf(target), async (id, onOutput) => {
      await callDesktop("vcs_clone", {
        request: id,
        url: cloneUrl.trim(),
        dest: target,
        depth,
        githubLogin: localGithub && cloneUrl.startsWith("https://github.com/") ? githubLogin : null,
        onOutput,
      });
      rememberUrl(cloneUrl.trim());
    });
  };

  /** SVN Checkout Options' OK: `svn checkout --force`, as IntelliJ's. */
  const checkOut = (plan: SvnCheckoutPlan, chosenDir?: string) =>
    run(plan.dest, chosenDir ?? parentOf(plan.dest), (id, onOutput) =>
      callDesktop("svn_checkout", {
        request: id,
        url: plan.url,
        dest: plan.dest,
        onOutput,
        revision: plan.revision,
        depth: plan.depth,
        ignoreExternals: plan.ignoreExternals,
        force: true,
      }),
    );

  const pending = useRef(svnCheckout);
  useEffect(() => {
    const plan = pending.current;
    pending.current = undefined;
    if (plan) void checkOut(plan);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a checkout handed in runs once
  }, []);

  /** Check Out: Destination Directory, then SVN Checkout Options. */
  const chooseCheckout = async () => {
    if (!svnSelected || busy) return;
    const relativePath = await relativePathOf(svnSelected);
    const chosen = await chooseCheckoutDirectory(parent);
    if (chosen) setSvnOptions({ url: svnSelected.url, dir: chosen, relativePath });
  };

  const background: DialogButton[] = busy
    ? [{ label: "Run in Background", role: "extra", onClick: moveToBackground }]
    : [];
  const buttons: DialogButton[] = svn
    ? [
        ...background,
        { label: "Check Out", role: "default", disabled: !svnSelected || busy, onClick: () => void chooseCheckout() },
        { label: "Cancel", role: "cancel", onClick: cancel },
      ]
    : [
        ...background,
        { label: "Clone", role: "default", disabled: !!invalid || busy || loadingAccount, onClick: () => void clone() },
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
        void (svn ? chooseCheckout() : clone());
      }}
    >
      {source ? (
        <div className={styles.sourcePane}>
          <source.component
            url={url}
            onAccountChange={localGithub ? setGithubLogin : undefined}
            onUrl={setUrl}
            onClone={(u) => void clone(u)}
            disabled={busy}
          />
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

          {svn ? (
            <SvnRepositoryTree
              selected={svnSelected}
              onSelect={setSvnSelected}
              onActivate={() => void chooseCheckout()}
              initialUrl={initialUrl || undefined}
              disabled={busy}
            />
          ) : (
            <div className={styles.fieldRow}>
              <label htmlFor="vcs-clone-url">
                <T>URL:</T>
              </label>
              <div ref={urlField} className={styles.comboField}>
                {/* The Clone button lives outside this multi-field form. Give Enter a native submit target. */}
                <button type="submit" hidden disabled={!!invalid || busy} />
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
            </div>
          )}
        </>
      )}

      {!svn && (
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
        {!svn && !busy && error && httpsRetry && httpsRetry === httpsCloneUrl(url) && (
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
        {!svn && !busy && !error && url.trim() && invalid && (
          <div className={styles.hint}>
            <T>{invalid}</T>
          </div>
        )}
      </div>
    </form>
  );

  return (
    <>
      <Frame standalone={standalone} onCancel={handleClose} buttons={buttons} sidebar={sourceList}>
        {standalone ? (
          formView
        ) : (
          <div ref={layout} className={styles.layout} data-compact={compact || undefined}>
            {sourceList}
            {formView}
          </div>
        )}
      </Frame>
      {svnOptions && (
        <SvnCheckoutOptionsDialog
          url={svnOptions.url}
          dir={svnOptions.dir}
          relativePath={svnOptions.relativePath}
          onDone={(plan) => {
            const chosen = svnOptions.dir;
            setSvnOptions(null);
            if (plan) void checkOut(plan, chosen);
          }}
        />
      )}
    </>
  );
}
