/**
 * Subversion UI facade, context menu builder, and action registrations.
 * Implementation modules live under `./svn/`.
 */
import { registerActions, type Action } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import type { MenuItem } from "@/ui";
import { notifications, toolWindowService, type GitMenuContext } from "@/workbench/contributions";
import { showConflictsDialog } from "./conflictsUi";
import { openDiff } from "./diffInput";
import { selectGitTab } from "./logStore";
import { runOp } from "./ops";
import { currentRepo, hasSvnRepos, refreshNow } from "./store";
import { openSvnExportDialog, openSvnRepositoryBrowser, SvnRepositoryBrowserDialog } from "./svn/browser";
import {
  openSvnBranchOrTagDialog,
  openSvnCleanupDialog,
  openSvnCompareWithBranchDialog,
  openSvnConfigureBranchesDialog,
  openSvnInfoDialog,
  openSvnLockDialog,
  openSvnMergeDialog,
  openSvnPropertiesDialog,
  openSvnRelocateDialog,
  openSvnSetPropertyDialog,
  openSvnSwitchDialog,
  openSvnUnlockDialog,
  openSvnUpdateDialog,
  SvnMergeDialog,
  SvnPropertiesDialog,
} from "./svn/dialogs";
import { SvnBranchesPane, SvnBranchPopup, SvnIncomingPanel, SvnWorkingCopiesPanel } from "./svn/panels";
import { activeSvnRepo, activeTargetPath, logSvnCommand, svnChannel } from "./svn/shared";

export {
  SvnBranchesPane,
  SvnBranchPopup,
  SvnIncomingPanel,
  SvnMergeDialog,
  SvnPropertiesDialog,
  SvnRepositoryBrowserDialog,
  SvnWorkingCopiesPanel,
  openSvnBranchOrTagDialog,
  openSvnCleanupDialog,
  openSvnCompareWithBranchDialog,
  openSvnConfigureBranchesDialog,
  openSvnExportDialog,
  openSvnInfoDialog,
  openSvnLockDialog,
  openSvnMergeDialog,
  openSvnPropertiesDialog,
  openSvnRelocateDialog,
  openSvnRepositoryBrowser,
  openSvnSetPropertyDialog,
  openSvnSwitchDialog,
  openSvnUnlockDialog,
  openSvnUpdateDialog,
};

function targetPathsArg(arg: unknown): string[] {
  if (Array.isArray(arg)) return arg.filter((p): p is string => typeof p === "string" && !!p);
  const single = activeTargetPath(arg);
  return single ? [single] : [];
}

function parentDirOf(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash > 0 ? filePath.slice(0, slash) : filePath;
}

function baseNameOf(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

/**
 * IDEA-aligned `Subversion` context menu shared by the editor, editor tabs, and project tree.
 */
export function svnMenuItems({ paths, dirs, file, ignore, editorSelection }: GitMenuContext): MenuItem[] {
  const arg = paths.length === 1 ? paths[0]! : paths;
  const some = paths.length > 0;
  const single = paths.length === 1 ? paths[0]! : null;
  const singleIsDir = !!(single && dirs?.[0]);

  const act = (id: string, label?: string, customArg: unknown = arg): MenuItem => ({
    kind: "action",
    action: id,
    arg: customArg,
    ...(label ? { label } : {}),
  });

  const ignoreSubmenu: MenuItem[] = [];
  if (ignore && single) {
    const dir = parentDirOf(single);
    const name = baseNameOf(single);
    ignoreSubmenu.push({
      kind: "action",
      action: "vcs.svn.ignorePattern",
      arg: { dir, pattern: name },
      label: name,
      verbatim: true,
    });
    const dot = name.lastIndexOf(".");
    if (!singleIsDir && dot > 0 && dot < name.length - 1) {
      const extPattern = `*${name.slice(dot)}`;
      ignoreSubmenu.push({
        kind: "action",
        action: "vcs.svn.ignorePattern",
        arg: { dir, pattern: extPattern },
        label: extPattern,
        verbatim: true,
      });
    }
  }

  return [
    single ? act("vcs.commit", singleIsDir ? "Commit Directory…" : "Commit File…") : act("vcs.commit", "Commit…"),
    single
      ? singleIsDir
        ? act("vcs.svn.update", "Update Directory…", paths)
        : act("vcs.svn.updateFile", "Update File", single)
      : act("vcs.svn.update", "Update Project…", paths.length ? paths : undefined),
    act("vcs.addToVcs", "Add to VCS"),
    ...(ignoreSubmenu.length ? [{ label: "Ignore", submenu: ignoreSubmenu } as MenuItem] : []),
    { kind: "separator" },
    ...(file ? [act("vcs.annotate", "Annotate")] : []),
    act("vcs.showDiff", "Show Diff"),
    ...(file
      ? [act("vcs.svn.compareSameRepoVersion", "Compare with the Same Repository Version", single ?? paths[0])]
      : []),
    ...(some ? [act("vcs.svn.compareWithBranch", "Compare with Branch…")] : []),
    ...(file ? [act("vcs.compareWithRevision", "Compare with Revision…")] : []),
    ...(some ? [act("vcs.showHistory", "Show History")] : []),
    ...(editorSelection
      ? [{ kind: "action", action: "vcs.showHistoryForSelection", label: "Show History for Selection" } as MenuItem]
      : []),
    act("vcs.rollback", "Rollback…"),
    { kind: "separator" },
    ...(some
      ? [
          act("vcs.svn.setProperty", "Set Property…"),
          act("vcs.svn.properties", "Show Properties"),
          act("vcs.svn.lock", "Lock…"),
          act("vcs.svn.unlock", "Unlock"),
          act("vcs.svn.copyUrl", "Copy URL"),
          { kind: "separator" } as MenuItem,
        ]
      : []),
    act("vcs.svn.switch", "Switch…", single),
    act("vcs.svn.branchOrTag", "Branch or Tag…"),
    act("vcs.svn.merge", "Merge From…"),
    act("vcs.svn.cleanup", "Cleanup…", single),
    act("vcs.svn.relocate", "Relocate…"),
    act("vcs.svn.export", "Export…", single),
    act("vcs.svn.info", "Working Copy Info…", single),
  ];
}

// ---------------------------------------------------------------------------
// Actions

export function registerSvnActions(): () => void {
  const SVN_WHEN = "vcsHasSvn && !svnDisabled";
  const actions: Action[] = [
    {
      id: "vcs.svn.update",
      title: "Update Project (Subversion)…",
      category: "Subversion",
      icon: "git-pull",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: ({ arg }) => {
        const paths = Array.isArray(arg) ? arg.filter((p): p is string => typeof p === "string" && !!p) : undefined;
        const repo = activeSvnRepo(paths?.[0] ?? currentRepo());
        openSvnUpdateDialog(repo, paths);
      },
    },
    {
      id: "vcs.svn.updateFile",
      title: "Update File",
      category: "Subversion",
      icon: "git-pull",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: async ({ arg }) => {
        const paths = targetPathsArg(arg);
        if (!paths.length) return;
        const repo = activeSvnRepo(paths[0]);
        if (!repo) return;
        logSvnCommand(`update ${paths.join(" ")}`);
        const res = await runOp(tx("Update File"), () =>
          call(
            commands.vcsSvnUpdate(
              repo,
              nextRequestId(),
              {
                revision: null,
                depth: null,
                ignoreExternals: null,
                force: false,
                paths,
              },
              svnChannel(),
            ),
          ),
        );
        if (!res) return;
        await refreshNow();
        if (res.conflicted > 0) {
          notifications().notify({
            group: "vcs",
            level: "warning",
            title: tx`Update finished with ${res.conflicted} conflicts`,
            actions: [{ label: tx("Resolve…"), run: () => showConflictsDialog(repo) }],
          });
        } else {
          notifications().notify({
            group: "vcs",
            level: "info",
            title: res.revision !== null ? tx`Updated to r${res.revision}` : tx("Updated"),
          });
        }
      },
    },
    {
      id: "vcs.svn.incoming",
      title: "Incoming Changes",
      category: "Subversion",
      icon: "history",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => {
        selectGitTab("incoming");
        toolWindowService().show("git", true);
      },
    },
    {
      id: "vcs.svn.checkout",
      title: "Checkout from Subversion…",
      category: "Subversion",
      icon: "git-pull",
      when: "!svnDisabled",
      run: ({ arg }) => {
        const explicitUrl = typeof arg === "string" ? arg : "";
        void import("./clone").then((m) => m.showCloneDialog(explicitUrl, "svn"));
      },
    },
    {
      id: "vcs.svn.browseRepository",
      title: "Browse Subversion Repository…",
      category: "Subversion",
      icon: "folder",
      when: "!svnDisabled",
      run: ({ arg }) => {
        const explicitUrl = typeof arg === "string" && arg.includes("://") ? arg : undefined;
        openSvnRepositoryBrowser(explicitUrl);
      },
    },
    {
      id: "vcs.svn.workingCopies",
      title: "Working Copies Information",
      category: "Subversion",
      icon: "info",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => {
        selectGitTab("workingCopies");
        toolWindowService().show("git", true);
      },
    },
    {
      id: "vcs.svn.configureBranches",
      title: "Configure Branches…",
      category: "Subversion",
      icon: "settings",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => openSvnConfigureBranchesDialog(currentRepo()),
    },
    {
      id: "vcs.svn.switch",
      title: "Switch…",
      category: "Subversion",
      icon: "branch",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: ({ arg }) => {
        const target = typeof arg === "string" && arg ? arg : null;
        openSvnSwitchDialog(
          currentRepo(),
          undefined,
          target && target !== activeSvnRepo(currentRepo()) ? target : null,
        );
      },
    },
    {
      id: "vcs.svn.branchOrTag",
      title: "Branch or Tag…",
      category: "Subversion",
      icon: "plus",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => openSvnBranchOrTagDialog(currentRepo()),
    },
    {
      id: "vcs.svn.merge",
      title: "Merge From…",
      category: "Subversion",
      icon: "merge",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => openSvnMergeDialog(currentRepo()),
    },
    {
      id: "vcs.svn.cleanup",
      title: "Cleanup…",
      category: "Subversion",
      icon: "refresh",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: ({ arg }) => {
        const target = typeof arg === "string" && arg ? arg : null;
        openSvnCleanupDialog(currentRepo(), target);
      },
    },
    {
      id: "vcs.svn.relocate",
      title: "Relocate…",
      category: "Subversion",
      icon: "link",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: () => openSvnRelocateDialog(currentRepo()),
    },
    {
      id: "vcs.svn.export",
      title: "Export…",
      category: "Subversion",
      icon: "folder-open",
      when: "!svnDisabled",
      run: ({ arg }) => {
        const target = typeof arg === "string" && arg ? arg : (activeSvnRepo() ?? undefined);
        openSvnExportDialog(target);
      },
    },
    {
      id: "vcs.svn.info",
      title: "Working Copy Info…",
      category: "Subversion",
      icon: "info",
      when: SVN_WHEN,
      enabled: () => hasSvnRepos(),
      run: ({ arg }) => {
        const target = typeof arg === "string" && arg ? arg : null;
        openSvnInfoDialog(currentRepo(), target);
      },
    },
    {
      id: "vcs.svn.properties",
      title: "Show Properties",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: ({ arg }) => {
        const target = activeTargetPath(arg);
        if (target) openSvnPropertiesDialog(target);
      },
    },
    {
      id: "vcs.svn.setProperty",
      title: "Set Property…",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: ({ arg }) => {
        const target = activeTargetPath(arg);
        if (target) openSvnSetPropertyDialog(target);
      },
    },
    {
      id: "vcs.svn.lock",
      title: "Lock…",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => targetPathsArg(arg).length > 0,
      run: ({ arg }) => {
        const paths = targetPathsArg(arg);
        if (paths.length) openSvnLockDialog(paths);
      },
    },
    {
      id: "vcs.svn.unlock",
      title: "Unlock",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => targetPathsArg(arg).length > 0,
      run: ({ arg }) => {
        const paths = targetPathsArg(arg);
        if (paths.length) openSvnUnlockDialog(paths);
      },
    },
    {
      id: "vcs.svn.ignorePattern",
      title: "Ignore in Subversion (svn:ignore)",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => {
        if (arg && typeof arg === "object" && "dir" in arg && "pattern" in arg) return true;
        return !!activeTargetPath(arg);
      },
      run: async ({ arg }) => {
        let dir = "";
        let pattern = "";
        if (arg && typeof arg === "object" && "dir" in arg && "pattern" in arg) {
          const obj = arg as { dir: string; pattern: string };
          dir = obj.dir;
          pattern = obj.pattern;
        } else {
          const target = activeTargetPath(arg);
          if (!target) return;
          dir = parentDirOf(target);
          pattern = baseNameOf(target);
        }
        if (!dir || !pattern) return;
        logSvnCommand(`propset svn:ignore ${pattern} ${dir}`);
        await runOp(tx`Ignore ${pattern}`, () => call(commands.vcsSvnIgnorePattern(dir, pattern)));
        notifications().notify({
          group: "vcs",
          level: "info",
          title: tx`Added ${pattern} to svn:ignore`,
        });
      },
    },
    {
      id: "vcs.svn.copyUrl",
      title: "Copy URL",
      category: "Subversion",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: async ({ arg }) => {
        const target = activeTargetPath(arg);
        if (!target) return;
        const repo = activeSvnRepo(target);
        if (!repo) return;
        const info = await call(commands.vcsSvnInfo(repo, target)).catch(() => null);
        if (!info?.url) return;
        await writeClipboardText(info.url);
        notifications().notify({ group: "vcs", level: "info", title: tx("Copied URL"), body: info.url });
      },
    },
    {
      id: "vcs.svn.compareSameRepoVersion",
      title: "Compare with the Same Repository Version",
      category: "Subversion",
      icon: "diff",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: ({ arg }) => {
        const target = activeTargetPath(arg);
        if (!target) return;
        void openDiff(
          {
            path: target,
            left: { type: "rev", rev: "REMOTE_HEAD", label: tx("Repository (HEAD)") },
            right: { type: "worktree", label: tx("Local") },
          },
          { preview: true },
        );
      },
    },
    {
      id: "vcs.svn.compareWithBranch",
      title: "Compare with Branch…",
      category: "Subversion",
      icon: "diff",
      when: SVN_WHEN,
      enabled: ({ arg }) => !!activeTargetPath(arg),
      run: ({ arg }) => {
        const target = activeTargetPath(arg);
        if (target) openSvnCompareWithBranchDialog(target, activeSvnRepo(target));
      },
    },
  ];
  return registerActions(actions);
}
