import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { choosePath } from "./choosePath";
import { usePlatform } from "./platformInfo";

const calls = vi.fn();
const platform = usePlatform.getState();

beforeEach(() => {
  calls.mockClear();
  mockWindows("main");
  mockIPC((command, args) => {
    calls(command, args);
    if (command === "file_dialog_needs_gtk") return false;
    if (command === "pick_link") return "/work/.venv/bin/python";
    if (command === "plugin:dialog|open") return "/usr/bin/python3";
    return null;
  });
});

afterEach(() => {
  clearMocks();
  usePlatform.setState(platform);
});

const pick = (keepLinks: boolean) =>
  choosePath({ directory: false, title: "Select Python Interpreter", defaultPath: "/work", keepLinks });

it("keeps a chosen link on macOS, where the plugin's panel answers with its target", async () => {
  usePlatform.setState({ os: "macos" });
  expect(await pick(true)).toBe("/work/.venv/bin/python");
  expect(calls).toHaveBeenCalledWith("pick_link", {
    options: { title: "Select Python Interpreter", defaultPath: "/work", directory: false },
  });
  expect(await pick(false)).toBe("/usr/bin/python3");
});

it("uses the plugin's dialog on other systems", async () => {
  usePlatform.setState({ os: "windows" });
  expect(await pick(true)).toBe("/usr/bin/python3");
  expect(calls).not.toHaveBeenCalledWith("pick_link", expect.anything());
});
