import { afterEach, describe, expect, it, vi } from "vitest";
import { executeAction } from "@/platform/actions";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { configBuildRoot, runBeforeLaunch } from "./beforeLaunch";

vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(async () => true),
  getAction: vi.fn(() => ({})),
}));

vi.mock("@/platform/context", async (original) => {
  const context = await original<typeof import("@/platform/context")>();
  return {
    ...context,
    getContext: vi.fn(() => ({ "build.running": false, "build.lastStatus": "success" })),
    setContext: vi.fn(),
  };
});

const execute = vi.mocked(executeAction);

type Project = NonNullable<Parameters<typeof configBuildRoot>[1]>;

const project = {
  trusted: true,
  root: "/w/merp-boot",
  name: "merp-boot",
  displayName: "merp-boot",
  isGit: true,
  settings: {},
  workspace: {
    version: 1,
    name: "merp",
    projects: ["/w/merp-boot", "/w/merp-app", "/w/../serp/serp-project/boot"],
  },
} as unknown as Project;

const config = {
  id: "workspace:serp:app",
  name: "boot / SerpApplication",
  kind: "application",
  command: "java",
  args: [],
  env: {},
  cwd: null,
  module: "/w/../serp/serp-project/boot/boot",
  detected: true,
  isTest: false,
  debugAdapter: null,
} as unknown as RunConfig;

afterEach(() => {
  useProject.setState({ project: null, settings: null, opening: false, openingPath: null });
  execute.mockClear();
});

describe("configBuildRoot", () => {
  it("returns the innermost member holding the configuration's module", () => {
    useProject.setState({ project, settings: null, opening: false, openingPath: null });
    expect(configBuildRoot(config, project)).toBe("/w/../serp/serp-project/boot");
  });

  it("falls back to the cwd and resolves a relative location against the project root", () => {
    useProject.setState({ project, settings: null, opening: false, openingPath: null });
    expect(configBuildRoot({ ...config, module: null, cwd: "boot" } as never, project)).toBe("/w/merp-boot");
  });

  it("returns null without a workspace, without a location, or outside every member", () => {
    useProject.setState({
      project: { ...project, workspace: null },
      settings: null,
      opening: false,
      openingPath: null,
    });
    expect(configBuildRoot(config, { ...project, workspace: null })).toBeNull();
    expect(configBuildRoot({ ...config, module: null, cwd: null } as never, project)).toBeNull();
    expect(configBuildRoot({ ...config, module: "/elsewhere" } as never, project)).toBeNull();
  });
});

describe("before-launch Build Project task in a workspace", () => {
  it("builds only the configuration's own member", async () => {
    useProject.setState({ project, settings: null, opening: false, openingPath: null });
    await expect(
      runBeforeLaunch({ ...config, beforeLaunch: [{ kind: "build", target: "" }] } as never, []),
    ).resolves.toBe(true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("build.buildModule", {
      target: "/w/../serp/serp-project/boot",
      activate: false,
      wait: true,
    });
    expect(execute.mock.calls.some(([action]) => action === "build.buildProject")).toBe(false);
  });

  it("builds the whole window when the configuration has no member location", async () => {
    useProject.setState({ project, settings: null, opening: false, openingPath: null });
    await expect(
      runBeforeLaunch(
        { ...config, module: null, cwd: null, beforeLaunch: [{ kind: "build", target: "" }] } as never,
        [],
      ),
    ).resolves.toBe(true);
    expect(execute).toHaveBeenCalledExactlyOnceWith("build.buildProject", { activate: false });
  });
});
