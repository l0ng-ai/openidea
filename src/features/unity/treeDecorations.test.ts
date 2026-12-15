import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnityProjectInfo } from "@/bindings";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { getFileDecoration, setFileDecorations } from "@/workbench/contributions";
import { MemoryFs, setProjectFsForTests, type ProjectFs } from "../project-tree/fs";
import { initProjectTree } from "../project-tree/store";
import {
  parseAsmdefName,
  scanUnityTreeDecorations,
  UNITY_TREE_DECORATIONS,
  watchUnityTreeDecorations,
} from "./treeDecorations";

const ROOT = "/game";
const unity: UnityProjectInfo = {
  editorVersion: "6000.0.62f1",
  solutions: [],
  projects: [],
  package: "installed",
};

const asmdef = (name: string, extra = "") =>
  `\uFEFF{\n  // Unity assembly definition\n  "name": "${name}",\n  "references": ["Other.Runtime",],\n  ${extra}\n}`;

let dispose: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  initProjectTree(null);
  setProjectFsForTests(null);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setProjectFsForTests(null);
  initProjectTree(null);
  setFileDecorations(UNITY_TREE_DECORATIONS, new Map());
});

describe("Unity tree decorations", () => {
  it("parses assembly names from JSONC .asmdef files and ignores malformed ones", () => {
    expect(parseAsmdefName(asmdef("Game.Runtime"))).toBe("Game.Runtime");
    expect(parseAsmdefName('/* slug */ { "name": "Tools.Editor", }')).toBe("Tools.Editor");
    expect(parseAsmdefName('{"name":"A","nested":{"x":"//not a comment"}}')).toBe("A");
    expect(parseAsmdefName('{"name": ""}')).toBeNull();
    expect(parseAsmdefName('{"references": []}')).toBeNull();
    expect(parseAsmdefName('["not", "an", "object"]')).toBeNull();
    expect(parseAsmdefName("not json")).toBeNull();
  });

  it("decorates .asmdef assembly names and missing .meta assets", async () => {
    const files = {
      [`${ROOT}/Assets/Runtime/Game.Runtime.asmdef`]: asmdef("Game.Runtime"),
      [`${ROOT}/Assets/Runtime/Game.Runtime.asmdef.meta`]: "guid: 1",
      [`${ROOT}/Assets/Runtime/Player.cs`]: "class Player {}",
      [`${ROOT}/Assets/Runtime/Player.cs.meta`]: "guid: 2",
      [`${ROOT}/Assets/Runtime/Unmarked.cs`]: "class Unmarked {}",
      [`${ROOT}/Assets/Runtime.meta`]: "guid: 3",
      [`${ROOT}/Assets/UnmarkedFolder/Ok.cs`]: "class Ok {}",
      [`${ROOT}/Assets/UnmarkedFolder/Ok.cs.meta`]: "guid: 4",
      [`${ROOT}/Assets/.hidden`]: "ignored by Unity",
      [`${ROOT}/Assets/Backup~`]: "ignored by Unity",
      [`${ROOT}/Assets/Broken.asmdef`]: "{ not json",
      [`${ROOT}/Assets/Broken.asmdef.meta`]: "guid: 5",
      [`${ROOT}/Packages/com.acme.tools/Editor/Tools.Editor.asmdef`]: asmdef("Tools.Editor"),
      [`${ROOT}/Packages/com.acme.tools/Editor/Tools.Editor.asmdef.meta`]: "guid: 6",
      [`${ROOT}/Packages/manifest.json`]: "{}",
    };
    const fs = new MemoryFs(files, ROOT);
    const decorations = await scanUnityTreeDecorations(fs, ROOT);

    expect(decorations.get(`${ROOT}/Assets/Runtime/Game.Runtime.asmdef`)?.suffix).toEqual([{ text: "Game.Runtime" }]);
    expect(decorations.get(`${ROOT}/Assets/Runtime/Player.cs`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/Runtime.meta`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/Runtime`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/UnmarkedFolder/Ok.cs`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/UnmarkedFolder`)).toMatchObject({
      tooltip: "Missing .meta file",
      suffix: [expect.objectContaining({ icon: "warning", label: "Missing .meta file", color: "var(--warning)" })],
    });
    expect(decorations.get(`${ROOT}/Assets/Runtime/Unmarked.cs`)).toMatchObject({
      tooltip: "Missing .meta file",
      suffix: [expect.objectContaining({ icon: "warning", label: "Missing .meta file" })],
    });
    expect(decorations.get(`${ROOT}/Assets/.hidden`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/Backup~`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Assets/Broken.asmdef`)).toBeUndefined();
    expect(decorations.get(`${ROOT}/Packages/com.acme.tools/Editor/Tools.Editor.asmdef`)?.suffix).toEqual([
      { text: "Tools.Editor" },
    ]);
    // Unity package manifests are not assets and have no .meta files.
    expect(decorations.get(`${ROOT}/Packages/manifest.json`)).toBeUndefined();
  });

  it("shows both the assembly name and the missing-meta warning on an unmarked .asmdef", async () => {
    const path = `${ROOT}/Assets/Game.asmdef`;
    const fs = new MemoryFs({ [path]: asmdef("Game") }, ROOT);
    const decoration = (await scanUnityTreeDecorations(fs, ROOT)).get(path);
    expect(decoration?.tooltip).toBe("Missing .meta file");
    expect(decoration?.suffix).toEqual([
      expect.objectContaining({ icon: "warning", label: "Missing .meta file" }),
      { text: "Game" },
    ]);
  });

  it("bounds directory reads, entries and concurrency", async () => {
    const files: Record<string, string> = { [`${ROOT}/Assets/Root.cs`]: "class Root {}" };
    for (let i = 0; i < 8; i++) files[`${ROOT}/Assets/Dir${i}/File.cs`] = "class File {}";
    const base = new MemoryFs(files, ROOT);
    let reads = 0;
    let active = 0;
    let peak = 0;
    const fs: Pick<ProjectFs, "readDir" | "readText"> = {
      readDir: async (path) => {
        reads++;
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return await base.readDir(path);
        } finally {
          active--;
        }
      },
      readText: (path) => base.readText(path),
    };
    const decorations = await scanUnityTreeDecorations(fs, ROOT, { maxDirs: 3, concurrency: 2 });
    expect(reads).toBeLessThanOrEqual(3);
    expect(peak).toBeLessThanOrEqual(2);
    // Work already done before the budget ran out is still reported.
    expect(decorations.get(`${ROOT}/Assets/Root.cs`)).toBeDefined();
  });

  it("refreshes decorations after file changes and clears them outside Unity", async () => {
    const asmdefPath = `${ROOT}/Assets/Game.asmdef`;
    const missingPath = `${ROOT}/Assets/Player.cs`;
    const files = {
      [asmdefPath]: asmdef("Old.Name"),
      [`${asmdefPath}.meta`]: "guid: 1",
      [missingPath]: "class Player {}",
    };
    setProjectFsForTests(new MemoryFs(files, ROOT), ROOT);
    initProjectTree(ROOT, "Game", null, unity);
    dispose = watchUnityTreeDecorations();

    await vi.waitFor(() => expect(getFileDecoration(asmdefPath)?.suffix).toEqual([{ text: "Old.Name" }]));
    expect(getFileDecoration(missingPath)?.tooltip).toBe("Missing .meta file");

    // Editing the definition and adding the asset's .meta refreshes both indicators.
    const updated = new MemoryFs(
      {
        ...files,
        [asmdefPath]: asmdef("New.Name"),
        [`${missingPath}.meta`]: "guid: 2",
      },
      ROOT,
    );
    setProjectFsForTests(updated, ROOT);
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [`${missingPath}.meta`],
      modified: [asmdefPath],
      removed: [],
    });
    await vi.waitFor(() => expect(getFileDecoration(asmdefPath)?.suffix).toEqual([{ text: "New.Name" }]));
    await vi.waitFor(() => expect(getFileDecoration(missingPath)).toBeUndefined());

    // A new unmarked asset gets its warning.
    const withAsset = new MemoryFs(
      { ...files, [asmdefPath]: asmdef("New.Name"), [`${ROOT}/Assets/New.cs`]: "x" },
      ROOT,
    );
    setProjectFsForTests(withAsset, ROOT);
    emitLocalIdeEvent({ type: "fsChanged", created: [`${ROOT}/Assets/New.cs`], modified: [], removed: [] });
    await vi.waitFor(() => expect(getFileDecoration(`${ROOT}/Assets/New.cs`)?.tooltip).toBe("Missing .meta file"));

    // Leaving the Unity project removes the provider's decorations.
    initProjectTree(ROOT, "Game", null, null);
    expect(getFileDecoration(asmdefPath)).toBeUndefined();
    expect(getFileDecoration(missingPath)).toBeUndefined();
  });

  it("does not rescan for changes outside the Unity asset and package trees", async () => {
    const fs = new MemoryFs(
      {
        [`${ROOT}/Assets/Game.asmdef`]: asmdef("Game"),
        [`${ROOT}/Assets/Game.asmdef.meta`]: "guid: 1",
        [`${ROOT}/README.md`]: "readme",
      },
      ROOT,
    );
    const read = vi.spyOn(fs, "readDir");
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "Game", null, unity);
    dispose = watchUnityTreeDecorations();
    await vi.waitFor(() => expect(getFileDecoration(`${ROOT}/Assets/Game.asmdef`)).toBeDefined());
    read.mockClear();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [`${ROOT}/README.md`], removed: [] });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(read).not.toHaveBeenCalled();
  });
});
