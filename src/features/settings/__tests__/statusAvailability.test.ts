import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { commands, emitLocalIdeEvent, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { isStatusWidgetAvailable } from "@/workbench/statusBarWidgets";
import { indexedExtensions, trackStatusWidgetAvailability } from "../languages/statusAvailability";

vi.mock("@/platform/ipc", { spy: true });

const check = vi.fn(async () => false);
const id = "test.language";
let dispose: () => void;
const indexed = (files: number, indexing = false) =>
  emitLocalIdeEvent({ type: "indexState", indexing, files, symbols: 0 });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.mocked(isTauri).mockReturnValue(true);
  check.mockClear();
  useProject.setState({ project: { root: "/project" } as ProjectInfo });
  dispose = trackStatusWidgetAvailability(id, check);
  await vi.advanceTimersByTimeAsync(0);
});
afterEach(() => {
  dispose();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("does not repeat language discovery for content-only index updates", async () => {
  indexed(5000);
  await vi.advanceTimersByTimeAsync(400);
  check.mockClear();
  for (let i = 0; i < 5; i++) {
    indexed(5000);
    vi.advanceTimersByTime(1000);
  }
  expect(check).not.toHaveBeenCalled();
});

it("rechecks after a scan, a file count change and a rename with the same count", async () => {
  indexed(5);
  await vi.advanceTimersByTimeAsync(400);
  check.mockClear();
  indexed(5, true);
  indexed(5);
  await vi.advanceTimersByTimeAsync(400);
  expect(check).toHaveBeenCalledTimes(1);
  indexed(6);
  await vi.advanceTimersByTimeAsync(400);
  expect(check).toHaveBeenCalledTimes(2);
  check.mockResolvedValueOnce(true);
  emitLocalIdeEvent({ type: "fsChanged", created: ["/project/a.py"], removed: ["/project/a.txt"], modified: [] });
  indexed(6);
  await vi.advanceTimersByTimeAsync(400);
  expect(check).toHaveBeenCalledTimes(3);
  expect(isStatusWidgetAvailable(id)).toBe(true);
});

it("shares the extension lookup until a newer index supersedes it", async () => {
  dispose();
  type LookupResult = Awaited<ReturnType<typeof commands.indexFileExtensions>>;
  const slow = deferred<LookupResult>();
  const updated = deferred<LookupResult>();
  const lookup = vi
    .spyOn(commands, "indexFileExtensions")
    .mockReturnValueOnce(slow.promise)
    .mockReturnValue(updated.promise);
  const applies = async () => (await indexedExtensions()).has("py");
  dispose = trackStatusWidgetAvailability(id, applies);
  const other = trackStatusWidgetAvailability("other.language", applies);
  try {
    expect(lookup).toHaveBeenCalledTimes(1);
    indexed(1);
    await vi.advanceTimersByTimeAsync(400);
    updated.resolve({ status: "ok", data: [{ extension: "py", files: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve({ status: "ok", data: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(isStatusWidgetAvailable(id)).toBe(true);
    expect(isStatusWidgetAvailable("other.language")).toBe(true);
  } finally {
    other();
  }
});

it("retries after a transient error even if the file count is unchanged", async () => {
  check.mockRejectedValueOnce(new Error("connection interrupted"));
  indexed(5);
  await vi.advanceTimersByTimeAsync(400);
  expect(isStatusWidgetAvailable(id)).toBe(true);
  indexed(5);
  await vi.advanceTimersByTimeAsync(400);
  expect(isStatusWidgetAvailable(id)).toBe(false);
});
