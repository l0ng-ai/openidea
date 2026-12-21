/**
 * The last Gradle sync, build by build, as the Build tool window's Sync tab shows it (IDEA's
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
  /** Every line of the sync, all builds together. */
  lines: string[];
  /** Why the sync could not run at all (no build linked any more, the backend refused). */
  error: string | null;
}

/** Lines kept per build and for the whole sync; a long sync drops its oldest ones. */
export const MAX_SYNC_LINES = 10_000;
/** Lines reach the view at most this often while a sync prints them. */
const FLUSH_MS = 100;

export const useBuildSync = create<{ run: SyncRun | null }>(() => ({ run: null }));

let nextId = 1;
/** Lines not yet in the store: the whole sync's, then each build's. */
let pending: { all: string[]; byBuild: Map<string, string[]> } = { all: [], byBuild: new Map() };
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const capped = (lines: string[], more: string[]) => {
  const next = lines.concat(more);
  return next.length > MAX_SYNC_LINES ? next.slice(next.length - MAX_SYNC_LINES) : next;
};

function updateRun(id: number, change: (run: SyncRun) => SyncRun) {
  useBuildSync.setState((s) => (s.run?.id === id ? { run: change(s.run) } : s));
}

function updateBuild(run: SyncRun, dir: string, change: (build: SyncBuild) => SyncBuild): SyncRun {
  const builds = run.builds.map((b) => (b.dir === dir ? change(b) : b));
  return { ...run, builds };
}

function flush(id: number) {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  const { all, byBuild } = pending;
  pending = { all: [], byBuild: new Map() };
  if (!all.length) return;
  updateRun(id, (run) => ({
    ...run,
    lines: capped(run.lines, all),
    builds: run.builds.map((b) => {
      const more = byBuild.get(b.dir);
      return more ? { ...b, lines: capped(b.lines, more) } : b;
    }),
  }));
}

/** Starts a new sync, replacing the last one; returns its id for the calls below. */
export function startSyncRun(title: string): number {
  const id = nextId++;
  pending = { all: [], byBuild: new Map() };
  useBuildSync.setState({
    run: { id, title, status: "running", startedAt: Date.now(), durationMs: null, builds: [], lines: [], error: null },
  });
  return id;
}

const finishedSteps = (steps: SyncStep[]) => steps.map((s) => (s.done ? s : { ...s, done: true }));

/** One message of the sync's progress channel. */
export function applySyncProgress(id: number, p: SyncProgress) {
  if (useBuildSync.getState().run?.id !== id) return;
  const event = p.event;
  if (event?.kind === "started" && p.build != null) {
    // A line the build printed before it started is not its own: write those first.
    flush(id);
    const build: SyncBuild = {
      dir: p.build,
      name: event.name || p.build,
      status: "running",
      durationMs: null,
      steps: [],
      failures: [],
      lines: [],
    };
    // A build synced again in the same run (Reload of every build twice) starts over.
    updateRun(id, (run) => ({ ...run, builds: [...run.builds.filter((b) => b.dir !== build.dir), build] }));
  }
  if (p.line != null) {
    pending.all.push(p.line);
    if (p.build != null) {
      const lines = pending.byBuild.get(p.build) ?? [];
      lines.push(p.line);
      pending.byBuild.set(p.build, lines);
    }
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
  flush(id);
  updateRun(id, (run) => {
    const builds = run.builds.map((b) =>
      b.status === "running" ? { ...b, status: "cancelled" as const, steps: finishedSteps(b.steps) } : b,
    );
    const failed = !!end.error || builds.some((b) => b.status === "failed");
    const cancelled = end.cancelled || builds.some((b) => b.status === "cancelled");
    const status: SyncRunStatus = failed ? "failed" : cancelled ? "cancelled" : "success";
    return { ...run, builds, status, error: end.error ?? null, durationMs: Date.now() - run.startedAt };
  });
}
