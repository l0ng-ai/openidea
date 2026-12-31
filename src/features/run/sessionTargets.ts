import { compoundChildren } from "./configs";
import type { RunConfig } from "@/platform/ipc";
import { sameRunInstance } from "@/workbench/flutterDevices";
import type { DebugRunSession } from "@/workbench/contributions";
import { rerunSession, sessionsOf, stopSession, useRun, type RunSession, isLive } from "./store";

/** Selection, never tool-window focus or an unrelated process, determines the primary target. */
export function selectedTarget(
  selectedId: string | null,
  runs: RunSession[],
  debug: DebugRunSession[],
  /** The configuration about to run: only its own instance (its Flutter device) is a target. */
  instance?: RunConfig,
) {
  const candidates = [
    ...runs
      .filter((s) => isLive(s) && s.config.id === selectedId && (!instance || sameRunInstance(s.config, instance)))
      .map((s) => ({
        runSession: s.id,
        name: s.config.name,
        startedAt: s.startedAt,
        debug: false,
        paused: false,
        status: s.status,
        rerun: () => rerunSession(s.id),
        stop: () => void stopSession(s.id),
        resume: () => {},
      })),
    ...debug
      .filter(
        (s) =>
          s.configId != null &&
          s.configId === selectedId &&
          (!instance || !s.config || sameRunInstance(s.config, instance)),
      )
      .map((s) => ({ ...s, runSession: null, debug: true })),
  ];
  return candidates.sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
}

export function compoundTargets(config: RunConfig | undefined, runs: RunSession[], debug: DebugRunSession[]) {
  if (config?.kind !== "compound") return [];
  const ids = new Set(compoundChildren(config, useRun.getState().configs).map((c) => c.id));
  return [
    ...sessionsOf(config, runs).map((s) => ({ status: s.status, stop: () => void stopSession(s.id) })),
    ...debug.filter((s) => s.configId != null && ids.has(s.configId)),
  ];
}
