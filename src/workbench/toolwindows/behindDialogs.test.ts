import type { Window as NativeWindow } from "@tauri-apps/api/window";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackDialog } from "@/ui/popupState";
import { keepBehindDialogs } from "./behindDialogs";

const mocks = vi.hoisted(() => ({ behind: vi.fn(), mainFocus: vi.fn(async () => {}) }));
vi.mock("@/platform/auxWindow", () => ({ windowLabel: () => "main" }));
vi.mock("@tauri-apps/api/window", () => ({ Window: { getByLabel: async () => ({ setFocus: mocks.mainFocus }) } }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, windowToolWindowBehind: mocks.behind } };
});

const toolFocus = vi.fn(async () => {});
const tool = { label: "tool-commit", setFocus: toolFocus } as unknown as NativeWindow;
const child = (focused: boolean) => ({ document: { hasFocus: () => focused } as Document });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const stops: Array<() => void> = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.behind.mockResolvedValue({ status: "ok", data: null });
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("keepBehindDialogs", () => {
  it("goes behind while any dialog is shown and gives the focus back", async () => {
    stops.push(keepBehindDialogs(tool, true, child(true)));
    expect(mocks.behind).not.toHaveBeenCalled();

    const closeFirst = trackDialog();
    const closeSecond = trackDialog();
    await settle();
    expect(mocks.behind.mock.calls).toEqual([["tool-commit", true, true]]);
    expect(mocks.mainFocus).toHaveBeenCalledTimes(1);

    closeSecond();
    await settle();
    expect(mocks.behind).toHaveBeenCalledTimes(1);

    closeFirst();
    await settle();
    expect(mocks.behind.mock.calls[1]).toEqual(["tool-commit", true, false]);
    expect(toolFocus).toHaveBeenCalledTimes(1);
  });

  it("leaves the focus alone when the tool window did not have it", async () => {
    stops.push(keepBehindDialogs(tool, false, child(false)));
    trackDialog()();
    await settle();
    expect(mocks.behind).toHaveBeenCalledTimes(2);
    expect(mocks.mainFocus).not.toHaveBeenCalled();
    expect(toolFocus).not.toHaveBeenCalled();
  });

  it("goes behind a dialog that is already open, and stops when the window closes", async () => {
    const close = trackDialog();
    const stop = keepBehindDialogs(tool, true, child(false));
    expect(mocks.behind).toHaveBeenCalledTimes(1);
    stop();
    close();
    await settle();
    expect(mocks.behind).toHaveBeenCalledTimes(1);
  });
});
