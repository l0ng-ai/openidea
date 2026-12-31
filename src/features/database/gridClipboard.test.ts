import { beforeEach, expect, it, vi } from "vitest";
import { clearGridClipboard, gridClipboardRows, writeGridClipboard } from "./gridClipboard";

const count = vi.hoisted(() => vi.fn());
vi.mock("@/platform/clipboard", () => ({ hasDesktopClipboard: () => true, writeClipboardText: vi.fn() }));
vi.mock("@/platform/ipc", () => ({ call: (value: unknown) => value, commands: { clipboardChangeCount: count } }));
vi.mock("@/platform/platformInfo", () => ({ usePlatform: { getState: () => ({ os: "windows" }) } }));

beforeEach(() => {
  clearGridClipboard();
  count.mockReset();
});

it("requires the same native clipboard revision even for identical text", async () => {
  count.mockResolvedValue(41);
  await writeGridClipboard("1\r\n2", [
    [null, "1"],
    ["2", ""],
  ]);
  expect(await gridClipboardRows("1\n2")).toEqual([
    [null, "1"],
    ["2", ""],
  ]);
  count.mockResolvedValue(42);
  expect(await gridClipboardRows("1\n2")).toBeNull();
});

it("drops the snapshot if revision checks fail or another copy intervenes", async () => {
  count.mockResolvedValue(7);
  await writeGridClipboard('""', [[null]]);
  count.mockRejectedValueOnce(new Error("unavailable"));
  expect(await gridClipboardRows('""')).toBeNull();
  const pending = gridClipboardRows('""');
  clearGridClipboard();
  expect(await pending).toBeNull();
});
