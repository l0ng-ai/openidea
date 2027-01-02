import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  applySyncProgress,
  finishSyncRun,
  MAX_SYNC_CHARS,
  MAX_SYNC_LINES,
  retainSyncBuilds,
  startSyncRun,
  useBuildSync,
} from "./buildSync";
import type { BuildSyncEvent, SyncProgress } from "./ipc";

const progress = (p: Partial<SyncProgress>): SyncProgress => ({
  message: "",
  fraction: null,
  line: null,
  build: null,
  event: null,
  ...p,
});
const event = (build: string, e: BuildSyncEvent) => progress({ build, event: e });
const line = (build: string | null, text: string) => progress({ build, line: text });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  retainSyncBuilds(null);
});

it("splits the output lines the backend sends in one message", () => {
  const id = startSyncRun("mod");
  applySyncProgress(id, event("app", { kind: "started", name: "app", startedAtMs: 1 }));
  applySyncProgress(id, line("app", "> Task :tasks\n\nBUILD SUCCESSFUL in 1s"));
  applySyncProgress(id, line("app", "1 actionable task: 1 executed"));
  finishSyncRun(id);
  const run = useBuildSync.getState().run!;
  const lines = ["> Task :tasks", "", "BUILD SUCCESSFUL in 1s", "1 actionable task: 1 executed"];
  expect(run.lines).toEqual(lines);
  expect(run.builds[0]!.lines).toEqual(lines);
});

it("keeps each linked build's steps, output and failures apart", () => {
  const id = startSyncRun("mod");
  applySyncProgress(id, line(null, "a line before any build"));
  applySyncProgress(id, event("legacy", { kind: "started", name: "mod-1.7.10", startedAtMs: 1 }));
  applySyncProgress(
    id,
    progress({
      build: "legacy",
      message: "Loading Gradle tasks",
      event: { kind: "step", title: "Loading Gradle tasks" },
    }),
  );
  applySyncProgress(id, {
    ...line("legacy", "> Configure project :"),
    event: { kind: "step", title: "Configure project :" },
  });
  applySyncProgress(id, event("legacy", { kind: "finished", durationMs: 1200, outcome: { status: "succeeded" } }));
  applySyncProgress(id, event("modern", { kind: "started", name: "mod-1.12.2", startedAtMs: 2 }));
  applySyncProgress(id, line("modern", "FAILURE: Build failed with an exception."));
  const failure = { cause: "Dependency requires at least JVM runtime version 25.", detail: "A problem…", hint: null };
  applySyncProgress(
    id,
    event("modern", { kind: "finished", durationMs: 800, outcome: { status: "failed", failures: [failure] } }),
  );
  finishSyncRun(id);
  const run = useBuildSync.getState().run!;
  expect(run.status).toBe("failed");
  expect(run.lines).toEqual([
    "a line before any build",
    "> Configure project :",
    "FAILURE: Build failed with an exception.",
  ]);
  const [legacy, modern] = run.builds;
  expect(legacy).toMatchObject({
    dir: "legacy",
    name: "mod-1.7.10",
    status: "success",
    durationMs: 1200,
    failures: [],
  });
  expect(legacy!.steps).toEqual([
    { title: "Loading Gradle tasks", done: true },
    { title: "Configure project :", done: true },
  ]);
  expect(legacy!.lines).toEqual(["> Configure project :"]);
  expect(modern).toMatchObject({
    status: "failed",
    failures: [failure],
    lines: ["FAILURE: Build failed with an exception."],
  });
});

it("keeps the last sync of each build across separate reloads", () => {
  const failure = { cause: "Missing settings", detail: "billing is missing its settings", hint: null };
  function sync(build: string, text: string) {
    const id = startSyncRun("repro");
    applySyncProgress(id, event(build, { kind: "started", name: build, startedAtMs: 1 }));
    applySyncProgress(id, line(build, text));
    applySyncProgress(
      id,
      event(build, {
        kind: "finished",
        durationMs: 10,
        outcome: build === "billing" ? { status: "failed", failures: [failure] } : { status: "succeeded" },
      }),
    );
    finishSyncRun(id);
  }

  sync("billing", "failed");
  sync("catalog", "old");
  sync("orders", "done");
  expect(useBuildSync.getState().run!.builds.map((b) => b.dir)).toEqual(["billing", "catalog", "orders"]);
  sync("catalog", "new");
  const run = useBuildSync.getState().run!;
  expect(run.status).toBe("failed");
  expect(run.builds.find((b) => b.dir === "billing")?.failures).toEqual([failure]);
  expect(run.builds.find((b) => b.dir === "catalog")?.lines).toEqual(["new"]);
  expect(run.lines).toEqual(["failed", "done", "new"]);
});

it("drops the oldest output across builds without dropping a failure", () => {
  const id = startSyncRun("mod");
  const failure = { cause: "Missing settings", detail: "Missing settings", hint: null };
  applySyncProgress(id, event("a", { kind: "started", name: "a", startedAtMs: 1 }));
  applySyncProgress(id, line("a", "old"));
  applySyncProgress(id, line("a", "keep"));
  applySyncProgress(
    id,
    event("a", { kind: "finished", durationMs: 1, outcome: { status: "failed", failures: [failure] } }),
  );
  finishSyncRun(id);

  const next = startSyncRun("mod");
  applySyncProgress(next, event("b", { kind: "started", name: "b", startedAtMs: 2 }));
  applySyncProgress(next, line("b", "x".repeat(MAX_SYNC_CHARS - 4)));
  vi.advanceTimersByTime(100);
  const run = useBuildSync.getState().run!;
  expect(run.builds[0]).toMatchObject({ lines: ["keep"], failures: [failure] });
  expect(run.lines.map((l) => l.length)).toEqual([4, MAX_SYNC_CHARS - 4]);
  for (let i = 0; i < 2 * MAX_SYNC_LINES; i++) applySyncProgress(next, line("b", String(i)));
  finishSyncRun(next);
  const done = useBuildSync.getState().run!;
  expect(done.lines).toHaveLength(MAX_SYNC_LINES);
  expect(done.lines[0]).toBe(String(MAX_SYNC_LINES));
  expect(done.builds[0]).toMatchObject({ lines: [], failures: [failure] });
  expect(done.builds[1]!.lines).toEqual(done.lines);
});

it("ignores pending and late progress for a removed build", () => {
  const id = startSyncRun("mod");
  const started = event("a", { kind: "started", name: "a", startedAtMs: 1 });
  applySyncProgress(id, started);
  applySyncProgress(id, line("a", "pending"));
  retainSyncBuilds(new Set(["b"]));
  applySyncProgress(id, started);
  applySyncProgress(id, line("a", "late"));
  applySyncProgress(id, event("b", { kind: "started", name: "b", startedAtMs: 2 }));
  applySyncProgress(id, line("b", "kept"));
  finishSyncRun(id, { cancelled: true });
  applySyncProgress(id, line("b", "after cancellation"));
  vi.advanceTimersByTime(100);
  const run = useBuildSync.getState().run!;
  expect(run.builds.map((b) => b.dir)).toEqual(["b"]);
  expect(run.lines).toEqual(["kept"]);
});

it("clears the Sync tab when the only running build disappears and another has never synced", () => {
  const id = startSyncRun("repro");
  applySyncProgress(id, event("billing", { kind: "started", name: "billing", startedAtMs: 1 }));
  applySyncProgress(id, line("billing", "pending"));
  retainSyncBuilds(new Set(["catalog"]));
  finishSyncRun(id, { cancelled: true });
  vi.advanceTimersByTime(100);
  expect(useBuildSync.getState().run).toBeNull();
});

it("flushes output lines in batches while a build runs", () => {
  const id = startSyncRun("mod");
  applySyncProgress(id, event("", { kind: "started", name: "mod", startedAtMs: 1 }));
  applySyncProgress(id, line("", "one"));
  applySyncProgress(id, line("", "two"));
  expect(useBuildSync.getState().run!.builds[0]!.lines).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(useBuildSync.getState().run!.builds[0]!.lines).toEqual(["one", "two"]);
});

it("ends as cancelled or with the error that stopped the sync", () => {
  const stopped = startSyncRun("mod");
  applySyncProgress(stopped, event("", { kind: "started", name: "mod", startedAtMs: 1 }));
  applySyncProgress(
    stopped,
    progress({ build: "", message: "Loading Gradle tasks", event: { kind: "step", title: "Loading Gradle tasks" } }),
  );
  finishSyncRun(stopped, { cancelled: true });
  let run = useBuildSync.getState().run!;
  expect(run.status).toBe("cancelled");
  expect(run.builds[0]).toMatchObject({ status: "cancelled", steps: [{ title: "Loading Gradle tasks", done: true }] });

  const refused = startSyncRun("mod");
  finishSyncRun(refused, { error: "Build project is no longer linked" });
  run = useBuildSync.getState().run!;
  expect(run).toMatchObject({ status: "failed", error: "Build project is no longer linked", builds: [] });
  // Progress of a sync that a newer one replaced is dropped.
  applySyncProgress(stopped, line("", "late"));
  vi.advanceTimersByTime(100);
  expect(useBuildSync.getState().run!.lines).toEqual([]);
});
