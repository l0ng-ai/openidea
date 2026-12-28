import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applySyncProgress, finishSyncRun, startSyncRun, useBuildSync } from "./buildSync";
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
  useBuildSync.setState({ run: null });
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
