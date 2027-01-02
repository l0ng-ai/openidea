import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as ipc from "@/platform/ipc";
import { registerAction } from "@/platform/actions";
import { registerHostPathChooser } from "@/platform/choosePath";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";

const localDialog = vi.fn(async (): Promise<string[] | null> => null);
const openRemoteProject = vi.fn(async (..._args: unknown[]) => true);
vi.mock("@/platform/dialog", () => ({ open: localDialog }));
vi.mock("./projectWindow", async (original) => ({
  ...(await original<typeof import("./projectWindow")>()),
  openRemoteProject: (...args: unknown[]) => openRemoteProject(...args),
}));

const { openProjectDialog } = await import("./shellActions");
const initialProject = useProject.getState();
const initialRemote = useRemote.getState();
const chooser = vi.fn(async (_options: unknown): Promise<string[] | null> => ["/srv/other"]);
let unregister = () => {};

function connect(target: ipc.RemoteTarget, root = "/srv/app") {
  useRemote.setState({ session: { target, root, commands: [] } as never });
  useProject.setState({ project: { root } as never });
}

beforeEach(() => {
  vi.spyOn(ipc, "isTauri").mockReturnValue(true);
  unregister = registerHostPathChooser(chooser);
});
afterEach(() => {
  unregister();
  useProject.setState(initialProject, true);
  useRemote.setState(initialRemote, true);
  vi.clearAllMocks();
});

it("browses the host of a remote window, beside its project", async () => {
  const target = { kind: "ssh", config: "box" } as const;
  connect(target);
  await openProjectDialog();
  expect(chooser).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: "/srv" }));
  expect(openRemoteProject).toHaveBeenCalledWith(target, "/srv/other");
  expect(localDialog).not.toHaveBeenCalled();
});

it("opens nothing when the choice is cancelled", async () => {
  connect({ kind: "wsl", distro: "Ubuntu" });
  chooser.mockResolvedValueOnce(null);
  await openProjectDialog();
  expect(openRemoteProject).not.toHaveBeenCalled();
});

it("keeps this machine's dialog in local and dev container windows", async () => {
  await openProjectDialog();
  connect({ kind: "devContainer", folder: "/Users/me/app", config: "" }, "/workspaces/app");
  await openProjectDialog();
  expect(localDialog).toHaveBeenCalledTimes(2);
  expect(chooser).not.toHaveBeenCalled();
});

it("passes a batch of folders together and a single folder through the usual policy", async () => {
  const requests: unknown[] = [];
  const dispose = registerAction({
    id: "file.openProjectPath",
    title: "Open Project Path",
    run: ({ arg }) => {
      requests.push(arg);
    },
  });
  try {
    localDialog.mockResolvedValueOnce(["/dev/api", "/dev/web"]);
    await openProjectDialog();
    expect(requests).toEqual([["/dev/api", "/dev/web"]]);
    expect(localDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: true }));

    localDialog.mockResolvedValueOnce(["/dev/one"]);
    await openProjectDialog();
    await openProjectDialog(); // cancelled
    expect(requests).toEqual([["/dev/api", "/dev/web"], "/dev/one"]);
  } finally {
    dispose();
  }
});
