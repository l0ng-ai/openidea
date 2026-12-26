/** Context menu and "New" popup of the project view. */
import { openCopyPathChooser } from "@/editor/api";
import { argKeys, executeAction, getAction } from "@/platform/actions";
import type { PathKind } from "@/platform/copyPath";
import { useBuildModel } from "@/platform/buildModel";
import { getContext } from "@/platform/context";
import { canOpenWithSystemApp, canRevealInFileManager, fileManagerName } from "@/platform/fileManager";
import { formatBinding, hostBinding, isMacHost, shortcutLabel } from "@/platform/keymap";
import { effectiveContentRoots, validateProjectStructure } from "@/platform/languageSettings";
import { isAbsolutePath } from "@/platform/paths";
import { canPhoneDownload } from "@/platform/phoneDownload";
import { relativePath, useProject } from "@/platform/project";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { currentDetectedRoots, currentRoots } from "@/platform/projectRoots";
import { isVirtualUri } from "@/platform/virtualDocs";
import type { MenuItem } from "@/ui";
import {
  menuGroupItems,
  gitMenuItems,
  toolWindowService,
  vcsMenuLabel,
  type MenuGroupContext,
} from "@/workbench/contributions";
import { canAddAsLibrary, isLibraryNode, openAddAsLibraryDialog } from "./addLibrary";
import { directoryRole, markDirectoryMenu, markFileMenu } from "./markDirectory";
import { fileColorMenu } from "./fileColor";
import { mavenExternalRoots } from "./mavenRoots";
import type { ProjectNode } from "./model";
import { packageKindAt } from "./packages";
import {
  beginNew,
  beginNewPackage,
  canPaste,
  copyPaths,
  copySelection,
  copyReferences,
  pathsFor,
  referencesFor,
  delegate,
  deleteSelection,
  findFileUsages,
  folderOf,
  jumpFile,
  openCopyDialog,
  openFile,
  openMoveDialog,
  openRenameDialog,
  openSelectionInRightSplit,
  paste,
  openWithAssociatedApp,
  reformatNodes,
  reloadFromDisk,
  revealInFinder,
} from "./operations";
import { canDownload } from "./download";
import { isSameOrInside } from "./paths";
import { ensureMenuProjectType, menuProjectTypes } from "./projectTypes";
import { isUnavailablePath, useProjectTree } from "./store";
import { gitEnabled } from "@/platform/gitEnabled";

/** Keys handled by the project view itself (the default keymap has no entries for them). */
export const LOCAL_KEYS: Record<string, string> = {
  "project.newMenu": "Meta+N",
  "project.rename": "Shift+F6",
  "project.move": "F6",
  "project.delete": "Delete",
  "project.copy": "Meta+C",
  "project.cut": "Meta+X",
  "project.paste": "Meta+V",
  "project.copyAbsolutePath": "Meta+Shift+C",
};

export const keyLabel = (id: string) =>
  shortcutLabel(id) ?? (LOCAL_KEYS[id] ? formatBinding(hostBinding(LOCAL_KEYS[id])) : undefined);

/**
 * The comparison for a selection, shared by the context menu and Compare With… (⌘D): two folders,
 * two or three files (the middle one is the base) or one node. Mixed file/folder selections cannot apply.
 */
export function compareTarget(nodes: ProjectNode[]): { action: string; arg: unknown; label: string } | null {
  if (nodes.length === 2 && nodes.every((n) => n.dir && !n.placeholder))
    return { action: "diff.compareDirectories", arg: nodes.map((n) => n.path), label: "Compare Directories" };
  if ((nodes.length === 2 || nodes.length === 3) && nodes.every((n) => !n.dir))
    return { action: "diff.compareFiles", arg: nodes.map((n) => n.path), label: "Compare Files" };
  const single = nodes.length === 1 ? nodes[0]! : null;
  if (!single || single.placeholder) return null;
  const arg = single.dir ? { path: single.path, directory: true } : single.path;
  return { action: "diff.compareWith", arg, label: "Compare With…" };
}

/**
 * New › items for `parent`. `outsideTree` (⌘N in the editor): File asks for the
 * name in a dialog, and the inline Directory / Package editors bring up the project view.
 */
export function newMenuItems(parent: string | null, { outsideTree = false } = {}): MenuItem[] {
  const root = useProject.getState().project?.root;
  const rel = parent && root ? (parent === root ? "" : relativePath(root, parent)) : null;
  const pkg = rel === null ? null : packageKindAt(rel, currentRoots(), currentDetectedRoots());
  const inline = (start: () => Promise<void>) => () => {
    if (outsideTree) showProjectView();
    void start();
  };
  const emptyFile = outsideTree && parent && getAction("templates.new.file");
  const dir: MenuItem = {
    id: "new.dir",
    label: "Directory",
    icon: "folder",
    run: inline(() => beginNew("dir", parent)),
  };
  return [
    emptyFile
      ? {
          id: "new.file",
          label: "File",
          icon: "file",
          run: () => void executeAction(emptyFile.id, { directory: parent }),
        }
      : { id: "new.file", label: "File", icon: "file", run: inline(() => beginNew("file", parent)) },
    // IDEA offers "Package" instead of "Directory" inside a Java / Kotlin source root.
    pkg === "jvm"
      ? { id: "new.package", label: "Package", icon: "package", run: inline(() => beginNewPackage("jvm", parent)) }
      : dir,
    ...(pkg === "python"
      ? [
          {
            id: "new.pythonPackage",
            label: "Python Package",
            icon: "package",
            run: inline(() => beginNewPackage("python", parent)),
          },
        ]
      : []),
    ...contributedNewItems(parent),
  ];
}

function showProjectView() {
  try {
    toolWindowService().show("project", false);
  } catch {
    /* tool window service not available (tests) */
  }
}

/** File kinds contributed to the `new` menu group (templates, HTTP Request, Scratch File…). */
function contributedNewItems(parent: string | null): MenuItem[] {
  const items = menuGroupItems(
    "new",
    parent ? { paths: [parent], dirs: [true], projectTypes: menuProjectTypes(parent) } : { paths: [] },
  );
  return items.length ? [{ kind: "separator" }, ...items] : [];
}

/**
 * The project view menu's prepare: detects the nearest project-marker ancestor of the New
 * menu's folder within the menu's bounded wait. A slower detection still warms the next menu.
 */
export function prepareNewMenu(nodes: ProjectNode[]): Promise<unknown> {
  const folder = folderOf(nodes[0] ?? null);
  if (!folder) return Promise.resolve();
  return Promise.race([ensureMenuProjectType(folder), new Promise((resolve) => setTimeout(resolve, 200))]);
}

/** An item bound to another feature's action (resolved by the menu: hidden when missing, disabled when off). */
function act(action: string, arg?: unknown, label?: string): MenuItem | null {
  return getAction(action) ? { kind: "action", action, arg, label } : null;
}

/** Runs another feature's action directly (the project view decides availability), with its shortcut. */
function delegated(
  id: string,
  arg: unknown,
  label: string,
  extra: { icon?: string; shortcut?: string; shortcutAction?: string } = {},
): MenuItem | null {
  if (!getAction(id)) return null;
  return { id, label, ...extra, shortcut: extra.shortcut ?? shortcutLabel(id), run: () => void delegate(id, arg) };
}

type Entry = MenuItem | null | false | undefined;
/** Where a menu opens; popups its items open appear there. */
type MenuPoint = { x: number; y: number } | "center";

/** A submenu of the present entries, or nothing when none is left (never an empty submenu). */
function submenu(id: string, label: string, entries: Entry[], icon?: string): MenuItem | null {
  const items = entries.filter((i): i is MenuItem => !!i);
  if (!items.some((i) => i.kind !== "separator" && i.kind !== "header")) return null;
  return { id, label, icon, submenu: items };
}

/** Project view actions available for the selected files and directories. */
/** The project folder or a Maven / Gradle / Project Structure module folder below it. */
export function isModuleNode(node: ProjectNode): boolean {
  if (!node.dir || node.placeholder || node.group) return false;
  if (node.root) return true;
  const root = useProject.getState().project?.root;
  if (!root || !isSameOrInside(node.path, root) || node.path === root) return false;
  const rel = relativePath(root, node.path);
  const custom = useProject.getState().settings?.projectStructure?.modules ?? {};
  return useBuildPresentation.getState().modules.has(rel) || Object.hasOwn(custom, rel);
}

/** A sources, tests or resources root (not an excluded folder). */
function isSourceRootNode(node: ProjectNode): boolean {
  if (!node.dir || node.placeholder || node.group) return false;
  const role = directoryRole(node.path);
  return !!role && role !== "excluded";
}

/** Remove from Workspace (Detach Project for an attached one) of a workspace member's root, then a separator. */
function workspaceMemberItems(node: ProjectNode | null): MenuItem[] {
  const project = useProject.getState().project;
  const workspace = project?.workspace;
  if (!node || !workspace || node.path === project.root || !workspace.projects.includes(node.path)) return [];
  return [
    {
      kind: "action",
      action: workspace.projects[0] === project.root ? "project.detach" : "workspace.removeProject",
      arg: node.path,
    },
    { kind: "separator" },
  ];
}

/** Folders of Project Structure content roots and of Maven / Gradle modules outside the project folder. */
function externalModuleFolders(root: string): string[] {
  const { root: buildRoot, model } = useBuildModel.getState();
  const build = buildRoot === root ? model : null;
  return [
    ...effectiveContentRoots(validateProjectStructure(useProject.getState().settings?.projectStructure)),
    ...mavenExternalRoots(build?.maven?.projects ?? [], root).map((r) => r.path),
    // The build model keeps the folders of modules outside the project absolute.
    ...(build?.gradle ?? []).flatMap((g) => g.projects.map((p) => p.dir)).filter(isAbsolutePath),
  ];
}

/** `at`: where the menu opens, for the popups its items open (Copy Path/Reference…). */
/** `outsideTree`: shown away from the tree (the navigation bar), so New asks as ⌘N in the editor does. */
export function contextMenuItems(
  nodes: ProjectNode[],
  at: MenuPoint = "center",
  {
    outsideTree = false,
    contributionContext = projectViewMenuGroupContext(nodes),
  }: { outsideTree?: boolean; contributionContext?: MenuGroupContext } = {},
): MenuItem[] {
  const hasVirtualFolder = nodes.some((n) => n.virtualFolder);
  if (hasVirtualFolder) {
    nodes = nodes.filter((n) => !n.virtualFolder);
    if (!nodes.length) return menuGroupItems("projectView", contributionContext);
  }
  if (nodes.some((n) => n.readOnly))
    return libraryMenuItems(
      nodes.filter((n) => !n.group),
      at,
    );
  if (nodes.some((n) => isUnavailablePath(n.path))) {
    const real = nodes.filter((n) => !n.group && !n.placeholder);
    if (!real.length) return [];
    const items: Entry[] = [
      // A member whose folder is gone can still leave the workspace (IDEA offers to remove a
      // module it cannot load); nothing else it offers works without the folder.
      ...workspaceMemberItems(real.length === 1 ? real[0]! : null),
      copyPathItem(real, at, false),
      { kind: "separator" },
      {
        id: "reload",
        label: "Reload from Disk",
        icon: "refresh",
        shortcut: keyLabel("project.reloadFromDisk"),
        run: () => void reloadFromDisk(real),
      },
    ];
    return items.filter((i): i is MenuItem => !!i);
  }
  const lead = nodes[0] ?? null;
  const single = nodes.length === 1 ? lead : null;
  const nonRoot = nodes.filter((n) => !n.root);
  const folder = folderOf(lead);
  const files = nodes.filter((n) => !n.dir);
  // Files Jump to Source opens: selected files, and the project / solution file of a generated
  // project or solution node (or of a project reference).
  const jump = nodes.map(jumpFile).filter((p): p is string => !!p);
  const singleFile = single && !single.dir ? single : null;
  const project = useProject.getState().project;
  // Scratches and other contributed roots live outside the project: no VCS, roots or LSP usages.
  const inProject = !!project && nodes.every((n) => isSameOrInside(n.path, project.root));
  // Workspace members and imported modules may live outside the project folder; they have VCS and usages too.
  const memberRoots = project ? [project.root, ...(project.workspace?.projects ?? [])] : [];
  const inside = (roots: string[]) => nodes.every((n) => roots.some((root) => isSameOrInside(n.path, root)));
  const inMembers = inside(memberRoots);
  const inWorkspace = inMembers || (!!project && inside([...memberRoots, ...externalModuleFolders(project.root)]));
  // A module outside them needs a repository of its own: repository-wide rows (Cleanup, Push…)
  // would otherwise act on the project's.
  const versioned = inMembers || (inWorkspace && argKeys(nodes.map((n) => n.path)).vcsKind !== undefined);
  const items: MenuItem[] = [];
  const push = (...list: Entry[]) => list.forEach((i) => i && items.push(i));

  push(...workspaceMemberItems(single));

  push(
    { id: "new", label: "New", submenu: newMenuItems(folder, { outsideTree }) },
    single && single.chain.length > 1 && act("project.showIndividualFolders", single.path),
    single?.root && act("maven.importExternal", undefined, "Import Module from Existing Sources"),
    { kind: "separator" },
    ...menuGroupItems("projectView", contributionContext, "top"),
  );

  // Clipboard and opening files.
  push(
    {
      id: "cut",
      label: "Cut",
      icon: "cut",
      shortcut: keyLabel("project.cut"),
      disabled: !nonRoot.length,
      run: () => copySelection(true),
    },
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      shortcut: keyLabel("project.copy"),
      disabled: !nonRoot.length,
      run: () => copySelection(false),
    },
    copyPathItem(nodes, at, false),
    {
      id: "paste",
      label: "Paste",
      icon: "paste",
      shortcut: keyLabel("project.paste"),
      disabled: !canPaste(),
      run: () => void paste(folder),
    },
    jump.length > 0 && {
      id: "jumpToSource",
      label: "Jump to Source",
      icon: "edit",
      shortcut: shortcutLabel("project.open", "F4"),
      run: () => jump.forEach((f) => void openFile(f)),
    },
    { kind: "separator" },
  );

  push(
    inWorkspace &&
      singleFile && {
        id: "findUsages",
        label: "Find Usages",
        shortcut: keyLabel("project.findUsages"),
        run: () => void findFileUsages(singleFile.path),
      },
    !!folder && delegated("find.inPath", { directory: folder }, "Find in Files…", { icon: "search" }),
    !!folder && delegated("find.replaceInPath", { directory: folder }, "Replace in Files…"),
    { kind: "separator" },
  );

  const rename: Entry = single &&
    !single.root && {
      id: "rename",
      label: "Rename…",
      shortcut: keyLabel("project.rename"),
      run: () => void openRenameDialog(single),
    };
  push(
    rename,
    submenu("refactor", "Refactor", [
      rename,
      nonRoot.length > 0 && {
        id: "move",
        label: nonRoot.length === 1 ? (nonRoot[0]!.dir ? "Move Directory…" : "Move File…") : "Move…",
        shortcut: keyLabel("project.move"),
        run: () => openMoveDialog(nonRoot),
      },
      nonRoot.length > 0 && {
        id: "copy",
        label: nonRoot.length === 1 ? (nonRoot[0]!.dir ? "Copy Directory…" : "Copy File…") : "Copy…",
        shortcut: keyLabel("project.copyElement"),
        run: () => openCopyDialog(nonRoot),
      },
      nonRoot.length > 0 && { kind: "separator" },
      nonRoot.length > 0 && {
        id: "safeDelete",
        label: "Safe Delete…",
        shortcut: formatBinding(isMacHost() ? "Meta+Backspace" : "Delete"),
        run: () => void deleteSelection(nodes),
      },
    ]),
    {
      id: "delete",
      label: "Delete…",
      shortcut: keyLabel("project.delete"),
      disabled: !nonRoot.length,
      run: () => void deleteSelection(nodes),
    },
    { kind: "separator" },
  );

  push(
    nodes.some((n) => !n.group) &&
      getAction(singleFile ? "code.reformatFile" : "code.reformatFiles") && {
        id: "reformat",
        label: "Reformat Code",
        shortcut: keyLabel("project.reformatCode"),
        run: () => void reformatNodes(nodes),
      },
    singleFile &&
      getAction("code.optimizeImportsFile") && {
        id: "optimizeImports",
        label: "Optimize Imports",
        shortcut: keyLabel("project.optimizeImports"),
        run: () => void delegate("code.optimizeImportsFile", { path: singleFile.path }),
      },
    { kind: "separator" },
  );

  // Contributed groups (Run / Debug '…', More Run/Debug ›), each followed by a separator.
  push(...menuGroupItems("projectView", contributionContext, "rest"));

  // Open in Right Split / Open In ›
  push(
    files.length > 0 && openInRightSplitItem(files),
    submenu("openIn", "Open In", [
      canRevealInFileManager() && {
        id: "finder",
        label: revealLabel(),
        icon: "external-link",
        run: () => void revealInFinder(nodes),
      },
      files.length > 0 &&
        canOpenWithSystemApp() && {
          id: "associatedApp",
          label: "Associated Application",
          icon: "external-link",
          run: () => void openWithAssociatedApp(files),
        },
      folder && getAction("terminal.openAt")
        ? { id: "terminal", label: "Terminal", icon: "terminal", run: () => void delegate("terminal.openAt", folder) }
        : null,
      { kind: "separator" },
      ...menuGroupItems("openIn", menuGroupContext(nodes)),
    ]),
    inWorkspace &&
      (canPhoneDownload()
        ? singleFile &&
          !singleFile.placeholder &&
          !singleFile.group &&
          !isVirtualUri(singleFile.path) &&
          delegated("file.downloadToPhone", singleFile.path, "Download", { icon: "download" })
        : canDownload() &&
          delegated(
            "project.downloadTo",
            nodes.map((n) => n.path),
            "Download to…",
            { icon: "download" },
          )),
    { kind: "separator" },
  );

  push(
    single &&
      submenu("history", "Local History", [
        delegated("vcs.localHistory", single.path, "Show History"),
        delegated("localHistory.putLabel", undefined, "Put Label…"),
      ]),
  );

  // Git › (`vcsAvailable` also covers repositories nested below a non-Git project root)
  if (versioned && gitEnabled() && (project?.isGit || getContext().vcsAvailable === true)) {
    const dirs = nodes.map((n) => n.dir);
    push(
      submenu(
        "git",
        vcsMenuLabel(nodes.map((n) => n.path)),
        [
          // Shared with the editor and editor tab menus (IDEA keeps the per-menu groups in sync).
          ...gitMenuItems({
            paths: nodes.map((n) => n.path),
            dirs,
            file: !!singleFile,
            ignore: nonRoot.length === nodes.length && nodes.length > 0 && nodes.every((n) => !n.placeholder),
          }),
        ],
        "branch",
      ),
    );
  }

  push(
    {
      id: "reload",
      label: "Reload from Disk",
      icon: "refresh",
      shortcut: keyLabel("project.reloadFromDisk"),
      run: () => void reloadFromDisk(nodes),
    },
    { kind: "separator" },
  );

  const compare = compareTarget(nodes);
  if (compare)
    push(
      delegated(compare.action, compare.arg, compare.label, {
        icon: "diff",
        shortcutAction: "project.compareWith",
      }),
    );
  const editorPath = getContext().editorPath;
  if (
    single &&
    !single.dir &&
    !single.placeholder &&
    typeof editorPath === "string" &&
    editorPath &&
    !isVirtualUri(editorPath) &&
    editorPath !== single.path
  )
    push(delegated("diff.compareFileWithEditor", single.path, "Compare File with Editor", { icon: "diff" }));

  // Open Module Settings under Compare With, above Mark Directory as: on a module folder or a
  // sources / resources root, where F4 / ⌘↓ (Jump to Source) opens it on a module folder.
  if (inProject && single && (isModuleNode(single) || isSourceRootNode(single)))
    push(
      delegated("project.openModuleSettings", single.path, "Open Module Settings", {
        icon: "project-structure",
        shortcut: isModuleNode(single) ? shortcutLabel("project.open", "F4") : undefined,
      }),
    );
  if (inProject && single && isLibraryNode(single))
    push(delegated("file.projectStructure", "libraries", "Open Library Settings", { icon: "project-structure" }));

  push({ kind: "separator" });

  // Keep the existing single-module menu, but never bulk-mark a module or part of a selection.
  if (
    !hasVirtualFolder &&
    nodes.every((n) => n.dir && !n.root && !n.placeholder && !n.group && (single || !isModuleNode(n)))
  )
    push(markDirectoryMenu(nodes.map((n) => n.path)));
  else if (!hasVirtualFolder && nodes.every((n) => !n.dir && !n.root && !n.placeholder && !n.group))
    push(markFileMenu(nodes.map((n) => n.path)));
  if (inProject && canAddAsLibrary(nodes))
    push({
      id: "addAsLibrary",
      label: "Add as Library…",
      icon: "library",
      run: () => openAddAsLibraryDialog(nodes),
    });
  if (inProject && single && !single.root && !single.placeholder && !single.group) {
    const color = fileColorMenu(single.path, single.dir);
    if (color) push(color);
  }
  return items;
}

function openInRightSplitItem(files: ProjectNode[]): MenuItem {
  return {
    id: "openInRightSplit",
    label: "Open in Right Split",
    icon: "split",
    shortcut: keyLabel("project.openInRightSplit"),
    run: () => void openSelectionInRightSplit(files),
  };
}

/** Library sources (External Libraries) are read-only: copy, find and reveal only. */
function libraryMenuItems(nodes: ProjectNode[], at: MenuPoint): MenuItem[] {
  if (!nodes.length) return [];
  const single = nodes.length === 1 ? nodes[0]! : null;
  const folder = single?.dir ? single.path : null;
  const items: Entry[] = [
    { id: "copy", label: "Copy", icon: "copy", shortcut: keyLabel("project.copy"), run: () => copySelection(false) },
    copyPathItem(nodes, at, true),
    { kind: "separator" },
    !!folder && delegated("find.inPath", { directory: folder }, "Find in Files…", { icon: "search" }),
    !!folder && { kind: "separator" },
    nodes.every((n) => !n.dir) && openInRightSplitItem(nodes),
    submenu("openIn", "Open In", [
      canRevealInFileManager() && {
        id: "finder",
        label: revealLabel(),
        icon: "external-link",
        run: () => void revealInFinder(nodes),
      },
      nodes.every((n) => !n.dir) &&
        canOpenWithSystemApp() && {
          id: "associatedApp",
          label: "Associated Application",
          icon: "external-link",
          run: () => void openWithAssociatedApp(nodes),
        },
    ]),
    single &&
      !single.dir &&
      delegated("diff.compareWith", single.path, "Compare With…", {
        icon: "diff",
        shortcut: keyLabel("project.compareWith"),
      }),
  ];
  return items.filter((i): i is MenuItem => !!i);
}

export function revealLabel() {
  return fileManagerName();
}

/**
 * Copy Path/Reference…: a chooser previewing what each way copies for the selection (several
 * paths one per line), contributed links and references included. Library files have no
 * content or source root.
 */
function copyPathItem(nodes: ProjectNode[], at: MenuPoint, library: boolean): Entry {
  const show = (id: string, label: string, values: string[], run: () => void) => ({
    id,
    label,
    // A selection only partly under a source root has no source-root path.
    preview: values.length && values.length === nodes.length ? values.join("\n") : null,
    run,
  });
  const row = (kind: PathKind, id: string, label: string) =>
    show(id, label, pathsFor(kind, nodes), () => void copyPaths(kind, nodes));
  return {
    id: "copyPath",
    label: "Copy Path/Reference…",
    run: () =>
      openCopyPathChooser(
        at,
        [
          row("absolute", "project.copyAbsolutePath", "Absolute Path"),
          row("name", "project.copyFileName", "File Name"),
          ...(library
            ? []
            : [
                row("relative", "project.copyRelativePath", "Path From Content Root"),
                row("source", "project.copySourceRootPath", "Path From Source Root"),
                show("project.copyReference", "Reference", referencesFor(nodes), () => void copyReferences(nodes)),
              ]),
        ],
        menuGroupContext(nodes),
      ),
  };
}

/** The filesystem targets shared by project menu groups. */
export function menuGroupContext(nodes: ProjectNode[]): MenuGroupContext {
  const real = nodes.filter((n) => !n.placeholder && !n.virtualFolder);
  return {
    paths: real.map((n) => n.menuPath ?? n.path),
    dirs: real.map((n) => (n.menuPath ? false : n.dir)),
  };
}

export function projectViewMenuGroupContext(nodes: ProjectNode[]): MenuGroupContext {
  return {
    ...menuGroupContext(nodes),
    projectView: {
      viewId: useProjectTree.getState().mode,
      nodes: nodes
        .filter((n) => !n.placeholder && (!n.group || n.virtualFolder))
        .map((n) =>
          n.virtualFolder
            ? { id: n.virtualFolderId ?? n.key, kind: "virtualFolder" }
            : { id: n.key, kind: n.dir ? "directory" : "file", path: n.path },
        ),
    },
  };
}
