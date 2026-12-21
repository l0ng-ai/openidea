/**
 * Window title, IDEA style: `<project> – <file>`; with Settings › Appearance ›
 * "Always show full path in window header" the file's full path. A remote
 * project names its host: `<project> [<user@host>] – <file>`. A linked worktree
 * names its branch: `<project> (<branch>)`.
 */
import { useEditorRegistry } from "@/editor/api";
import { t, useI18n } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { basename, useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useVcs } from "@/features/vcs/store";
import type { Worktree } from "@/bindings";

export function windowTitle(
  project: string | null | undefined,
  file: string | null | undefined,
  fullPath = false,
  host: string | null = null,
  branch: string | null = null,
): string {
  const name = file ? (fullPath ? file : basename(file)) : null;
  if (!project) return name ?? t("app.title.default");
  const where = host ? `${project} [${host}]` : branch ? `${project} (${branch})` : project;
  return name ? `${where} – ${name}` : where;
}

export function installWindowTitle(): () => void {
  let last: string | null = null;
  let setNative: ((title: string) => void) | null = null;
  let worktrees: readonly Worktree[] = [];
  let lastRoot: string | null | undefined;
  let lastVcsVersion = -1;
  let loadToken = 0;
  let disposed = false;
  if (isTauri()) {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      setNative = (title) => void w.setTitle(title).catch(() => {});
      if (last !== null) setNative(last);
    });
  }
  const loadWorktrees = (root: string | null | undefined) => {
    const token = ++loadToken;
    if (!root || !isTauri() || typeof commands.vcsWorktrees !== "function") {
      worktrees = [];
      return;
    }
    void call(commands.vcsWorktrees(root)).then(
      (trees) => {
        if (token !== loadToken) return;
        worktrees = Array.isArray(trees) ? trees : [];
        if (!disposed) update();
      },
      () => {
        if (token === loadToken) worktrees = [];
      },
    );
  };
  const update = () => {
    const { project, settings } = useProject.getState();
    const fullPath = settings?.appearance?.fullPathInTitle === true;
    const host = useRemote.getState().session?.host ?? null;
    const active = useEditorRegistry.getState().active;
    const root = project?.root ?? null;
    const vcsVersion = useVcs.getState().version;
    if (root !== lastRoot || vcsVersion !== lastVcsVersion) {
      lastRoot = root;
      lastVcsVersion = vcsVersion;
      loadWorktrees(root);
    }
    const title = windowTitle(
      project?.displayName || project?.name,
      active?.tabPath ?? active?.ctx.path,
      fullPath,
      host,
      worktreeBranch(root, worktrees),
    );
    if (title === last) return;
    last = title;
    if (typeof document !== "undefined") document.title = title;
    setNative?.(title);
  };
  update();
  const unsubs = [
    useProject.subscribe(update),
    useEditorRegistry.subscribe(update),
    useI18n.subscribe(update),
    useRemote.subscribe(update),
    useVcs.subscribe(update),
  ];
  return () => {
    disposed = true;
    unsubs.forEach((u) => u());
  };
}

/** Git's worktree list says which checkout `root` is; a linked one is not the main tree. */
const pathKey = (path: string) => {
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith("//") ? norm.toLowerCase() : norm;
};

/** The branch Git reports for the worktree at `root`, or null unless it is a linked worktree. */
export function worktreeBranch(root: string | null | undefined, worktrees: readonly Worktree[]): string | null {
  if (!root) return null;
  const entry = worktrees.find((tree) => typeof tree?.path === "string" && pathKey(tree.path) === pathKey(root));
  if (!entry || entry.main) return null;
  return entry.branch ?? null;
}
