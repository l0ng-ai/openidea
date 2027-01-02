import { describe, expect, it } from "vitest";
import { TestResults, type TestEvent } from "./index";
import { UnityTestRunEvents, unityTestFilterForPaths, unityTestPath } from "./unity";
import type { UnityTestRun } from "@/platform/ipc";

const run = (over: Partial<UnityTestRun>): UnityTestRun => ({
  mode: "editMode",
  filter: null,
  status: "running",
  summary: { total: 0, passed: 0, failed: 0, skipped: 0, inconclusive: 0 },
  results: [],
  durationMs: 0,
  message: null,
  ...over,
});

describe("Unity test paths and filters", () => {
  it("splits a Unity full name into its class and method, keeping parameter suffixes", () => {
    expect(unityTestPath("Game.Tests.PlayerTests.PlayerMoves")).toEqual(["Game.Tests.PlayerTests", "PlayerMoves"]);
    expect(unityTestPath("Game.Tests.PlayerTests.PlayerMoves(1)")).toEqual([
      "Game.Tests.PlayerTests",
      "PlayerMoves(1)",
    ]);
    expect(unityTestPath("PlayerTests.PlayerMoves")).toEqual(["PlayerTests", "PlayerMoves"]);
    expect(unityTestPath("PlayerMoves")).toEqual(["PlayerMoves"]);
  });

  it.each([
    ['Game.LevelTests("a.b").Loads', 'Game.LevelTests("a.b")', "Loads"],
    ['Game.LevelTests("a.b").Loads("c.d",1.5f)', 'Game.LevelTests("a.b")', 'Loads("c.d",1.5f)'],
    ['LevelTests("a) \\"b.c").Loads', 'LevelTests("a) \\"b.c")', "Loads"],
    ['Game.LevelTests("C:\\").Loads("x.y")', 'Game.LevelTests("C:\\")', 'Loads("x.y")'],
    ['Game.LevelTests("a"b.c",2).Loads', 'Game.LevelTests("a"b.c",2)', "Loads"],
    ["Game.LevelTests('(').Loads", "Game.LevelTests('(')", "Loads"],
    ["Game.LevelTests(1.5f)+Boss(2).Loads", "Game.LevelTests(1.5f)+Boss(2)", "Loads"],
    ["Game.LevelTests<Int32>(1).Loads", "Game.LevelTests<Int32>(1)", "Loads"],
    // Arguments and names of a test alone.
    ['Game.LevelTests.Loads("a.b")', "Game.LevelTests", 'Loads("a.b")'],
    ['Game.LevelTests.Loads(").x")', "Game.LevelTests", 'Loads(").x")'],
    ["Game.LevelTests.adds (1.5) to 2.5", "Game.LevelTests", "adds (1.5) to 2.5"],
    ["Game.LevelTests.it's (a.b", "Game.LevelTests", "it's (a.b"],
  ])("keeps the arguments of a parameterized class with the class: %s", (name, cls, method) => {
    expect(unityTestPath(name)).toEqual([cls, method]);
  });

  it("derives the Unity testName filter for one test, a class or several tests", () => {
    expect(unityTestFilterForPaths([["Game.Tests.PlayerTests", "PlayerDies"]])).toBe(
      "Game.Tests.PlayerTests.PlayerDies",
    );
    expect(unityTestFilterForPaths([["Game.Tests.PlayerTests"]])).toBe("Game.Tests.PlayerTests");
    expect(
      unityTestFilterForPaths([
        ["Game.Tests.PlayerTests", "PlayerMoves"],
        ["Game.Tests.PlayerTests", "PlayerDies"],
      ]),
    ).toBe("Game.Tests.PlayerTests");
    expect(unityTestFilterForPaths([])).toBeNull();
  });

  it("never leaves out a selected test", () => {
    const filter = (names: string[], current?: string) => unityTestFilterForPaths(names.map(unityTestPath), current);
    expect(filter(["Game.HitTests.Miss", "Game.BagTests.Full"])).toBe("Game.");
    expect(filter(["PlayerTests.Dies", "PlatformTests.Falls"])).toBe("Pla");
    expect(filter(["LevelTests(1).Loads", "LevelTests(2).Loads"])).toBe("LevelTests(");
    expect(filter(["Game.Outer.Runs", "Game.Outer+Inner.Runs"])).toBe("Game.Outer");
    expect(unityTestFilterForPaths([["Game.HitTests"], ["Game.HitTests", "Miss"]])).toBe("Game.HitTests");
    // One filter can't name both: the whole suite runs, or what the configuration's own filter selects.
    const apart = ["Combat.HitTests.Miss", "Items.BagTests.Full"];
    expect(filter(apart)).toBe("");
    expect(filter(apart, " tests. ")).toBe("tests.");
    expect(filter(apart, "Combat")).toBe("");
    expect(filter(["Alpha.UI.Menu.Opens", "Assets.UI.Hud.Draws"], ".UI.")).toBe(".UI.");
    expect(filter(['L("\u{1f600}").Loads', 'L("\u{1f603}").Loads'])).toBe('L("');
    expect(filter(["MenuTests.Opens", "MenuTests.Closes"], "Tests")).toBe("MenuTests");
    // A longer filter isn't a narrower one, unless it has the shared part in it.
    expect(filter(["UI.MenuTests.Opens", "UI.HudTests.Draws"], "Tests")).toBe("UI.");
    expect(filter(["UI.MenuTests.Opens", "UI.MenuBarTests.Draws"], "Game.UI.Menu")).toBe("UI.Menu");
    expect(filter(["Game.UI.HudTests.Draws", "Game.Up.HudTests.Draws"], "game.u")).toBe("game.u");
  });
});

describe("UnityTestRunEvents", () => {
  it("applies partial results as they arrive and does not duplicate tests or failure output", () => {
    const events = new UnityTestRunEvents("/Game");
    const first = events.apply(
      run({
        results: [
          {
            fullName: "Game.Tests.PlayerTests.PlayerMoves",
            status: "passed",
            durationMs: 25,
            message: null,
            stackTrace: null,
            location: null,
          },
        ],
      }),
    );
    expect(first).toEqual([
      { type: "start", path: ["Game.Tests.PlayerTests", "PlayerMoves"] },
      { type: "result", path: ["Game.Tests.PlayerTests", "PlayerMoves"], status: "passed", durationMs: 25 },
    ]);
    const tree = new TestResults();
    tree.apply(first);
    expect(tree.counts()).toMatchObject({ passed: 1, failed: 0, total: 1 });

    const failed = {
      fullName: "Game.Tests.PlayerTests.PlayerDies",
      status: "failed" as const,
      durationMs: 50,
      message: "Expected true\nExpected: True",
      stackTrace: "Game.Tests.PlayerTests.PlayerDies () (at Assets/Tests/PlayerTests.cs:42)",
      location: { file: "/Game/Assets/Tests/PlayerTests.cs", line: 42, column: 1 },
    };
    const progress = events.apply(
      run({
        results: [
          {
            fullName: "Game.Tests.PlayerTests.PlayerMoves",
            status: "passed",
            durationMs: 25,
            message: null,
            stackTrace: null,
            location: null,
          },
          failed,
        ],
      }),
    );
    expect(progress.some((e: TestEvent) => e.type === "end")).toBe(false);
    expect(progress.filter((e) => e.type === "result")).toHaveLength(1);
    expect(progress).toContainEqual({
      type: "location",
      path: ["Game.Tests.PlayerTests", "PlayerDies"],
      location: { path: "Assets/Tests/PlayerTests.cs", line: 42, col: 1, resolve: "path" },
    });
    // A later snapshot with the same failure and a refined duration repeats neither results nor output lines.
    const completed = events.apply(
      run({
        status: "completed",
        durationMs: 75,
        summary: { total: 2, passed: 1, failed: 1, skipped: 0, inconclusive: 0 },
        results: [
          {
            fullName: "Game.Tests.PlayerTests.PlayerMoves",
            status: "passed",
            durationMs: 25,
            message: null,
            stackTrace: null,
            location: null,
          },
          { ...failed, durationMs: 60 },
        ],
      }),
    );
    expect(completed.filter((e) => e.type === "output")).toHaveLength(0);
    expect(completed).toContainEqual({
      type: "result",
      path: ["Game.Tests.PlayerTests", "PlayerDies"],
      status: "failed",
      durationMs: 60,
    });
    expect(completed).toContainEqual({ type: "summary", passed: 1, failed: 1, skipped: 0, durationMs: 75 });
    expect(completed.at(-1)).toEqual({ type: "end" });

    tree.apply(progress);
    tree.apply(completed);
    expect(tree.counts()).toMatchObject({ passed: 1, failed: 1, total: 2 });
    const node = tree.node(["Game.Tests.PlayerTests", "PlayerDies"]);
    expect(node.output).toEqual([
      "Expected true",
      "Expected: True",
      "Game.Tests.PlayerTests.PlayerDies () (at Assets/Tests/PlayerTests.cs:42)",
    ]);
  });

  it("prints lines that a failure repeats, once per run", () => {
    const events = new UnityTestRunEvents(null);
    const failed = (message: string, stackTrace: string) =>
      run({
        results: [{ fullName: "A.B", status: "failed", durationMs: 1, message, stackTrace, location: null }],
      });
    const lines = (snapshot: UnityTestRun) =>
      events.apply(snapshot).flatMap((e) => (e.type === "output" ? e.line : []));
    expect(lines(failed("- a\n- b\n- a", "at Walk ()\nat Walk ()"))).toEqual([
      "- a",
      "- b",
      "- a",
      "at Walk ()",
      "at Walk ()",
    ]);
    expect(lines(failed("- a\n- b\n- a", "at Walk ()\nat Walk ()"))).toEqual([]);
    expect(lines(failed("- a\n- b\n- a", "at Walk ()\nat Walk ()\nat Walk ()"))).toEqual(["at Walk ()"]);
  });
});
