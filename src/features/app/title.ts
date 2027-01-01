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
  const where = `${project}${host ? ` [${host}]` : ""}${branch ? ` (${branch})` : ""}`;
  return name ? `${where} – ${name}` : where;
}

export function installWindowTitle(): () => void {
  let last: string | null = null;
  let setNative: ((title: string) => void) | null = null;
  /** The project root Git was asked about, and whether it is a linked worktree. */
  let asked: string | null = null;
  let linked = false;
  if (isTauri()) {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      setNative = (title) => void w.setTitle(title).catch(() => {});
      if (last !== null) setNative(last);
    });
  }
  /** The branch of `root` when it is a linked worktree; Git is asked once per root. */
  const branchOf = (root: string | null): string | null => {
    const branch = root === null ? null : (useVcs.getState().heads[root]?.head ?? null);
    if (root === null || branch === null) return null;
    if (asked !== root) {
      asked = root;
      linked = false;
      if (isTauri())
        void call(commands.vcsWorktrees(root)).then(
          (worktrees) => {
            if (asked !== root) return;
            linked = isLinkedWorktree(root, worktrees);
            if (linked) update();
          },
          () => {},
        );
    }
    return linked ? branch : null;
  };
  const update = () => {
    const { project, settings } = useProject.getState();
    const fullPath = settings?.appearance?.fullPathInTitle === true;
    const host = useRemote.getState().session?.host ?? null;
    const active = useEditorRegistry.getState().active;
    const title = windowTitle(
      project?.displayName || project?.name,
      active?.tabPath ?? active?.ctx.path,
      fullPath,
      host,
      // Several attached projects have several branches: none names the window.
      branchOf(project && !project.workspace ? project.root : null),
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
    asked = null;
    unsubs.forEach((u) => u());
  };
}

const pathKey = (path: string) => {
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith("//") ? norm.toLowerCase() : norm;
};

/** Whether Git's worktree list has `root` as a worktree other than the main one. */
export function isLinkedWorktree(root: string, worktrees: readonly Worktree[]): boolean {
  return worktrees.some((tree) => !tree.main && pathKey(tree.path) === pathKey(root));
}
