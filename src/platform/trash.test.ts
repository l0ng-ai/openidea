import { afterEach, expect, it, vi } from "vitest";
import { resetPairedProject, usePairedHost } from "./hostCommands";
import { useRemote } from "./remote";
import { hostTrash } from "./trash";

// Routed like every file command: the server answers in a remote window.
const fsHasTrash = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...m,
    isTauri: () => true,
    commands: { ...m.commands, fsHasTrash },
  };
});

afterEach(() => {
  useRemote.setState({ session: null });
  usePairedHost.setState(null, true);
  fsHasTrash.mockReset();
});

it("asks the host that owns the files, again once the window attaches to a remote server", async () => {
  fsHasTrash.mockResolvedValue(true);
  expect(await hostTrash()).toBe("trash");
  expect(await hostTrash()).toBe("trash");
  expect(fsHasTrash).toHaveBeenCalledOnce();

  fsHasTrash.mockResolvedValue(false);
  useRemote.setState({ session: { root: "/data/project", os: "android" } as never });
  expect(await hostTrash()).toBe("none");
  expect(fsHasTrash).toHaveBeenCalledTimes(2);
});

it("is unknown when an older server lacks the command, and asks again later", async () => {
  useRemote.setState({ session: { root: "/data/project", os: "linux" } as never });
  fsHasTrash.mockRejectedValueOnce(new Error("unknown command"));
  expect(await hostTrash()).toBe("unknown");
  fsHasTrash.mockResolvedValue(true);
  expect(await hostTrash()).toBe("trash");
});

it("checks Trash again when the phone switches from a direct host to a desktop", async () => {
  fsHasTrash.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  usePairedHost.setState({ host: true, commands: ["fs_has_trash"] }, true);
  expect(await hostTrash()).toBe("none");
  usePairedHost.setState({ host: false, commands: ["fs_has_trash"] }, true);
  expect(await hostTrash()).toBe("trash");
});

it("rechecks Trash when the same desktop forwards files to another project host", async () => {
  const desktop = { host: false, commands: ["fs_has_trash"] };
  usePairedHost.setState(desktop, true);
  fsHasTrash.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await hostTrash()).toBe("none");
  resetPairedProject(desktop);
  expect(await hostTrash()).toBe("trash");
  expect(await hostTrash()).toBe("trash");
  expect(fsHasTrash).toHaveBeenCalledTimes(2);
});
