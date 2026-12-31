import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  mavenGenerateWrapper: vi.fn(),
  notify: vi.fn(),
  syncTool: vi.fn(),
}));

vi.mock("@/platform/ipc", () => ({
  call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const r = await p;
    if (r.status !== "ok") throw r.error;
    return r.data;
  },
  commands: { mavenGenerateWrapper: ipc.mavenGenerateWrapper },
  isCancelled: (e: unknown) => typeof e === "object" && e !== null && (e as { kind?: string }).kind === "cancelled",
  nextRequestId: () => 42,
}));

vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: ipc.notify }),
}));

vi.mock("./store", () => ({
  syncTool: ipc.syncTool,
}));

import { generateMavenWrapper } from "./generateWrapper";

beforeEach(() => {
  ipc.mavenGenerateWrapper.mockReset();
  ipc.notify.mockReset();
  ipc.syncTool.mockReset();
});

describe("generateMavenWrapper", () => {
  it("generates the wrapper, notifies and reloads the Maven projects", async () => {
    ipc.mavenGenerateWrapper.mockResolvedValue({ status: "ok", data: undefined });
    await generateMavenWrapper("app/pom.xml");
    expect(ipc.mavenGenerateWrapper).toHaveBeenCalledWith("app/pom.xml", 42);
    expect(ipc.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "Maven Wrapper generated", group: "maven" }),
    );
    expect(ipc.syncTool).toHaveBeenCalledWith("maven");
  });

  it("targets the first project without a pom and reports errors without swallowing cancellation", async () => {
    ipc.mavenGenerateWrapper.mockResolvedValue({ status: "ok", data: undefined });
    await generateMavenWrapper(null);
    expect(ipc.mavenGenerateWrapper).toHaveBeenCalledWith("", 42);

    ipc.notify.mockClear();
    ipc.syncTool.mockClear();
    ipc.mavenGenerateWrapper.mockResolvedValue({ status: "error", error: { kind: "cancelled" } });
    await generateMavenWrapper("pom.xml");
    expect(ipc.notify).not.toHaveBeenCalled();
    expect(ipc.syncTool).not.toHaveBeenCalled();

    ipc.mavenGenerateWrapper.mockResolvedValue({ status: "error", error: new Error("cannot start mvn") });
    await generateMavenWrapper("pom.xml");
    expect(ipc.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot generate Maven Wrapper" }),
    );
  });
});
