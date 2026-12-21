import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, RemoteSession, RunConfig } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { useProject } from "@/platform/project";
import { expandCwd, withExpandedRunMacros } from "./cwdMacros";

const ctx = { root: "/work/app/", module: "services/api", home: "/Users/me" };

describe("working directory macros (#4755)", () => {
  it("expands the project, module and home folders", () => {
    expect(expandCwd("$PROJECT_DIR$/web", ctx)).toEqual({ cwd: "/work/app/web" });
    expect(expandCwd("$ContentRoot$", ctx)).toEqual({ cwd: "/work/app" });
    expect(expandCwd("$MODULE_DIR$/bin", ctx)).toEqual({ cwd: "/work/app/services/api/bin" });
    expect(expandCwd("$MODULE_WORKING_DIR$", ctx)).toEqual({ cwd: "/work/app/services/api" });
    expect(expandCwd("$ModuleFileDir$/bin", ctx)).toEqual({ cwd: "/work/app/services/api/bin" });
    expect(expandCwd("$USER_HOME$/scratch", ctx)).toEqual({ cwd: "/Users/me/scratch" });
  });

  it("uses the project folder as the module folder when there is no module", () => {
    expect(expandCwd("$MODULE_DIR$", { ...ctx, module: null })).toEqual({ cwd: "/work/app" });
    expect(expandCwd("$ModuleFileDir$", { ...ctx, module: null })).toEqual({ cwd: "/work/app" });
    expect(expandCwd("$MODULE_DIR$", { ...ctx, module: "/elsewhere/mod" })).toEqual({ cwd: "/elsewhere/mod" });
  });

  it("leaves a path without macros as it is", () => {
    expect(expandCwd("server", ctx)).toEqual({ cwd: "server" });
    expect(expandCwd("/abs/$dollar", ctx)).toEqual({ cwd: "/abs/$dollar" });
  });

  it("names an unknown macro and one without a value", () => {
    const unknown = expandCwd("$PROJECT_ROOT$/web", ctx);
    expect("error" in unknown && unknown.error).toContain("$PROJECT_ROOT$");
    expect("error" in unknown && unknown.error).toContain("$PROJECT_DIR$");
    const remote = expandCwd("$USER_HOME$", { ...ctx, home: null });
    expect(remote).toEqual({ error: "$USER_HOME$ is not available in a remote project." });
  });
});

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/Users/me/" }));

describe("run and debug environment macros (#11868)", () => {
  const config: RunConfig = {
    id: "user:dev-server",
    name: "dev-server",
    kind: "go",
    command: "go",
    args: ["build", "example.com/my-app/cmd/server"],
    cwd: null,
    env: { APP_CONF_PATH: "$PROJECT_DIR$/cmd/server" },
    detected: false,
    isTest: false,
    debugAdapter: "delve",
  };

  beforeEach(() => useProject.setState({ project: { root: ctx.root } as ProjectInfo }));
  afterEach(() => {
    useProject.setState({ project: null });
    useRemote.setState({ session: null });
  });

  it("expands an imported Go configuration without a cwd, keeping the stored value portable", async () => {
    const launched = await withExpandedRunMacros(config);
    expect(launched.env.APP_CONF_PATH).toBe("/work/app/cmd/server");
    expect(launched.cwd).toBeNull();
    expect(config.env.APP_CONF_PATH).toBe("$PROJECT_DIR$/cmd/server");
  });

  it("expands multiple paths alongside cwd and leaves other dollar expressions and keys alone", async () => {
    const launched = await withExpandedRunMacros({
      ...config,
      module: ctx.module,
      cwd: "$MODULE_DIR$",
      env: { $PROJECT_DIR$: "$USER_HOME$/.cache:$MODULE_DIR$/bin:$PATH", RAW: "$OTHER$$PROJECT_DIR$:${HOME}:$1" },
    });
    expect(launched.cwd).toBe("/work/app/services/api");
    expect(launched.env).toEqual({
      $PROJECT_DIR$: "/Users/me/.cache:/work/app/services/api/bin:$PATH",
      RAW: "$OTHER$/work/app:${HOME}:$1",
    });
  });

  it("never substitutes the local home on a remote launch or reads env for cwd-only lookup", async () => {
    useRemote.setState({ session: { host: "remote" } as RemoteSession });
    const remote = { ...config, cwd: "$PROJECT_DIR$/app", env: { CACHE: "$USER_HOME$/.cache" } };
    await expect(withExpandedRunMacros(remote)).rejects.toThrow("$USER_HOME$ is not available in a remote project.");
    expect((await withExpandedRunMacros(remote, "cwd")).cwd).toBe("/work/app/app");
  });
});
