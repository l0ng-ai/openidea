import { afterEach, expect, it, vi } from "vitest";
import { commands, type RemoteTarget } from "./ipc";
import { useProject } from "./project";
import { cancelRemoteConnect, connectRemote, provideDevContainerPrompt, type DevContainerOpening } from "./remote";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: unknown = null;
  },
}));
vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  isTauri: () => true,
}));

const container: RemoteTarget = { kind: "devContainer", folder: "/work/app", config: "" };
const failed = { status: "error" as const, error: { kind: "unavailable" as const, message: "connected" } };

afterEach(() => vi.restoreAllMocks());

it("asks about a dev container before connecting, and cancels when told to", async () => {
  const connect = vi.spyOn(commands, "remoteConnect").mockResolvedValue(failed);
  const prepare = vi.fn(async () => {});
  const prompt = vi.fn(async (): Promise<DevContainerOpening | null> => null);
  const dispose = provideDevContainerPrompt(prompt);
  await expect(connectRemote(container, "/work/app")).rejects.toMatchObject({ kind: "cancelled" });
  expect(connect).not.toHaveBeenCalled();
  expect(useProject.getState().opening).toBe(false);

  prompt.mockResolvedValueOnce(prepare);
  await expect(connectRemote(container, "/work/app")).rejects.toThrow("connected");
  expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.invocationCallOrder[0]!).toBeLessThan(connect.mock.invocationCallOrder[0]!);

  prompt.mockClear();
  await expect(connectRemote(container, "/work/app", prepare)).rejects.toThrow("connected");
  await expect(connectRemote({ kind: "ssh", config: "box" }, "/srv/app")).rejects.toThrow("connected");
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prompt).not.toHaveBeenCalled();
  dispose();
});

it("closes the question and removes nothing when the opening is cancelled while asking", async () => {
  vi.spyOn(commands, "remoteCancelConnect").mockResolvedValue(undefined as never);
  const connect = vi.spyOn(commands, "remoteConnect").mockResolvedValue(failed);
  const prepare = vi.fn(async () => {});
  let answer = (_: DevContainerOpening) => {};
  let signal: AbortSignal | undefined;
  const dispose = provideDevContainerPrompt((_, s) => {
    signal = s;
    return new Promise((resolve) => (answer = resolve));
  });
  const pending = connectRemote(container, "/work/app");
  cancelRemoteConnect();
  expect(signal?.aborted).toBe(true);
  answer(prepare);
  await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
  expect(prepare).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  dispose();
});
