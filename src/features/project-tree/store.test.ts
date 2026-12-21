import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { visibleInfo } from "./model";
import {
  applyFsChange,
  reloadArchiveDirs,
  reloadLoadedDirs,
  currentModel,
  collapseAll,
  expandAll,
  expandSelected,
  expandedFolderPaths,
  explainHiddenPath,
  hidingOption,
  initProjectTree,
  loadDir,
  loadVisibleDirs,
  revealPath,
  setExpanded,
  setSelection,
  setViewMode,
  setViewOption,
  toggleExpanded,
  useProjectTree,
} from "./store";
import { beginNew, commitEditing, copySelection, paste, transfer } from "./operations";
import { closeFileRefactorDialog, pendingFileRefactorDialog } from "./FileRefactorDialogs";
import { provideNotificationService } from "@/workbench/contributions";

const ROOT = "/p";
let fs: MemoryFs;

beforeEach(() => {
  localStorage.clear();
  fs = new MemoryFs(
    {
      "/p/src/main/kotlin/com/acme/App.kt": "x",
      "/p/src/main/kotlin/com/acme/Util.kt": "x",
      "/p/docs/guide.md": "x",
      "/p/README.md": "x",
    },
    ROOT,
  );
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "proj");
});

afterEach(() => {
  setProjectFsForTests(null);
  initProjectTree(null);
});

const childLabels = (key: string) => (currentModel().children.get(key) ?? []).map((n) => n.label);

it("labels a renamed workspace member with its name, the others with their folder", () => {
  initProjectTree("/workspace", "Workspace", ["/go", "/web"]);
  const labels = () => currentModel().roots.map((r) => r.label);
  expect(labels()).toEqual(["go", "web"]);
  useProjectTree.setState({ memberNames: { "/web": "Storefront" } });
  expect(labels()).toEqual(["go", "Storefront"]);
});

it("retains cached types only for members that remain in the same workspace", () => {
  initProjectTree("/workspace", "Workspace", ["/go", "/web"]);
  useProjectTree.setState({
    projectTypes: new Map([
      ["/go", "go"],
      ["/web", "node"],
    ]),
  });

  initProjectTree("/workspace", "Workspace", ["/go", "/new"]);
  expect([...useProjectTree.getState().projectTypes]).toEqual([["/go", "go"]]);

  initProjectTree("/other-workspace", "Other workspace", ["/go"]);
  expect(useProjectTree.getState().projectTypes.size).toBe(0);
});

describe("expanded folders for plugins", () => {
  it("lists the folders expanded since an earlier state, with the expanded ones they show again", async () => {
    await loadDir(ROOT);
    await loadDir("/p/docs");
    setExpanded(new Set([ROOT]));
    const before = useProjectTree.getState().expanded;
    setExpanded(new Set([ROOT, "/p/docs"]));
    expect(expandedFolderPaths(useProjectTree.getState(), before)).toEqual(["/p/docs"]);
    expect(expandedFolderPaths(useProjectTree.getState()).sort()).toEqual([ROOT, "/p/docs"]);

    const open = useProjectTree.getState().expanded;
    setExpanded(new Set(["/p/docs"]));
    const collapsed = useProjectTree.getState().expanded;
    setExpanded(open);
    expect(expandedFolderPaths(useProjectTree.getState(), collapsed).sort()).toEqual([ROOT, "/p/docs"]);
    expect(expandedFolderPaths(useProjectTree.getState(), open)).toEqual([]);
  });
});

describe("lazy loading", () => {
  it("loads folders on demand and shares concurrent requests", async () => {
    const spy = vi.spyOn(fs, "readDir");
    await Promise.all([loadDir(ROOT), loadDir(ROOT)]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(childLabels(ROOT)).toEqual(["docs", "src", "README.md"]);
    expect(currentModel().children.has("/p/docs")).toBe(false);
  });

  it("prefetches single-folder chains for compact middle packages", async () => {
    await loadDir(ROOT);
    await loadDir("/p/src");
    await vi.waitFor(() => expect(childLabels(ROOT)).toContain("src/main/kotlin"));
    const node = currentModel().byKey.get("/p/src")!;
    expect(node.path).toBe("/p/src/main/kotlin");
  });

  it("restores the persisted expansion state per project", async () => {
    setExpanded(new Set([ROOT, "/p/docs"]));
    await new Promise((r) => setTimeout(r, 350));
    initProjectTree(null);
    initProjectTree(ROOT, "proj");
    expect([...useProjectTree.getState().expanded].sort()).toEqual(["/p", "/p/docs"]);
  });

  it("keeps a collapsed project root collapsed and an expanded node outside it open", async () => {
    setExpanded(new Set(["/other/lib"]));
    await new Promise((r) => setTimeout(r, 350));
    initProjectTree(null);
    initProjectTree(ROOT, "proj");
    expect([...useProjectTree.getState().expanded]).toEqual(["/other/lib"]);
  });

  it("drops a folder that vanished and collapses it", async () => {
    await loadDir(ROOT);
    setExpanded(new Set([ROOT, "/p/gone"]));
    await loadDir("/p/gone");
    expect(useProjectTree.getState().expanded.has("/p/gone")).toBe(false);
  });
});

describe("visible folder batches", () => {
  const folders = ["/p/docs", "/p/src/main/kotlin/com/acme"];

  it("publishes multiple listings in one frame", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    try {
      loadVisibleDirs(folders);
      await vi.waitFor(() => expect(frame).toHaveBeenCalledTimes(1));
      expect([...useProjectTree.getState().listings]).toEqual([]);

      frame.mock.calls[0]![0](0);

      expect([...useProjectTree.getState().listings.keys()]).toEqual(folders);
    } finally {
      frame.mockRestore();
    }
  });

  it("publishes a shared visible read before a direct load resolves", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const read = vi.spyOn(fs, "readDir");
    try {
      loadVisibleDirs(folders);
      await loadDir("/p/docs");

      expect(read.mock.calls).toEqual(folders.map((path) => [path]));
      expect(
        useProjectTree
          .getState()
          .listings.get("/p/docs")
          ?.map((entry) => entry.name),
      ).toEqual(["guide.md"]);
    } finally {
      frame.mockRestore();
    }
  });

  it("includes a completed visible read when planning a watcher refresh", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    try {
      loadVisibleDirs(folders);
      await vi.waitFor(() => expect(frame).toHaveBeenCalledTimes(1));
      await fs.createFile("/p/docs/new.md");
      await applyFsChange({ created: ["/p/docs/new.md"], modified: [], removed: [] });

      expect(
        useProjectTree
          .getState()
          .listings.get("/p/docs")
          ?.map((entry) => entry.name),
      ).toEqual(["guide.md", "new.md"]);
    } finally {
      frame.mockRestore();
    }
  });

  it("flushes only fresh reads after reopening a project", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const read = vi.spyOn(fs, "readDir");
    try {
      loadVisibleDirs(folders);
      await vi.waitFor(() => expect(frame).toHaveBeenCalledTimes(1));
      initProjectTree(null);
      await fs.createFile("/p/docs/new.md");

      initProjectTree(ROOT, "proj");
      loadVisibleDirs(folders);
      await loadDir("/p/docs");

      expect(read.mock.calls).toEqual([...folders, ...folders].map((path) => [path]));
      expect(
        useProjectTree
          .getState()
          .listings.get("/p/docs")
          ?.map((entry) => entry.name),
      ).toEqual(["guide.md", "new.md"]);
    } finally {
      frame.mockRestore();
    }
  });
});

describe("refresh of excluded folders", () => {
  it("reloads only the folders the tree has loaded", async () => {
    await loadDir(ROOT);
    await loadDir("/p/docs");
    const spy = vi.spyOn(fs, "readDir");

    await reloadLoadedDirs(["/p/docs", "/p/target/never-opened"]);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("/p/docs");
    spy.mockRestore();
  });
});

describe("refresh of library archives", () => {
  it("re-reads the loaded folders inside archives only", async () => {
    await fs.createFile("/m2/lib.jar!/p/A.class");
    await loadDir(ROOT);
    await loadDir("/m2/lib.jar!");
    await loadDir("/m2/lib.jar!/p");
    await fs.createFile("/m2/lib.jar!/p/B.class");
    const spy = vi.spyOn(fs, "readDir");

    await reloadArchiveDirs();

    expect(spy.mock.calls.map(([p]) => p).sort()).toEqual(["/m2/lib.jar!", "/m2/lib.jar!/p"]);
    expect(
      useProjectTree
        .getState()
        .listings.get("/m2/lib.jar!/p")
        ?.map((e) => e.name),
    ).toEqual(["A.class", "B.class"]);
    spy.mockRestore();
  });
});

describe("refresh on ignore-rule changes", () => {
  it("refreshes loaded descendants once, preserving selection and unrelated folders", async () => {
    await fs.createFile("/p/docs/sub/note.md");
    await expandAll();
    setSelection(new Set(["/p/docs/guide.md"]), "/p/docs/guide.md");
    const spy = vi.spyOn(fs, "readDir");
    fs.ignored.add("/p/docs/sub");
    const event = {
      created: [],
      modified: ["/p/docs/.gitignore"],
      removed: [],
      ignoreRules: ["/p/docs", "/p/docs/nested"],
    };

    await applyFsChange(event);

    expect(spy.mock.calls.map(([dir]) => dir).sort()).toEqual(["/p/docs", "/p/docs/sub"]);
    expect(
      useProjectTree
        .getState()
        .listings.get("/p/docs")
        ?.find((e) => e.name === "sub")?.ignored,
    ).toBe(true);
    expect(useProjectTree.getState().listings.get("/p/docs/sub")?.[0]?.ignored).toBe(true);
    expect([...useProjectTree.getState().selected]).toEqual(["/p/docs/guide.md"]);
    spy.mockClear();
    fs.ignored.clear();
    await applyFsChange({ ...event, modified: [], ignoreRules: [ROOT, "/p/docs"] });
    expect(spy.mock.calls.map(([dir]) => dir).sort()).toEqual([...useProjectTree.getState().listings.keys()].sort());
    expect(
      useProjectTree
        .getState()
        .listings.get("/p/docs")
        ?.find((e) => e.name === "sub")?.ignored,
    ).toBe(false);
    expect(useProjectTree.getState().listings.get("/p/docs/sub")?.[0]?.ignored).toBe(false);
    spy.mockRestore();
  });
});

describe("refresh on fsChanged", () => {
  it("reloads affected loaded folders and keeps expansion and selection", async () => {
    await loadDir(ROOT);
    await loadDir("/p/docs");
    setExpanded(new Set([ROOT, "/p/docs"]));
    setSelection(new Set(["/p/docs/guide.md"]), "/p/docs/guide.md");
    const spy = vi.spyOn(fs, "readDir");

    await fs.createFile("/p/docs/api.md");
    await applyFsChange({ created: ["/p/docs/api.md"], modified: [], removed: [] });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("/p/docs");
    expect(childLabels("/p/docs")).toEqual(["api.md", "guide.md"]);
    const s = useProjectTree.getState();
    expect(s.expanded.has("/p/docs")).toBe(true);
    expect([...s.selected]).toEqual(["/p/docs/guide.md"]);
  });

  it("ignores changes in folders that were never loaded", async () => {
    await loadDir(ROOT);
    const spy = vi.spyOn(fs, "readDir");
    await applyFsChange({ created: ["/p/src/main/New.kt"], modified: [], removed: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("removes deleted folders and their selection", async () => {
    await loadDir(ROOT);
    await loadDir("/p/docs");
    setSelection(new Set(["/p/docs/guide.md"]), "/p/docs/guide.md");
    await fs.delete("/p/docs");
    await applyFsChange({ created: [], modified: [], removed: ["/p/docs"] });
    expect(useProjectTree.getState().listings.has("/p/docs")).toBe(false);
    expect(childLabels(ROOT)).toEqual(["src", "README.md"]);
    expect(useProjectTree.getState().selected.size).toBe(0);
  });

  it("re-reads a folder that changes again while its readDir is in flight", async () => {
    await loadDir(ROOT);
    await loadDir("/p/src");
    const real = fs.readDir.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    vi.spyOn(fs, "readDir").mockImplementation((path) => {
      const shot = real(path);
      if (path !== "/p/src" || reads > 0) return shot;
      reads += 1;
      return shot.then(async (entries) => {
        await gate;
        return entries;
      });
    });

    await fs.createFile("/p/src/a.txt");
    const first = applyFsChange({ created: ["/p/src/a.txt"], modified: [], removed: [] });
    expect(reads).toBe(1);
    await fs.createFile("/p/src/b.txt");
    const second = applyFsChange({ created: ["/p/src/b.txt"], modified: [], removed: [] });
    release();
    await first;
    await second;

    expect(
      useProjectTree
        .getState()
        .listings.get("/p/src")
        ?.map((entry) => entry.name),
    ).toEqual(["main", "a.txt", "b.txt"]);
  });

  it("re-reads when the folder changes again during the follow-up read", async () => {
    await loadDir(ROOT);
    await loadDir("/p/src");
    const real = fs.readDir.bind(fs);
    const releases: Array<() => void> = [];
    let srcReads = 0;
    vi.spyOn(fs, "readDir").mockImplementation((path) => {
      const shot = real(path);
      if (path !== "/p/src") return shot;
      srcReads += 1;
      if (releases.length >= 2) return shot;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      releases.push(release);
      return shot.then(async (entries) => {
        await gate;
        return entries;
      });
    });

    await fs.createFile("/p/src/a.txt");
    const first = applyFsChange({ created: ["/p/src/a.txt"], modified: [], removed: [] });
    expect(srcReads).toBe(1);

    await fs.createFile("/p/src/b.txt");
    const second = applyFsChange({ created: ["/p/src/b.txt"], modified: [], removed: [] });
    releases[0]!();
    await vi.waitFor(() => expect(srcReads).toBe(2));

    await fs.createFile("/p/src/c.txt");
    const third = applyFsChange({ created: ["/p/src/c.txt"], modified: [], removed: [] });
    releases[1]!();
    await Promise.all([first, second, third]);

    expect(srcReads).toBe(3);
    expect(
      useProjectTree
        .getState()
        .listings.get("/p/src")
        ?.map((entry) => entry.name),
    ).toEqual(["main", "a.txt", "b.txt", "c.txt"]);
  });

  it("does not read twice when a forced reload is still waiting for a slot", async () => {
    const dirs = Array.from({ length: 9 }, (_, i) => `/p/d${i}`);
    const files = Object.fromEntries(
      dirs.flatMap((dir) => [
        [`${dir}/a.txt`, "a"],
        [`${dir}/b.txt`, "b"],
      ]),
    );
    fs = new MemoryFs(files, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "proj");
    await loadDir(ROOT);
    await Promise.all(dirs.map((dir) => loadDir(dir)));

    const real = fs.readDir.bind(fs);
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(fs, "readDir").mockImplementation((path) => {
      calls.push(path);
      return real(path).then(async (entries) => {
        await gate;
        return entries;
      });
    });
    try {
      const first = applyFsChange({ created: [], modified: dirs.map((dir) => `${dir}/a.txt`), removed: [] });
      expect(calls).toHaveLength(8);
      expect(calls).not.toContain("/p/d8");

      await fs.createFile("/p/d8/c.txt");
      const second = applyFsChange({ created: ["/p/d8/c.txt"], modified: [], removed: [] });
      release();
      await first;
      await second;

      expect(calls.filter((path) => path === "/p/d8")).toEqual(["/p/d8"]);
      expect(
        useProjectTree
          .getState()
          .listings.get("/p/d8")
          ?.map((entry) => entry.name),
      ).toEqual(["a.txt", "b.txt", "c.txt"]);
    } finally {
      release();
    }
  });
});

describe("reveal and expand", () => {
  it("expands ancestors of a revealed path and loads them", async () => {
    revealPath("/p/docs/guide.md");
    await vi.waitFor(() => expect(childLabels("/p/docs")).toEqual(["guide.md"]));
    const s = useProjectTree.getState();
    expect(s.expanded.has("/p/docs")).toBe(true);
    expect(s.revealRequest?.path).toBe("/p/docs/guide.md");
    expect(visibleInfo(currentModel(), s.expanded).visible.has("/p/docs/guide.md")).toBe(true);
  });

  it("reveals files of linked workspace projects outside the workspace directory", async () => {
    fs = new MemoryFs({ "/ws/.openidea/workspace.json": "x", "/a/src/app.ts": "x", "/b/lib/util.ts": "x" }, "/");
    setProjectFsForTests(fs, "/ws");
    initProjectTree("/ws", "ws", ["/a", "/b"]);
    expect(revealPath("/b/lib/util.ts")).toBe(true);
    await vi.waitFor(() => expect(childLabels("/b/lib")).toEqual(["util.ts"]));
    const s = useProjectTree.getState();
    expect(s.revealRequest?.path).toBe("/b/lib/util.ts");
    expect(visibleInfo(currentModel(), s.expanded).visible.has("/b/lib/util.ts")).toBe(true);
  });

  it("expands everything below a folder", async () => {
    await loadDir(ROOT);
    setSelection(new Set(["/p/src"]), "/p/src");
    await expandSelected();
    const s = useProjectTree.getState();
    expect(s.expanded.has("/p/src/main/kotlin/com/acme")).toBe(true);
    expect(visibleInfo(currentModel(), s.expanded).visible.has("/p/src/main/kotlin/com/acme/App.kt")).toBe(true);
    expect(s.listings.has("/p/docs")).toBe(false);
  });
});

describe("Expand Selected", () => {
  it("drops buffered selected listings on cancellation while publishing restored folders", async () => {
    fs = new MemoryFs({ "/a/one.ts": "", "/b/two.ts": "", "/selected/file.ts": "", "/blocked/file.ts": "" }, ROOT);
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "workspace", ["/a", "/b", "/blocked", "/selected"]);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const read = fs.readDir.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      if (path === "/blocked") await gate;
      return read(path);
    });
    try {
      setSelection(new Set(["/selected", "/blocked"]), "/blocked");
      const expansion = expandSelected();
      loadVisibleDirs(["/a", "/b"]);
      await vi.waitFor(() => expect(frame).toHaveBeenCalledTimes(1));

      collapseAll();
      await expansion;
      release();
      frame.mock.calls[0]![0](0);

      expect([...useProjectTree.getState().listings.keys()]).toEqual(["/a", "/b"]);
      expect(useProjectTree.getState().expanded).toEqual(new Set());
    } finally {
      release();
      frame.mockRestore();
    }
  });

  it("opens selected workspace members past 400 directories while skipping excluded folders and links", async () => {
    const files = Object.fromEntries(Array.from({ length: 405 }, (_, i) => [`/a/dir${i}/nested/file.ts`, ""]));
    fs = new MemoryFs(
      { ...files, "/a/excluded/file.ts": "", "/b/src/app.ts": "", "/c/skip.ts": "", "/outside/file.ts": "" },
      ROOT,
      { "/a/link": "/outside" },
    );
    fs.ignored.add("/a/excluded");
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "workspace", ["/a", "/b", "/c"]);
    const read = vi.spyOn(fs, "readDir");
    setSelection(new Set(["/a", "/b"]), "/b");

    await expandSelected();

    const state = useProjectTree.getState();
    expect(state.expanded.has("/a/dir404/nested")).toBe(true);
    expect(visibleInfo(currentModel(), state.expanded).visible.has("/b/src/app.ts")).toBe(true);
    const paths = read.mock.calls.map(([path]) => path);
    expect(paths).toHaveLength(813);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("/c");
    expect(paths).not.toContain("/a/excluded");
    expect(paths).not.toContain("/a/link");
  });

  it.each([
    { action: "Collapse All", interrupt: collapseAll, root: ROOT, expanded: [] },
    {
      action: "switching panes and back",
      interrupt: () => {
        setViewMode("projectFiles");
        setViewMode("project");
      },
      root: ROOT,
      expanded: [ROOT],
    },
    {
      action: "opening another project",
      interrupt: () => initProjectTree("/other", "Other"),
      root: "/other",
      expanded: ["/other"],
    },
  ])("cancels queued expansion work after $action", async ({ interrupt, root, expanded }) => {
    fs = new MemoryFs(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`/p/dir${i}/child/file.ts`, ""])), ROOT);
    setProjectFsForTests(fs, ROOT);
    await loadDir(ROOT);
    const read = fs.readDir.bind(fs);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(fs, "readDir").mockImplementation(async (path) => {
      await gate;
      return read(path);
    });
    setSelection(new Set([ROOT]), ROOT);

    const expansion = expandSelected();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(8));
    const started = spy.mock.calls.slice();
    interrupt();
    await expansion;
    release();
    await new Promise((resolve) => requestAnimationFrame(resolve));

    expect(spy.mock.calls).toEqual(started);
    const state = useProjectTree.getState();
    expect(state.expanded).toEqual(new Set(expanded));
    expect([...state.listings.keys()]).toEqual(root === ROOT ? [ROOT] : []);
  });
});

describe("file operations", () => {
  it("creates files through the inline editor (nested paths allowed)", async () => {
    await loadDir(ROOT);
    await beginNew("file", "/p/docs");
    expect(currentModel().children.get("/p/docs")?.[0]?.placeholder).toBe("file");
    expect(await commitEditing("guide.md")).toBe(false);
    expect(await commitEditing("notes/today.md")).toBe(true);
    expect(fs.nodes.has("/p/docs/notes/today.md")).toBe(true);
    expect(useProjectTree.getState().editing).toBeNull();
    expect(childLabels("/p/docs")).toContain("notes");
  });

  it("pastes copies through the Copy dialog and cut items through the Move dialog", async () => {
    await loadDir(ROOT);
    await loadDir("/p/docs");
    setSelection(new Set(["/p/README.md"]), "/p/README.md");
    copySelection(false);
    await paste(ROOT);
    const copy = pendingFileRefactorDialog();
    expect(copy).toMatchObject({ kind: "copy", paths: ["/p/README.md"], target: ROOT });
    if (copy?.kind !== "copy") throw new Error("no copy dialog");
    expect(await copy.copy(ROOT, "NOTES.md", false)).toBe(true);
    expect(fs.nodes.has("/p/NOTES.md")).toBe(true);
    // Without a name (several items) copies get a unique name.
    expect(await transfer(["/p/README.md"], ROOT, "copy")).toBe("/p/README copy.md");
    closeFileRefactorDialog();

    setSelection(new Set(["/p/README.md"]), "/p/README.md");
    copySelection(true);
    await paste("/p/docs");
    const move = pendingFileRefactorDialog();
    expect(move).toMatchObject({ kind: "move", paths: ["/p/README.md"], target: "/p/docs" });
    if (move?.kind !== "move") throw new Error("no move dialog");
    move.onDone?.([{ from: "/p/README.md", to: "/p/docs/README.md" }]);
    expect(useProjectTree.getState().clipboard).toBeNull();
    closeFileRefactorDialog();
  });

  it("refuses to move a folder into itself", async () => {
    await loadDir(ROOT);
    expect(await transfer(["/p/docs"], "/p/docs", "move")).toBe(false);
    expect(fs.nodes.has("/p/docs/guide.md")).toBe(true);
  });
});

describe("single-click expansion", () => {
  it("toggles a folder, opening every folder of a compacted chain", async () => {
    await loadDir(ROOT);
    await loadDir("/p/src");
    await vi.waitFor(() => expect(childLabels(ROOT)).toContain("src/main/kotlin"));
    const chain = currentModel().byKey.get("/p/src")!;
    toggleExpanded(chain);
    expect([...useProjectTree.getState().expanded]).toEqual(
      expect.arrayContaining(["/p/src", "/p/src/main", "/p/src/main/kotlin"]),
    );
    toggleExpanded(chain);
    expect(useProjectTree.getState().expanded.has("/p/src")).toBe(false);
  });

  it("is off by default and its option persists across reloads", async () => {
    expect(useProjectTree.getState().options.singleClickExpand).toBe(false);
    setViewOption("singleClickExpand", true);
    vi.resetModules();
    const fresh = await import("./store");
    expect(fresh.useProjectTree.getState().options.singleClickExpand).toBe(true);
    setViewOption("singleClickExpand", false);
  });
});

it("keeps File Details off by default and persists the option across reloads", async () => {
  expect(useProjectTree.getState().options.showFileDetails).toBe(false);
  setViewOption("showFileDetails", true);
  vi.resetModules();
  const fresh = await import("./store");
  expect(fresh.useProjectTree.getState().options.showFileDetails).toBe(true);
  setViewOption("showFileDetails", false);
});

it("keeps the primary first and sorts attachments by name", () => {
  initProjectTree("/z", "Z", ["/z", "/c", "/a"]);
  expect(currentModel().roots.map((n) => n.path)).toEqual(["/z", "/a", "/c"]);
  initProjectTree("/ws", "Workspace", ["/z", "/c", "/a"]);
  expect(currentModel().roots.map((n) => n.path)).toEqual(["/a", "/c", "/z"]);
});

describe("a file the view options hide", () => {
  const entry = (name: string, excluded = false) =>
    ({ name, path: `/p/${name}`, isDir: true, ignored: excluded, excluded }) as never;

  it("names the option that hides it below the shown ancestor, and offers to turn it on", () => {
    const gitIgnored = { name: "certs", path: "/p/certs", isDir: true, ignored: true, excluded: false } as never;
    useProjectTree.setState({ listings: new Map([["/p", [entry("build", true), entry("src"), gitIgnored]]]) });
    setViewOption("showExcluded", false);
    expect(hidingOption("/p/build/out.txt", "/p")).toBe("showExcluded");
    expect(hidingOption("/p/certs/dev.pem", "/p")).toBeNull();
    expect(hidingOption("/p/.git/config", "/p")).toBe(
      useProjectTree.getState().options.showHidden ? null : "showHidden",
    );
    expect(hidingOption("/p/src/a.ts", "/p")).toBeNull();

    const notify = vi.fn();
    provideNotificationService({ notify } as never);
    explainHiddenPath("/p/build/out.txt", "/p");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "out.txt is hidden because Show Excluded Files is off" }),
    );
    notify.mock.calls[0]![0].actions[0].run();
    expect(useProjectTree.getState().options.showExcluded).toBe(true);
    expect(useProjectTree.getState().revealRequest?.path).toBe("/p/build/out.txt");
    expect(hidingOption("/p/build/out.txt", "/p")).toBeNull();
  });
});
