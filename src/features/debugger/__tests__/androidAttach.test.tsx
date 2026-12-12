import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AndroidAttachSource } from "@/platform/android";
import type { AndroidProcess, ProjectInfo } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, androidDebuggableProcesses: mocks.list },
  };
});

import { useProject } from "@/platform/project";
import { openAttachPopup } from "../attachPopup";
import { DebuggerOverlays } from "../ui/Overlays";
import { useOverlays } from "../ui/popoverStore";

const APP = "com.example.notes.free.debug";
const main: AndroidProcess = { pid: 4242, name: APP, package: APP };
const remote: AndroidProcess = { pid: 4243, name: `${APP}:remote`, package: APP };
const other: AndroidProcess = { pid: 900, name: "com.example.other", package: "com.example.other" };
const phone = { serial: "PHONE1", name: "Phone (PHONE1)" };
const emulator = { serial: "emulator-5554", name: "Pixel 9 (emulator-5554)" };

const devices = vi.fn<AndroidAttachSource["devices"]>();
const attach = vi.fn<AndroidAttachSource["attach"]>();
const source: AndroidAttachSource = { devices, ofProject: (p) => p.package === APP, attach };
/** What each device answers; an Error is a failed listing. */
let answers: Record<string, AndroidProcess[] | Error>;

const open = async () => {
  await openAttachPopup("android", undefined, source);
  render(<DebuggerOverlays />);
};
const rows = () => screen.getAllByRole("row").slice(1);
const cells = () =>
  rows()
    .map((r) => within(r).queryAllByRole("gridcell"))
    .filter((c) => c.length)
    .map((c) => c.map((x) => x.textContent));

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: { root: "/notes" } as ProjectInfo });
  useOverlays.setState({ attach: null });
  devices.mockResolvedValue([phone, emulator]);
  attach.mockResolvedValue(undefined);
  answers = { PHONE1: [main, remote, other], "emulator-5554": [main] };
  mocks.list.mockImplementation(async (serial: string) => {
    const a = answers[serial]!;
    return a instanceof Error
      ? { status: "error", error: { kind: "unavailable", message: a.message, data: null } }
      : { status: "ok", data: a };
  });
});
afterEach(() => {
  cleanup();
  useOverlays.setState({ attach: null });
  useProject.setState({ project: null });
});

it("lists the project's processes by device, with package, PID and process name", async () => {
  await open();
  expect(screen.getByRole("dialog", { name: "Attach Debugger to Android Process" })).toBeTruthy();
  expect(cells()).toEqual([
    [APP, "4242", APP],
    [APP, "4243", `${APP}:remote`],
    [APP, "4242", APP],
  ]);
  expect(screen.getByText("Phone (PHONE1) · 2")).toBeTruthy();
  expect(screen.getByText("Pixel 9 (emulator-5554) · 1")).toBeTruthy();
});

it("attaches to the chosen process on its own device, though another device has the same pid", async () => {
  await open();
  const filter = screen.getByRole("textbox", { name: "Filter processes" });
  fireEvent.keyDown(filter, { key: "ArrowDown" });
  fireEvent.keyDown(filter, { key: "ArrowDown" });
  fireEvent.keyDown(filter, { key: "Enter" });
  await waitFor(() => expect(attach).toHaveBeenCalledWith("emulator-5554", main));
  expect(attach).toHaveBeenCalledTimes(1);
  expect(useOverlays.getState().attach).toBeNull();
});

it("shows other debuggable processes only with Show all processes, and filters by package, PID and name", async () => {
  await open();
  expect(screen.queryByText("900")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Show all processes" }));
  expect(screen.getByText("900")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Filter processes" }), { target: { value: "REMOTE 4243" } });
  expect(cells()).toEqual([[APP, "4243", `${APP}:remote`]]);
});

it("keeps the other devices when one is disconnected while listing", async () => {
  answers.PHONE1 = new Error("adb: device 'PHONE1' not found");
  await open();
  expect(screen.getByText("Phone (PHONE1) · adb: device 'PHONE1' not found")).toBeTruthy();
  expect(cells()).toEqual([[APP, "4242", APP]]);
  // The device's own header isn't a process: Attach takes the first one there is.
  fireEvent.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() => expect(attach).toHaveBeenCalledWith("emulator-5554", main));
});

it.each([
  ["no device", () => devices.mockResolvedValue([]), /No Android device is online/],
  ["no debuggable process", () => void (answers = { PHONE1: [], "emulator-5554": [] }), /No debuggable processes/],
  [
    "only other apps",
    () => void (answers = { PHONE1: [other], "emulator-5554": [] }),
    /No app of this project is running/,
  ],
])("explains an empty list: %s", async (_name, given, text) => {
  given();
  await open();
  expect(screen.getByText(text)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Attach" }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows why the devices could not be listed", async () => {
  devices.mockRejectedValue(new Error("adb not found"));
  await open();
  expect(screen.getByText("adb not found")).toBeTruthy();
});

it("lists the devices and their processes again on Refresh", async () => {
  answers = { PHONE1: [], "emulator-5554": [] };
  await open();
  answers = { PHONE1: [remote], "emulator-5554": [] };
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(cells()).toEqual([[APP, "4243", `${APP}:remote`]]));
  expect(devices).toHaveBeenCalledTimes(2);
});
