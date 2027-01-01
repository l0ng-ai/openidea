/**
 * What the build tool printed during the last Maven, Gradle or sbt reload, shown under the banner of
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
  lines: { text: string }[];
  dropped: number;
  running: boolean;
  /** The reload ended with an error. */
  failed: boolean;
}

interface SyncLogState {
  logs: Partial<Record<SyncLogKey, SyncLog>>;
  open: Partial<Record<SyncLogKey, boolean>>;
}

export const useSyncLog = create<SyncLogState>(() => ({ logs: {}, open: {} }));

// Bound the live buffer too: a child can print many lines between two UI updates.
export const MAX_SYNC_LOG_CHARS = 2 * 1024 * 1024;

class SyncBuffer {
  private rows: SyncLog["lines"] = [];
  private chars = 0;
  private first = 0;
  private count = 0;
  dropped = 0;

  append(text: string) {
    if (text.length > MAX_SYNC_LOG_CHARS) text = "…" + text.slice(1 - MAX_SYNC_LOG_CHARS);
    while (this.count === MAX_SYNC_LOG_LINES || this.chars + text.length > MAX_SYNC_LOG_CHARS) {
      this.chars -= this.rows[this.first]!.text.length;
      this.rows[this.first] = { text: "" };
      this.first = (this.first + 1) % MAX_SYNC_LOG_LINES;
      this.dropped++;
      this.count--;
    }
    this.rows[(this.first + this.count) % MAX_SYNC_LOG_LINES] = { text };
    this.chars += text.length;
    this.count++;
  }

  lines() {
    const end = this.first + this.count;
    return end <= MAX_SYNC_LOG_LINES
      ? this.rows.slice(this.first, end)
      : this.rows.slice(this.first).concat(this.rows.slice(0, end - MAX_SYNC_LOG_LINES));
  }
}

const buffers = new Map<SyncLogKey, SyncBuffer>();
const pending = new Set<SyncLogKey>();
let timer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  clearTimeout(timer);
  timer = undefined;
  if (!pending.size) return;
  const added = [...pending];
  pending.clear();
  useSyncLog.setState((s) => {
    const logs = { ...s.logs };
    for (const tool of added) {
      const buffer = buffers.get(tool);
      const log = logs[tool];
      if (log && buffer) logs[tool] = { ...log, lines: buffer.lines(), dropped: buffer.dropped };
    }
    return { logs };
  });
}

/** A reload of `tool` starts: the previous output is replaced. */
export function startSyncLog(tool: SyncLogKey) {
  flush();
  buffers.set(tool, new SyncBuffer());
  useSyncLog.setState((s) => ({
    logs: { ...s.logs, [tool]: { lines: [], dropped: 0, running: true, failed: false } },
  }));
}

export function appendSyncLog(tool: SyncLogKey, line: string) {
  const buffer = buffers.get(tool);
  if (!buffer) return;
  if (line.includes("\n")) {
    for (const part of line.split("\n")) buffer.append(part);
  } else buffer.append(line);
  pending.add(tool);
  timer ??= setTimeout(flush, FLUSH_MS);
}

/** The reload ended; the output opens by itself when it failed. */
export function endSyncLog(tool: SyncLogKey, failed: boolean) {
  flush();
  buffers.delete(tool);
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
  buffers.clear();
  pending.clear();
  flush();
  useSyncLog.setState({ logs: {}, open: {} });
}
