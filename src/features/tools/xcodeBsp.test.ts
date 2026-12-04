import { describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { bspStep, checkXcodeBsp } from "./xcodeBsp";

const { xcodeBspSetup, xcodeIndexBuild } = vi.hoisted(() => ({
  xcodeBspSetup: vi.fn(async () => ({ status: "ok", data: null })),
  xcodeIndexBuild: vi.fn(async () => ({ status: "ok", data: { kind: "built" } })),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, xcodeBspSetup, xcodeIndexBuild } };
});

describe("Xcode build server config on project open", () => {
  const tool = { tool: "xcode-build-server" };
  const missing = { tool: null };
  it("generates the config without asking when a generator is on PATH", () => {
    expect(bspStep(true, tool, false, false)).toBe("generate");
  });
  it("hints how to install xcode-build-server when it is missing", () => {
    expect(bspStep(true, missing, false, false)).toBe("hint");
  });
  it("runs nothing in an untrusted project", () => {
    expect(bspStep(false, tool, false, false)).toBeNull();
    expect(bspStep(false, missing, false, true)).toBeNull();
  });
  it("leaves a project that already has a config alone", () => {
    // The backend reports no setup when buildServer.json or .bsp/ exists.
    expect(bspStep(true, null, false, true)).toBeNull();
  });
  it("does not repeat a failed generation or the hint on every open, only when asked again", () => {
    expect(bspStep(true, tool, true, false)).toBeNull();
    expect(bspStep(true, missing, true, false)).toBeNull();
    expect(bspStep(true, tool, true, true)).toBe("generate");
    expect(bspStep(true, missing, true, true)).toBe("hint");
  });

  it("builds after a config was added manually despite a remembered installation hint", async () => {
    const root = "/p/xcode";
    const key = "openidea.xcodeBsp.v2";
    localStorage.setItem(key, JSON.stringify([root]));
    useProject.setState({ project: { root, trusted: true } as never });
    try {
      await checkXcodeBsp();
      expect(xcodeBspSetup).toHaveBeenCalledOnce();
      expect(xcodeIndexBuild).toHaveBeenCalledOnce();
    } finally {
      useProject.setState({ project: null });
      localStorage.removeItem(key);
    }
  });
});
