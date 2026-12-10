import { afterEach, expect, it, vi } from "vitest";
import { registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { RunConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { validateConfig } from "./configs";
import {
  cmakeBuildId,
  cmakeChooserConfigs,
  cmakeConfigureConfigs,
  isCMakeBuild,
  NEEDS_CONFIGURE,
  reloadCMakeProject,
  reloadCMakeProjects,
} from "./cmake";
import { runBeforeLaunch, taskLabel } from "./beforeLaunch";
import { resetRuns, startRun, useRun } from "./store";

const config = (id: string, kind: string, args: string[] = []): RunConfig => ({
  id,
  kind,
  args,
  name: id,
  command: "cmake",
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});
const configure = config("cmake:build:configure", "cmake", ["-S", ".", "-B", "build"]);
const build = config("cmake:build:build", "cmake", ["--build", "build"]);
const target = config("cmake:release:hello:build", "cmake", [
  "--build",
  "release",
  "--target",
  "hello",
  "--config",
  "Release",
]);
const app = { ...config("hello", "cmake-application"), beforeLaunch: [{ kind: "build", target: target.id }] };
const configs = [configure, build, target, app];
afterEach(() => resetRuns());

it("selects the target build, configure's build directory, and CTest's prerequisite", () => {
  expect(cmakeBuildId(configure, configs)).toBe(build.id);
  expect(cmakeBuildId(target, configs)).toBe(target.id);
  expect(cmakeBuildId(app, configs)).toBe(target.id);
  expect(
    cmakeBuildId(
      { ...config("ctest", "cmake", ["--test-dir", "build"]), beforeLaunch: [{ kind: "build", target: build.id }] },
      configs,
    ),
  ).toBe(build.id);
  expect(cmakeBuildId(config("script", "shell"), configs)).toBeNull();
  expect(cmakeBuildId(undefined, configs)).toBeNull();
  expect(isCMakeBuild(config("test", "cmake", ["--test-dir", "build"]))).toBe(false);
});

it("pairs build and executable IDs in nested CMake projects", () => {
  const module = "tools/hello";
  const nestedApp = { ...app, id: `cmake:release:hello:${module}`, module, beforeLaunch: [] };
  const nestedBuild = {
    ...target,
    id: `${target.id}:${module}`,
    module,
    params: { cmakeTargetKind: "EXECUTABLE" },
  };
  expect(cmakeChooserConfigs([nestedBuild, nestedApp])).toEqual([nestedApp]);
  expect(cmakeBuildId(nestedApp, [nestedBuild, nestedApp])).toBe(nestedBuild.id);
});

it.each(["success", "failed", "cancelled"])(
  "awaits a %s target build before launching, including saved run prerequisites",
  async (status) => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    useRun.setState({ configs });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = vi.fn(async () => {
      await pending;
      setContext("build.lastStatus", status);
    });
    const dispose = registerActions([{ id: "build.buildProject", title: "Build Project", run }]);
    try {
      const launch = runBeforeLaunch(app, [app.id]);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: { cmake: target.id, activate: false } }));
      finish();
      expect(await launch).toBe(status === "success");
      const legacy = { ...app, beforeLaunch: [{ kind: "run", target: target.id }] };
      expect(await runBeforeLaunch(legacy, [app.id])).toBe(status === "success");
      expect(taskLabel(app.beforeLaunch[0]!, configs)).toBe(target.name);
      expect(useRun.getState().sessions).toHaveLength(0);
    } finally {
      dispose();
    }
  },
);

it("sends explicit configure and build configurations to Build without creating Run tabs", async () => {
  const run = vi.fn(async () => setContext("build.lastStatus", "success"));
  const dispose = registerActions([{ id: "build.buildProject", title: "Build Project", run }]);
  try {
    for (const c of [configure, build, target]) {
      // oxlint-disable-next-line no-await-in-loop -- asserts each build's call before the next iteration; startRun shares run state
      expect(await startRun(c)).toBeNull();
      expect(run).toHaveBeenLastCalledWith(
        expect.objectContaining({ arg: { cmake: c.id, activate: true, title: c.name } }),
      );
    }
    expect(useRun.getState().sessions).toHaveLength(0);
  } finally {
    dispose();
  }
});

it("validates target build prerequisites while allowing a generic project build", () => {
  expect(validateConfig(app, configs).beforeLaunch).toBeUndefined();
  expect(validateConfig(app, []).beforeLaunch).toBeDefined();
  expect(
    validateConfig({ ...app, beforeLaunch: [{ kind: "build", target: app.id }] }, configs).beforeLaunch,
  ).toBeDefined();
  expect(
    validateConfig({ ...app, beforeLaunch: [{ kind: "build", target: "" }] }, configs).beforeLaunch,
  ).toBeUndefined();
});

it("configures once the build directories CMake never described, as CLion reloads the project", () => {
  const start = vi.fn(async () => null);
  const stale = {
    ...config("cmake:profile:configure", "cmake", ["--preset", "dev"]),
    params: { [NEEDS_CONFIGURE]: "true" },
  };
  const nestedStale = {
    ...config("cmake:build:configure:subproj", "cmake", ["-S", ".", "-B", "build"]),
    module: "subproj",
    params: { [NEEDS_CONFIGURE]: "true" },
  };
  const configs = [stale, nestedStale, config("cmake:profile:build", "cmake", ["--build", "out"])];
  reloadCMakeProjects("/reload", configs, start);
  reloadCMakeProjects("/reload", configs, start);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(stale);
  // Another command (a profile switch, edited options) is tried again.
  reloadCMakeProjects("/reload", [{ ...stale, args: ["--preset", "release"] }], start);
  expect(start).toHaveBeenCalledTimes(2);
});

it("reloads the active profile's CMake projects, resetting their cache first on reset", async () => {
  const withDir = (c: RunConfig, buildDir: string, cwd: string | null = null): RunConfig => ({
    ...c,
    cwd,
    params: { buildDir },
  });
  const app = withDir(configure, "cmake-build-debug");
  const lib = withDir({ ...configure, id: "cmake:lib:configure" }, "out/build", "C:/work/lib");
  const preset = withDir({ ...configure, id: "cmake:preset:configure", args: ["--preset", "dev"] }, "/abs/build/");
  const configs = [app, lib, preset, build, config("other", "cargo")];
  const started: RunConfig[] = [];
  const reset: string[] = [];
  const cached: Record<string, string> = { "C:/work/app/cmake-build-debug": "Release" };
  const run = (resetCache: boolean, list = configs) =>
    reloadCMakeProject(
      "C:/work/app",
      list,
      async (c) => started.push(c),
      async (dir) => {
        reset.push(dir);
        return cached[dir] ?? "";
      },
      resetCache,
    );

  expect(await run(false)).toBe(3);
  expect(started.map((c) => c.id)).toEqual([app.id, lib.id, preset.id]);
  expect(started[0]!.args).toEqual(app.args);
  expect(reset).toEqual([]);

  started.length = 0;
  await run(true);
  expect(reset).toEqual(["C:/work/app/cmake-build-debug", "C:/work/lib/out/build", "/abs/build"]);
  // The build type the cache held comes back; Debug when it held none; a preset sets its own.
  expect(started.map((c) => c.args.at(-1))).toEqual(["-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_BUILD_TYPE=Debug", "dev"]);

  // Arguments that already set it (either spelling) are kept as they are.
  started.length = 0;
  const typed = { ...app, args: [...app.args, "-D", "CMAKE_BUILD_TYPE=MinSizeRel"] };
  await run(true, [typed]);
  expect(started[0]!.args).toEqual(typed.args);

  // A failed reset (a locked cache) configures nothing and reaches the caller.
  started.length = 0;
  await expect(
    reloadCMakeProject(
      "/p",
      [app],
      async (c) => started.push(c),
      async () => Promise.reject(new Error("locked")),
      true,
    ),
  ).rejects.toThrow("locked");
  expect(started).toEqual([]);
  expect(cmakeConfigureConfigs([build, config("x", "cmake", ["-S", "."])])).toEqual([]);
});
