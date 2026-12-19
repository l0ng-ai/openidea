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
});
