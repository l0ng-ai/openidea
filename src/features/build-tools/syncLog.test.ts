import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  MAX_SYNC_LOG_LINES,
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
  expect(log()).toEqual({ lines: [], running: true, failed: false });
  vi.advanceTimersByTime(100);
  expect(log()?.lines).toEqual(["> Configure project :app", "BUILD SUCCESSFUL"]);
});

it("keeps the last lines of a long reload", () => {
  startSyncLog("gradle");
  for (let i = 0; i < MAX_SYNC_LOG_LINES + 5; i++) appendSyncLog("gradle", `line ${i}`);
  endSyncLog("gradle", false);
  const lines = log()!.lines;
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
  expect(log()).toMatchObject({ running: false, failed: true, lines: ["FAILURE: Build failed"] });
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
  expect(useSyncLog.getState().logs.maven?.lines).toEqual(["[INFO] Building core"]);
});
