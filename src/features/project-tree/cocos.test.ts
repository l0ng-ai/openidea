import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FileEntry, commands } from "@/bindings";
import { cocos } from "@/test/cocos";
import { getFileDecoration, registerProjectViewRoot } from "@/workbench/contributions";
import { watchCocosTreeDecorations } from "./cocosDecorations";
import { targetFolder } from "./operations";
import {
  currentModel,
  initProjectTree,
  modeShows,
  revealPath,
  setViewMode,
  setViewOption,
  useProjectTree,
} from "./store";

const entry = (path: string, kind: FileEntry["kind"] = "file", extra: Partial<FileEntry> = {}): FileEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind,
  size: 1,
  mtimeMs: null,
  ignored: false,
  excluded: false,
  hidden: false,
  ...extra,
});
const assets = entry("/game/assets", "dir");
const extensions = entry("/game/extensions", "dir");
const script = entry("/game/assets/Player.ts");
const meta = entry(script.path + ".meta");
const roots = () => currentModel().roots.map((node) => node.path);
const init = () => initProjectTree("/game", "Game", null, null, null, cocos);
const list = (...entries: FileEntry[]) => useProjectTree.setState({ listings: new Map([["/game", entries]]) });
const unity = { editorVersion: "6000.0.62f1", package: "installed" as const, solutions: [], projects: [] };

beforeEach(() => {
  localStorage.clear();
  initProjectTree(null);
  setViewMode("project");
  setViewOption("showCocosMeta", false);
  setViewOption("showCocosMetaWarnings", true);
  init();
});
afterEach(() => {
  initProjectTree(null);
  vi.restoreAllMocks();
});

describe("Cocos Creator project view", () => {
  it("lists only the two real directories, even with visible exclusions, contributed groups and workspace members", () => {
    const release = registerProjectViewRoot({
      id: "custom",
      label: "Virtual",
      icon: "library",
      beforeProject: true,
      children: [],
    });
    try {
      initProjectTree("/game", "Game", ["/game", "/sibling"], null, null, cocos);
      const files = [
        extensions,
        entry("/game/package.json"),
        ...cocos.generatedDirs.map((d) => entry("/game/" + d, "dir")),
        assets,
      ];
      useProjectTree.setState({
        listings: new Map([
          ["/game", files],
          [assets.path, [entry("/game/assets/build", "dir"), entry("/game/assets/extensions", "dir"), script, meta]],
          [extensions.path, [entry("/game/extensions/library", "dir")]],
        ]),
      });
      expect(useProjectTree.getState().mode).toBe("cocos");
      expect(roots()).toEqual([assets.path, extensions.path]);
      expect(currentModel().roots[0]?.detail).toBe("Cocos Creator 3.8.8");
      expect(
        currentModel()
          .children.get(assets.path)
          ?.map((n) => n.label),
      ).toEqual(["build", "extensions", "Player.ts"]);
      expect(
        currentModel()
          .children.get(extensions.path)
          ?.map((n) => n.label),
      ).toEqual(["library"]);
      expect(useProjectTree.getState().expanded).toEqual(new Set([assets.path]));
      expect(targetFolder(null)).toBe(assets.path);
      for (const path of ["/game", "/game/package.json", "/game/assets2", "/game/library", "/sibling", meta.path]) {
        expect(modeShows(path)).toBe(false);
      }
      setViewOption("showHidden", true);
      setViewOption("showUnityGenerated", true);
      expect(roots()).toEqual([assets.path, extensions.path]);
      setViewOption("showCocosMeta", true);
      expect(currentModel().byKey.has(meta.path)).toBe(true);
      expect(modeShows(meta.path)).toBe(true);
      expect(revealPath("/game/extensions/library")).toBe(true);
      expect(useProjectTree.getState().expanded.has(extensions.path)).toBe(true);
      expect(useProjectTree.getState().expanded.has("/game")).toBe(false);
      expect(revealPath("/game/package.json")).toBe(false);
    } finally {
      release();
    }
  });

  it("requires real folders, updates on installation or removal and never inserts missing or file roots", () => {
    expect(roots()).toEqual([]);
    list(assets, entry(extensions.path));
    expect(roots()).toEqual([assets.path]);
    expect(modeShows(extensions.path)).toBe(false);
    list(assets, extensions);
    expect(roots()).toEqual([assets.path, extensions.path]);
    list(entry(assets.path), extensions);
    expect(roots()).toEqual([extensions.path]);
    expect(targetFolder(null)).toBe(extensions.path);
    list(entry(assets.path), entry(extensions.path));
    expect(roots()).toEqual([]);
    expect(targetFolder(null)).toBeNull();
  });

  it("restores full project and file panes, then drops their roots on returning", () => {
    const files = [assets, extensions, entry("/game/local", "dir"), entry("/game/package.json")];
    list(...files);
    for (const pane of ["project", "projectFiles"] as const) {
      setViewMode(pane);
      expect(roots()).toEqual(["/game"]);
      expect(currentModel().children.get("/game")).toHaveLength(files.length);
      setViewMode("cocos");
      expect(roots()).toEqual([assets.path, extensions.path]);
    }
    initProjectTree("/plain", "Plain");
    expect(useProjectTree.getState()).toMatchObject({ mode: "project", cocos: null });
    setViewMode("cocos");
    expect(roots()).toEqual(["/plain"]);
    init();
    expect(useProjectTree.getState().mode).toBe("cocos");
  });

  it("prefers Unity when both engines are reported, including across root switches", () => {
    initProjectTree("/mixed", "Mixed", null, unity, null, cocos);
    expect(useProjectTree.getState()).toMatchObject({ mode: "unity", cocos: null });
    setViewMode("cocos");
    expect(roots()).toEqual(["/mixed/Assets", "/mixed/Packages"]);
    init();
    expect(useProjectTree.getState().mode).toBe("cocos");
    expect(roots()).toEqual([]);
  });

  it("uses loaded siblings for warnings and honors filtered sidecars, nested exclusions and external folders", () => {
    const read = vi.spyOn(commands, "fsReadTexts");
    const readDir = vi.spyOn(commands, "fsReadDir");
    const stop = watchCocosTreeDecorations();
    try {
      const skipped = entry("/game/assets/link", "symlink");
      const art = entry("/game/assets/art", "dir");
      const set = (...more: FileEntry[]) =>
        useProjectTree.setState({
          listings: new Map([
            ["/game", [assets, extensions]],
            [assets.path, [script, skipped, art, ...more]],
            [skipped.path, [entry(skipped.path + "/link.ts")]],
            [extensions.path, [entry(extensions.path + "/main.js")]],
          ]),
        });
      set();
      expect(getFileDecoration(script.path)?.tooltip).toBe("This asset has no .meta file");
      expect(getFileDecoration(art.path)?.suffix?.[0]?.icon).toBe("warning");
      expect(getFileDecoration(skipped.path + "/link.ts")).toBeUndefined();
      expect(getFileDecoration(extensions.path + "/main.js")).toBeUndefined();
      set({ ...meta, excluded: true });
      expect(getFileDecoration(script.path)).toBeUndefined();
      setViewOption("showCocosMetaWarnings", false);
      expect(getFileDecoration(art.path)).toBeUndefined();
      setViewOption("showCocosMetaWarnings", true);
      expect(getFileDecoration(art.path)).toBeDefined();
      initProjectTree("/plain", "Plain");
      expect(getFileDecoration(art.path)).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(readDir).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
