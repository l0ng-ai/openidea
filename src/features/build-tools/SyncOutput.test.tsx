import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SyncOutput } from "./SyncOutput";
import { appendSyncLog, endSyncLog, resetSyncLogs, startSyncLog } from "./syncLog";
import { writeClipboardText } from "@/platform/clipboard";

vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn() }));

afterEach(() => {
  cleanup();
  resetSyncLogs();
});

it("shows the failed reload in the console and copies even unmounted lines", () => {
  startSyncLog("gradle");
  appendSyncLog("gradle", "gradle tasks");
  appendSyncLog("gradle", "FAILURE:\nMissing dependency");
  endSyncLog("gradle", true);
  render(<SyncOutput tool="gradle" />);
  expect(screen.getByRole("log", { name: "Sync Output" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  expect(writeClipboardText).toHaveBeenCalledWith("gradle tasks\nFAILURE:\nMissing dependency");
  fireEvent.click(screen.getByRole("button", { name: "Hide Output" }));
  expect(screen.queryByRole("log")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show Output" }));
  expect(screen.getByRole("log")).toBeInTheDocument();
});
