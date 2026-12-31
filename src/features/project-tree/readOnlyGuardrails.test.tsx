import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLibraryRoots, useEditorRegistry } from "@/editor/api";
import { getAction, registerActions } from "@/platform/actions";
import { isArchivePath, isArchiveRootPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { resolveMenuItems } from "@/ui";
import {
  provideEditorService,
  provideNotificationService,
  registerProjectViewRoot,
  type EditorService,
} from "@/workbench/contributions";
import { defaultDirectory } from "@/features/templates/files/create";
import { FileRefactorDialogHost } from "./FileRefactorDialogs";
import { showNewPopup } from "./ProjectView";
import { registerProjectActions, showNewPopupForEditor } from "./actions";
import { contextMenuItems } from "./contextMenu";
import { closeFileRefactorDialog, pendingFileRefactorDialog } from "./fileRefactorState";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { projectItemMenuItems } from "./itemMenu";
import { GROUP_PREFIX, buildPathsModel, libKey } from "./model";
import { closeNewPopup, useNewPopup } from "./newPopupModel";
import {
  beginNew,
  copySelection,
  deleteSelection,
  dropPaths,
  importExternal,
  openCopyDialog,
  openMoveDialog,
  openRenameDialog,
  paste,
  transfer,
} from "./operations";
import {
  currentModel,
  initProjectTree,
  isReadOnlyPath,
  loadDir,
  setClipboard,
  setSelection,
  useProjectTree,
} from "./store";

const ROOT = "/p";
const SITE = `${ROOT}/.venv/lib/site-packages`;
const LIB_FILE = `${SITE}/pkg/api.py`;
const EXT_LIB = "/sdk/python3.12";
const EXT_FILE = `${EXT_LIB}/os.py`;
const JAR = `${ROOT}/libs/demo.jar`;
const JAR_ROOT = `${JAR}!`;
const JAR_ENTRY = `${JAR_ROOT}/Top.class`;

let fs: MemoryFs;
let disposers: Array<() => void> = [];
const notify = vi.fn();
const optimizeSpy = vi.fn();

beforeEach(async () => {
  fs = new MemoryFs(
    {
      [`${ROOT}/src/app.py`]: "print('hi')\n",
      [LIB_FILE]: "VALUE = 1\n",
      [EXT_FILE]: "NAME = 'posix'\n",
      [JAR]: "jar-bytes",
      [JAR_ENTRY]: "class-bytes",
      [`${JAR_ROOT}/com/Demo.class`]: "class-bytes",
      [`${ROOT}/WebContent/WEB-INF/lib/spring.jar`]: "jar-bytes",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  useProject.setState({
    project: { name: "p", root: ROOT, trusted: true, isGit: false, settings: {} } as never,
    settings: {} as never,
  });
  initProjectTree(ROOT, "p");
  provideNotificationService({ notify });
  notify.mockClear();
  optimizeSpy.mockClear();
  disposers = [
    registerProjectActions(),
    registerActions([{ id: "code.optimizeImportsFile", title: "Optimize Imports", run: optimizeSpy }]),
    registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "< Python 3.12 >",
          icon: "file-python",
          children: [
            { label: "site-packages", icon: "folder-library", path: SITE, detail: "library root" },
            { label: "python3.12", icon: "folder-library", path: EXT_LIB, detail: "library root" },
          ],
        },
      ],
    }),
    setLibraryRoots("externalLibraries", [SITE, EXT_LIB]),
  ];
  await loadDir(ROOT);
  await loadDir(`${ROOT}/src`);
});

afterEach(() => {
  closeNewPopup();
  closeFileRefactorDialog();
  useEditorRegistry.setState({ active: null });
  disposers.reverse().forEach((d) => d());
  disposers = [];
  setProjectFsForTests(null);
  initProjectTree(null);
  useProject.setState({ project: null, settings: null });
});

describe("External Libraries and archive read-only guardrails", () => {
  it("treats archive root paths (<archive>!) as read-only and blocks mutating operations", async () => {
    expect(isArchiveRootPath(JAR_ROOT)).toBe(true);
    expect(isArchivePath(JAR_ROOT)).toBe(true);
    expect(isArchivePath(JAR_ENTRY)).toBe(true);
    expect(isReadOnlyPath(JAR_ROOT)).toBe(true);
    expect(isReadOnlyPath(JAR_ENTRY)).toBe(true);

    await beginNew("file", JAR_ROOT);
    expect(useProjectTree.getState().editing).toBeNull();

    setClipboard({ paths: [`${ROOT}/src/app.py`], cut: false });
    await paste(JAR_ROOT);
    expect(pendingFileRefactorDialog()).toBeNull();

    expect(await transfer([`${ROOT}/src/app.py`], JAR_ROOT, "copy")).toBe(false);
    expect(await transfer([`${ROOT}/src/app.py`], JAR_ROOT, "move")).toBe(false);
    await dropPaths([`${ROOT}/src/app.py`], JAR_ROOT, false);
    expect(pendingFileRefactorDialog()).toBeNull();
    await importExternal(["/outside/a.txt"], JAR_ROOT);
    expect(fs.nodes.has(`${JAR_ROOT}/a.txt`)).toBe(false);

    // Open Files mode (`buildPathsModel`) marks archive entries and their archive root read-only.
    const pathsModel = buildPathsModel([{ path: ROOT, label: "p", icon: "" }], [JAR_ENTRY]);
    expect(pathsModel.byKey.get(JAR_ENTRY)?.readOnly).toBe(true);
    expect(pathsModel.byKey.get(JAR_ROOT)?.readOnly).toBe(true);
  });

  it("blocks New popup and template defaultDirectory on read-only library, group, and archive nodes", async () => {
    await loadDir(SITE);
    await loadDir(`${SITE}/pkg`);
    await loadDir(`${ROOT}/libs`);
    await loadDir(JAR_ROOT);

    const groupKey = `${GROUP_PREFIX}externalLibraries`;
    const libFileKey = libKey("externalLibraries/< Python 3.12 >", LIB_FILE);
    for (const key of [groupKey, libFileKey, JAR_ENTRY]) {
      setSelection(new Set([key]), key);
      expect(showNewPopup(), key).toBe(false);
      expect(useNewPopup.getState().request).toBeNull();
    }

    // Active editor on a read-only library file blocks showNewPopupForEditor and falls back in templates.
    useEditorRegistry.setState({
      active: {
        ctx: { path: LIB_FILE, virtual: false, readOnly: true },
        view: {
          state: { selection: { main: { head: 0 } } },
          coordsAtPos: () => ({ left: 10, bottom: 20 }),
        },
      } as never,
    });
    provideEditorService({ activePath: () => LIB_FILE } as unknown as EditorService);
    expect(showNewPopupForEditor(true)).toBe(false);
    expect(useNewPopup.getState().request).toBeNull();
    expect(defaultDirectory()).toBe(ROOT);

    // Active editor on an archive entry also falls back to project root in templates.
    provideEditorService({ activePath: () => JAR_ENTRY } as unknown as EditorService);
    expect(defaultDirectory()).toBe(ROOT);
  });

  it("blocks mutating actions and Navigation Bar menus for unloaded library and archive paths", async () => {
    // Neither EXT_LIB nor SITE nor JAR_ROOT is expanded/loaded in the tree yet.
    expect(currentModel().keyOfPath.has(EXT_FILE)).toBe(false);
    expect(currentModel().keyOfPath.has(JAR_ENTRY)).toBe(false);

    await getAction("project.rename")!.run({ ctx: {}, arg: EXT_FILE });
    expect(pendingFileRefactorDialog()).toBeNull();

    await getAction("project.move")!.run({ ctx: {}, arg: [EXT_FILE] });
    expect(pendingFileRefactorDialog()).toBeNull();

    await getAction("project.delete")!.run({ ctx: {}, arg: [EXT_FILE] });
    expect(fs.nodes.has(EXT_FILE)).toBe(true);

    await getAction("project.optimizeImports")!.run({ ctx: {}, arg: EXT_FILE });
    expect(optimizeSpy).not.toHaveBeenCalled();

    // Navigation Bar context menu for an unloaded library file must show library-only items.
    const navItems = resolveMenuItems(await projectItemMenuItems(EXT_FILE, false, { x: 0, y: 0 })).map((i) => i.label);
    for (const forbidden of ["New", "Cut", "Paste", "Rename…", "Refactor", "Delete…", "Reformat Code"]) {
      expect(navItems).not.toContain(forbidden);
    }

    // Group node passed directly to mutating operations is ignored.
    const groupNode = currentModel().byKey.get(`${GROUP_PREFIX}externalLibraries`)!;
    await openRenameDialog(groupNode);
    openMoveDialog([groupNode]);
    await deleteSelection([groupNode]);
    copySelection(true, [groupNode]);
    expect(pendingFileRefactorDialog()).toBeNull();
    expect(useProjectTree.getState().clipboard).toBeNull();
    expect(contextMenuItems([groupNode])).toEqual([]);
  });

  it("keeps configured in-project library directories writable in the project tree", async () => {
    useProject.setState({
      project: { name: "p", root: ROOT, trusted: true, isGit: false, settings: {} } as never,
      settings: {
        projectStructure: {
          libraries: [{ name: "web-lib", classes: ["WebContent/WEB-INF/lib"], sources: [], javadocs: [] }],
        },
      } as never,
    });
    const disposeExtra = registerProjectViewRoot({
      id: "configuredLib",
      label: "Configured",
      icon: "library",
      readOnly: true,
      path: `${ROOT}/WebContent/WEB-INF/lib`,
    });
    const disposeRoot = setLibraryRoots("configuredLib", [`${ROOT}/WebContent/WEB-INF/lib`]);
    try {
      expect(isReadOnlyPath(`${ROOT}/WebContent/WEB-INF/lib`)).toBe(false);
      expect(isReadOnlyPath(`${ROOT}/WebContent/WEB-INF/lib/spring.jar`)).toBe(false);
      // Entries inside a JAR in that folder remain read-only.
      expect(isReadOnlyPath(`${ROOT}/WebContent/WEB-INF/lib/spring.jar!/A.class`)).toBe(true);
    } finally {
      disposeExtra();
      disposeRoot();
    }
  });

  it("rejects read-only library and archive destinations in Move and Copy dialogs and defaults Copy away from libraries", async () => {
    await loadDir(SITE);
    await loadDir(`${SITE}/pkg`);

    // Copy… (F5) on a read-only library file defaults target to the writable project root.
    const libNode = currentModel().byKey.get(libKey("externalLibraries/< Python 3.12 >", LIB_FILE))!;
    openCopyDialog([libNode]);
    expect(pendingFileRefactorDialog()).toMatchObject({ kind: "copy", target: ROOT });
    closeFileRefactorDialog();

    // Move dialog rejects typing a read-only library directory as destination.
    render(<FileRefactorDialogHost />);
    act(() => openMoveDialog([currentModel().byKey.get(`${ROOT}/src/app.py`)!]));
    const moveTarget = screen.getByRole("textbox", { name: "Target directory" });
    fireEvent.change(moveTarget, { target: { value: SITE } });
    expect(screen.getByRole("alert")).toHaveTextContent("Target directory is read-only");
    expect(screen.getByRole("button", { name: "Refactor" })).toBeDisabled();

    fireEvent.change(moveTarget, { target: { value: JAR_ROOT } });
    expect(screen.getByRole("alert")).toHaveTextContent("Target directory is read-only");
    expect(screen.getByRole("button", { name: "Refactor" })).toBeDisabled();
    act(() => closeFileRefactorDialog());

    // Copy dialog also rejects read-only library destinations.
    act(() => openCopyDialog([currentModel().byKey.get(`${ROOT}/src/app.py`)!]));
    const copyTarget = screen.getByRole("textbox", { name: "Target directory" });
    fireEvent.change(copyTarget, { target: { value: SITE } });
    expect(screen.getByRole("alert")).toHaveTextContent("Target directory is read-only");
    expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    act(() => closeFileRefactorDialog());
  });

  it("blocks dropping read-only library nodes out and copying group nodes via drag-and-drop", async () => {
    await loadDir(SITE);
    await loadDir(`${SITE}/pkg`);
    const groupKey = `${GROUP_PREFIX}externalLibraries`;

    // Moving a library file into a writable folder is blocked.
    await dropPaths([LIB_FILE], `${ROOT}/src`, false);
    expect(pendingFileRefactorDialog()).toBeNull();

    // Option-drag copying a group node is blocked.
    await dropPaths([groupKey], `${ROOT}/src`, true);
    expect(pendingFileRefactorDialog()).toBeNull();
  });
});
