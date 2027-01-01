import { afterEach, describe, expect, it } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import type { AgentEntry } from "@/bindings";
import { emitLocalIdeEvent, type SymbolKind, type SymbolMatch } from "@/platform/ipc";
import { symbolRef } from "./conversation";
import { conversationContextTiers, extractCommandPaths, folderPathHint } from "./symbolContext";
import {
  contextLookupRoots,
  inTaskFolder,
  lookupRepoRoots,
  lookupSymbols,
  resetSymbolLinksForTests,
  symbolLookupPlan,
  symbolsForTask,
  symbolTargets,
} from "./symbolLinks";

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

afterEach(() => {
  clearMocks();
  resetSymbolLinksForTests();
});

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

  it("puts a worktree task's targets under its own folder without doubling nested hits", () => {
    const [view] = views;
    expect(inTaskFolder(view!, "/repo", "/repo/web").path).toBe("/repo/web/view.ts");
    expect(inTaskFolder(view!, "/repo", "/worktrees/fix").path).toBe("/worktrees/fix/web/view.ts");
    expect(inTaskFolder(view!, "/repo", "/repo/.worktrees/fix", "worktree").path).toBe(
      "/repo/.worktrees/fix/web/view.ts",
    );
    const nestedHit = symbol("FooView", "/repo/topics/fix/src/a.ts");
    expect(inTaskFolder(nestedHit, "/repo", "/repo/topics/fix", "worktree").path).toBe("/repo/topics/fix/src/a.ts");
  });

  it("prefers direct indexed hits inside an attached nested worktree over remapped main hits", () => {
    const mainHit: SymbolMatch = {
      ...symbol("FooView", "/repo/src/a.ts"),
      range: { start: { line: 10, col: 0 }, end: { line: 10, col: 7 } },
    };
    const wtHit: SymbolMatch = {
      ...symbol("FooView", "/repo/topics/fix/src/a.ts"),
      range: { start: { line: 14, col: 0 }, end: { line: 14, col: 7 } },
    };
    const plan = symbolLookupPlan({
      cwd: "/repo/topics/fix",
      taskProjectRoot: "/repo",
      isolation: "worktree",
      windowRoot: "/repo",
    });
    expect(symbolsForTask([mainHit, wtHit], plan)).toEqual([wtHit]);
  });

  it("excludes sibling linked worktrees before fallback remapping while keeping ordinary nested members", () => {
    const mainHit = symbol("FooView", "/repo/src/a.ts");
    const nestedMemberHit = symbol("FooView", "/repo/lib/a.ts");
    const attachedSiblingWt = symbol("FooView", "/repo/topics/other/src/a.ts");
    const hiddenSibling = symbol("FooView", "/repo/.worktrees/other/src/a.ts");
    const plan = symbolLookupPlan({
      cwd: "/repo/.worktrees/fix",
      taskProjectRoot: "/repo",
      isolation: "local",
      windowRoot: "/repo",
      workspaceProjects: ["/repo", "/repo/lib"],
    });
    expect(
      symbolsForTask([mainHit, nestedMemberHit, attachedSiblingWt, hiddenSibling], plan, [
        "/repo/topics/other",
        "/repo/.worktrees/fix",
      ]).map((s) => s.path),
    ).toEqual(["/repo/.worktrees/fix/src/a.ts", "/repo/.worktrees/fix/lib/a.ts"]);

    const extPlan = symbolLookupPlan({
      cwd: "/repo.worktrees/fix",
      taskProjectRoot: "/repo",
      isolation: "worktree",
      windowRoot: "/repo",
      workspaceProjects: ["/repo", "/repo/lib"],
    });
    expect(symbolsForTask([nestedMemberHit], extPlan).map((s) => s.path)).toEqual(["/repo.worktrees/fix/lib/a.ts"]);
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

  it("matches absolute and relative Windows paths case-insensitively while keeping POSIX case-sensitive", () => {
    const winSymbols: SymbolMatch[] = [
      { ...symbol("FooView", "C:/repo/web/FooView.ts"), relPath: "web/FooView.ts" },
      { ...symbol("FooView", "C:/repo/app/View.ts"), relPath: "app/View.ts" },
    ];
    const ref = symbolRef("FooView")!;
    expect(symbolTargets(ref, winSymbols, ["c:/repo/app/view.ts"], "C:/repo/web").map((s) => s.path)).toEqual([
      "C:/repo/app/View.ts",
    ]);
    expect(symbolTargets(symbolRef("FooView.ts#FooView")!, winSymbols, [], "C:/repo").map((s) => s.path)).toEqual([
      "C:/repo/web/FooView.ts",
    ]);
    expect(symbolTargets(symbolRef("fooview.ts#FooView")!, winSymbols, [], "C:/repo").map((s) => s.path)).toEqual([
      "C:/repo/web/FooView.ts",
    ]);
    expect(symbolTargets(ref, winSymbols, ["web\\FooView.ts"], "C:/repo").map((s) => s.path)).toEqual([
      "C:/repo/web/FooView.ts",
    ]);
    expect(symbolTargets(symbolRef("View.ts#FooView")!, views, [], "/repo")).toEqual([]);
    expect(symbolTargets(ref, views, ["/./app/view.ts"], "/repo/web").map((s) => s.path)).toEqual([
      "/repo/app/view.ts",
    ]);
    expect(inTaskFolder(winSymbols[0]!, "C:\\repo", "C:\\worktrees\\fix", "worktree").path).toBe(
      "C:/worktrees/fix/web/FooView.ts",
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
    ).toEqual({ within: "/all/openidea-iroh-p2p", sourceRoot: "/all", remapTo: null });
  });

  it("queries taskProjectRoot and remaps for worktree tasks outside or inside the project root", () => {
    expect(
      symbolLookupPlan({
        cwd: "/repo.worktrees/fix",
        taskProjectRoot: "/repo",
        isolation: "worktree",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: "/repo.worktrees/fix" });
    expect(
      symbolLookupPlan({
        cwd: "/repo/.worktrees/fix",
        taskProjectRoot: "/repo",
        isolation: "worktree",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: "/repo/.worktrees/fix" });
  });

  it("queries sourceRoot and remaps imported local sessions in excluded worktrees", () => {
    expect(
      symbolLookupPlan({
        cwd: "/repo/.worktrees/fix",
        taskProjectRoot: "/repo",
        isolation: "local",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: "/repo/.worktrees/fix" });
    expect(
      symbolLookupPlan({
        cwd: "/repo/.claude/worktrees/topic/web",
        taskProjectRoot: "/repo",
        isolation: "local",
        windowRoot: "/repo",
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: "/repo/.claude/worktrees/topic" });
    expect(
      symbolLookupPlan({
        cwd: "/repo/.local/wt-custom/sub",
        taskProjectRoot: "/repo",
        isolation: "local",
        windowRoot: "/repo",
        roots: [{ path: ".local/wt-custom", kind: "excluded", detectedFrom: ".local/wt-custom/.git" }],
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: "/repo/.local/wt-custom" });
    expect(
      symbolLookupPlan({
        cwd: "/repo/build/generated",
        taskProjectRoot: "/repo",
        isolation: "local",
        windowRoot: "/repo",
        roots: [{ path: "build", kind: "excluded", detectedFrom: "pom.xml" }],
      }),
    ).toEqual({ within: "/repo", sourceRoot: "/repo", remapTo: null });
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
    ).toEqual({ within: "/external/api", sourceRoot: "/external/api", remapTo: null });
    expect(
      symbolLookupPlan({
        cwd: "/external/api.worktrees/fix",
        taskProjectRoot: "/external/api",
        isolation: "worktree",
        windowRoot: "/ws",
        workspaceProjects,
      }),
    ).toEqual({ within: "/external/api", sourceRoot: "/external/api", remapTo: "/external/api.worktrees/fix" });
  });

  it("falls back to sourceRoot for external worktrees without explicit isolation and empty cwd", () => {
    expect(symbolLookupPlan({ cwd: "/worktrees/fix", windowRoot: "/repo" })).toEqual({
      within: "/repo",
      sourceRoot: "/repo",
      remapTo: "/worktrees/fix",
    });
    expect(symbolLookupPlan({ cwd: "", windowRoot: "/repo" })).toEqual({
      within: "/repo",
      sourceRoot: "/repo",
      remapTo: null,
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

  it("asks again after a failed request", async () => {
    let fails = true;
    mockIPC((cmd) => {
      if (cmd !== "find_symbols_named") return null;
      if (fails) throw new Error("closed");
      return [symbol("load", "/repo/load.ts")];
    });
    expect(await lookupSymbols("/failing", ["load"]).get("load")).toEqual([]);
    fails = false;
    expect(await lookupSymbols("/failing", ["load"]).get("load")).toHaveLength(1);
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

describe("conversation context and parent-folder narrowing", () => {
  const user = (text: string, attachments: string[] = []): AgentEntry => ({
    type: "user",
    text,
    attachments,
    steered: false,
  });
  const tool = (opts: { locations?: string[]; diffs?: string[]; command?: string; title?: string }): AgentEntry => ({
    type: "tool",
    id: "t",
    kind: opts.command ? "execute" : "read",
    title: opts.title ?? "",
    status: "completed",
    locations: opts.locations ?? [],
    output: null,
    diffs: (opts.diffs ?? []).map((path) => ({ path, added: 1, removed: 0 })),
    command: opts.command ?? null,
  });

  it("extracts folder hints, cd, and git -C targets", () => {
    expect(folderPathHint("openidea-iroh-p2p/", "/all")).toBe("/all/openidea-iroh-p2p");
    expect(folderPathHint(".local/wt-foo/src", "/all")).toBe("/all/.local/wt-foo/src");
    expect(folderPathHint("bi-stream", "/all")).toBeNull();
    expect(extractCommandPaths("cd openidea-iroh-p2p && cargo test", "/all")).toEqual(["/all/openidea-iroh-p2p"]);
    expect(extractCommandPaths("git -C /all/openidea-web-tabs status", "/all")).toEqual(["/all/openidea-web-tabs"]);
  });

  it("partitions context paths into current turn and recent prior turns newest first", () => {
    const entries: AgentEntry[] = [
      user("Inspect `openidea/src/old.rs`"),
      tool({ locations: ["/all/openidea/src/old.rs"] }),
      { type: "agent", text: "Done inspecting." },
      user("Fix PR in openidea-iroh-p2p", ["openidea-iroh-p2p/Cargo.toml"]),
      tool({ command: "git -C openidea-iroh-p2p diff", diffs: ["openidea-iroh-p2p/src-tauri/src/quinn.rs"] }),
      { type: "agent", text: "Run `sync_plugin_packages`." },
    ];
    expect(conversationContextTiers(entries, 5, "/all")).toEqual({
      currentTurn: [
        [
          "/all/openidea-iroh-p2p/src-tauri/src/quinn.rs",
          "/all/openidea-iroh-p2p",
          "/all/openidea-iroh-p2p/Cargo.toml",
        ],
      ],
      priorTurns: [["/all/openidea/src/old.rs"]],
    });
  });

  it("narrows parent-folder lookup roots to active nested repos while respecting hidden worktrees", () => {
    const plan = symbolLookupPlan({ cwd: "/all", taskProjectRoot: "/all", isolation: "local", windowRoot: "/all" });
    const repos = ["/all/openidea", "/all/openidea-iroh-p2p", "/all/openidea-web-tabs"];

    // Active repo in current turn (+ loose file directly in `/all`) scopes the query directly.
    expect(
      contextLookupRoots(
        plan,
        "/all",
        [],
        { currentTurn: [["/all/notes.md", "/all/openidea-iroh-p2p/src-tauri/src/quinn.rs"]], priorTurns: [] },
        repos,
      ),
    ).toEqual(["/all/openidea-iroh-p2p"]);

    // No paths in current turn -> uses most recent prior turn's repo.
    expect(
      contextLookupRoots(
        plan,
        "/all",
        [],
        {
          currentTurn: [],
          priorTurns: [["/all/openidea-iroh-p2p/src-tauri/src/quinn.rs"], ["/all/openidea/src/a.rs"]],
        },
        repos,
      ),
    ).toEqual(["/all/openidea-iroh-p2p"]);

    // Current turn in a hidden/unlisted worktree must NOT fall back to an older turn's VCS repo.
    expect(
      contextLookupRoots(
        plan,
        "/all",
        [],
        {
          currentTurn: [["/all/.local/wt-fix/src-tauri/src/quinn.rs"]],
          priorTurns: [["/all/openidea-iroh-p2p/src-tauri/src/quinn.rs"]],
        },
        repos,
      ),
    ).toEqual(["/all"]);

    // Single-repo project keeps its normal lookup root.
    const singlePlan = symbolLookupPlan({ cwd: "/repo", windowRoot: "/repo" });
    expect(
      contextLookupRoots(singlePlan, "/repo", ["/repo/src/a.ts"], { currentTurn: [], priorTurns: [] }, ["/repo"]),
    ).toEqual(["/repo"]);
  });

  it("narrows duplicate sibling checkouts via VCS roots and suffix inference without collapsing a single repo", () => {
    const ref = symbolRef("sync_plugin_packages")!;
    const candidates = [
      symbol("sync_plugin_packages", "/all/.dogfood-worktree/src-tauri/src/remote_dev.rs", "function"),
      symbol("sync_plugin_packages", "/all/.local/wt-fix/src-tauri/src/remote_dev.rs", "function"),
      symbol("sync_plugin_packages", "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs", "function"),
      symbol("sync_plugin_packages", "/all/openidea/src-tauri/src/remote_dev.rs", "function"),
    ];
    const repos = ["/all/openidea", "/all/openidea-iroh-p2p"];

    // Known VCS repo in reply or turn context wins.
    expect(
      symbolTargets(ref, candidates, [], "/all", {
        tiers: [["/all/openidea-iroh-p2p/src-tauri/src/quinn.rs"]],
        repoRoots: repos,
      }).map((s) => s.path),
    ).toEqual(["/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs"]);

    // Hidden worktree not in vcsRoots narrows via duplicate-checkout suffix inference and beats prior turn's repo.
    expect(
      symbolTargets(ref, candidates, [], "/all", {
        tiers: [["/all/.local/wt-fix/src/features/agents/symbolLinks.ts"], ["/all/openidea/src/main.rs"]],
        repoRoots: repos,
      }).map((s) => s.path),
    ).toEqual(["/all/.local/wt-fix/src-tauri/src/remote_dev.rs"]);

    // In a single repo, touching an unrelated sibling file does NOT hide genuine multiple definitions.
    const singleRepoViews = [symbol("BarView", "/repo/src/bar.ts"), symbol("BarView", "/repo/web/bar.ts")];
    expect(
      symbolTargets(symbolRef("BarView")!, singleRepoViews, [], "/repo", {
        tiers: [["/repo/src/other.ts"]],
        repoRoots: ["/repo"],
      }).map((s) => s.path),
    ).toEqual(["/repo/src/bar.ts", "/repo/web/bar.ts"]);

    // Touching the exact file in the current turn DOES prefer that file.
    expect(
      symbolTargets(symbolRef("BarView")!, singleRepoViews, [], "/repo", {
        tiers: [["/repo/web/bar.ts"]],
        repoRoots: ["/repo"],
      }).map((s) => s.path),
    ).toEqual(["/repo/web/bar.ts"]);
  });

  it("caches vcsRoots per window root and invalidates on projectRootsChanged / vcsChanged", async () => {
    let calls = 0;
    mockWindows("main");
    mockIPC((cmd) => {
      if (cmd !== "vcs_roots") return null;
      calls++;
      return [{ root: "/all/openidea", unavailable: false }];
    });
    expect(await lookupRepoRoots("/all")).toEqual(["/all/openidea"]);
    expect(await lookupRepoRoots("/all")).toEqual(["/all/openidea"]);
    expect(calls).toBe(1);

    emitLocalIdeEvent({ type: "vcsChanged", root: "/all/openidea" });
    expect(await lookupRepoRoots("/all")).toEqual(["/all/openidea"]);
    expect(calls).toBe(1);

    emitLocalIdeEvent({ type: "vcsChanged", root: "/all" });
    expect(await lookupRepoRoots("/all")).toEqual(["/all/openidea"]);
    expect(calls).toBe(2);

    emitLocalIdeEvent({ type: "projectRootsChanged", root: "/all" });
    expect(await lookupRepoRoots("/all")).toEqual(["/all/openidea"]);
    expect(calls).toBe(3);
  });
});
