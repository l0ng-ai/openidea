import { Profiler } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { installRepeatedDoubleClick } from "@/platform/doubleClick";
import { getContext, setContext } from "@/platform/context";
import { applyKeymapSettings, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import {
  projectViewFolders,
  projectViewSelection,
  provideEditorService,
  registerDocumentLabel,
  registerFileEditorProvider,
  registerExternalFileOpenHandler,
  registerProjectViewRoot,
  setFileDecorations,
  ToolWindowShownProvider,
  type EditorService,
} from "@/workbench/contributions";
import { projectViewPaneId, registerProjectViewPane, selectInProjectView } from "@/workbench/projectViewPanes";
import { activate } from "./index";
import { setOsClipboardForTests } from "./clipboard";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { MessagesHost } from "@/workbench/messages";
import { FileRefactorDialogHost } from "./FileRefactorDialogs";
import { setRefactorBackendForTests } from "./fileRefactor";
import { ProjectView, edgeScrollDelta, formatFileDetails } from "./ProjectView";
import styles from "./ProjectView.module.css";
import { beginNew, beginRename, canPaste, dropPaths } from "./operations";
import {
  initProjectTree,
  loadDir,
  revealPath,
  selectModel,
  setExpanded,
  setSelection,
  setViewMode,
  setViewOption,
  useProjectTree,
  applyFsChange,
} from "./store";
import type { OutlineItem, ProjectInfo, UnityProjectInfo } from "@/bindings";
import { cocos } from "@/test/cocos";
import { _emitEditorEvent, useEditorRegistry } from "@/editor/api";
import { useDocMeta } from "@/editor/core/model/document";
import { LspPopups } from "@/editor/lsp/Popups";
import { closePopup, useLspPopup } from "@/editor/lsp/popupStore";
import { clearLineTokens } from "@/editor/lineTokens";
import { ProjectHeaderActions, useProjectHeaderMenu, useProjectTitleMenu } from "./HeaderActions";
import { executeAction, getAction, registerAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { useRemote } from "@/platform/remote";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { iconResolver } from "@/features/plugins/iconThemeResolver";
import {
  FILES_DRAG,
  hideContextMenu,
  registerDropTarget,
  setFileIconTheme,
  useContextMenuStore,
  type MenuItem,
} from "@/ui";
import { loadOutline } from "./store";
import { setTreeStickyScroll } from "@/ui/treeStickyScroll";

const ipc = vi.hoisted(() => ({
  docOpen: vi.fn(),
  docClose: vi.fn(),
  docOutline: vi.fn(),
  settingsSet: vi.fn(),
  fsReadText: vi.fn(),
}));
vi.mock("@/bindings", async (orig) => {
  const real = await orig<typeof import("@/bindings")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});
const dragOut = vi.hoisted(() => ({
  canDragOut: vi.fn(() => false),
  canDragOutRemote: vi.fn(() => false),
  dragOut: vi.fn(async (_paths: readonly string[]) => true),
  dragOutRemote: vi.fn(async () => true),
  isDraggingOut: vi.fn(() => false),
  pointerOverOtherWindow: vi.fn(async () => false),
}));
vi.mock("@/platform/dragOut", () => dragOut);

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const item = (name: string, kind: OutlineItem["kind"], line: number, children: OutlineItem[] = []): OutlineItem => {
  const r = { start: { line, col: 0 }, end: { line, col: 1 } };
  return { name, kind, detail: null, range: r, selection_range: r, children };
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const ROOT = "/w/acme";
const initialSettings = useProject.getState().settings;

/** Settings › Editor › General › Editor Tabs › Enable preview tab. */
const previewTabSettings = (on: boolean) => ({ editor: { tabs: { previewTab: on } } });
const setPreviewTabSetting = (on: boolean) => act(() => useProject.setState({ settings: previewTabSettings(on) }));
let fs: MemoryFs;
let openFile: ReturnType<typeof vi.fn>;
let dispose: () => void;

const initialPlatform = usePlatform.getState();
const initialKeymap = useKeymap.getState();
let uninstallDispatcher: (() => void) | null = null;

/** Presses the presets' shortcuts: the global dispatcher runs the keymap's actions. */
function dispatchViaKeymap() {
  usePlatform.setState({ os: "macos" });
  useKeymap.setState({ preset: "intellij-macos", overrides: {} });
  // The workbench activation that publishes this in the app does not run here.
  setContext("projectOpen", true);
  uninstallDispatcher = installKeyboardDispatcher(window);
}

// Delete loads it on first use; under load that import can outlast a waitFor.
beforeAll(async () => {
  await import("@/editor/refactor");
});

beforeEach(() => {
  localStorage.clear();
  fs = new MemoryFs(
    {
      "/w/acme/src/App.kt": "x",
      "/w/acme/src/Util.kt": "x",
      "/w/acme/build/out.class": "x",
      "/w/acme/README.md": "x",
    },
    ROOT,
  );
  fs.ignored.add("/w/acme/build");
  fs.onChange = (e) => queueMicrotask(() => emitLocalIdeEvent({ type: "fsChanged", ...e }));
  setProjectFsForTests(fs, ROOT);
  setRefactorBackendForTests(null);
  clearLineTokens();
  ipc.fsReadText.mockResolvedValue(ok("x"));
  openFile = vi.fn(async () => {});
  provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);
  dispose = activate();
  initProjectTree(ROOT, "acme");
});

afterEach(() => {
  act(() => closePopup());
  clearLineTokens();
  dispose();
  useProject.setState({ settings: initialSettings });
  setProjectFsForTests(null);
  uninstallDispatcher?.();
  uninstallDispatcher = null;
  usePlatform.setState(initialPlatform);
  useKeymap.setState(initialKeymap);
});

function setup() {
  const rendered = render(
    <>
      <ProjectView />
      <MessagesHost />
      <FileRefactorDialogHost />
      <LspPopups />
    </>,
  );
  const tree = screen.getByRole("tree", { name: "Project" });
  const rows = () =>
    within(tree)
      .queryAllByRole("treeitem")
      .map((r) => r.textContent);
  const row = (label: string) =>
    within(tree)
      .getAllByRole("treeitem")
      .find((r) => r.textContent?.startsWith(label))!;
  return { tree, rows, row, unmount: rendered.unmount };
}

describe("ProjectView", () => {
  it("tells which of the selected paths are folders", async () => {
    const { rows, row } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("src"));
    fireEvent.mouseDown(row("README.md"), { metaKey: true });
    expect(projectViewSelection()).toEqual([ROOT + "/src", ROOT + "/README.md"]);
    expect(projectViewFolders()).toEqual([ROOT + "/src"]);
  });

  it("displays the original name, preserves the archive path and honors the suffix setting", async () => {
    const path = ROOT + "/Plan.md.packed";
    fs = new MemoryFs({ [path]: "archive" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme");
    const release = registerFileEditorProvider({
      id: "editor",
      order: 1,
      matches: (p) => p === path,
      resolve: () => null,
    });
    const off = registerDocumentLabel("editor", { pluginId: "sample", setting: "shortNames", suffix: ".packed" });
    try {
      const { rows, row } = setup();
      await waitFor(() => expect(rows()).toContain("Plan.md"));
      expect(row("Plan.md").querySelector('[title="Plan.md.packed"]')).toBeTruthy();
      fireEvent.doubleClick(row("Plan.md"));
      expect(openFile).toHaveBeenLastCalledWith(path, { focus: true, preview: undefined });
      act(() => useProject.setState({ settings: { plugins: { sample: { shortNames: false } } } }));
      await waitFor(() => expect(rows()).toContain("Plan.md.packed"));
    } finally {
      act(off);
      release();
    }
  });

  it("uses the native pane menu, icons and file opening for a plugin's Go groups", async () => {
    const path = `${ROOT}/src/mod_A_1.go`;
    fs = new MemoryFs({ [path]: "package demo", [`${ROOT}/src/mod_A_2.go`]: "package demo" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme");
    const id = projectViewPaneId("test.better-go-folder", "groups");
    const unregister = registerProjectViewPane({
      id,
      title: "Better Go Folder",
      weight: 10,
      modifyChildren: async (parent, children) =>
        parent.path === `${ROOT}/src`
          ? [
              { kind: "virtualFolder", id: "mod", label: "mod" },
              { kind: "virtualFolder", id: "A", label: "A", parent: "mod", icon: "unregistered-project-folder-icon" },
              ...children.map((child) => ({ kind: "existingNode" as const, id: child.id, parent: "A" })),
            ]
          : null,
    });
    try {
      const { row, rows } = setup();
      const title = renderHook(useProjectTitleMenu);
      const pane = title.result.current.items.find((item) => "id" in item && item.id === id);
      expect(pane).toMatchObject({ label: "Better Go Folder", checked: false });
      act(() => {
        if (pane && "run" in pane) pane.run?.();
      });
      expect(title.result.current.label).toBe("Better Go Folder");
      expect(title.result.current.verbatim).toBe(true);
      await waitFor(() => expect(row("src")).toBeDefined());
      fireEvent.doubleClick(row("src"));
      await waitFor(() => expect(rows()).toContain("mod"));
      expect(row("mod").querySelector("[data-project-icon]")).toHaveAttribute("data-project-icon", "folder");
      expect(row("mod").querySelector("[data-project-path]")).toBeNull();
      fireEvent.doubleClick(row("mod"));
      expect(row("A").querySelector("[data-project-icon]")).toHaveAttribute("data-project-icon", "folder");
      fireEvent.doubleClick(row("A"));
      expect(row("mod_A_1.go").querySelector("[data-project-icon]")).toHaveAttribute("data-project-icon", "file-go");
      fireEvent.doubleClick(row("mod_A_1.go"));
      expect(openFile).toHaveBeenLastCalledWith(path, { focus: true, preview: undefined });

      act(() => {
        expect(selectInProjectView("project", path, false)).toBe(true);
      });
      await waitFor(() => expect(row("mod_A_1.go")).toHaveAttribute("aria-selected", "true"));
      expect(rows()).not.toContain("mod");
    } finally {
      act(unregister);
    }
  });

  describe("Java class names", () => {
    const source = `${ROOT}/src/main/java`;
    const testSource = `${ROOT}/src/test/java`;
    const generated = `${ROOT}/generated`;
    const resources = `${source}/resources`;
    const foo = `${source}/Foo.java`;
    const labels = [
      [foo, "Foo"],
      [`${testSource}/FooTest.java`, "FooTest"],
      [`${generated}/生成$2.java`, "生成$2"],
      [`${resources}/Foo.java`, "Foo.java"],
      [`${ROOT}/Foo.java`, "Foo.java"],
      [`${source}/package-info.java`, "package-info.java"],
      [`${source}/my-file.java`, "my-file.java"],
      [`${source}/class.java`, "class.java"],
      [`${source}/Util.kt`, "Util.kt"],
      [`${source}/folder.java`, "folder.java"],
    ] as const;

    beforeEach(() => {
      fs = new MemoryFs(Object.fromEntries(labels.map(([path]) => [path, "x"])), ROOT);
      fs.nodes.set(`${source}/folder.java`, { kind: "dir" });
      setProjectFsForTests(fs, ROOT);
      useProject.setState({
        settings: {
          projectStructure: {
            sourceRoots: ["src/main/java", "generated"],
            testRoots: ["src/test/java"],
            resourceRoots: ["src/main/java/resources"],
          },
        },
      });
      initProjectTree(ROOT, "acme");
      setViewOption("compact", false);
      useProjectTree.setState({
        expanded: new Set([
          ROOT,
          `${ROOT}/src`,
          `${ROOT}/src/main`,
          `${ROOT}/src/test`,
          source,
          testSource,
          generated,
          resources,
        ]),
      });
    });

    const content = (tree: HTMLElement, path: string) => tree.querySelector(`[data-project-path="${path}"]`);

    it("shortens valid Java filenames in source roots and preserves the other row names", async () => {
      const { tree } = setup();
      await waitFor(() => {
        for (const [path, label] of labels) expect(content(tree, path)?.textContent).toBe(label);
      });
      expect(content(tree, foo)).toHaveAttribute("data-project-icon", "file-java");
    });

    it("uses the displayed names for speed search", async () => {
      const { tree } = setup();
      await waitFor(() => expect(content(tree, foo)?.textContent).toBe("Foo"));
      await waitFor(() => expect(content(tree, `${ROOT}/Foo.java`)?.textContent).toBe("Foo.java"));
      const sourceRow = content(tree, foo)!.closest('[role="treeitem"]');
      fireEvent.mouseDown(sourceRow!);
      act(() => tree.focus());
      for (const key of "Foo") fireEvent.keyDown(tree, { key });
      expect(sourceRow).toHaveAttribute("aria-selected", "true");
      expect(sourceRow?.querySelector("mark")).toHaveTextContent("Foo");
      for (const key of ".java") fireEvent.keyDown(tree, { key });
      expect(sourceRow).toHaveAttribute("aria-selected", "false");
      expect(tree.querySelector('[aria-selected="true"]')).toHaveTextContent("Foo.java");
    });

    it("starts inline rename with the full filename and selects the stem", async () => {
      const { tree } = setup();
      await waitFor(() => expect(content(tree, foo)?.textContent).toBe("Foo"));
      act(() => beginRename(selectModel(useProjectTree.getState()).byKey.get(foo)!));
      const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "New name" });
      expect(name).toHaveValue("Foo.java");
      expect(name.selectionStart).toBe(0);
      expect(name.selectionEnd).toBe(3);
    });
  });

  it("renders the Unity tree rooted at Assets with Packages alongside and opens files", async () => {
    fs = new MemoryFs(
      {
        "/w/acme/Assets/Scripts/Player.cs": "code",
        "/w/acme/Assets/Player.cs.meta": "metadata",
        "/w/acme/Packages/com.demo/package.json": "{}",
        "/w/acme/ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.0.62f1",
        "/w/acme/Library/cache": "cache",
      },
      ROOT,
    );
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "Game", null, {
      editorVersion: "6000.0.62f1",
      projects: [],
      solutions: [],
      package: "installed",
    });
    const { row, tree } = setup();
    await waitFor(() => expect(row("Scripts")).toBeInTheDocument());
    expect(row("Assets")).toHaveTextContent("Unity 6000.0.62f1");
    expect(row("Packages")).toBeInTheDocument();
    expect(screen.queryByText("Library")).toBeNull();
    expect(screen.queryByText("ProjectSettings")).toBeNull();
    fireEvent.doubleClick(row("Scripts"));
    await waitFor(() => expect(row("Player.cs")).toBeInTheDocument());
    fireEvent.doubleClick(row("Player.cs"));
    expect(openFile).toHaveBeenLastCalledWith(
      `${ROOT}/Assets/Scripts/Player.cs`,
      expect.objectContaining({ focus: true }),
    );
    fireEvent.pointerDown(row("Packages"), { pointerId: 1, button: 0 });
    fireEvent.pointerUp(row("Packages"), { pointerId: 1, button: 0 });
    fireEvent.doubleClick(row("Packages"));
    await waitFor(() => expect(row("com.demo")).toBeInTheDocument());
    expect(tree).toBeInTheDocument();
  });

  it("discovers Cocos roots from the real project listing and reacts to a new extensions folder", async () => {
    fs = new MemoryFs(
      {
        [ROOT + "/assets/Player.ts"]: "code",
        [ROOT + "/assets/Player.ts.meta"]: "metadata",
        [ROOT + "/library/cache"]: "cache",
        [ROOT + "/package.json"]: "{}",
      },
      ROOT,
    );
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "Game", null, null, null, cocos);
    const { rows, row } = setup();
    const title = renderHook(useProjectTitleMenu);
    const options = renderHook(useProjectHeaderMenu);
    expect(title.result.current.label).toBe("Cocos Creator");
    expect(JSON.stringify(options.result.current)).not.toContain("Show Generated Files");
    await waitFor(() => expect(rows()).toContain("Player.ts"));
    expect(row("assets")).toHaveTextContent("Cocos Creator 3.8.8");
    expect(rows()).toHaveLength(2);
    act(() => setViewOption("showCocosMeta", true));
    await waitFor(() => expect(rows()).toContain("Player.ts.meta"));
    act(() => setViewOption("showCocosMeta", false));
    await act(async () => {
      await fs.createDir(ROOT + "/extensions");
      await applyFsChange({ created: [ROOT + "/extensions"], modified: [], removed: [] });
    });
    await waitFor(() => expect(row("extensions")).toBeInTheDocument());
    expect(rows()).toHaveLength(3);
    act(() => setViewMode("projectFiles"));
    await waitFor(() => expect(rows()).toContain("package.json"));
    act(() => setViewMode("cocos"));
    await waitFor(() => expect(rows()).toHaveLength(3));
  });

  it("toggles Unity metadata in the rooted tree", async () => {
    fs = new MemoryFs(
      {
        "/w/acme/Assets/Player.cs": "code",
        "/w/acme/Assets/Player.cs.meta": "metadata",
        "/w/acme/Library/cache": "cache",
        "/w/acme/Game.sln": "",
      },
      ROOT,
    );
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "Game", null, {
      editorVersion: "6000.0.62f1",
      projects: [],
      solutions: [],
      package: "installed",
    });
    const { rows } = setup();
    await waitFor(() => expect(rows()).toContain("Player.cs"));
    expect(rows()).not.toContain("Player.cs.meta");
    act(() => setViewOption("showUnityMeta", true));
    await waitFor(() => expect(rows()).toContain("Player.cs.meta"));
    act(() => setViewOption("showUnityMeta", false));
    expect(rows()).not.toContain("Player.cs.meta");
    expect(rows()).not.toContain("Library");
    expect(rows()).not.toContain("Game.sln");
  });

  it("shows Unity version and generation guidance, then updates when project files arrive", async () => {
    initProjectTree(ROOT, "Game", null, {
      editorVersion: "6000.0.62f1",
      projects: [],
      solutions: [],
      package: "installed",
    });
    const { row } = setup();
    expect(screen.getByText(/C# project files are missing/)).toHaveAttribute("role", "status");
    await waitFor(() => expect(row("Assets")).toHaveTextContent("Unity 6000.0.62f1"));
    act(() => {
      useProjectTree.setState({
        unity: {
          editorVersion: "6000.0.62f1",
          projects: ["Assembly-CSharp.csproj"],
          solutions: ["Game.sln"],
          package: "installed",
        },
      });
    });
    expect(screen.queryByText(/C# project files are missing/)).not.toBeInTheDocument();
  });

  it("offers the Unity package to trusted projects until it is there or dismissed", async () => {
    const unity = { editorVersion: "6000.0.62f1", projects: [], solutions: [], package: "missing" as const };
    const open = (over: Partial<UnityProjectInfo> = {}, trusted = true) =>
      act(() => {
        useProject.setState({ project: { root: ROOT, name: "Game", trusted } as ProjectInfo });
        initProjectTree(ROOT, "Game", null, { ...unity, ...over });
      });
    const run = vi.fn();
    const dispose = registerAction({ id: "unity.addPackage", title: "Add", run });
    localStorage.clear();
    open({}, false);
    const { tree } = setup();
    expect(screen.queryByRole("button", { name: "Add Package" })).toBeNull();
    open();
    expect(screen.getByText(/does not have the OpenIDEA package/)).toHaveAttribute("role", "status");
    expect(screen.queryByText(/C# project files are missing/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add Package" }));
    expect(run).toHaveBeenCalledTimes(1);

    open({ package: "outdated" });
    expect(screen.getByRole("button", { name: "Update Package" })).toBeInTheDocument();
    open({ package: "installed", projects: ["Assembly-CSharp.csproj"] });
    expect(screen.queryByRole("status")).toBeNull();
    open({ package: "unreadable" });
    expect(screen.getByText(/C# project files are missing/)).toBeInTheDocument();

    open();
    fireEvent.click(screen.getByRole("button", { name: "Don't Show Again" }));
    expect(screen.getByText(/C# project files are missing/)).toBeInTheDocument();
    await waitFor(() => expect(tree).toHaveFocus());
    cleanup();
    setup();
    expect(screen.queryByRole("button", { name: "Add Package" })).toBeNull();
    const previous = useRemote.getState().session;
    try {
      act(() =>
        useRemote.setState({
          session: { root: ROOT, target: { kind: "ssh", config: "other" } } as NonNullable<typeof previous>,
        }),
      );
      open();
      expect(screen.getByRole("button", { name: "Add Package" })).toBeInTheDocument();
    } finally {
      act(() => useRemote.setState({ session: previous }));
      localStorage.clear();
      dispose();
      useProject.setState({ project: null });
    }
  });

  it("shows the root with its path and loads children lazily", async () => {
    const { rows, row, tree } = setup();
    await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "build", "src", "README.md"]));
    expect(row("build").querySelector("[class*=excluded]")).not.toBeNull();
    fireEvent.mouseDown(row("src"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "build", "src", "App.kt", "Util.kt", "README.md"]));
  });

  it.each([false, true])("shows a loader only while a folder read is slow (%s)", async (slow) => {
    const folder = `${ROOT}/src`;
    const listing = deferred<void>();
    const readDir = fs.readDir.bind(fs);
    const read = vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === folder) await listing.promise;
      return readDir(path);
    });
    const { tree, row } = setup();
    await waitFor(() => expect(row("src")).toBeDefined());

    vi.useFakeTimers();
    try {
      fireEvent.mouseDown(row("src"));
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      expect(row("src")).toHaveAttribute("aria-expanded", "true");
      expect(read).toHaveBeenCalledWith(folder);
      expect(within(tree).queryByText("Loading…")).toBeNull();
      if (slow) {
        await act(() => vi.advanceTimersByTimeAsync(250));
        expect(within(tree).getByText("Loading…")).toBeVisible();
      }
      await act(async () => listing.resolve());
      await act(() => vi.advanceTimersByTimeAsync(250));
      expect(within(tree).getByText("App.kt")).toBeVisible();
      expect(within(tree).queryByText("Loading…")).toBeNull();
    } finally {
      listing.resolve();
      vi.useRealTimers();
      read.mockRestore();
    }
  });

  it("restores visible expansion across workspace roots while a compacted folder is slow", async () => {
    const left = "/left/src/nested/deep";
    const right = "/right/src/package";
    fs = new MemoryFs({
      [`${left}/New.ts`]: "new",
      [`${right}/Ready.ts`]: "ready",
      "/left/closed/orphan/Skipped.ts": "",
      "/left/ignored/inside/Hidden.ts": "",
    });
    fs.ignored.add("/left/ignored");
    const gate = deferred<void>();
    const read = fs.readDir.bind(fs);
    const spy = vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === left) await gate.promise;
      return read(path);
    });
    const { showExcluded } = useProjectTree.getState().options;
    setViewOption("showExcluded", false);
    try {
      setProjectFsForTests(fs, ROOT);
      localStorage.setItem(
        `openidea.projectTree.expanded:${ROOT}`,
        JSON.stringify([
          "/left",
          "/left/src",
          "/left/src/nested",
          left,
          "/right",
          "/right/src",
          right,
          "/left/closed/orphan",
          "/left/ignored",
          "/left/ignored/inside",
        ]),
      );
      initProjectTree(ROOT, "Workspace", ["/left", "/right"]);
      const { rows } = setup();

      await waitFor(() => expect(rows()).toContain("Ready.ts"));
      expect(spy).toHaveBeenCalledWith(left);
      expect(rows()).not.toContain("New.ts");

      gate.resolve();
      await waitFor(() => expect(rows()).toContain("New.ts"));
      expect(spy.mock.calls.map(([path]) => path).sort()).toEqual([
        "/left",
        "/left/src",
        "/left/src/nested",
        left,
        "/right",
        "/right/src",
        right,
      ]);
    } finally {
      gate.resolve();
      act(() => setViewOption("showExcluded", showExcluded));
    }
  });

  it("reveals ready selected folders from the toolbar while a compacted sibling waits", async () => {
    const blocked = `${ROOT}/slow/nested/leaf`;
    fs = new MemoryFs(
      {
        [`${ROOT}/fast/pkg/leaf/Ready.ts`]: "ready",
        [`${blocked}/Blocked.ts`]: "blocked",
        [`${ROOT}/unselected/Skipped.ts`]: "",
        [`${ROOT}/README.md`]: "",
        "/outside/Linked.ts": "",
      },
      ROOT,
      { [`${ROOT}/linked-parent/link`]: "/outside" },
    );
    setProjectFsForTests(fs, ROOT);
    const gate = deferred<void>();
    const done = deferred<void>();
    const read = fs.readDir.bind(fs);
    const spy = vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === blocked) await gate.promise;
      const entries = await read(path);
      if (path === blocked) done.resolve();
      return entries;
    });
    setContext("projectOpen", true);
    render(<ProjectHeaderActions />);
    const { rows, row, tree } = setup();
    const button = screen.getByRole("button", { name: "Expand Selected" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("data-tooltip", "Expand Selected");
    expect(getAction("project.expandSelected")?.title).toBe("Expand Selected");
    expect(getAction("project.expandAll")?.title).toBe("Expand All");
    expect(await executeAction("project.expandSelected")).toBe(false);
    await waitFor(() => expect(rows()).toContain("fast"));

    fireEvent.mouseDown(row("README.md"));
    expect(button).toBeEnabled();
    expect(await executeAction("project.expandSelected")).toBe(true);
    expect(spy.mock.calls).toEqual([[ROOT]]);
    fireEvent.mouseDown(row("fast"));
    fireEvent.mouseDown(row("linked-parent"), { metaKey: true });
    fireEvent.mouseDown(row("slow"), { metaKey: true });
    const selection = useProjectTree.getState().selected;
    expect(selection).toEqual(new Set([`${ROOT}/fast`, `${ROOT}/linked-parent`, `${ROOT}/slow`]));
    tree.scrollTop = 18;
    const scrollTop = tree.scrollTop;

    try {
      fireEvent.click(button);
      await waitFor(() => expect(rows()).toContain("Ready.ts"));
      expect(spy).toHaveBeenCalledWith(blocked);
      expect(rows()).not.toContain("Blocked.ts");
      expect(rows()).toContain("link");
      expect(rows()).not.toContain("Linked.ts");
      expect(spy).not.toHaveBeenCalledWith(`${ROOT}/linked-parent/link`);
      expect(spy).not.toHaveBeenCalledWith(`${ROOT}/unselected`);
      expect(useProjectTree.getState().selected).toBe(selection);
      expect(tree.scrollTop).toBe(scrollTop);

      fireEvent.mouseDown(row("Ready.ts"));
      await act(async () => void (await executeAction("project.collapseAll")));
      await act(async () => {
        gate.resolve();
        await done.promise;
      });
      const root = row("acme");
      expect(root).toHaveAttribute("aria-expanded", "false");
      expect(rows()).toEqual(["acme/w/acme"]);
      expect(button).toBeDisabled();
      expect(useProjectTree.getState().listings.has(blocked)).toBe(false);
      const paths = spy.mock.calls.map(([path]) => path);
      expect(paths).toHaveLength(new Set(paths).size);

      fireEvent.mouseDown(root);
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      expect(root).toHaveAttribute("aria-expanded", "true");
      expect(rows()).toContain("README.md");
      expect(rows()).not.toContain("Ready.ts");
      expect(rows()).not.toContain("Blocked.ts");
    } finally {
      gate.resolve();
    }
  });

  it("shows no expand arrow on a folder read and found empty, until something is added to it", async () => {
    const { tree, row, rows } = setup();
    await waitFor(() => expect(row("src")).toBeDefined());
    await act(() => fs.createDir(`${ROOT}/empty`));
    await act(() => applyFsChange({ created: [`${ROOT}/empty`], modified: [], removed: [] }));
    expect(row("empty")).toHaveAttribute("aria-expanded", "false");

    fireEvent.mouseDown(row("empty"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    await waitFor(() => expect(row("empty")).not.toHaveAttribute("aria-expanded"));
    expect(row("empty").querySelector('[class*="chevron"] svg')).toBeNull();

    const file = `${ROOT}/empty/New.ts`;
    await act(() => fs.createFile(file));
    await act(() => applyFsChange({ created: [file], modified: [], removed: [] }));
    expect(row("empty")).toHaveAttribute("aria-expanded", "true");
    expect(rows()).toContain("New.ts");
  });

  it("closes every workspace root and reopens only the chosen root", async () => {
    fs = new MemoryFs({ "/left/Left.ts": "left", "/right/Right.ts": "right" });
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "Workspace", ["/left", "/right"]);
    setContext("projectOpen", true);
    render(<ProjectHeaderActions />);
    const { rows, row, tree } = setup();
    await waitFor(() => expect(rows()).toEqual(["left/left", "Left.ts", "right/right", "Right.ts"]));

    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));

    expect(rows()).toEqual(["left/left", "right/right"]);
    expect(row("left")).toHaveAttribute("aria-expanded", "false");
    expect(row("right")).toHaveAttribute("aria-expanded", "false");

    fireEvent.mouseDown(row("right"));
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(rows()).toEqual(["left/left", "right/right", "Right.ts"]);
    expect(row("left")).toHaveAttribute("aria-expanded", "false");
    expect(row("right")).toHaveAttribute("aria-expanded", "true");
  });

  it("opens the selected file in the right split with ⇧Enter; a folder still expands", async () => {
    dispatchViaKeymap();
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "Enter", code: "Enter", shiftKey: true });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith(
        "/w/acme/README.md",
        expect.objectContaining({ side: true, focus: true }),
      ),
    );
    openFile.mockClear();
    fireEvent.mouseDown(row("src"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "Enter", code: "Enter", shiftKey: true });
    await waitFor(() => expect(rows()).toContain("App.kt"));
    expect(openFile).not.toHaveBeenCalled();
  });

  it("pastes the files Explorer copied into the selected folder, as copies", async () => {
    dispatchViaKeymap();
    // What Explorer leaves on the clipboard: a path outside the project.
    fs.nodes.set("/elsewhere/Photo.png", { kind: "file", size: 3 });
    setOsClipboardForTests({
      files: async () => ["/elsewhere/Photo.png"],
      hasFiles: async () => true,
      setFiles: async () => false,
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      fireEvent.mouseDown(row("src"));
      tree.focus();
      // ⌘ is the primary modifier here, as in the undo test below.
      fireEvent.keyDown(tree, { key: "v", code: "KeyV", metaKey: true });
      await waitFor(() => expect(fs.nodes.has("/w/acme/src/Photo.png")).toBe(true));
      // A copy, not a move: the dropped-from path stays where it was.
      expect(fs.nodes.has("/elsewhere/Photo.png")).toBe(true);
    } finally {
      setOsClipboardForTests(null);
    }
  });

  it("pastes a copied keyword into the tree's speed search instead of pasting files", async () => {
    dispatchViaKeymap();
    // Explorer holds a file, and the user wants to paste a word they copied from somewhere else
    // into the search they just opened with ⌘F.
    fs.nodes.set("/elsewhere/Photo.png", { kind: "file", size: 3 });
    setOsClipboardForTests({
      files: async () => ["/elsewhere/Photo.png"],
      hasFiles: async () => true,
      setFiles: async () => false,
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      fireEvent.mouseDown(row("src"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "f", code: "KeyF", metaKey: true });
      fireEvent.paste(tree, {
        clipboardData: { getData: () => "Read" },
      } as unknown as ClipboardEventInit);
      expect(within(tree.parentElement!).getByRole("status")).toHaveTextContent("Read");
      // The file Paste never ran: give a wrong one the time to land, then check the project.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect([...fs.nodes.keys()].filter((p) => p.startsWith("/w/acme/") && p.endsWith("Photo.png"))).toEqual([]);
      // Closed, ⌘V is the view's file Paste again.
      fireEvent.keyDown(tree, { key: "Escape", code: "Escape" });
      fireEvent.keyDown(tree, { key: "v", code: "KeyV", metaKey: true });
      await waitFor(() =>
        expect([...fs.nodes.keys()].some((p) => p.startsWith("/w/acme/") && p.endsWith("Photo.png"))).toBe(true),
      );
    } finally {
      setOsClipboardForTests(null);
    }
  });

  it("clears cut dimming and keeps Paste enabled for text on focus", async () => {
    dispatchViaKeymap();
    let files: string[] = [];
    setOsClipboardForTests({
      files: async () => files,
      hasFiles: async () => files.length > 0,
      hasText: async () => files.length === 0,
      setFiles: async (paths) => {
        files = paths;
        return true;
      },
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      fireEvent.mouseDown(row("README.md"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "x", code: "KeyX", metaKey: true });
      const content = row("README.md").querySelector("[data-project-path]")!;
      expect(content.className).toMatch(/cut/);
      await act(async () => {
        await useProjectTree.getState().clipboard?.osWrite;
      });
      files = [];
      fireEvent.focus(window);
      await waitFor(() => expect(content.className).not.toMatch(/cut/));
      expect(useProjectTree.getState().clipboard).toBeNull();
      expect(canPaste()).toBe(true);
      fireEvent.keyDown(tree, { key: "v", code: "KeyV", metaKey: true });
      expect(screen.queryByRole("dialog", { name: "Copy" })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Move" })).toBeNull();
    } finally {
      setOsClipboardForTests(null);
    }
  });

  it("opens files on double click and previews on single click while the editor's preview tab is on", async () => {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    const content = row("README.md").querySelector("[data-project-path]")!;
    // Settings › Editor › General › Editor Tabs › Enable preview tab is off by default (as in IDEA).
    fireEvent.click(content, { detail: 1 });
    expect(openFile).not.toHaveBeenCalled();
    setPreviewTabSetting(true);
    fireEvent.click(content, { detail: 1 });
    expect(openFile).toHaveBeenLastCalledWith("/w/acme/README.md", { preview: true, focus: false });
    openFile.mockClear();
    fireEvent.click(content, { detail: 3 });
    expect(openFile).not.toHaveBeenCalled();
    setPreviewTabSetting(false);
    fireEvent.click(content, { detail: 1 });
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.doubleClick(row("README.md"));
    expect(openFile).toHaveBeenLastCalledWith("/w/acme/README.md", { preview: undefined, focus: true });
  });

  it("expands an archive like a folder and opens its entries", async () => {
    const chart = `${ROOT}/chart.tgz`;
    await fs.createFile(chart);
    const readDir = fs.readDir.bind(fs);
    const entry = (path: string, kind: "file" | "dir") => ({
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      kind,
      size: 0,
      mtimeMs: 0,
      ignored: false,
      excluded: false,
      hidden: false,
    });
    const read = vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === `${chart}!`) return [entry(`${chart}!/openbao`, "dir")];
      if (path === `${chart}!/openbao`) return [entry(`${chart}!/openbao/values.yaml`, "file")];
      return readDir(path);
    });
    try {
      const { row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("chart.tgz"));
      expect(row("chart.tgz")).toHaveAttribute("aria-expanded", "false");
      // Selecting it with the preview tab on opens nothing: the archive is browsed, not edited.
      fireEvent.click(row("chart.tgz").querySelector("[data-project-path]")!, { detail: 1 });
      fireEvent.doubleClick(row("chart.tgz"));
      await waitFor(() => expect(rows()).toContain("openbao"));
      expect(read).toHaveBeenCalledWith(`${chart}!`);
      expect(openFile).not.toHaveBeenCalled();
      fireEvent.doubleClick(row("openbao"));
      await waitFor(() => expect(rows()).toContain("values.yaml"));
      fireEvent.doubleClick(row("values.yaml"));
      expect(openFile).toHaveBeenLastCalledWith(`${chart}!/openbao/values.yaml`, { preview: undefined, focus: true });
      fireEvent.doubleClick(row("chart.tgz"));
      await waitFor(() => expect(rows()).not.toContain("openbao"));
      expect(openFile).toHaveBeenCalledTimes(1);
      // Select Opened File reaches into the collapsed archive.
      act(() => void revealPath(`${chart}!/openbao/values.yaml`));
      await waitFor(() => expect(row("values.yaml")).toHaveAttribute("aria-selected", "true"));
    } finally {
      read.mockRestore();
    }
  });

  it("selects a file opened externally on single click and opens it on double click", async () => {
    fs = new MemoryFs({ "/w/acme/notes.docx": "x" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme");
    const disposeExternal = registerExternalFileOpenHandler({
      id: "test.external",
      matches: (path) => path.endsWith(".docx"),
      open: vi.fn(async () => true),
    });
    try {
      const { row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("notes.docx"));
      const content = row("notes.docx").querySelector("[data-project-path]")!;
      fireEvent.click(content, { detail: 1 });
      expect(openFile).not.toHaveBeenCalled();
      fireEvent.doubleClick(row("notes.docx"));
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/notes.docx", { preview: undefined, focus: true });
    } finally {
      disposeExternal();
    }
  });

  it("opens a selected file in a read-only Quick Preview with Space without creating an editor tab", async () => {
    dispatchViaKeymap();
    ipc.fsReadText.mockResolvedValue(ok("# Preview\n\nRead without opening a tab."));
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    const editors = useEditorRegistry.getState().editors;

    fireEvent.keyDown(tree, { key: " ", code: "Space" });

    const preview = await screen.findByRole("dialog", { name: "Quick Preview" });
    expect(useLspPopup.getState().popup).toMatchObject({ kind: "filePreview", path: "/w/acme/README.md" });
    await waitFor(() => expect(preview.querySelector(".cm-content")).toHaveTextContent("# Preview"));
    expect(preview.querySelector(".cm-content")).toHaveAttribute("contenteditable", "false");
    expect(ipc.fsReadText).toHaveBeenCalledWith("/w/acme/README.md");
    expect(openFile).not.toHaveBeenCalled();
    expect(useEditorRegistry.getState().editors).toBe(editors);
    expect(getAction("project.quickPreview")?.title).toBe("Quick Preview");
  });

  it("closes Quick Preview on Escape, selection, focus changes and unmount", async () => {
    dispatchViaKeymap();
    ipc.fsReadText.mockResolvedValue(ok("preview text"));
    const view = setup();
    const { tree, row, rows } = view;
    await waitFor(() => expect(rows()).toContain("README.md"));
    const open = async () => {
      fireEvent.mouseDown(row("README.md"));
      tree.focus();
      await act(async () => {
        await executeAction("project.quickPreview");
      });
      await screen.findByRole("dialog", { name: "Quick Preview" });
    };

    await open();
    const preview = screen.getByRole("dialog", { name: "Quick Preview" });
    act(() => (preview.querySelector(".cm-content") as HTMLElement).focus());
    expect(screen.getByRole("dialog", { name: "Quick Preview" })).toBeInTheDocument();
    fireEvent.keyDown(tree, { key: "Escape", code: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Quick Preview" })).toBeNull();
    await waitFor(() => expect(getContext().popupOpen).toBe(false));

    await open();
    fireEvent.mouseDown(row("src"));
    expect(screen.queryByRole("dialog", { name: "Quick Preview" })).toBeNull();
    await waitFor(() => expect(getContext().popupOpen).toBe(false));

    await open();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(screen.queryByRole("dialog", { name: "Quick Preview" })).toBeNull();
    await waitFor(() => expect(getContext().popupOpen).toBe(false));

    await open();
    view.unmount();
    expect(useLspPopup.getState().popup).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("does not Quick Preview folders or multiple files and follows an unbound Space setting", async () => {
    dispatchViaKeymap();
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("src"));
    tree.focus();
    fireEvent.keyDown(tree, { key: " ", code: "Space" });
    expect(useLspPopup.getState().popup).toBeNull();

    fireEvent.mouseDown(row("README.md"));
    fireEvent.mouseDown(row("src"), { metaKey: true });
    fireEvent.keyDown(tree, { key: " ", code: "Space" });
    expect(useLspPopup.getState().popup).toBeNull();

    fireEvent.mouseDown(row("README.md"));
    applyKeymapSettings("intellij-macos", { "project.quickPreview": [] });
    fireEvent.keyDown(tree, { key: " ", code: "Space" });
    expect(useLspPopup.getState().popup).toBeNull();
    expect(ipc.fsReadText).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("toggles the editor's preview tab setting from the Behavior menu and its action", async () => {
    ipc.settingsSet.mockImplementation(async (_scope: string, _key: string, value: string) =>
      ok(previewTabSettings(JSON.parse(value) as boolean)),
    );
    const { result } = renderHook(() => useProjectHeaderMenu());
    type Item = Extract<MenuItem, { id?: string }>;
    const behavior = () => (result.current[0] as Item).submenu as Item[];
    const item = () => behavior().find((i) => i.id === "previewTab")!;
    expect(item().checked).toBe(false);
    act(() => item().run!());
    await waitFor(() => expect(item().checked).toBe(true));
    expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "editor.tabs.previewTab", "true");
    const action = getAction("project.option.previewTab")!;
    expect(action.toggled!()).toBe(true);
    act(() => void executeAction(action.id));
    await waitFor(() => expect(item().checked).toBe(false));
  });

  it("toggles sticky folders from the Appearance menu and its action", async () => {
    ipc.settingsSet.mockImplementation(async (_scope: string, _key: string, value: string) =>
      ok({ appearance: { treeStickyScroll: JSON.parse(value) as boolean } }),
    );
    const { result } = renderHook(() => useProjectHeaderMenu());
    type Item = Extract<MenuItem, { id?: string }>;
    const appearance = () => (result.current[1] as Item).submenu as Item[];
    const item = () => appearance().find((entry) => entry.id === "treeStickyScroll")!;
    try {
      expect(item().checked).toBe(false);
      act(() => item().run!());
      await waitFor(() =>
        expect(ipc.settingsSet).toHaveBeenLastCalledWith("global", "appearance.treeStickyScroll", "true"),
      );
      // Settings pushes the stored value into the store the menu reads.
      act(() => setTreeStickyScroll({ enabled: true, maxRows: 5 }));
      await waitFor(() => expect(item().checked).toBe(true));
      const action = getAction("project.option.treeStickyScroll")!;
      expect(action.title).toBe("Project View: Sticky Folders");
      expect(action.toggled!()).toBe(true);
    } finally {
      act(() => setTreeStickyScroll({ enabled: false, maxRows: 5 }));
    }
  });

  it("drops former duplicate view options from saved view options", () => {
    localStorage.setItem(
      "openidea.projectTree.options",
      JSON.stringify({ previewTab: true, autoscrollToSource: true }),
    );
    vi.resetModules();
    return import("./store").then(({ useProjectTree: fresh }) => {
      expect(fresh.getState().options).not.toHaveProperty("previewTab");
      expect(fresh.getState().options).not.toHaveProperty("autoscrollToSource");
      expect(fresh.getState().options.singleClickOpen).toBe(true);
    });
  });

  it.each(["README.md", "new.ts", "src/new.ts"])(
    "follows Save As to %s before the file watcher catches up",
    async (file) => {
      let path = "untitled:1";
      let changed!: () => void;
      provideEditorService({
        activeInput: () => ({ path }),
        onActiveInputChange: (fn: () => void) => {
          changed = fn;
          return () => {};
        },
      } as never);
      const active = { ctx: { path, doc: 7 } };
      const { rows, row } = setup();
      try {
        await waitFor(() => expect(rows()).toContain("README.md"));
        act(() => {
          setViewOption("autoscrollFromSource", true);
          useEditorRegistry.setState({ active } as never);
        });
        if (file.startsWith("src/")) {
          act(() => useProjectTree.setState({ expanded: new Set([ROOT, ROOT + "/src"]) }));
          await waitFor(() => expect(rows()).toContain("App.kt"));
        }
        // Save As writes to disk before the watcher refreshes this already loaded folder.
        path = ROOT + "/" + file;
        fs.onChange = undefined;
        if (file !== "README.md") await fs.createFile(path);
        act(() => {
          useDocMeta.setState({ [path]: { doc: 7 } } as never);
          changed?.();
        });
        await waitFor(() => expect(row(file.split("/").pop()!)).toHaveAttribute("aria-selected", "true"));
      } finally {
        act(() => {
          setViewOption("autoscrollFromSource", false);
          useEditorRegistry.setState({ active: null });
          useDocMeta.setState({}, true);
        });
      }
    },
  );

  it("does not reveal a previous tab after a slow directory refresh", async () => {
    const { rows, row } = setup();
    const listing = deferred<void>();
    const focus = (path: string) => act(() => useEditorRegistry.setState({ active: { ctx: { path } } } as never));
    try {
      await waitFor(() => expect(rows()).toContain("README.md"));
      fs.onChange = undefined;
      await fs.createFile(ROOT + "/new.ts");
      const read = fs.readDir.bind(fs);
      const refresh = vi.spyOn(fs, "readDir").mockImplementationOnce(async (dir) => {
        await listing.promise;
        return read(dir);
      });
      act(() => setViewOption("autoscrollFromSource", true));
      focus(ROOT + "/new.ts");
      expect(refresh).toHaveBeenCalledWith(ROOT);
      focus(ROOT + "/README.md");
      await waitFor(() => expect(row("README.md")).toHaveAttribute("aria-selected", "true"));
      await act(async () => listing.resolve());
      await waitFor(() => expect(rows()).toContain("new.ts"));
      expect(row("README.md")).toHaveAttribute("aria-selected", "true");
    } finally {
      listing.resolve();
      act(() => {
        setViewOption("autoscrollFromSource", false);
        useEditorRegistry.setState({ active: null });
      });
    }
  });

  it("follows the latest editor on show unless disabled or opened for an explicit target", async () => {
    const pane = (shown: boolean) => (
      <ToolWindowShownProvider value={shown}>
        <ProjectView />
      </ToolWindowShownProvider>
    );
    const { rerender } = render(pane(true));
    const lead = () => useProjectTree.getState().lead;
    const readme = ROOT + "/README.md";
    const app = ROOT + "/src/App.kt";
    const util = ROOT + "/src/Util.kt";
    try {
      await screen.findByText("README.md");
      act(() => {
        setViewOption("autoscrollFromSource", true);
        useEditorRegistry.setState({ active: { ctx: { path: readme } } } as never);
      });
      await waitFor(() => expect(lead()).toBe(readme));
      rerender(pane(false));
      act(() => useEditorRegistry.setState({ active: { ctx: { path: app } } } as never));
      expect(useProjectTree.getState().expanded.has(ROOT + "/src")).toBe(false);
      rerender(pane(true));
      await waitFor(() => expect(lead()).toBe(app));

      act(() => setSelection(new Set([readme]), readme));
      rerender(pane(false));
      rerender(pane(true));
      expect(lead()).toBe(app);

      rerender(pane(false));
      act(() => {
        revealPath(util, true, { explain: true });
        rerender(pane(true));
      });
      expect(lead()).toBe(util);

      act(() => setViewOption("autoscrollFromSource", false));
      rerender(pane(false));
      rerender(pane(true));
      expect(lead()).toBe(util);
    } finally {
      act(() => {
        setViewOption("autoscrollFromSource", false);
        useEditorRegistry.setState({ active: null });
      });
    }
  });

  it("follows tab switches with Always Select Opened File, hiding Select Opened File", async () => {
    const focusEditor = (path: string) => act(() => useEditorRegistry.setState({ active: { ctx: { path } } } as never));
    const selected = () =>
      screen
        .getAllByRole("treeitem")
        .filter((r) => r.getAttribute("aria-selected") === "true")
        .map((r) => r.textContent);
    try {
      render(<ProjectHeaderActions />);
      const { row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      expect(screen.getByRole("button", { name: "Select Opened File" })).toBeTruthy();
      focusEditor("/w/acme/src/Util.kt");
      expect(rows()).not.toContain("Util.kt");

      act(() => setViewOption("autoscrollFromSource", true));
      await waitFor(() => expect(selected()).toEqual(["Util.kt"]));
      expect(screen.queryByRole("button", { name: "Select Opened File" })).toBeNull();
      focusEditor("/w/acme/README.md");
      await waitFor(() => expect(selected()).toEqual(["README.md"]));
      // A tab opened through a symlink: its own spelling of the path of the document shown.
      useDocMeta.setState({ "/w/acme/src/Util.kt": { doc: 7 } } as never);
      provideEditorService({ activePath: () => null, activeInput: () => ({ path: "/w/acme/src/Util.kt" }) } as never);
      act(() => useEditorRegistry.setState({ active: { ctx: { path: "/w/acme/README.md", doc: 7 } } } as never));
      await waitFor(() => expect(selected()).toEqual(["Util.kt"]));
      focusEditor("/w/acme/src/App.kt");
      await waitFor(() => expect(selected()).toEqual(["App.kt"]));
      // Another split of the same file leaves a selection made in the tree since.
      fireEvent.mouseDown(row("README.md"), { detail: 1 });
      fireEvent.click(row("README.md").querySelector("[data-project-path]")!, { detail: 1 });
      await waitFor(() => expect(selected()).toEqual(["README.md"]));
      focusEditor("/w/acme/src/App.kt");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(selected()).toEqual(["README.md"]);
      fireEvent.mouseDown(row("App.kt"), { detail: 1 });
      fireEvent.click(row("App.kt").querySelector("[data-project-path]")!, { detail: 1 });
      await waitFor(() => expect(selected()).toEqual(["App.kt"]));
      // Back to the same file after no editor was active (a non-text tab): the tree follows it again.
      act(() => useEditorRegistry.setState({ active: null }));
      fireEvent.mouseDown(row("README.md"), { detail: 1 });
      fireEvent.click(row("README.md").querySelector("[data-project-path]")!, { detail: 1 });
      await waitFor(() => expect(selected()).toEqual(["README.md"]));
      focusEditor("/w/acme/src/App.kt");
      await waitFor(() => expect(selected()).toEqual(["App.kt"]));

      act(() => setViewOption("autoscrollFromSource", false));
      focusEditor("/w/acme/README.md");
      expect(selected()).toEqual(["App.kt"]);
      expect(screen.getByRole("button", { name: "Select Opened File" })).toBeTruthy();
    } finally {
      act(() => useEditorRegistry.setState({ active: null }));
      useDocMeta.setState({}, true);
    }
  });

  it("expands and collapses folders on single click only when enabled", async () => {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    const src = () => row("src").querySelector("[data-project-path]")!;
    const click = (detail = 1, init: MouseEventInit = {}) => {
      fireEvent.mouseDown(row("src"), { detail, ...init });
      fireEvent.click(src(), { detail, ...init });
    };
    click();
    expect(rows()).not.toContain("App.kt");

    act(() => setViewOption("singleClickExpand", true));
    click();
    await waitFor(() => expect(rows()).toContain("App.kt"));
    click();
    expect(rows()).not.toContain("App.kt");

    // A double click toggles once: the second click and the dblclick are ignored.
    click(1);
    click(2);
    fireEvent.doubleClick(src());
    await waitFor(() => expect(rows()).toContain("App.kt"));

    // Modifier clicks only change the selection.
    fireEvent.mouseDown(row("README.md"));
    click(1, { metaKey: true });
    expect(useProjectTree.getState().selected).toEqual(new Set(["/w/acme/README.md", "/w/acme/src"]));
    click(1, { shiftKey: true });
    expect(rows()).toContain("App.kt");
    act(() => setViewOption("singleClickExpand", false));
  });

  it("toggles folders once for each rapid double-click pair", async () => {
    const uninstall = installRepeatedDoubleClick();
    try {
      const { row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      const content = () => row("src").querySelector("[data-project-path]")!;
      // WebKit fires `dblclick` only for the second click of a burst, never for the 4th or 6th.
      const burst = (clicks: number) => {
        for (let detail = 1; detail <= clicks; detail++) {
          fireEvent.mouseDown(row("src"), { detail });
          fireEvent.click(content(), { detail });
          if (detail === 2) fireEvent.doubleClick(content(), { detail });
        }
      };
      // Double-click mode toggles once per pair; single-click mode once per odd click.
      let expanded = false;
      for (const singleClickExpand of [false, true]) {
        act(() => setViewOption("singleClickExpand", singleClickExpand));
        for (const clicks of [2, 4, 6, 3, 5]) {
          burst(clicks);
          const toggles = singleClickExpand ? Math.ceil(clicks / 2) : Math.floor(clicks / 2);
          if (toggles % 2) expanded = !expanded;
          // oxlint-disable-next-line no-await-in-loop -- each click burst is asserted before the next burst is fired
          await waitFor(() => expect(rows().includes("App.kt")).toBe(expanded));
        }
      }
    } finally {
      uninstall();
      act(() => setViewOption("singleClickExpand", false));
    }
  });

  it("starts a file drag only while the primary button is held", async () => {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    document.elementFromPoint = () => null; // jsdom lacks it; the drop-target lookup needs it
    // The drag label repeats the file name outside the tree row.
    const ghost = () => (screen.queryAllByText("README.md").length > 1 ? true : null);
    const move = (buttons: number, x: number) =>
      act(() => {
        window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons, clientX: x, clientY: 0 }));
      });
    const release = () => act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
    // jsdom has no PointerEvent, so React would see `button` undefined on a plain pointerDown.
    const press = () =>
      fireEvent(
        row("README.md").querySelector("[data-project-path]")!,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
    // A macOS tap WebKit reorders: the press arrives late and no button is held.
    press();
    move(0, 40);
    expect(ghost()).toBeNull();
    release();
    press();
    move(1, 40);
    expect(ghost()).not.toBeNull();
    release();
    expect(ghost()).toBeNull();
  });

  it("keeps the tree from scrolling sideways during a drag", async () => {
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    document.elementFromPoint = () => null;
    fireEvent(
      row("README.md").querySelector("[data-project-path]")!,
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: 0 })));
    // WebKit's autoscroll toward a pointer right of the tree.
    tree.scrollLeft = 600;
    fireEvent.scroll(tree);
    expect(tree.scrollLeft).toBe(0);
    expect(tree.style.overflowX).toBe("hidden");
    act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
    expect(tree.style.overflowX).toBe("");
  });

  it("keeps the horizontal overlay thumb still when a drag leaves the tree", async () => {
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    let scrollLeft = 120;
    Object.defineProperties(tree, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 800 },
      offsetLeft: { configurable: true, value: 0 },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => void (scrollLeft = value),
      },
    });
    document.elementFromPoint = () => null;
    const flushFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    fireEvent.scroll(tree);
    await flushFrame();
    const bar = document.querySelector<HTMLElement>("[data-horizontal-scrollbar]")!;
    const thumb = bar.firstElementChild as HTMLElement;
    const before = { active: bar.getAttribute("data-active"), transform: thumb.style.transform, left: tree.scrollLeft };
    expect(before.active).toBe("");
    fireEvent(
      row("README.md").querySelector("[data-project-path]")!,
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: 0 })));
    // WebKit's autoscroll toward a pointer heading for the terminal.
    tree.scrollLeft = 600;
    fireEvent.scroll(tree);
    await flushFrame();
    expect({
      active: bar.getAttribute("data-active"),
      transform: thumb.style.transform,
      left: tree.scrollLeft,
      overflowX: tree.style.overflowX,
    }).toEqual({ ...before, overflowX: "hidden" });
    act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
    expect(tree.style.overflowX).toBe("");
    expect(tree.scrollLeft).toBe(before.left);
  });

  it("drags an attached project root to a drop target outside the tree", async () => {
    fs = new MemoryFs({ "/w/acme/src/App.kt": "x", "/w/acme/README.md": "x", "/w/lib/Program.cs": "x" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme", [ROOT, "/w/lib"]);
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows().some((r) => r?.startsWith("lib"))).toBe(true));
    // The terminal, an editor or an agent composer: a target of the same kind, outside the tree.
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    const dropped: string[] = [];
    const unregister = registerDropTarget(outside, {
      accepts: (type) => type === FILES_DRAG,
      over: () => {},
      leave: () => {},
      drop: (data) => dropped.push(data.payload),
    });
    document.elementFromPoint = () => outside;
    try {
      fireEvent(
        row("lib").querySelector("[data-project-path]")!,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 400, clientY: 0 })));
      // WebKit's autoscroll of the pressed scroll container: a root drag holds the tree still too.
      tree.scrollLeft = 600;
      tree.scrollTop = 40;
      fireEvent.scroll(tree);
      act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 400, clientY: 0 })));
      // Folders carry the trailing slash `findDirs` reads; a drop target strips it.
      expect({ dropped, scrollLeft: tree.scrollLeft, scrollTop: tree.scrollTop }).toEqual({
        dropped: ["/w/lib/"],
        scrollLeft: 0,
        scrollTop: 0,
      });
      // Outside the window a root is still not a file set to hand to another app: copying a
      // whole project out on a drag is not something a drop on a terminal asks for.
      dragOut.canDragOut.mockReturnValue(true);
      fireEvent(
        row("lib").querySelector("[data-project-path]")!,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      act(
        () =>
          void window.dispatchEvent(
            new MouseEvent("pointermove", { buttons: 1, clientX: window.innerWidth + 5, clientY: 0 }),
          ),
      );
      expect(dragOut.dragOut).not.toHaveBeenCalled();
      act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
    } finally {
      dragOut.canDragOut.mockReturnValue(false);
      unregister();
      outside.remove();
    }
  });

  it("moves a row dragged below the last row into the first root, as before (#7619)", async () => {
    fs = new MemoryFs({ "/w/acme/src/App.kt": "x", "/w/lib/Program.cs": "x" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme", [ROOT, "/w/lib"]);
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("Program.cs"));
    // Below the last row the point is on the view itself, not on a row.
    document.elementFromPoint = () => document.querySelector("[data-project-view]");
    fireEvent(
      row("Program.cs").querySelector("[data-project-path]")!,
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: 400 })));
    expect(row("acme").querySelector("[data-project-path]")!.className).toContain(styles.dropTarget);
    act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 40, clientY: 400 })));
    // IDEA's Move dialog, aimed at the first root.
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Move file 'Program.cs'");
    expect(dialog.textContent).toContain("Project root");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  it("does not offer to move an attached project root inside the tree", async () => {
    fs = new MemoryFs({ "/w/acme/src/App.kt": "x", "/w/lib/Program.cs": "x" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "acme", [ROOT, "/w/lib"]);
    const { row, rows } = setup();
    await waitFor(() => expect(rows().some((r) => r?.startsWith("lib"))).toBe(true));
    // A folder of the other project: not below the dragged root, so only the "roots are not
    // moved inside the tree" rule keeps this from being an in-tree drop.
    await waitFor(() => expect(rows().some((r) => r?.startsWith("src"))).toBe(true));
    const target = row("src").querySelector<HTMLElement>("[data-project-path]")!;
    document.elementFromPoint = () => target;
    fireEvent(
      row("lib").querySelector("[data-project-path]")!,
      new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
    );
    act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: 10 })));
    expect(target.className).not.toContain(styles.dropTarget);
    act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 40, clientY: 10 })));
  });

  it("hands the selected files to an OS drag once the pointer leaves the window", async () => {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    document.elementFromPoint = () => null;
    const model = selectModel(useProjectTree.getState());
    const keys = [`${ROOT}/README.md`, `${ROOT}/src`].map((p) => model.keyOfPath.get(p)!);
    act(() => setSelection(new Set(keys), keys[0]!));
    const ghost = () => screen.queryByText("2 items");
    const press = () =>
      fireEvent(
        row("README.md").querySelector("[data-project-path]")!,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
    const move = (x: number) =>
      act(() => {
        window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: x, clientY: 10 }));
      });
    const release = () => act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
    try {
      // Where files can't leave (a remote project, the browser), the drag stays in the window.
      press();
      move(40);
      move(-5);
      expect(ghost()).not.toBeNull();
      release();
      expect(dragOut.dragOut).not.toHaveBeenCalled();

      dragOut.canDragOut.mockReturnValue(true);
      press();
      move(40);
      expect(ghost()).not.toBeNull();
      expect(dragOut.dragOut).not.toHaveBeenCalled();
      move(window.innerWidth + 5);
      expect(dragOut.dragOut).toHaveBeenCalledExactlyOnceWith([`${ROOT}/README.md`, `${ROOT}/src`]);
      // The OS drag owns the pointer now: the in-window drag is over.
      expect(ghost()).toBeNull();
      move(-5);
      release();
      expect(dragOut.dragOut).toHaveBeenCalledOnce();

      // Remote SSH window on macOS hands the selected entries to OS file-promise drag-out.
      dragOut.canDragOut.mockReturnValue(false);
      dragOut.canDragOutRemote.mockReturnValue(true);
      press();
      move(40);
      move(window.innerWidth + 5);
      expect(dragOut.dragOutRemote).toHaveBeenCalledExactlyOnceWith({ kind: "remoteProject" }, [
        { path: `${ROOT}/README.md`, name: "README.md", isDir: false },
        { path: `${ROOT}/src`, name: "src", isDir: true },
      ]);
      expect(ghost()).toBeNull();
      release();
    } finally {
      dragOut.canDragOut.mockReturnValue(false);
      dragOut.canDragOutRemote.mockReturnValue(false);
      dragOut.dragOut.mockClear();
      dragOut.dragOutRemote.mockClear();
    }
  });

  it("hands a file to an OS drag over another window in front of this one (#11531)", async () => {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    document.elementFromPoint = () => null;
    dragOut.canDragOut.mockReturnValue(true);
    const drag = () => {
      fireEvent(
        row("README.md").querySelector("[data-project-path]")!,
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: 10 })));
    };
    const release = () =>
      act(() => void window.dispatchEvent(new MouseEvent("pointerup", { clientX: 40, clientY: 10 })));
    try {
      dragOut.pointerOverOtherWindow.mockResolvedValue(true);
      drag();
      await waitFor(() => expect(dragOut.dragOut).toHaveBeenCalledExactlyOnceWith([`${ROOT}/README.md`]));
      release();

      let answer!: (over: boolean) => void;
      dragOut.pointerOverOtherWindow.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
      drag();
      release();
      await act(async () => answer(true));
      expect(dragOut.dragOut).toHaveBeenCalledOnce();
    } finally {
      dragOut.canDragOut.mockReturnValue(false);
      dragOut.pointerOverOtherWindow.mockReset();
      dragOut.pointerOverOtherWindow.mockImplementation(async () => false);
      dragOut.dragOut.mockClear();
    }
  });

  it("cancels a new file when its name field loses focus", async () => {
    const { rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    await act(() => beginNew("file", ROOT));
    const input = await screen.findByRole("textbox", { name: "New file name" });
    fireEvent.change(input, { target: { value: "Notes.md" } });
    await act(async () => void fireEvent.blur(input));
    expect(useProjectTree.getState().editing).toBeNull();
    expect(fs.nodes.has("/w/acme/Notes.md")).toBe(false);
  });

  it("publishes the focus context key", async () => {
    const { tree, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.focus(tree);
    expect(getContext().projectViewFocus).toBe(true);
    fireEvent.blur(tree);
    expect(getContext().projectViewFocus).toBe(false);
  });

  it("publishes the selected folder or file parent only while the tree has focus", async () => {
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("src"));
    tree.focus();
    expect(getContext().focusedDirectory).toBe(`${ROOT}/src`);
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    await waitFor(() => expect(rows()).toContain("App.kt"));
    fireEvent.mouseDown(row("App.kt"));
    expect(getContext().focusedDirectory).toBe(`${ROOT}/src`);
    fireEvent.mouseDown(row("README.md"));
    expect(getContext().focusedDirectory).toBe(ROOT);
    fireEvent.blur(tree);
    expect(getContext().focusedDirectory).toBeUndefined();
  });

  it("publishes Scratches paths through the same Project tree", async () => {
    fs.nodes.set("/scratches", { kind: "dir" });
    fs.nodes.set("/scratches/note.txt", { kind: "file", size: 0 });
    const remove = registerProjectViewRoot({
      id: "scratch-test",
      path: "/scratches",
      label: "Scratches",
      icon: "scratches",
      scope: "scratches",
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("Scratches"));
      fireEvent.mouseDown(row("Scratches"));
      tree.focus();
      expect(getContext().focusedDirectory).toBe("/scratches");
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => expect(rows()).toContain("note.txt"));
      fireEvent.mouseDown(row("note.txt"));
      expect(getContext().focusedDirectory).toBe("/scratches");
    } finally {
      act(() => remove());
    }
  });

  it("names the sources and compiled classes of libraries like classes", async () => {
    const jar = "/m2/lib.jar!";
    const labels = [
      [`${jar}/List.java`, "List"],
      [`${jar}/Lib.class`, "Lib"],
      [`${jar}/Other$Inner.class`, "Other$Inner"],
      [`${jar}/package-info.class`, "package-info.class"],
      [`${jar}/Util.kt`, "Util.kt"],
    ] as const;
    fs.nodes.set(jar, { kind: "dir" });
    for (const [path] of labels) fs.nodes.set(path, { kind: "file", size: 1 });
    const remove = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [{ label: "lib.jar", icon: "file-archive", path: jar }],
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("External Libraries"));
      fireEvent.mouseDown(row("External Libraries"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => expect(rows()).toContain("lib.jar"));
      fireEvent.mouseDown(row("lib.jar"));
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => {
        for (const [path, label] of labels)
          expect(tree.querySelector(`[data-project-path="${path}"]`)?.textContent).toBe(label);
      });
    } finally {
      act(() => remove());
    }
  });

  it("tells same-named library roots apart with their parent folder (#7444)", async () => {
    for (const d of ["/base/Lib", "/p/.venv/Lib", "/p/.venv/Lib/site-packages"]) fs.nodes.set(d, { kind: "dir" });
    const remove = registerProjectViewRoot({
      id: "externalLibraries",
      label: "External Libraries",
      icon: "library",
      readOnly: true,
      children: [
        {
          label: "< Python 3.12 >",
          icon: "file-python",
          children: [
            {
              label: "Lib",
              icon: "folder-library",
              path: "/base/Lib",
              detail: "library root",
              note: "base",
            },
            {
              label: "Lib",
              icon: "folder-library",
              path: "/p/.venv/Lib",
              detail: "library root",
              note: ".venv",
            },
            {
              label: "site-packages",
              icon: "folder-library",
              path: "/p/.venv/Lib/site-packages",
              detail: "library root",
            },
          ],
        },
      ],
    });
    try {
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("External Libraries"));
      fireEvent.mouseDown(row("External Libraries"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => expect(rows()).toContain("< Python 3.12 >"));
      fireEvent.mouseDown(row("< Python 3.12 >"));
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => expect(rows()).toContain("site-packageslibrary root"));
      const details = [...tree.querySelectorAll(`.${styles.detail}`)].map((d) => d.textContent);
      // The project root shows its path first.
      expect(details.slice(1)).toEqual(["library root · base", "library root · .venv", "library root"]);
      // The `.venv/Lib` listing holds `site-packages` too: every row keeps its own key.
      fireEvent.mouseDown(
        within(tree)
          .getAllByRole("treeitem")
          .filter((r) => r.textContent?.startsWith("Lib"))[1]!,
      );
      fireEvent.keyDown(tree, { key: "ArrowRight" });
      await waitFor(() => expect(tree.querySelectorAll("[data-project-key]").length).toBeGreaterThan(5));
      const keys = [...tree.querySelectorAll("[data-project-key]")].map((r) => r.getAttribute("data-project-key"));
      expect(new Set(keys).size).toBe(keys.length);
    } finally {
      act(() => remove());
    }
  });

  it("renames in IDEA's Rename dialog with Shift+F6, validating conflicts, and undoes with ⌘Z", async () => {
    dispatchViaKeymap();
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F6", code: "F6", shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Rename" });
    expect(dialog).toHaveTextContent("Rename file 'README.md' and its usages to:");
    expect(within(dialog).getByRole("checkbox", { name: "Search for references" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "Search in comments and strings" })).toBeInTheDocument();
    const input = within(dialog).getByRole("textbox", { name: "New name" });
    await waitFor(() => expect((input as HTMLInputElement).selectionEnd).toBe("README".length));
    fireEvent.change(input, { target: { value: "src" } });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("'src' already exists");
    expect(within(dialog).getByRole("button", { name: "Refactor" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "GUIDE.md" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refactor" }));
    await waitFor(() => expect(rows()).toContain("GUIDE.md"));
    expect(fs.nodes.has("/w/acme/GUIDE.md")).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull();

    // ⌘Z in the project view undoes the rename.
    tree.focus();
    fireEvent.keyDown(tree, { key: "z", code: "KeyZ", metaKey: true });
    await waitFor(() => expect(fs.nodes.has("/w/acme/README.md")).toBe(true));
    expect(fs.nodes.has("/w/acme/GUIDE.md")).toBe(false);
  });

  it("stops renaming with Shift+F6 once Rename File is unbound, following the keymap", async () => {
    dispatchViaKeymap();
    // Unbinding used to leave the component's hardcoded Shift+F6 in place (issue #2801).
    applyKeymapSettings("intellij-macos", { "project.rename": [] });
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F6", code: "F6", shiftKey: true });
    expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull();
  });

  it("renames with the shortcut the keymap rebinds Rename File to", async () => {
    dispatchViaKeymap();
    applyKeymapSettings("intellij-macos", { "project.rename": ["F2"] });
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F6", code: "F6", shiftKey: true });
    expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull();
    fireEvent.keyDown(tree, { key: "F2", code: "F2" });
    const dialog = await screen.findByRole("dialog", { name: "Rename" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  it.each([false, true])(
    "moves with F6 without opening or selecting the destination (expanded=%s)",
    async (expanded) => {
      dispatchViaKeymap();
      const { tree, row, rows } = setup();
      await waitFor(() => expect(rows()).toContain("README.md"));
      if (expanded) fireEvent.doubleClick(row("src"));
      expect(row("src")).toHaveAttribute("aria-expanded", String(expanded));
      fireEvent.mouseDown(row("README.md"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "F6", code: "F6" });
      const dialog = await screen.findByRole("dialog", { name: "Move" });
      expect(dialog).toHaveTextContent("Move file 'README.md'");
      expect(within(dialog).getByRole("checkbox", { name: "Open moved files in editor" })).toBeInTheDocument();
      const target = within(dialog).getByRole("textbox", { name: "Target directory" });
      expect(target).toHaveValue(ROOT);
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Already in this directory");
      fireEvent.change(target, { target: { value: "src" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "Refactor" }));
      await waitFor(() => expect(fs.nodes.has("/w/acme/src/README.md")).toBe(true));
      expect(fs.nodes.has("/w/acme/README.md")).toBe(false);
      await waitFor(() => {
        expect(row("src")).toHaveAttribute("aria-expanded", String(expanded));
        expect(tree.querySelector('[aria-selected="true"]')).toBeNull();
        expect(rows().includes("README.md")).toBe(expanded);
      });
    },
  );

  it("keeps an unrelated selection after dropping a file into a closed folder", async () => {
    const { row } = setup();
    await waitFor(() => expect(row("README.md")).toBeInTheDocument());
    fireEvent.mouseDown(row("build"));
    await act(() => dropPaths([ROOT + "/README.md"], ROOT + "/src", false));
    const dialog = await screen.findByRole("dialog", { name: "Move" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Refactor" })));
    await waitFor(() => {
      expect(
        useProjectTree
          .getState()
          .listings.get(ROOT + "/src")
          ?.map((entry) => entry.name),
      ).toContain("README.md");
      expect(row("src")).toHaveAttribute("aria-expanded", "false");
      expect(row("src")).toHaveAttribute("aria-selected", "false");
      expect(row("build")).toHaveAttribute("aria-selected", "true");
    });
  });

  it.each(["README.md", "src"])("focuses Cancel on macOS before deleting %s from the keyboard", async (name) => {
    dispatchViaKeymap();
    const { tree, row, rows } = setup();
    const user = userEvent.setup();
    const path = `${ROOT}/${name}`;
    await waitFor(() => expect(rows()).toContain(name));
    fireEvent.mouseDown(row(name));
    tree.focus();
    await user.keyboard("{Delete}");
    let dialog = await screen.findByRole("dialog", { name: "Delete" });
    expect(dialog).toHaveTextContent(name);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete" })).toBeNull());
    expect(fs.nodes.has(path)).toBe(true);

    tree.focus();
    await user.keyboard("{Delete}");
    dialog = await screen.findByRole("dialog", { name: "Delete" });
    await user.keyboard("{ArrowRight}");
    expect(within(dialog).getByRole("button", { name: "Delete" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{ArrowRight}{Enter}");
    await waitFor(() => expect(rows()).not.toContain(name));
    expect(fs.nodes.has(path)).toBe(false);
  });

  it("focuses Delete in the delete confirmation outside macOS", async () => {
    dispatchViaKeymap();
    usePlatform.setState({ os: "windows" });
    const { tree, row, rows } = setup();
    const user = userEvent.setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    tree.focus();
    await user.keyboard("{Delete}");
    const dialog = await screen.findByRole("dialog", { name: "Delete" });
    expect(within(dialog).getByRole("button", { name: "Delete" })).toHaveFocus();
    await user.keyboard("{Escape}");
  });

  it("refreshes from fsChanged events keeping expansion", async () => {
    const { rows } = setup();
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src"]) }));
    await waitFor(() => expect(rows()).toContain("App.kt"));
    await act(() => fs.createFile("/w/acme/src/New.kt"));
    await waitFor(() =>
      expect(rows()).toEqual(["acme/w/acme", "build", "src", "App.kt", "New.kt", "Util.kt", "README.md"]),
    );
  });

  it("renders large folders virtualized", async () => {
    for (let i = 0; i < 10_000; i++) fs.nodes.set(`/w/acme/big/f${i}.txt`, { kind: "file", size: 1 });
    fs.nodes.set("/w/acme/big", { kind: "dir" });
    const { tree } = setup();
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/big"]) }));
    await waitFor(() => expect(useProjectTree.getState().listings.get("/w/acme/big")?.length).toBe(10_000));
    const rendered = within(tree).getAllByRole("treeitem").length;
    expect(rendered).toBeLessThan(80);
  });

  describe("inline editor in a folder scrolled out of view", () => {
    // jsdom has no layout: keep the scroll offset the virtualizer writes and report it back.
    function scrollable(tree: HTMLElement) {
      let top = 0;
      Object.defineProperty(tree, "scrollTop", {
        configurable: true,
        get: () => top,
        set: (v: number) => void (top = v),
      });
      tree.scrollTo = ((opts: ScrollToOptions) => {
        top = opts.top ?? top;
        tree.dispatchEvent(new Event("scroll"));
      }) as Element["scrollTo"];
      return (to: number) => act(() => tree.scrollTo({ top: to }));
    }

    async function scrolledBigFolder() {
      for (let i = 0; i < 300; i++)
        fs.nodes.set(`/w/acme/big/f${String(i).padStart(3, "0")}.txt`, { kind: "file", size: 1 });
      fs.nodes.set("/w/acme/big", { kind: "dir" });
      const view = setup();
      const scroll = scrollable(view.tree);
      act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/big"]) }));
      await waitFor(() => expect(view.rows()).toContain("f000.txt"));
      scroll(250 * 22);
      await waitFor(() => expect(view.rows()).not.toContain("f000.txt"));
      return { ...view, scroll };
    }

    describe("sticky folders", () => {
      beforeEach(() => act(() => setTreeStickyScroll({ enabled: true, maxRows: 5 })));
      afterEach(() => act(() => setTreeStickyScroll({ enabled: false, maxRows: 5 })));

      it("keeps the rename editor out of sticky rows", async () => {
        const { tree, rows, scroll } = await scrolledBigFolder();
        scroll(0);
        await waitFor(() => expect(rows()).toContain("f000.txt"));
        act(() => beginRename(selectModel(useProjectTree.getState()).byKey.get("/w/acme/big")!));
        expect(await screen.findByRole("textbox", { name: "New name" })).toBeInTheDocument();
        scroll(10 * 22);
        await waitFor(() => expect(tree.querySelector("[data-sticky]")).not.toBeNull());
        expect(tree.querySelector("[data-sticky] input")).toBeNull();
        expect(within(tree).getAllByRole("textbox")).toHaveLength(1);
      });

      it("collapses a folder from its sticky chevron and scrolls it to its slot", async () => {
        const { tree, rows } = await scrolledBigFolder();
        const stickyBig = () =>
          [...tree.querySelectorAll<HTMLElement>("[data-sticky]")].find((row) => row.textContent?.startsWith("big"))!;
        await waitFor(() => expect(stickyBig()).toBeTruthy());
        const index = Number(stickyBig().dataset.row);
        const slot = [...tree.querySelectorAll("[data-sticky]")].indexOf(stickyBig());
        fireEvent.mouseDown(stickyBig().querySelector("[data-tree-toggle]")!, { button: 0, detail: 1 });
        await waitFor(() => expect(rows()).not.toContain("f240.txt"));
        const real = within(tree)
          .getAllByRole("treeitem")
          .find((row) => !row.hasAttribute("data-sticky") && row.textContent?.startsWith("big"))!;
        expect(real).toHaveAttribute("aria-expanded", "false");
        const padY = 4;
        await waitFor(() => expect(tree.scrollTop).toBe(padY + index * 22 - slot * 22));
      });

      it("starts the drag auto-scroll zone below the sticky folders", async () => {
        const { tree, row, rows } = await scrolledBigFolder();
        await waitFor(() => expect(tree.querySelector("[data-sticky]")).not.toBeNull());
        await waitFor(() => expect(rows()).toContain("f260.txt"));
        document.elementFromPoint = () => null;
        tree.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 100, width: 300, height: 400 });
        Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 400 * 22 });
        // jsdom has no layout: the host is zero-height like in a browser, the pinned stack 45px.
        const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!.get!;
        const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
          this: HTMLElement,
        ) {
          if (this.hasAttribute("data-tree-sticky-stack")) {
            return 45;
          }
          if (this.hasAttribute("data-tree-sticky")) {
            return 0;
          }
          return offsetHeight.call(this) as number;
        });
        const flushFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        const moveTo = (y: number) =>
          act(() => void window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 40, clientY: y })));
        try {
          const start = tree.scrollTop;
          fireEvent(
            row("f260.txt").querySelector("[data-project-path]")!,
            new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
          );
          // Over the sticky folders: a drop target, not the scroll zone.
          moveTo(100 + 10);
          await flushFrame();
          expect(tree.scrollTop).toBe(start);
          // Right below them: scrolls up.
          moveTo(100 + 45 + 10);
          await flushFrame();
          expect(tree.scrollTop).toBeLessThan(start);
        } finally {
          act(() => void window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true })));
          height.mockRestore();
        }
      });
    });

    it("brings a new file's name field into view", async () => {
      await scrolledBigFolder();
      await act(() => beginNew("file", "/w/acme/big"));
      expect(await screen.findByRole("textbox", { name: "New file name" })).toHaveFocus();
    });

    it("keeps the viewport when the edited row is already in view", async () => {
      const { tree, rows } = await scrolledBigFolder();
      expect(rows()).toContain("f240.txt");
      const top = tree.scrollTop;
      act(() => beginRename(selectModel(useProjectTree.getState()).byKey.get("/w/acme/big/f240.txt")!));
      expect(await screen.findByRole("textbox", { name: "New name" })).toHaveFocus();
      expect(tree.scrollTop).toBe(top);
    });

    it("brings a renamed file's name field into view", async () => {
      const { rows } = await scrolledBigFolder();
      expect(rows()).not.toContain("f001.txt");
      act(() => beginRename(selectModel(useProjectTree.getState()).byKey.get("/w/acme/big/f001.txt")!));
      expect(await screen.findByRole("textbox", { name: "New name" })).toHaveFocus();
    });
  });

  describe("Always Select Opened File reveals", () => {
    // jsdom has no layout: keep the scroll offset the virtualizer writes and report it back.
    function scrollable(tree: HTMLElement) {
      let top = 0;
      Object.defineProperty(tree, "scrollTop", {
        configurable: true,
        get: () => top,
        set: (v: number) => void (top = v),
      });
      Object.defineProperty(tree, "scrollHeight", { configurable: true, value: 100_000 });
      tree.scrollTo = ((opts: ScrollToOptions) => {
        top = opts.top ?? top;
        tree.dispatchEvent(new Event("scroll"));
      }) as Element["scrollTo"];
      return (to: number) => act(() => tree.scrollTo({ top: to }));
    }

    async function scrolledBigFolder() {
      for (let i = 0; i < 300; i++)
        fs.nodes.set(`/w/acme/big/f${String(i).padStart(3, "0")}.txt`, { kind: "file", size: 1 });
      fs.nodes.set("/w/acme/big", { kind: "dir" });
      const view = setup();
      const scroll = scrollable(view.tree);
      act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/big"]) }));
      await waitFor(() => expect(view.rows()).toContain("f000.txt"));
      scroll(250 * 22);
      await waitFor(() => expect(view.rows()).not.toContain("f000.txt"));
      return { ...view, scroll };
    }

    const focusEditor = (path: string) => act(() => useEditorRegistry.setState({ active: { ctx: { path } } } as never));

    it("centers an off-screen file opened in the editor", async () => {
      const { tree, rows, row } = await scrolledBigFolder();
      const target = "/w/acme/big/f280.txt";
      try {
        act(() => setViewOption("autoscrollFromSource", true));
        focusEditor(target);
        await waitFor(() => expect(useProjectTree.getState().lead).toBe(target));
        await waitFor(() => expect(rows()).toContain("f280.txt"));
        const middle = parseFloat(row("f280.txt").style.top) + 12 - tree.scrollTop;
        expect(Math.abs(middle - tree.clientHeight / 2)).toBeLessThanOrEqual(1);
        expect(tree).not.toHaveFocus();
      } finally {
        act(() => {
          setViewOption("autoscrollFromSource", false);
          useEditorRegistry.setState({ active: null });
        });
      }
    });

    it("does not scroll when the opened file is already visible", async () => {
      const { tree, rows } = await scrolledBigFolder();
      const target = "/w/acme/big/f249.txt";
      try {
        expect(rows()).toContain("f249.txt");
        act(() => setViewOption("autoscrollFromSource", true));
        const top = tree.scrollTop;
        focusEditor(target);
        await waitFor(() => expect(useProjectTree.getState().lead).toBe(target));
        expect(tree.scrollTop).toBe(top);
      } finally {
        act(() => {
          setViewOption("autoscrollFromSource", false);
          useEditorRegistry.setState({ active: null });
        });
      }
    });

    it("leaves the selection and viewport alone when the option is off", async () => {
      const { tree } = await scrolledBigFolder();
      const target = "/w/acme/big/f280.txt";
      try {
        const lead = useProjectTree.getState().lead;
        const top = tree.scrollTop;
        focusEditor(target);
        expect(useProjectTree.getState().lead).toBe(lead);
        expect(tree.scrollTop).toBe(top);
      } finally {
        act(() => useEditorRegistry.setState({ active: null }));
      }
    });

    it("expands hidden ancestors of the opened file", async () => {
      fs.nodes.set("/w/acme/deep", { kind: "dir" });
      fs.nodes.set("/w/acme/deep/nested", { kind: "dir" });
      fs.nodes.set("/w/acme/deep/nested/Target.kt", { kind: "file", size: 1 });
      const target = "/w/acme/deep/nested/Target.kt";
      const { rows, row } = setup();
      try {
        await waitFor(() => expect(rows()).toContain("README.md"));
        expect(rows()).not.toContain("Target.kt");
        act(() => setViewOption("autoscrollFromSource", true));
        focusEditor(target);
        await waitFor(() => expect(useProjectTree.getState().lead).toBe(target));
        expect(useProjectTree.getState().expanded.has("/w/acme/deep")).toBe(true);
        expect(useProjectTree.getState().expanded.has("/w/acme/deep/nested")).toBe(true);
        expect(row("Target.kt")).toHaveAttribute("aria-selected", "true");
      } finally {
        act(() => {
          setViewOption("autoscrollFromSource", false);
          useEditorRegistry.setState({ active: null });
        });
      }
    });
  });
});

describe("edgeScrollDelta", () => {
  const rect = { top: 100, bottom: 500 };

  it("starts the top zone below the sticky folders", () => {
    expect(edgeScrollDelta(110, rect, 0)).toBe(-8);
    expect(edgeScrollDelta(110, rect, 48)).toBe(0);
    expect(edgeScrollDelta(148, rect, 48)).toBe(-8);
    expect(edgeScrollDelta(171, rect, 48)).toBe(-8);
    expect(edgeScrollDelta(172, rect, 48)).toBe(0);
  });

  it("keeps the bottom zone", () => {
    expect(edgeScrollDelta(480, rect, 48)).toBe(8);
    expect(edgeScrollDelta(300, rect, 48)).toBe(0);
  });
});

describe("Show Members", () => {
  const APP = "/w/acme/src/App.kt";

  const expand = (tree: HTMLElement, label: string, row: (l: string) => HTMLElement) => {
    fireEvent.mouseDown(row(label));
    tree.focus();
    fireEvent.keyDown(tree, { key: "ArrowRight" });
  };

  it("shows a file's members and opens the symbol on double click", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(
      ok([item("App", "class", 0, [item("render", "method", 4)]), item("main", "function", 10)]),
    );
    const { tree, row, rows } = setup();
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src"]) }));
    await waitFor(() => expect(rows()).toContain("App.kt"));
    act(() => setViewOption("showMembers", true));
    expand(tree, "App.kt", row);
    await waitFor(() => expect(rows()).toContain("main"));
    expect(rows()).toEqual(expect.arrayContaining(["App.kt", "App", "main"]));

    // Nested members appear when the member row itself is expanded.
    const appMember = within(tree)
      .getAllByRole("treeitem")
      .find((r) => r.textContent === "App")!;
    fireEvent.mouseDown(appMember);
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    await waitFor(() => expect(rows()).toContain("render"));

    // Activating a member jumps to its declaration, not the file row.
    fireEvent.doubleClick(row("main"));
    const [path, opts] = openFile.mock.calls.at(-1)!;
    expect(path).toBe(APP);
    expect(opts).toMatchObject({ focus: true, selection: { line: 10, col: 0 } });
  });

  it("opens a file or a class with members on double click and Enter without expanding it", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(
      ok([item("App", "class", 3, [item("render", "method", 4)]), item("main", "function", 10)]),
    );
    const { tree, row, rows } = setup();
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src"]) }));
    await waitFor(() => expect(rows()).toContain("App.kt"));
    act(() => setViewOption("showMembers", true));
    fireEvent.doubleClick(row("App.kt"));
    await waitFor(() => expect(openFile.mock.calls.at(-1)).toEqual([APP, expect.objectContaining({ focus: true })]));
    expect(rows()).not.toContain("App");

    openFile.mockClear();
    fireEvent.mouseDown(row("App.kt"));
    fireEvent.keyDown(tree, { key: "Enter" });
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(APP, expect.objectContaining({ focus: true })));
    expect(rows()).not.toContain("App");

    expand(tree, "App.kt", row);
    await waitFor(() => expect(rows()).toContain("App"));
    const member = within(tree)
      .getAllByRole("treeitem")
      .find((r) => r.textContent === "App")!;
    fireEvent.doubleClick(member);
    await waitFor(() => expect(openFile.mock.calls.at(-1)![1]).toMatchObject({ selection: { line: 3 } }));
    expect(rows()).not.toContain("render");
  });

  it.each([true, false])(
    "loads restored expanded files when Show Members becomes enabled (initially %s)",
    async (enabled) => {
      ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
      ipc.docClose.mockResolvedValue(ok(null));
      ipc.docOutline.mockResolvedValue(ok([item("restored", "function", 3)]));
      localStorage.setItem(`openidea.projectTree.expanded:${ROOT}`, JSON.stringify([ROOT, "/w/acme/src", APP]));
      initProjectTree(ROOT, "acme");
      setViewOption("showMembers", enabled);
      ipc.docOutline.mockClear();
      const { rows, row, tree } = setup();
      await waitFor(() => expect(rows()).toContain("App.kt"));
      if (!enabled) {
        expect(rows()).not.toContain("Loading…");
        expect(row("App.kt")).not.toHaveAttribute("aria-expanded");
        expect(ipc.docOutline).not.toHaveBeenCalled();
        act(() => setViewOption("showMembers", true));
      }
      await waitFor(() => expect(rows()).toContain("restored"));
      expect(ipc.docOutline).toHaveBeenCalledTimes(1);
      fireEvent.mouseDown(row("restored"));
      tree.focus();
      fireEvent.keyDown(tree, { key: "Enter" });
      expect(openFile).toHaveBeenLastCalledWith(
        APP,
        expect.objectContaining({ focus: true, selection: expect.objectContaining({ line: 3 }) }),
      );
      act(() => setViewOption("showMembers", false));
      expect(rows()).not.toContain("restored");
      expect(rows()).not.toContain("Loading…");
      expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])("opens selected files on single click with preview tabs set to %s", async (preview) => {
    const { rows, row } = setup();
    setPreviewTabSetting(preview);
    act(() => {
      setViewOption("singleClickOpen", true);
    });
    await waitFor(() => expect(rows()).toContain("README.md"));
    fireEvent.mouseDown(row("README.md"));
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/README.md", { preview, focus: false, external: false }),
    );
  });

  it("honours member single-click options and double-click focus", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(ok([item("main", "function", 10)]));
    const { rows, row } = setup();
    act(() => {
      setViewOption("showMembers", true);
      setViewOption("singleClickOpen", false);
      useProject.setState({ settings: previewTabSettings(false) });
      useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src", APP]) });
    });
    await waitFor(() => expect(rows()).toContain("main"));
    const content = () => row("main").querySelector("[data-project-key]")!;
    fireEvent.click(content(), { detail: 1 });
    expect(openFile).not.toHaveBeenCalled();
    setPreviewTabSetting(true);
    fireEvent.click(content(), { detail: 1 });
    expect(openFile).toHaveBeenLastCalledWith(
      APP,
      expect.objectContaining({ preview: true, focus: false, selection: expect.objectContaining({ line: 10 }) }),
    );
    setPreviewTabSetting(false);
    act(() => setViewOption("singleClickOpen", true));
    fireEvent.click(content(), { detail: 1 });
    expect(openFile).toHaveBeenLastCalledWith(
      APP,
      expect.objectContaining({ preview: false, focus: false, selection: expect.objectContaining({ line: 10 }) }),
    );
    openFile.mockClear();
    fireEvent.click(content(), { detail: 1, metaKey: true });
    fireEvent.click(content(), { detail: 2 });
    expect(openFile).not.toHaveBeenCalled();
    fireEvent.doubleClick(content());
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenLastCalledWith(
      APP,
      expect.objectContaining({ focus: true, selection: expect.objectContaining({ line: 10 }) }),
    );
  });

  it("refreshes once per editor save and defers collapsed or disabled outlines", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(ok([item("main", "function", 0)]));
    const { rows } = setup();
    act(() => {
      setViewOption("showMembers", true);
      useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src", APP]) });
    });
    await waitFor(() => expect(rows()).toContain("main"));
    ipc.docOutline.mockClear();
    ipc.docOutline.mockResolvedValue(ok([item("saved", "function", 5)]));
    act(() => _emitEditorEvent({ type: "docSaved", doc: 7, path: APP }));
    await waitFor(() => expect(rows()).toContain("saved"));
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src"]) }));
    act(() => _emitEditorEvent({ type: "docSaved", doc: 7, path: APP }));
    expect(useProjectTree.getState().outlines.has(APP)).toBe(false);
    expect(ipc.docOutline).toHaveBeenCalledTimes(1);
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src", APP]) }));
    await waitFor(() => expect(rows()).toContain("saved"));
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    act(() => setViewOption("showMembers", false));
    act(() => _emitEditorEvent({ type: "docSaved", doc: 7, path: APP }));
    expect(useProjectTree.getState().outlines.has(APP)).toBe(false);
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("discards an outline invalidated during loading (old request fails: %s)", async (fail) => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    const old = deferred<ReturnType<typeof ok<OutlineItem[]>>>();
    const fresh = deferred<ReturnType<typeof ok<OutlineItem[]>>>();
    ipc.docOutline.mockClear();
    ipc.docOutline.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const { rows } = setup();
    act(() => {
      setViewOption("showMembers", true);
      useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src", APP]) });
    });
    await waitFor(() => expect(ipc.docOutline).toHaveBeenCalledTimes(1));
    act(() => _emitEditorEvent({ type: "docSaved", doc: 7, path: APP }));
    await waitFor(() => expect(ipc.docOutline).toHaveBeenCalledTimes(2));
    await act(async () => {
      if (fail) old.reject(new Error("stale failure"));
      else old.resolve(ok([item("stale", "function", 0)]));
    });
    expect(useProjectTree.getState().outlines.has(APP)).toBe(false);
    // Completing the obsolete request must not remove the new request's dedupe entry.
    let pending: Promise<void>;
    act(() => {
      pending = loadOutline(APP);
    });
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
    await act(async () => {
      fresh.resolve(ok([item("fresh", "function", 1)]));
      await pending;
    });
    await waitFor(() => expect(rows()).toContain("fresh"));
    expect(rows()).not.toContain("stale");
    expect(ipc.docOutline).toHaveBeenCalledTimes(2);
  });

  it("collapses a file whose members cannot be read", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockRejectedValue(new Error("unsupported"));
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    act(() => setViewOption("showMembers", true));
    const chevron = () => row("README.md").querySelector("[data-tree-toggle]")!;
    expect(chevron().hasChildNodes()).toBe(true);
    expand(tree, "README.md", row);
    await waitFor(() => expect(chevron().hasChildNodes()).toBe(false));
    expect(rows()).not.toContain("main");
  });

  it("refreshes members when the file changes on disk", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 7 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(ok([item("main", "function", 0)]));
    const { tree, row, rows } = setup();
    act(() => useProjectTree.setState({ expanded: new Set([ROOT, "/w/acme/src"]) }));
    await waitFor(() => expect(rows()).toContain("App.kt"));
    act(() => setViewOption("showMembers", true));
    expand(tree, "App.kt", row);
    await waitFor(() => expect(rows()).toContain("main"));

    ipc.docOutline.mockClear();
    ipc.docOutline.mockResolvedValue(ok([item("main", "function", 0), item("helper", "function", 5)]));
    // An unrelated change keeps the cached outline.
    await act(() => fs.createFile("/w/acme/src/New.kt"));
    expect(ipc.docOutline).not.toHaveBeenCalled();
    // Modifying the file itself drops the cache and refetches while expanded.
    await act(async () => void fs.onChange?.({ created: [], modified: [APP], removed: [] }));
    await waitFor(() => expect(rows()).toContain("helper"));
  });
});

it("sorts workspace member roots by the folder names shown in the tree", async () => {
  fs = new MemoryFs({
    "/a/service10/ten.txt": "",
    "/z/Service2/two.txt": "",
    "/m/alpha/first.txt": "",
    "/workspace/.openidea/workspace.json": "{}",
  });
  setProjectFsForTests(fs, "/workspace");
  initProjectTree("/workspace", "Workspace", ["/a/service10", "/z/Service2", "/m/alpha"]);
  const { rows } = setup();
  await waitFor(() =>
    expect(rows()).toEqual([
      "alpha/m/alpha",
      "first.txt",
      "Service2/z/Service2",
      "two.txt",
      "service10/a/service10",
      "ten.txt",
    ]),
  );
});

it("expands a .NET solution project node to show Dependencies and files (without bin/obj) and opens files from it", async () => {
  act(() => setViewOption("showMembers", false));
  fs = new MemoryFs(
    {
      "/w/acme/App.sln": "",
      "/w/acme/App/App.csproj": "<Project />",
      "/w/acme/App/Program.cs": "class Program {}",
      "/w/acme/App/Models/Order.cs": "class Order {}",
      "/w/acme/App/bin/Debug/App.dll": "",
      "/w/acme/App/obj/project.assets.json": "",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const disposeRoot = registerProjectViewRoot({
    id: "dotnetSolution:/w/acme/App.sln",
    label: "Solution 'App'",
    icon: "project-dotnet",
    menuPath: "/w/acme/App.sln",
    beforeProject: true,
    children: [
      {
        id: "dotnetProject:/w/acme/App/App.csproj",
        label: "App",
        icon: "project-dotnet",
        path: "/w/acme/App",
        menuPath: "/w/acme/App/App.csproj",
        excludeNames: ["bin", "obj"],
        children: [
          {
            id: "dependencies",
            label: "Dependencies",
            icon: "library",
            children: [
              {
                id: "packages",
                label: "Packages",
                icon: "package",
                children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
              },
            ],
          },
        ],
      },
    ],
  });
  try {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("Solution 'App'"));
    fireEvent.doubleClick(row("Solution 'App'"));
    await waitFor(() => expect(rows()).toContain("App"));
    // Clicking/double-clicking the project node expands it rather than opening App.csproj.
    fireEvent.doubleClick(row("App"));
    await waitFor(() => expect(rows()).toContain("Program.cs"));
    expect(openFile).not.toHaveBeenCalled();
    const visible = rows();
    const depsIdx = visible.indexOf("Dependencies");
    const modelsIdx = visible.indexOf("Models");
    const programIdx = visible.indexOf("Program.cs");
    expect(depsIdx).toBeGreaterThan(-1);
    expect(modelsIdx).toBeGreaterThan(depsIdx);
    expect(programIdx).toBeGreaterThan(modelsIdx);
    expect(visible).not.toContain("bin");
    expect(visible).not.toContain("obj");

    fireEvent.doubleClick(row("Program.cs"));
    expect(openFile).toHaveBeenCalledWith("/w/acme/App/Program.cs", expect.objectContaining({ focus: true }));
  } finally {
    disposeRoot();
  }
});

it("offers the Solution view, lists logical projects/references/packages and opens solution item files", async () => {
  act(() => setViewOption("showMembers", false));
  fs = new MemoryFs(
    {
      "/w/acme/App.sln": "",
      "/w/acme/README.md": "readme",
      "/w/acme/src/App/App.csproj": "<Project />",
      "/w/acme/src/App/Program.cs": "class Program {}",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const disposeRoot = registerProjectViewRoot({
    id: "dotnetSolution:/w/acme/App.sln",
    label: "Solution 'App'",
    icon: "project-dotnet",
    menuPath: "/w/acme/App.sln",
    view: "solution",
    generated: true,
    children: [
      {
        id: "dotnetProject:/w/acme/src/App/App.csproj",
        label: "App",
        icon: "project-dotnet",
        menuPath: "/w/acme/src/App/App.csproj",
        children: [
          {
            id: "dependencies",
            label: "Dependencies",
            icon: "library",
            children: [
              {
                id: "packages",
                label: "Packages",
                icon: "package",
                children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
              },
            ],
          },
        ],
      },
      { label: "README.md", icon: "file", path: "/w/acme/README.md", file: true },
    ],
  });
  try {
    const title = renderHook(useProjectTitleMenu);
    await waitFor(() => expect(title.result.current.items.some((i) => "id" in i && i.id === "solution")).toBe(true));
    expect(title.result.current.items.find((i) => "id" in i && i.id === "solution")).toMatchObject({
      label: "Solution",
      checked: false,
    });
    act(() => {
      const item = title.result.current.items.find((i) => "id" in i && i.id === "solution");
      if (item && "run" in item) item.run?.();
    });
    expect(title.result.current.label).toBe("Solution");

    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("Solution 'App'"));
    await waitFor(() => expect(rows()).toContain("App"));
    expect(rows()).not.toContain("Program.cs");
    fireEvent.doubleClick(row("App"));
    await waitFor(() => expect(rows()).toContain("Dependencies"));
    fireEvent.doubleClick(row("Dependencies"));
    await waitFor(() => expect(rows()).toContain("Packages"));
    fireEvent.doubleClick(row("Packages"));
    await waitFor(() => expect(rows()).toContain("Serilog4.0.0"));
    expect(rows()).not.toContain("Program.cs");
    fireEvent.doubleClick(row("README.md"));
    expect(openFile).toHaveBeenLastCalledWith("/w/acme/README.md", expect.objectContaining({ focus: true }));

    act(() => disposeRoot());
    await waitFor(() => expect(title.result.current.items.some((i) => "id" in i && i.id === "solution")).toBe(false));
  } finally {
    disposeRoot();
    act(() => setViewMode("project"));
  }
});

it("opens a .NET project's project file and its solution file with Jump to Source (F4) and the context menu", async () => {
  act(() => setViewOption("showMembers", false));
  fs = new MemoryFs(
    {
      "/w/acme/App.sln": "",
      "/w/acme/App/App.csproj": "<Project />",
      "/w/acme/App/Program.cs": "class Program {}",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const disposeRoot = registerProjectViewRoot({
    id: "dotnetSolution:/w/acme/App.sln",
    label: "Solution 'App'",
    icon: "project-dotnet",
    menuPath: "/w/acme/App.sln",
    beforeProject: true,
    children: [
      {
        id: "dotnetProject:/w/acme/App/App.csproj",
        label: "App",
        icon: "project-dotnet",
        path: "/w/acme/App",
        menuPath: "/w/acme/App/App.csproj",
        excludeNames: ["bin", "obj"],
      },
      { id: "reference", label: "Core", icon: "project-dotnet", leaf: true, target: "/w/acme/Core/Core.csproj" },
    ],
  });
  try {
    dispatchViaKeymap();
    const { tree, row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("Solution 'App'"));
    fireEvent.doubleClick(row("Solution 'App'"));
    await waitFor(() => expect(rows()).toContain("App"));

    // F4 on the project node opens its project file instead of opening module settings.
    fireEvent.mouseDown(row("App"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F4", code: "F4" });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/App/App.csproj", expect.objectContaining({ focus: true })),
    );
    // The context menu offers Jump to Source for the same project file.
    openFile.mockClear();
    fireEvent.contextMenu(row("App"));
    const projectJump = () => {
      const items = useContextMenuStore.getState().menu?.items ?? [];
      return items.find((i) => "label" in i && i.label === "Jump to Source");
    };
    await waitFor(() => expect(projectJump()).toBeTruthy());
    act(() => {
      const item = projectJump();
      if (item && "run" in item) item.run?.();
    });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/App/App.csproj", expect.objectContaining({ focus: true })),
    );
    act(() => hideContextMenu());

    // F4 and the context menu of the solution node open the .sln file.
    openFile.mockClear();
    fireEvent.mouseDown(row("Solution 'App'"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F4", code: "F4" });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/App.sln", expect.objectContaining({ focus: true })),
    );
    openFile.mockClear();
    fireEvent.contextMenu(row("Solution 'App'"));
    const solutionJump = () => {
      const items = useContextMenuStore.getState().menu?.items ?? [];
      return items.find((i) => "label" in i && i.label === "Jump to Source");
    };
    await waitFor(() => expect(solutionJump()).toBeTruthy());
    act(() => {
      const item = solutionJump();
      if (item && "run" in item) item.run?.();
    });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/App.sln", expect.objectContaining({ focus: true })),
    );

    // A project reference leaf opens the project file it stands for, not its tree key.
    openFile.mockClear();
    fireEvent.mouseDown(row("Core"));
    tree.focus();
    fireEvent.keyDown(tree, { key: "F4", code: "F4" });
    await waitFor(() =>
      expect(openFile).toHaveBeenLastCalledWith("/w/acme/Core/Core.csproj", expect.objectContaining({ focus: true })),
    );
  } finally {
    act(() => hideContextMenu());
    disposeRoot();
  }
});

it("reveals a .NET Dependencies leaf in ProjectView for a csharp: decompiled URI", async () => {
  fs = new MemoryFs(
    {
      "/w/acme/App.sln": "x",
      "/w/acme/App/App.csproj": "<Project />",
      "/w/acme/App/Program.cs": "class Program {}",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const disposeRoot = registerProjectViewRoot({
    id: "dotnetSolution:/w/acme/App.sln",
    label: "Solution 'App'",
    icon: "project-dotnet",
    menuPath: "/w/acme/App.sln",
    beforeProject: true,
    children: [
      {
        id: "dotnetProject:/w/acme/App/App.csproj",
        label: "App",
        icon: "project-dotnet",
        path: "/w/acme/App",
        menuPath: "/w/acme/App/App.csproj",
        excludeNames: ["bin", "obj"],
        children: [
          {
            id: "dependencies",
            label: "Dependencies",
            icon: "library",
            children: [
              {
                id: "packages",
                label: "Packages",
                icon: "package",
                children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
              },
            ],
          },
        ],
      },
    ],
  });
  try {
    const { rows } = setup();
    await waitFor(() => expect(rows()).toContain("Solution 'App'"));
    act(() => {
      expect(revealPath("csharp:/w/acme/App/App.csproj/decompiled/Serilog.Log.cs", true)).toBe(true);
    });
    await waitFor(() => {
      expect(useProjectTree.getState().revealRequest).toBeNull();
      const lead = useProjectTree.getState().lead;
      expect(lead).not.toBeNull();
      expect(selectModel(useProjectTree.getState()).byKey.get(lead!)?.label).toBe("Serilog");
    });
    expect(openFile).not.toHaveBeenCalled();
  } finally {
    disposeRoot();
  }
});

it("shows a group node's own menu items (a .NET project's Dependencies) and no menu for a group without them", async () => {
  fs = new MemoryFs({ "/w/acme/App/App.csproj": "<Project />" }, ROOT);
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const manage: MenuItem = { kind: "action", action: "dotnet.managePackages", arg: "/w/acme/App/App.csproj" };
  const disposeRoot = registerProjectViewRoot({
    id: "dotnetProject:/w/acme/App/App.csproj",
    label: "App",
    icon: "project-dotnet",
    path: "/w/acme/App",
    menuPath: "/w/acme/App/App.csproj",
    beforeProject: true,
    children: [
      {
        id: "dependencies",
        label: "Dependencies",
        icon: "library",
        menuItems: [manage],
        children: [
          {
            id: "packages",
            label: "Packages",
            icon: "package",
            children: [{ label: "Serilog", detail: "4.0.0", icon: "package", leaf: true }],
          },
        ],
      },
    ],
  });
  try {
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("App"));
    fireEvent.doubleClick(row("App"));
    await waitFor(() => expect(rows()).toContain("Dependencies"));
    fireEvent.contextMenu(row("Dependencies"));
    expect(useContextMenuStore.getState().menu?.items).toEqual([manage]);
    act(() => hideContextMenu());

    fireEvent.doubleClick(row("Dependencies"));
    await waitFor(() => expect(rows()).toContain("Packages"));
    fireEvent.contextMenu(row("Packages"));
    expect(useContextMenuStore.getState().menu).toBeNull();
  } finally {
    act(() => hideContextMenu());
    disposeRoot();
  }
});

it("hides the path beside workspace roots when Show Root Paths is off, keeping it on hover", async () => {
  fs = new MemoryFs({
    "/a/service/one.txt": "",
    "/b/web/two.txt": "",
    "/workspace/.openidea/workspace.json": "{}",
  });
  setProjectFsForTests(fs, "/workspace");
  initProjectTree("/workspace", "Workspace", ["/a/service", "/b/web"]);
  const { rows } = setup();
  await waitFor(() => expect(rows()).toContain("service/a/service"));

  act(() => setViewOption("showRootPaths", false));
  await waitFor(() => expect(rows()).toEqual(["service", "one.txt", "web", "two.txt"]));
  const root = document.querySelector('[data-project-path="/a/service"]');
  expect(root?.getAttribute("title")).toBe("/a/service");
  act(() => setViewOption("showRootPaths", true));
});

describe("File Details", () => {
  const modifiedAt = new Date(2026, 10, 28, 12).getTime();
  const modified = "28.11.2026 12:00";

  beforeEach(() => {
    useProject.setState({
      settings: {
        general: {
          dateFormat: { overrideSystem: true, pattern: "dd.MM.yyyy", use24Hour: true, pretty: false },
        },
      },
    });
  });

  it("formats concise sizes and the configured modification date", () => {
    expect(formatFileDetails(null)).toBeNull();
    expect(formatFileDetails({ size: 0, mtimeMs: modifiedAt })).toBe(`${modified}, 0 B`);
    expect(formatFileDetails({ size: 1023, mtimeMs: modifiedAt })).toBe(`${modified}, 1023 B`);
    expect(formatFileDetails({ size: 1024, mtimeMs: modifiedAt })).toBe(`${modified}, 1 KB`);
    expect(formatFileDetails({ size: 1536, mtimeMs: modifiedAt })).toBe(`${modified}, 1.5 KB`);
    expect(formatFileDetails({ size: 1_048_575, mtimeMs: modifiedAt })).toBe(`${modified}, 1 MB`);
  });

  it.each([null, 0])("shows only the size when mtimeMs is %s", (mtimeMs) => {
    expect(formatFileDetails({ size: 512, mtimeMs })).toBe("512 B");
  });

  it("shows a loading row while the first flattened package is read slowly", async () => {
    const java = `${ROOT}/lib/src/main/java`;
    await fs.createFile(`${java}/com/acme/App.java`);
    useProject.setState({ project: { root: ROOT, name: "acme" } as ProjectInfo });
    useProjectRoots.setState({
      root: ROOT,
      detected: [{ path: "lib/src/main/java", kind: "source", detectedFrom: "lib/pom.xml" }],
      attached: [],
    });
    const readDir = fs.readDir.bind(fs);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === `${java}/com`) await held;
      return readDir(path);
    });
    setViewOption("compact", true);
    setViewOption("flattenPackages", true);
    try {
      const { rows } = setup();
      await act(() => loadDir(ROOT, true));
      act(() => setExpanded(new Set([ROOT, `${ROOT}/lib`, `${ROOT}/lib/src`, `${ROOT}/lib/src/main`, java])));
      const loading = () => screen.queryByText("Loading…");
      await waitFor(() => expect(loading()).toBeTruthy());
      await act(async () => release());
      await waitFor(() => expect(rows()).toContain("com.acme"));
      expect(loading()).toBeNull();
    } finally {
      setViewOption("flattenPackages", false);
      useProject.setState({ project: null });
      useProjectRoots.setState({ root: null, detected: [], attached: [] });
    }
  });

  it("toggles File Details from Appearance and persists the option", () => {
    const { result } = renderHook(() => useProjectHeaderMenu());
    type Item = Extract<MenuItem, { id?: string }>;
    const toggle = () =>
      ((result.current.find((item) => "label" in item && item.label === "Appearance") as Item).submenu as Item[]).find(
        (item) => item.id === "showFileDetails",
      )!;
    expect(toggle()).toMatchObject({ label: "File Details", checked: false });

    act(() => toggle().run!());
    expect(toggle().checked).toBe(true);
    expect(JSON.parse(localStorage.getItem("openidea.projectTree.options")!)).toMatchObject({ showFileDetails: true });
    const action = getAction("project.option.showFileDetails")!;
    expect(action.toggled!()).toBe(true);

    act(() => void executeAction(action.id));
    expect(toggle().checked).toBe(false);
    expect(JSON.parse(localStorage.getItem("openidea.projectTree.options")!)).toMatchObject({ showFileDetails: false });
  });

  it("renders metadata on file rows only without changing root paths", async () => {
    const readDir = fs.readDir.bind(fs);
    vi.spyOn(fs, "readDir").mockImplementation(async (path) =>
      (await readDir(path)).map((entry) => ({
        ...entry,
        size: entry.kind === "file" ? 1536 : 2048,
        mtimeMs: modifiedAt,
      })),
    );
    const { row, rows } = setup();
    await waitFor(() => expect(rows()).toContain("README.md"));
    expect(row("acme").textContent).toBe("acme/w/acme");
    expect(row("src").textContent).toBe("src");
    expect(row("build").textContent).toBe("build");

    act(() => setViewOption("showFileDetails", true));
    const detail = `${modified}, 1.5 KB`;
    expect(row("README.md").textContent).toBe(`README.md${detail}`);
    expect(within(row("README.md")).getByTitle(detail)).toBeInTheDocument();
    expect(row("acme").textContent).toBe("acme/w/acme");
    expect(row("src").textContent).toBe("src");
    expect(row("build").textContent).toBe("build");

    act(() => setViewOption("showFileDetails", false));
    expect(row("README.md").textContent).toBe("README.md");
    expect(row("acme").textContent).toBe("acme/w/acme");
  });
});

it("shows a decoration's suffix after the root name, with icons and struck-out segments", async () => {
  const { row } = setup();
  await waitFor(() => expect(row("acme")).toBeTruthy());
  act(() =>
    setFileDecorations(
      "test-suffix",
      new Map([
        [
          ROOT,
          {
            suffixColor: "var(--accent)",
            suffix: [
              { text: "main" },
              { text: "/" },
              { text: "0", strike: true, label: "Up to date with origin/main" },
              { text: "2", icon: "vcs-outgoing", label: "2 outgoing commits" },
            ],
          },
        ],
      ]),
    ),
  );
  await waitFor(() => expect(row("acme").textContent).toContain("main/02"));
  const root = row("acme");
  expect(root.querySelector("s")?.textContent).toBe("0");
  expect(root.querySelector("s")?.closest("[style]")?.getAttribute("style")).toContain("var(--accent)");
  expect(within(root).getByLabelText("2 outgoing commits").querySelector("svg")).not.toBeNull();
  expect(within(root).getByLabelText("Up to date with origin/main").textContent).toBe("0");
  act(() => setFileDecorations("test-suffix", new Map()));
  await waitFor(() => expect(row("acme").textContent).not.toContain("main/"));
});

it("draws a suffix segment's effect through the prefixed property too, which WebKit needs for a style or colour", async () => {
  const { row } = setup();
  await waitFor(() => expect(row("acme")).toBeTruthy());
  const effect = "var(--git-local-branch-effect, none)";
  act(() =>
    setFileDecorations("test-effect", new Map([[ROOT, { suffix: [{ text: "main", textDecoration: effect }] }]])),
  );
  await waitFor(() => expect(row("acme").textContent).toContain("main"));
  const segment = within(row("acme")).getByText("main");
  expect(segment.style.textDecoration).toBe(effect);
  // The test DOM keeps a property it does not know as a plain field; WebKit applies it as `-webkit-text-decoration`.
  expect(Reflect.get(segment.style, "WebkitTextDecoration")).toBe(effect);
  act(() => setFileDecorations("test-effect", new Map()));
});

it("shows a decoration's display label and icon in place of the physical name", async () => {
  const { row } = setup();
  await waitFor(() => expect(row("src")).toBeTruthy());
  act(() => setFileDecorations("test-label", new Map([[`${ROOT}/src`, { label: "Orders", icon: "db-postgres" }]])));
  await waitFor(() => expect(row("Orders")).toBeTruthy());
  const content = row("Orders").querySelector("[data-project-path]");
  expect(content).toHaveAttribute("data-project-path", `${ROOT}/src`);
  expect(content).toHaveAttribute("data-project-icon", "db-postgres");
  expect(screen.queryByText("src")).not.toBeInTheDocument();
  act(() => setFileDecorations("test-label", new Map()));
  await waitFor(() => expect(row("src")).toBeTruthy());
});

it("re-sorts siblings when a label decoration is added, changed or removed", async () => {
  fs = new MemoryFs(
    {
      "/w/acme/b.txt": "x",
      "/w/acme/c.txt": "x",
      "/w/acme/d.txt": "x",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const { rows } = setup();
  await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "b.txt", "c.txt", "d.txt"]));

  // A label without `propagate` (like a database console) replaces the name and decides the order.
  act(() => setFileDecorations("test-label", new Map([[`${ROOT}/d.txt`, { label: "Alpha" }]])));
  await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "Alpha", "b.txt", "c.txt"]));

  // Changing the label re-sorts again.
  act(() => setFileDecorations("test-label", new Map([[`${ROOT}/d.txt`, { label: "Zulu" }]])));
  await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "b.txt", "c.txt", "Zulu"]));

  // Removing the label restores the physical order.
  act(() => setFileDecorations("test-label", new Map()));
  await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "b.txt", "c.txt", "d.txt"]));

  // A suffix/error update that carries no label keeps the order.
  act(() =>
    setFileDecorations(
      "test-suffix",
      new Map([[`${ROOT}/b.txt`, { suffix: [{ text: "main" }], error: true, propagate: true }]]),
    ),
  );
  await waitFor(() => expect(rows()).toEqual(["acme/w/acme", "b.txtmain", "c.txt", "d.txt"]));
  act(() => setFileDecorations("test-suffix", new Map()));
});

it("renders for label decorations but not for problems-only updates", async () => {
  let commits = 0;
  render(
    <>
      <Profiler id="project" onRender={() => commits++}>
        <ProjectView />
      </Profiler>
      <MessagesHost />
      <FileRefactorDialogHost />
      <LspPopups />
    </>,
  );
  const tree = screen.getByRole("tree", { name: "Project" });
  const rows = () =>
    within(tree)
      .queryAllByRole("treeitem")
      .map((r) => r.textContent);
  await waitFor(() => expect(rows()).toContain("README.md"));
  await act(async () => {});
  commits = 0;

  // The path is outside the tree so no row subscribes to it: only the view itself could render.
  act(() =>
    setFileDecorations(
      "problems",
      new Map([["/elsewhere/Other.kt", { error: true, propagate: true, tooltip: "1 error" }]]),
    ),
  );
  expect(commits).toBe(0);

  act(() => setFileDecorations("test-label", new Map([[`${ROOT}/src`, { label: "Orders" }]])));
  expect(commits).toBeGreaterThan(0);
  await waitFor(() => expect(rows()).toContain("Orders"));

  commits = 0;
  act(() => setFileDecorations("test-label", new Map([[`${ROOT}/src`, { label: "Customers" }]])));
  expect(commits).toBeGreaterThan(0);
  await waitFor(() => expect(rows()).toContain("Customers"));

  commits = 0;
  act(() => setFileDecorations("test-label", new Map()));
  expect(commits).toBeGreaterThan(0);
  await waitFor(() => expect(rows()).toContain("src"));

  act(() => setFileDecorations("problems", new Map()));
});

it("marks file and folder symlinks with the link arrow, leaving real folders and files alone", async () => {
  fs = new MemoryFs(
    {
      "/w/acme/dir1/keep.txt": "x",
      "/w/acme/dir2/keep.txt": "x",
      "/w/acme/note.txt": "x",
    },
    ROOT,
    // `ln -s dir1 link1` on macOS/Linux; the backend reports kind "symlink", size 0.
    { "/w/acme/link1": "/w/acme/dir1", "/w/acme/note-link.txt": "/w/acme/note.txt" },
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "acme");
  const { row } = setup();
  const iconAt = (label: string) => row(label).querySelector("[data-project-path]")?.getAttribute("data-project-icon");
  await waitFor(() => expect(row("link1")).toBeTruthy());
  // The link to a folder carries the arrow (IDEA's symlink badge)…
  expect(within(row("link1")).getByLabelText("Symbolic link").tagName).toBe("svg");
  expect(iconAt("link1")).toBe("folder");
  expect(iconAt("dir1")).toBe("folder");
  // …so does a link to a file, as in IDEA; real folders and files do not.
  expect(within(row("note-link.txt")).getByLabelText("Symbolic link").tagName).toBe("svg");
  expect(iconAt("note-link.txt")).toBe("file-text");
  expect(within(row("dir1")).queryByLabelText("Symbolic link")).toBeNull();
  expect(within(row("dir2")).queryByLabelText("Symbolic link")).toBeNull();
  expect(within(row("note.txt")).queryByLabelText("Symbolic link")).toBeNull();
});

describe("icon theme names for folders with a role", () => {
  const source = `${ROOT}/src/main/java`;
  const themed = (icon: string) => `ext:t/${icon}`;
  const useTheme = (roleFolderNames?: string[], overrides: Record<string, string> = {}) =>
    setFileIconTheme(
      iconResolver(
        {
          file: "file",
          folder: "folder",
          fileExtensions: {},
          fileNames: {},
          folderNames: { java: "folder-java", example: "folder-example", build: "folder-build", app: "folder-app" },
          roleFolderNames,
          overrides,
        },
        themed,
        () => true,
      ),
    );
  const iconAt = (path: string) =>
    document.querySelector(`[data-project-path="${path}"]`)?.getAttribute("data-project-icon");

  beforeEach(() => {
    fs = new MemoryFs(
      {
        [`${source}/com/example/A.java`]: "x",
        [`${ROOT}/app/notes.txt`]: "x",
        [`${ROOT}/build/out.class`]: "x",
        [`${ROOT}/docs/index.md`]: "x",
      },
      ROOT,
    );
    fs.ignored.add(`${ROOT}/build`);
    setProjectFsForTests(fs, ROOT);
    useProject.setState({ settings: { projectStructure: { sourceRoots: ["src/main/java"] } } });
    initProjectTree(ROOT, "acme");
  });

  afterEach(() => {
    setFileIconTheme(null);
    useBuildPresentation.setState({ modules: new Map(), spring: false });
  });

  const rows = async (compact: boolean) => {
    setViewOption("compact", compact);
    const view = setup();
    const expanded = [ROOT, `${ROOT}/src`, `${ROOT}/src/main`, source, `${source}/com`, `${source}/com/example`];
    act(() => useProjectTree.setState({ expanded: new Set(expanded) }));
    // The mounted tree resets the build presentation, so the Gradle module is set after rendering.
    act(() => useBuildPresentation.setState({ modules: new Map([["app", "gradle"]]), spring: false }));
    await waitFor(() => expect(iconAt(`${ROOT}/docs`)).toBeTruthy());
    return view;
  };

  it("shows the themed name for every listed role and the role icon for unlisted roles", async () => {
    useTheme(["package", "folder-source", "folder-excluded"]);
    await rows(false);
    // The Gradle module is a role folder: it shows its role icon until the theme lists `gradle-module`.
    await waitFor(() => expect(iconAt(`${ROOT}/app`)).toBe("gradle-module"));
    useTheme(["package", "folder-source", "folder-excluded", "gradle-module"]);
    await waitFor(() => expect(iconAt(`${source}/com/example`)).toBe(themed("folder-example")));
    expect(iconAt(source)).toBe(themed("folder-java"));
    expect(iconAt(`${ROOT}/build`)).toBe(themed("folder-build"));
    expect(iconAt(`${ROOT}/app`)).toBe(themed("folder-app"));
    // A listed role whose folder name the theme does not know shows the theme's folder, like a plain one.
    expect(iconAt(`${source}/com`)).toBe(themed("folder"));
    expect(iconAt(`${ROOT}/docs`)).toBe(themed("folder"));
  });

  it("keeps the role icon of an unnamed folder when the theme overrides that role", async () => {
    useTheme(["package", "folder-source"], { package: "custom-package" });
    await rows(false);
    await waitFor(() => expect(iconAt(`${source}/com/example`)).toBe(themed("folder-example")));
    // `com` is unnamed: `package` is overridden by the theme, `folder-source` is not.
    expect(iconAt(`${source}/com`)).toBe("package");
    expect(iconAt(`${ROOT}/docs`)).toBe(themed("folder"));
    useTheme(["package", "folder-source"], { "folder-source": "custom-source" });
    await waitFor(() => expect(iconAt(`${source}/com`)).toBe(themed("folder")));
  });

  it.each([
    ["roles the theme does not list", ["folder-library"]],
    ["an empty roleFolderNames", []],
    ["no roleFolderNames", undefined],
  ])("keeps the role icons for %s", async (_label, roles) => {
    useTheme(roles);
    await rows(false);
    await waitFor(() => expect(iconAt(`${ROOT}/app`)).toBe("gradle-module"));
    expect(iconAt(`${source}/com/example`)).toBe("package");
    expect(iconAt(source)).toBe("folder-source");
    expect(iconAt(`${ROOT}/build`)).toBe("folder-excluded");
    expect(iconAt(`${ROOT}/docs`)).toBe(themed("folder"));
  });

  it("matches a compacted row by its last folder name", async () => {
    useTheme(["package"]);
    const { row } = await rows(true);
    await waitFor(() => expect(row("com.example")).toBeTruthy());
    await waitFor(() => expect(iconAt(`${source}/com/example`)).toBe(themed("folder-example")));
    expect(iconAt(source)).toBe("folder-source");
  });
});
