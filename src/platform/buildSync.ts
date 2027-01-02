/**
 * The last sync of each Gradle build, as the Build tool window's Sync tab shows it (IDEA's
 * Build › Sync). The Gradle tool window's reload writes it from the backend's sync events; the
 * Build tool window reads it. Features don't import each other, so it lives here.
 */
import { create } from "zustand";
import type { BuildSyncFailure, SyncProgress } from "./ipc";

export type SyncRunStatus = "running" | "success" | "failed" | "cancelled";

export interface SyncStep {
  title: string;
  done: boolean;
}

/** One Gradle build of the sync: the root build, a linked or an included build. */
export interface SyncBuild {
  runId: number;
  /** As `GradleModel.dir` names it. */
  dir: string;
  name: string;
  status: SyncRunStatus;
  durationMs: number | null;
  steps: SyncStep[];
  failures: BuildSyncFailure[];
  lines: string[];
}

export interface SyncRun {
  id: number;
  /** The project's name. */
  title: string;
  status: SyncRunStatus;
  startedAt: number;
  durationMs: number | null;
  builds: SyncBuild[];
  /** A new failure or a Show in Build request. No directory means the sync itself. */
  reveal?: { dir?: string };
  /** Every line of the sync, all builds together. */
  lines: string[];
  /** Why the sync could not run at all (no build linked any more, the backend refused). */
  error: string | null;
}

/** All builds share one output budget, including messages waiting for the next flush. */
export const MAX_SYNC_LINES = 10_000;
export const MAX_SYNC_CHARS = 2 * 1024 * 1024;
/** Lines reach the view at most this often while a sync prints them. */
const FLUSH_MS = 100;

export const useBuildSync = create<{ run: SyncRun | null }>(() => ({ run: null }));

let nextId = 1;
let output: { dir: string | null; text: string }[] = [];
let first = 0;
let chars = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let linked: Set<string> | null = null;

function stopFlush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}

function clearSyncRun() {
  stopFlush();
  output = [];
  first = chars = 0;
  linked = null;
  useBuildSync.setState({ run: null });
}

/** Keep the root and build views in step when older output falls out of the shared buffer. */
function snapshot(builds: SyncBuild[], keep?: (dir: string | null) => boolean) {
  stopFlush();
  if (first) {
    output = output.slice(first);
    first = 0;
  }
  if (keep) {
    output = output.filter(({ dir }) => keep(dir));
    chars = output.reduce((sum, line) => sum + line.text.length, 0);
  }
  const next = builds.map((b) => ({ ...b, lines: [] as string[] }));
  const byDir = new Map(next.map((b) => [b.dir, b.lines]));
  const lines = [];
  for (const { dir, text } of output) {
    lines.push(text);
    if (dir !== null) byDir.get(dir)?.push(text);
  }
  return { lines, builds: next };
}

function append(dir: string | null, text: string) {
  if (text.length > MAX_SYNC_CHARS) text = "…" + text.slice(1 - MAX_SYNC_CHARS);
  while (output.length - first === MAX_SYNC_LINES || chars + text.length > MAX_SYNC_CHARS) {
    const dropped = output[first++]!;
    chars -= dropped.text.length;
    dropped.text = "";
  }
  if (first >= MAX_SYNC_LINES) {
    output = output.slice(first);
    first = 0;
  }
  output.push({ dir, text });
  chars += text.length;
}

function updateRun(id: number, change: (run: SyncRun) => SyncRun) {
  useBuildSync.setState((s) => (s.run?.id === id ? { run: change(s.run) } : s));
}

function updateBuild(run: SyncRun, dir: string, change: (build: SyncBuild) => SyncBuild): SyncRun {
  const builds = run.builds.map((b) => (b.dir === dir ? change(b) : b));
  return { ...run, builds };
}

function flush(id: number) {
  if (!flushTimer) return;
  stopFlush();
  updateRun(id, (run) => ({ ...run, ...snapshot(run.builds) }));
}

function syncStatus(builds: SyncBuild[], error: string | null, cancelled = false): SyncRunStatus {
  if (error || builds.some((b) => b.status === "failed")) return "failed";
  return cancelled || builds.some((b) => b.status === "cancelled") ? "cancelled" : "success";
}

/** A model refresh can remove a build while its progress channel is still open. */
export function retainSyncBuilds(dirs: Set<string> | null) {
  if (!dirs?.size) return clearSyncRun();
  const { run } = useBuildSync.getState();
  if (!run) return;
  linked = dirs;
  const builds = run.builds.filter((b) => dirs.has(b.dir));
  if (!builds.length && !run.error && run.status !== "running") return clearSyncRun();
  if (builds.length === run.builds.length) return;
  const kept = snapshot(builds, (dir) => dir === null || dirs.has(dir));
  const status = run.status === "running" ? "running" : syncStatus(builds, run.error);
  const reveal = run.reveal?.dir !== undefined && !dirs.has(run.reveal.dir) ? undefined : run.reveal;
  useBuildSync.setState({ run: { ...run, ...kept, status, reveal } });
}

export function revealSyncBuild(dir?: string) {
  useBuildSync.setState(({ run }) => ({ run: run && { ...run, reveal: { dir } } }));
}

/** A reload replaces each build when Gradle starts it. */
export function startSyncRun(title: string): number {
  const id = nextId++;
  linked = null;
  const previous = useBuildSync.getState().run;
  const builds = previous?.builds.filter((b) => b.status === "success" || b.status === "failed") ?? [];
  const dirs = new Set(builds.map((b) => b.dir));
  const kept = snapshot(builds, (dir) => dir !== null && dirs.has(dir));
  useBuildSync.setState({
    run: { id, title, status: "running", startedAt: Date.now(), durationMs: null, ...kept, error: null },
  });
  return id;
}

const finishedSteps = (steps: SyncStep[]) => steps.map((s) => (s.done ? s : { ...s, done: true }));

/** One message of the sync's progress channel. */
export function applySyncProgress(id: number, p: SyncProgress) {
  const { run } = useBuildSync.getState();
  if (run?.id !== id || run.status !== "running") return;
  if (p.build != null && linked && !linked.has(p.build)) return;
  const event = p.event;
  if (event?.kind === "started" && p.build != null) {
    const build: SyncBuild = {
      runId: id,
      dir: p.build,
      name: event.name || p.build,
      status: "running",
      durationMs: null,
      steps: [],
      failures: [],
      lines: [],
    };
    const builds = [...run.builds.filter((b) => b.dir !== build.dir), build];
    updateRun(id, (run) => ({ ...run, ...snapshot(builds, (dir) => dir !== build.dir) }));
  }
  if (p.line != null) {
    // The backend batches lines into one message.
    for (const text of p.line.split("\n")) append(p.build, text);
    flushTimer ??= setTimeout(() => flush(id), FLUSH_MS);
  }
  if (p.build == null || !event || event.kind === "started") return;
  const dir = p.build;
  if (event.kind === "step") {
    updateRun(id, (run) =>
      updateBuild(run, dir, (b) =>
        b.steps.at(-1)?.title === event.title
          ? b
          : { ...b, steps: [...finishedSteps(b.steps), { title: event.title, done: false }] },
      ),
    );
    return;
  }
  flush(id);
  const outcome = event.outcome;
  const status: SyncRunStatus =
    outcome.status === "succeeded" ? "success" : outcome.status === "failed" ? "failed" : "cancelled";
  updateRun(id, (run) =>
    updateBuild(run, dir, (b) => ({
      ...b,
      status,
      durationMs: event.durationMs,
      steps: finishedSteps(b.steps),
      failures: outcome.status === "failed" ? outcome.failures : [],
    })),
  );
}

/** Ends the sync: cancelled, or with the error that stopped it before it reached a build. */
export function finishSyncRun(id: number, end: { cancelled?: boolean; error?: string | null } = {}) {
  const current = useBuildSync.getState().run;
  if (current?.id !== id || current.status !== "running") return;
  if (!current.builds.length && !end.error && output.length === first) return clearSyncRun();
  flush(id);
  updateRun(id, (run) => {
    const builds = run.builds.map((b) =>
      b.status === "running" ? { ...b, status: "cancelled" as const, steps: finishedSteps(b.steps) } : b,
    );
    const error = end.error ?? null;
    const status = syncStatus(builds, error, end.cancelled);
    // A retained failure still counts towards the status, but only a new one opens Sync.
    const failed = builds.find((b) => b.runId === id && b.status === "failed");
    const reveal = error ? {} : failed ? { dir: failed.dir } : undefined;
    return { ...run, builds, status, error, reveal, durationMs: Date.now() - run.startedAt };
  });
}
