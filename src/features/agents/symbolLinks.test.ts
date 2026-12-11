import { afterEach, describe, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { SymbolKind, SymbolMatch } from "@/platform/ipc";
import { symbolRef } from "./conversation";
import { inTaskFolder, lookupSymbols, symbolLookupPlan, symbolTargets } from "./symbolLinks";

const symbol = (
  name: string,
  path: string,
  kind: SymbolKind = "class",
  container: string | null = null,
): SymbolMatch => ({
  name,
  kind,
  container,
  path,
  relPath: path.replace(/^\/repo\//, ""),
  range: { start: { line: 3, col: 6 }, end: { line: 3, col: 6 + name.length } },
  definition: true,
  score: 0,
  indices: [],
});

afterEach(clearMocks);

describe("symbolTargets", () => {
  const views = [symbol("FooView", "/repo/web/view.ts"), symbol("FooView", "/repo/app/view.ts")];

  it("keeps only exact matches of the named kind, container and file", () => {
    const found = [
      symbol("load", "/repo/a.ts", "method", "Config"),
      symbol("load", "/repo/b.ts", "method", "Loader"),
      symbol("load", "/repo/c.ts", "variable"),
    ];
    expect(symbolTargets(symbolRef("Config.load")!, found, [], "/repo").map((found) => found.path)).toEqual([
      "/repo/a.ts",
    ]);
    expect(symbolTargets(symbolRef("b.ts#load")!, found, [], "/repo").map((found) => found.path)).toEqual([
      "/repo/b.ts",
    ]);
    expect(symbolTargets(symbolRef("load()")!, found, [], "/repo").map((found) => found.path)).toEqual([
      "/repo/a.ts",
      "/repo/b.ts",
    ]);
    expect(symbolTargets(symbolRef("FooView")!, [symbol("FooView", "/repo/x.ts", "variable")], [], "/repo")).toEqual(
      [],
    );
  });

  it("prefers a file the reply names, then the task's folder", () => {
    const ref = symbolRef("FooView")!;
    expect(symbolTargets(ref, views, ["/app/view.ts"], "/repo/web").map((found) => found.path)).toEqual([
      "/repo/app/view.ts",
    ]);
    expect(symbolTargets(ref, views, [], "/repo/web").map((found) => found.path)).toEqual(["/repo/web/view.ts"]);
    expect(symbolTargets(ref, views, ["/other.ts"], "/repo")).toHaveLength(2);
  });

  it("puts a worktree task's targets under its own folder", () => {
    const [view] = views;
    expect(inTaskFolder(view!, "/repo", "/repo/web").path).toBe("/repo/web/view.ts");
    expect(inTaskFolder(view!, "/repo", "/worktrees/fix").path).toBe("/worktrees/fix/web/view.ts");
    expect(inTaskFolder(view!, "/repo", "/repo/.worktrees/fix", "worktree").path).toBe(
      "/repo/.worktrees/fix/web/view.ts",
    );
  });

  it("remaps multi-project workspace member paths relative to sourceRoot rather than relPath", () => {
    const memberSymbol: SymbolMatch = {
      ...symbol("sync_plugin_packages", "/ws/api/src/remote_dev.rs", "function"),
      relPath: "api/src/remote_dev.rs",
    };
    const remapped = inTaskFolder(memberSymbol, "/ws/api", "/ws/api.worktrees/fix", "worktree");
    expect(remapped.path).toBe("/ws/api.worktrees/fix/src/remote_dev.rs");
    expect(remapped.relPath).toBe("src/remote_dev.rs");
  });

  it("matches absolute Windows paths and ./-prefixed mentioned paths", () => {
    const winSymbols: SymbolMatch[] = [
      { ...symbol("FooView", "C:/repo/web/view.ts"), relPath: "web/view.ts" },
      { ...symbol("FooView", "C:/repo/app/view.ts"), relPath: "app/view.ts" },
    ];
    const ref = symbolRef("FooView")!;
    expect(symbolTargets(ref, winSymbols, ["c:/repo/app/view.ts"], "C:/repo/web").map((s) => s.path)).toEqual([
      "C:/repo/app/view.ts",
    ]);
    expect(symbolTargets(ref, views, ["/./app/view.ts"], "/repo/web").map((s) => s.path)).toEqual([
      "/repo/app/view.ts",
    ]);
    expect(inTaskFolder(winSymbols[0]!, "C:\\repo", "C:\\worktrees\\fix", "worktree").path).toBe(
      "C:/worktrees/fix/web/view.ts",
    );
  });
});

describe("symbolLookupPlan", () => {
  it("queries cwd directly for a local session in one worktree under a parent folder", () => {
    expect(
      symbolLookupPlan({
        cwd: "/all/openidea-iroh-p2p",
        taskProjectRoot: "/all",
        isolation: "local",
        windowRoot: "/all",
      }),
    ).toEqual({ within: "/all/openidea-iroh-p2p", sourceRoot: "/all" });
  });

  it("queries taskProjectRoot for worktree tasks outside or inside the project root", () => {
    expect(
      symbolLookupPlan({
        cwd: "/repo.worktrees/fix",
        taskProjectRoot: "/repo",
        isolation: "worktree",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo" });
    expect(
      symbolLookupPlan({
        cwd: "/repo/.worktrees/fix",
        taskProjectRoot: "/repo",
        isolation: "worktree",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo" });
  });

  it("scopes multi-project workspace sessions to the matching member project", () => {
    const workspaceProjects = ["/external/api", "/external/web"];
    expect(
      symbolLookupPlan({
        cwd: "/external/api",
        taskProjectRoot: "/ws",
        isolation: "local",
        windowRoot: "/ws",
        workspaceProjects,
      }),
    ).toEqual({ within: "/external/api", sourceRoot: "/external/api" });
    expect(
      symbolLookupPlan({
        cwd: "/external/api.worktrees/fix",
        taskProjectRoot: "/external/api",
        isolation: "worktree",
        windowRoot: "/ws",
        workspaceProjects,
      }),
    ).toEqual({ within: "/external/api", sourceRoot: "/external/api" });
  });

  it("falls back to sourceRoot for external worktrees without explicit isolation and empty cwd", () => {
    expect(symbolLookupPlan({ cwd: "/worktrees/fix", windowRoot: "/repo" })).toEqual({
      within: "/repo",
      sourceRoot: "/repo",
    });
    expect(symbolLookupPlan({ cwd: "", windowRoot: "/repo" })).toEqual({
      within: "/repo",
      sourceRoot: "/repo",
    });
  });
});

describe("lookupSymbols", () => {
  it("asks the index once per name and folder, in one request", async () => {
    const asked: string[][] = [];
    mockIPC((cmd, args) => {
      if (cmd !== "find_symbols_named") return null;
      const { names } = args as { names: string[] };
      asked.push(names);
      return names.map((name) => symbol(name, `/repo/${name}.ts`));
    });
    const first = lookupSymbols("/batch", ["FooView", "load", "FooView"]);
    expect((await first.get("load"))!.map((found) => found.path)).toEqual(["/repo/load.ts"]);
    const second = lookupSymbols("/batch", ["load", "BarView"]);
    expect((await second.get("BarView"))!.map((found) => found.name)).toEqual(["BarView"]);
    await lookupSymbols("/elsewhere", ["load"]).get("load");
    expect(asked).toEqual([["FooView", "load"], ["BarView"], ["load"]]);
  });

  it("answers every name of one request even when it exceeds the per-folder limit", async () => {
    mockIPC((cmd, args) => {
      if (cmd !== "find_symbols_named") return null;
      const { names } = args as { names: string[] };
      return names.map((name) => symbol(name, `/repo/${name}.ts`));
    });
    const requested = Array.from({ length: 2001 }, (_, i) => `Name${i}`);
    const found = lookupSymbols("/large", requested);
    expect((await found.get("Name0"))!.map((match) => match.name)).toEqual(["Name0"]);
  });
});
