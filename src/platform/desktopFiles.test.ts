import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readDesktopFile, readDesktopText, writeDesktopText } from "./desktopFiles";
import { usePairedHost } from "./hostCommands";
import { useRemote } from "./remote";
import { setInvokeRoute } from "./tauriCore";

const invoke = vi.fn();
const remoteInvoke = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  useRemote.setState({ session: { root: "/srv/project", os: "linux" } as never });
  setInvokeRoute(remoteInvoke);
});

afterEach(() => {
  setInvokeRoute(null);
  useRemote.setState({ session: null });
  usePairedHost.setState(null, true);
  vi.unstubAllGlobals();
});

it("reads desktop settings or import files even when project IPC is remote", async () => {
  const path = "C:\\Users\\me\\settings.xml";
  invoke.mockResolvedValueOnce("<settings />");
  await expect(readDesktopText(path)).resolves.toBe("<settings />");
  expect(invoke.mock.calls[0]?.slice(0, 2)).toEqual(["fs_read_text", { path }]);
  expect(remoteInvoke).not.toHaveBeenCalled();
});

it("writes a file on the desktop from a remote window", async () => {
  const path = "C:\\Users\\me\\scheme.icls";
  invoke.mockResolvedValueOnce(null);
  await writeDesktopText(path, "é");
  expect(invoke.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    ["fs_replace_file_bytes", { path, data: "w6k=" }],
  ]);
  expect(remoteInvoke).not.toHaveBeenCalled();
});

it.each(["local", "remote"])(
  "keeps the existing file when the new one can't be written in a %s window",
  async (kind) => {
    if (kind === "local") {
      useRemote.setState({ session: null });
      setInvokeRoute(null);
    }
    const path = "/Users/me/keymap.json";
    const disk = new Map([[path, "old"]]);
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "fs_entry_kind") return "file";
      if (cmd === "fs_delete") return void disk.delete(path);
      throw { kind: "io", message: "No space left on device", data: null };
    });
    await expect(writeDesktopText(path, "new")).rejects.toThrow("No space left");
    expect(disk.get(path)).toBe("old");
  },
);

it.each([
  ["a paired desktop", ["fs_delete"], []],
  ["the server behind a paired desktop", ["fs_replace_file_bytes"], ["fs_replace_file_bytes"]],
])("still replaces a file, but no folder, on %s without the command", async (_, supported, tried) => {
  useRemote.setState({ session: null });
  setInvokeRoute(null);
  usePairedHost.setState({ commands: supported, host: false }, true);
  let kind: string | null = "file";
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "fs_replace_file_bytes")
      throw { kind: "protocol", message: `command ${cmd} is not available remotely`, data: null };
    if (cmd !== "fs_entry_kind") return null;
    if (!kind) throw { kind: "notFound", message: "not found", data: null };
    return kind;
  });
  const called = () => invoke.mock.calls.map((args) => args[0]);
  await writeDesktopText("/tmp/a.txt", "a");
  expect(called()).toEqual([...tried, "fs_entry_kind", "fs_delete", "fs_create_file_bytes"]);
  kind = "dir";
  invoke.mockClear();
  await expect(writeDesktopText("/tmp/a.txt", "a")).rejects.toThrow("is a directory");
  expect(called()).toEqual([...tried, "fs_entry_kind"]);
  // Nothing is deleted for a new file.
  kind = null;
  invoke.mockClear();
  await writeDesktopText("/tmp/a.txt", "a");
  expect(called()).toEqual([...tried, "fs_entry_kind", "fs_create_file_bytes"]);
});

it("doesn't create the file on another host connected while the old one was deleted", async () => {
  useRemote.setState({ session: null });
  setInvokeRoute(null);
  usePairedHost.setState({ commands: ["fs_delete"], host: false }, true);
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "fs_delete") usePairedHost.setState({ commands: ["fs_delete"], host: false }, true);
    return cmd === "fs_entry_kind" ? "file" : null;
  });
  await expect(writeDesktopText("/tmp/a.txt", "a")).rejects.toThrow("disconnected");
  expect(invoke.mock.calls.map((args) => args[0])).toEqual(["fs_entry_kind", "fs_delete"]);
});

it("deletes nothing on another host connected meanwhile", async () => {
  useRemote.setState({ session: null });
  setInvokeRoute(null);
  usePairedHost.setState({ commands: ["fs_replace_file_bytes"], host: false }, true);
  invoke.mockImplementation(async (cmd: string) => {
    usePairedHost.setState({ commands: ["fs_replace_file_bytes"], host: false }, true);
    throw { kind: "protocol", message: `command ${cmd} is not available remotely`, data: null };
  });
  await expect(writeDesktopText("/tmp/a.txt", "a")).rejects.toThrow("not available remotely");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("reads a desktop file in ranges from a remote window", async () => {
  const path = "C:\\Users\\me\\spec.pdf";
  invoke
    .mockResolvedValueOnce({ offset: 0, data: btoa("abc"), total: 5 })
    .mockResolvedValueOnce({ offset: 3, data: btoa("de"), total: 5 });
  const file = await readDesktopFile(path, 5);
  expect(file?.name).toBe("spec.pdf");
  expect(file?.size).toBe(5);
  expect(invoke.mock.calls.map((args) => [args[0], args[1].offset])).toEqual([
    ["fs_read_range", 0],
    ["fs_read_range", 3],
  ]);
  expect(remoteInvoke).not.toHaveBeenCalled();
});

it("stops at the first range of a desktop file over the limit", async () => {
  invoke.mockResolvedValueOnce({ offset: 0, data: btoa("abc"), total: 6 });
  await expect(readDesktopFile("/tmp/big.bin", 5)).resolves.toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
});
