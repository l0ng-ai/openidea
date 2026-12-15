/**
 * What the build tool printed during the last Maven / Gradle reload, shown under the banner of
 * its tool window: a reload takes a while and its progress line says little.
 */
import { create } from "zustand";
import type { BuildTool } from "@/platform/ipc";

/** sbt has no `BuildTool`, but its reload has output of its own. */
export type SyncLogKey = BuildTool | "sbt";

/** Lines kept per tool; a long reload drops its oldest ones. */
export const MAX_SYNC_LOG_LINES = 10_000;
/** Lines reach the view at most this often while a reload prints them. */
const FLUSH_MS = 100;

export interface SyncLog {
  lines: string[];
  running: boolean;
  /** The reload ended with an error. */
  failed: boolean;
}

interface SyncLogState {
  logs: Partial<Record<SyncLogKey, SyncLog>>;
  open: Partial<Record<SyncLogKey, boolean>>;
}

export const useSyncLog = create<SyncLogState>(() => ({ logs: {}, open: {} }));

const pending = new Map<SyncLogKey, string[]>();
let timer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  clearTimeout(timer);
  timer = undefined;
  if (!pending.size) return;
  const added = new Map(pending);
  pending.clear();
  useSyncLog.setState((s) => {
    const logs = { ...s.logs };
    for (const [tool, lines] of added) {
      const log = logs[tool];
      if (!log) continue;
      const all = log.lines.length ? log.lines.concat(lines) : lines;
      logs[tool] = { ...log, lines: all.length > MAX_SYNC_LOG_LINES ? all.slice(-MAX_SYNC_LOG_LINES) : all };
    }
    return { logs };
  });
}

/** A reload of `tool` starts: the previous output is replaced. */
export function startSyncLog(tool: SyncLogKey) {
  flush();
  useSyncLog.setState((s) => ({ logs: { ...s.logs, [tool]: { lines: [], running: true, failed: false } } }));
}

export function appendSyncLog(tool: SyncLogKey, line: string) {
  const lines = pending.get(tool);
  if (lines) lines.push(line);
  else pending.set(tool, [line]);
  timer ??= setTimeout(flush, FLUSH_MS);
}

/** The reload ended; the output opens by itself when it failed. */
export function endSyncLog(tool: SyncLogKey, failed: boolean) {
  flush();
  useSyncLog.setState((s) => {
    const log = s.logs[tool];
    if (!log) return s;
    return {
      logs: { ...s.logs, [tool]: { ...log, running: false, failed } },
      open: failed ? { ...s.open, [tool]: true } : s.open,
    };
  });
}

export function setSyncLogOpen(tool: SyncLogKey, open: boolean) {
  useSyncLog.setState((s) => ({ open: { ...s.open, [tool]: open } }));
}

/** For tests and project switches. */
export function resetSyncLogs() {
  flush();
  useSyncLog.setState({ logs: {}, open: {} });
}
