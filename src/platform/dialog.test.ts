// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as plugin from "@tauri-apps/plugin-dialog";
import { open, save } from "./dialog";
import { commands } from "./ipc";
import { usePlatform } from "./platformInfo";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const initialOs = usePlatform.getState().os;
afterEach(() => {
  usePlatform.setState({ os: initialOs });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("follows the Linux portal across failure and recovery without retrying a cancellation", async () => {
  usePlatform.setState({ os: "linux" });
  vi.spyOn(commands, "fileDialogNeedsGtk")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  const gtk = vi.spyOn(commands, "gtkPickPaths").mockResolvedValue({ status: "ok", data: ["/project"] });
  vi.mocked(plugin.open).mockResolvedValue(null);
  vi.mocked(plugin.save).mockResolvedValue("/project/file.txt");

  expect(await open({ directory: true })).toBeNull();
  expect(gtk).not.toHaveBeenCalled();
  expect(await open({ directory: true })).toBe("/project");
  expect(await save()).toBe("/project/file.txt");
  expect(plugin.open).toHaveBeenCalledTimes(1);
  expect(gtk).toHaveBeenCalledTimes(1);
});

it("keeps multi-selection and save cancellation on GTK", async () => {
  usePlatform.setState({ os: "linux" });
  vi.spyOn(commands, "fileDialogNeedsGtk").mockResolvedValue(true);
  const gtk = vi
    .spyOn(commands, "gtkPickPaths")
    .mockResolvedValueOnce({ status: "ok", data: ["/a.py", "/b.py"] })
    .mockResolvedValueOnce({ status: "ok", data: null });
  const filters = [{ name: "Python", extensions: ["py"] }];
  expect(await open({ multiple: true, filters })).toEqual(["/a.py", "/b.py"]);
  expect(gtk).toHaveBeenCalledWith(expect.objectContaining({ multiple: true, filters }));
  expect(await save({ defaultPath: "/a.py" })).toBeNull();
  expect(gtk).toHaveBeenLastCalledWith(expect.objectContaining({ save: true, defaultPath: "/a.py" }));
  expect(plugin.save).not.toHaveBeenCalled();
});

it("skips the Linux probe on other desktops", async () => {
  usePlatform.setState({ os: "windows" });
  const probe = vi.spyOn(commands, "fileDialogNeedsGtk");
  vi.mocked(plugin.open).mockResolvedValue(null);
  expect(await open()).toBeNull();
  expect(probe).not.toHaveBeenCalled();
});

it("opens every file picker through the platform wrapper", () => {
  const src = resolve(import.meta.dirname, "..");
  const offenders = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      /\.[jt]sx?$/.test(file) &&
      !/\.test\.[jt]sx?$/.test(file) &&
      file.replace(/\\/g, "/") !== "platform/dialog.ts" &&
      readFileSync(resolve(src, file), "utf8").includes("@tauri-apps/plugin-" + "dialog"),
  );
  expect(offenders).toEqual([]);
});
