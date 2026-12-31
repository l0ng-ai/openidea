import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ detect: vi.fn(), notify: vi.fn(), expire: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: { dockerDetect: mocks.detect },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify, expire: mocks.expire }),
}));
import { useRemote } from "@/platform/remote";
import { offerRestart } from "./store";

const saved = (restart: boolean) =>
  mocks.detect.mockResolvedValue({ status: "ok", data: { path: null, overridden: false, restart } });

beforeEach(() => {
  vi.resetAllMocks();
  useRemote.setState({ session: null });
});

it("offers the restart, and takes it back when the engine in use is saved again", async () => {
  saved(true);
  await offerRestart();
  const [notice] = mocks.notify.mock.lastCall!;
  expect(notice).toMatchObject({ sticky: true, actions: [{ label: "Restart" }] });
  saved(false);
  await offerRestart();
  expect(mocks.notify).toHaveBeenCalledOnce();
  expect(mocks.expire).toHaveBeenCalledWith(notice.key);
});

it("does not offer to restart this computer for a remote host", async () => {
  useRemote.setState({ session: { host: "build" } as never });
  saved(true);
  await offerRestart();
  expect(mocks.notify).not.toHaveBeenCalled();
});
