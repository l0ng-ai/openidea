import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "@/bindings";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { getFileDecoration } from "@/workbench/contributions";
import { currentModel, initProjectTree, setViewOption, useProjectTree } from "./store";
import { parseAsmdefName, watchUnityTreeDecorations } from "./unityDecorations";

const root = "/game";
const assets = root + "/Assets";
const packages = root + "/Packages";
const unity = { editorVersion: "6000.0.62f1", solutions: [], projects: [], package: "installed" as const };
const entry = (path: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  path,
  name: path.slice(path.lastIndexOf("/") + 1),
  kind: "file",
  size: 32,
  mtimeMs: 1,
  hidden: false,
  excluded: false,
  ignored: false,
  ...extra,
});
const game = entry(assets + "/Game.asmdef");
const player = entry(assets + "/Player.cs");
const asmdef = (name: string) => `\uFEFF{ // comment\n "name": "${name}", "references": ["Other.Runtime",], }`;
const list = (...entries: FileEntry[]) => {
  useProjectTree.setState({ listings: new Map([[assets, entries]]) });
};
const settle = () => vi.advanceTimersByTimeAsync(100);
let dispose: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  initProjectTree(root, "Game", null, unity);
  setViewOption("showUnityMetaWarnings", true);
  dispose = watchUnityTreeDecorations();
});

afterEach(() => {
  dispose();
  initProjectTree(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Unity project decorations", () => {
  it("parses JSONC without treating comment markers in strings as comments", () => {
    expect(parseAsmdefName(asmdef("Game.Runtime"))).toBe("Game.Runtime");
    expect(parseAsmdefName('/* slug */ { "name": "Tools.Editor", }')).toBe("Tools.Editor");
    expect(parseAsmdefName('{"name":"A","nested":{"x":"//not a comment"}}')).toBe("A");
    for (const bad of ['{"name":" "}', "[]", "not json", "{}"]) expect(parseAsmdefName(bad)).toBeNull();
  });

  it("uses only loaded listings and skips hidden, temporary, linked and ignored subtrees", async () => {
    const read = vi.spyOn(commands, "fsReadTexts").mockResolvedValue({ status: "ok", data: [asmdef("Tools")] });
    const readDir = vi.spyOn(commands, "fsReadDir");
    const pkg = entry(packages + "/Tools/Runtime.asmdef");
    const folder = entry(assets + "/Art", { kind: "dir" });
    const ignored = [
      entry(assets + "/Samples~", { kind: "dir" }),
      entry(assets + "/.hidden", { kind: "dir" }),
      entry(assets + "/CVS", { kind: "dir" }),
      entry(assets + "/backup.TMP"),
      entry(assets + "/Hidden", { kind: "dir", hidden: true }),
      entry(assets + "/Excluded", { kind: "dir", excluded: true }),
      entry(assets + "/Ignored.cs", { ignored: true }),
      entry(assets + "/Ignored", { kind: "dir", ignored: true }),
      entry(assets + "/Linked", { kind: "symlink" }),
    ];
    const listings = new Map([
      [assets, [folder, player, entry(player.path + ".meta"), ...ignored]],
      [packages, [entry(packages + "/manifest.json")]],
      [packages + "/Tools", [pkg]],
      [root + "/Library", [entry(root + "/Library/Generated.asmdef")]],
    ]);
    for (const e of ignored) {
      if (e.kind === "file") continue;
      listings.set(e.path, [entry(e.path + "/Skip.asmdef")]);
      listings.set(e.path + "/Nested", [entry(e.path + "/Nested/Skip.asmdef")]);
    }
    useProjectTree.setState({ listings });
    await settle();
    expect(readDir).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith([pkg.path]);
    expect(currentModel().roots.map((r) => r.path)).toEqual([assets, packages]);
    expect(getFileDecoration(pkg.path)).toEqual({ tooltip: "Tools", suffix: [{ text: "Tools" }] });
    expect(getFileDecoration(folder.path)?.tooltip).toBe("This asset has no .meta file");
    for (const e of [player, ...ignored, entry(packages + "/manifest.json")])
      expect(getFileDecoration(e.path)).toBeUndefined();
  });

  it("updates both indicators independently, suppresses warnings and clears on project change", async () => {
    const read = vi
      .spyOn(commands, "fsReadTexts")
      .mockResolvedValueOnce({ status: "ok", data: [asmdef("Old.Name")] })
      .mockResolvedValueOnce({ status: "ok", data: [asmdef("New.Name")] });
    list(game, player);
    await settle();
    expect(getFileDecoration(game.path)?.suffix).toEqual([
      expect.objectContaining({ icon: "warning", label: "This asset has no .meta file" }),
      { text: "Old.Name" },
    ]);
    expect(getFileDecoration(game.path)?.tooltip).toBe("Old.Name · This asset has no .meta file");
    setViewOption("showUnityMetaWarnings", false);
    await settle();
    expect(getFileDecoration(player.path)).toBeUndefined();
    expect(getFileDecoration(game.path)?.suffix).toEqual([{ text: "Old.Name" }]);
    setViewOption("showUnityMetaWarnings", true);
    list(game, player, entry(player.path + ".meta"), entry(game.path + ".meta"));
    await settle();
    expect(getFileDecoration(player.path)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [game.path], removed: [] });
    await settle();
    expect(getFileDecoration(game.path)?.suffix).toEqual([{ text: "New.Name" }]);
    list(game, player);
    await settle();
    expect(getFileDecoration(player.path)?.tooltip).toBe("This asset has no .meta file");
    initProjectTree("/plain", "Plain");
    expect(getFileDecoration(game.path)).toBeUndefined();
    expect(getFileDecoration(player.path)).toBeUndefined();
  });

  it("needs no sidecar reads for ten thousand assets and no work for unopened folders", async () => {
    const read = vi.spyOn(commands, "fsReadTexts");
    const dirs = vi.spyOn(commands, "fsReadDir");
    const files = Array.from({ length: 10_000 }, (_, i) => {
      const path = assets + "/" + i + ".png";
      return [entry(path), entry(path + ".meta")];
    }).flat();
    list(...files, player);
    await settle();
    expect(getFileDecoration(files[0]!.path)).toBeUndefined();
    expect(getFileDecoration(player.path)?.tooltip).toBe("This asset has no .meta file");
    emitLocalIdeEvent({ type: "fsChanged", modified: [assets + "/Closed/Other.asmdef"], created: [], removed: [] });
    await settle();
    expect(dirs).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("batches small definitions, reuses unchanged files and drops stale reads", async () => {
    const read = vi
      .spyOn(commands, "fsReadTexts")
      .mockImplementation(async (paths) => ({ status: "ok", data: paths.map(() => asmdef("Core")) }));
    const defs = Array.from({ length: 19 }, (_, i) => entry(assets + "/" + i + ".asmdef"));
    list(...defs, entry(assets + "/Large.asmdef", { size: 2_000_000 }));
    await settle();
    expect(read.mock.calls.map(([paths]) => paths.length)).toEqual([8, 8, 3]);
    list(...defs, player);
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    read.mockImplementationOnce(async () => {
      initProjectTree("/plain", "Plain");
      return { status: "ok", data: [asmdef("Stale")] };
    });
    list(game);
    await settle();
    expect(getFileDecoration(game.path)).toBeUndefined();
  });
});
