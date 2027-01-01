import { beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError, isCancelled } from "@/platform/ipc";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  promptSecret: vi.fn(),
  sshTrustHost: vi.fn(),
  sshSetSecret: vi.fn(),
}));

vi.mock("@/workbench/messages", () => ({ confirm: mocks.confirm }));
vi.mock("./store", () => ({ promptSecret: mocks.promptSecret }));
vi.mock("@/platform/workflowSettings", () => ({
  workflowSettings: () => ({ ssh: { configs: [{ id: "prod", auth: "password" }] } }),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    sshTrustHost: mocks.sshTrustHost,
    sshSetSecret: mocks.sshSetSecret,
  },
}));

import { withSsh } from "./ssh";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("withSsh", () => {
  it("rethrows original errors by default and converts dismissed prompts to cancelled only when cancelOnDismiss is set", async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    const hostKeyErr = new IpcError({
      kind: "protocol",
      message: "Unknown SSH host key for prod.example.com",
      data: null,
    });
    const defaultHostKey = await withSsh("prod", async () => {
      throw hostKeyErr;
    }).catch((e) => e);
    expect(defaultHostKey).toBe(hostKeyErr);
    expect(isCancelled(defaultHostKey)).toBe(false);

    mocks.confirm.mockResolvedValueOnce(false);
    const declinedHostKey = await withSsh(
      "prod",
      async () => {
        throw hostKeyErr;
      },
      { cancelOnDismiss: true },
    ).catch((e) => e);
    expect(isCancelled(declinedHostKey)).toBe(true);
    expect(declinedHostKey.message).toBe(hostKeyErr.message);

    mocks.promptSecret.mockResolvedValueOnce(null);
    const secretErr = new IpcError({
      kind: "permissionDenied",
      message: "SSH password required for prod.example.com",
      data: null,
    });
    const declinedSecret = await withSsh(
      "prod",
      async () => {
        throw secretErr;
      },
      { cancelOnDismiss: true },
    ).catch((e) => e);
    expect(isCancelled(declinedSecret)).toBe(true);

    const notFound = new IpcError({ kind: "notFound", message: "No such file", data: null });
    const otherErr = await withSsh(
      "prod",
      async () => {
        throw notFound;
      },
      { cancelOnDismiss: true },
    ).catch((e) => e);
    expect(otherErr).toBe(notFound);
    expect(isCancelled(otherErr)).toBe(false);
  });
});
