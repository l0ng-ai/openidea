import { afterEach, expect, it, vi } from "vitest";
import { useRemote } from "./remote";
import { hostHasTrash } from "./trash";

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
  fsHasTrash.mockReset();
});

it("asks the host that owns the files, again once the window attaches to a remote server", async () => {
  fsHasTrash.mockResolvedValue(true);
  expect(await hostHasTrash()).toBe(true);
  expect(await hostHasTrash()).toBe(true);
  expect(fsHasTrash).toHaveBeenCalledOnce();

  fsHasTrash.mockResolvedValue(false);
  useRemote.setState({ session: { root: "/data/project", os: "android" } as never });
  expect(await hostHasTrash()).toBe(false);
  expect(fsHasTrash).toHaveBeenCalledTimes(2);
});

it("goes by the host's OS when an older server lacks the command, and asks again later", async () => {
  useRemote.setState({ session: { root: "/data/project", os: "android" } as never });
  fsHasTrash.mockRejectedValueOnce(new Error("unknown command"));
  expect(await hostHasTrash()).toBe(false);
  fsHasTrash.mockResolvedValue(true);
  expect(await hostHasTrash()).toBe(true);
});
