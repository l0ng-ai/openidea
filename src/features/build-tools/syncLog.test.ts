import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  MAX_SYNC_LOG_LINES,
  MAX_SYNC_LOG_CHARS,
  appendSyncLog,
  endSyncLog,
  resetSyncLogs,
  setSyncLogOpen,
  startSyncLog,
  useSyncLog,
} from "./syncLog";

beforeEach(() => {
  vi.useFakeTimers();
  resetSyncLogs();
});
afterEach(() => {
  vi.useRealTimers();
  resetSyncLogs();
});

const log = () => useSyncLog.getState().logs.gradle;

it("collects the lines of a reload and hands them over in batches", () => {
  startSyncLog("gradle");
  appendSyncLog("gradle", "> Configure project :app");
  appendSyncLog("gradle", "BUILD SUCCESSFUL");
  expect(log()).toEqual({ lines: [], dropped: 0, running: true, failed: false });
  vi.advanceTimersByTime(100);
  expect(log()?.lines.map((l) => l.text)).toEqual(["> Configure project :app", "BUILD SUCCESSFUL"]);
});

it("keeps the last lines of a long reload", () => {
  startSyncLog("gradle");
  for (let i = 0; i < MAX_SYNC_LOG_LINES + 5; i++) appendSyncLog("gradle", `line ${i}`);
  endSyncLog("gradle", false);
  const lines = log()!.lines.map((l) => l.text);
  expect(log()!.dropped).toBe(5);
  expect(lines).toHaveLength(MAX_SYNC_LOG_LINES);
  expect(lines[0]).toBe("line 5");
  expect(lines.at(-1)).toBe(`line ${MAX_SYNC_LOG_LINES + 4}`);
});

it("opens the output when the reload failed, and leaves it closed otherwise", () => {
  startSyncLog("gradle");
  endSyncLog("gradle", false);
  expect(useSyncLog.getState().open.gradle).toBeUndefined();
  startSyncLog("gradle");
  appendSyncLog("gradle", "FAILURE: Build failed");
  endSyncLog("gradle", true);
  expect(log()).toMatchObject({ running: false, failed: true, lines: [{ text: "FAILURE: Build failed" }] });
  expect(useSyncLog.getState().open.gradle).toBe(true);
  setSyncLogOpen("gradle", false);
  expect(useSyncLog.getState().open.gradle).toBe(false);
});

it("replaces the previous output when a reload starts and keeps the tools apart", () => {
  startSyncLog("gradle");
  appendSyncLog("gradle", "old");
  startSyncLog("maven");
  appendSyncLog("maven", "[INFO] Building core");
  endSyncLog("maven", false);
  startSyncLog("gradle");
  expect(log()?.lines).toEqual([]);
  expect(useSyncLog.getState().logs.maven?.lines).toEqual([{ text: "[INFO] Building core" }]);
});

it("bounds long lines between flushes and keeps the failure at the tail", () => {
  startSyncLog("gradle");
  const chunk = "x".repeat(MAX_SYNC_LOG_CHARS / 2);
  appendSyncLog("gradle", chunk);
  appendSyncLog("gradle", chunk);
  vi.advanceTimersByTime(100);
  const first = log();
  appendSyncLog("gradle", chunk);
  appendSyncLog("gradle", "failure");
  endSyncLog("gradle", true);
  expect(first?.lines.map((l) => l.text)).toEqual([chunk, chunk]);
  expect(log()?.lines.map((l) => l.text)).toEqual([chunk, "failure"]);
  expect(log()?.dropped).toBe(2);
});

it("discards a pending batch when switching projects", () => {
  startSyncLog("maven");
  appendSyncLog("maven", "previous project");
  resetSyncLogs();
  startSyncLog("maven");
  vi.advanceTimersByTime(100);
  expect(useSyncLog.getState().logs.maven?.lines).toEqual([]);
});
