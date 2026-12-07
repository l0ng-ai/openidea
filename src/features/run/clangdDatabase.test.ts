import { afterEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { activeCMakeBuildDir, syncClangdDatabase } from "./clangdDatabase";
import { resetRuns, useRun } from "./store";

const configure = (buildDir: string, params: Record<string, string> = {}): RunConfig => ({
  id: "cmake:profile:configure",
  name: "CMake Configure",
  kind: "cmake",
  command: "cmake",
  args: ["--preset", "dev"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
  params: { buildDir, cmakeProfile: "dev", ...params },
});

afterEach(() => resetRuns());

it("names the active profile's build directory, not an automatically discovered one's", () => {
  expect(activeCMakeBuildDir([configure("build/dev")])).toBe("build/dev");
  const discovered = { ...configure("build"), params: { buildDir: "build" } };
  expect(activeCMakeBuildDir([discovered])).toBeNull();
  expect(activeCMakeBuildDir([])).toBeNull();
});

it("restarts clangd when another profile becomes active, or once the active one is first configured", () => {
  const restart = vi.fn(async () => {});
  const stop = syncClangdDatabase(restart);
  // The first load: clangd started with this directory already.
  useRun.setState({ configs: [configure("build/dev")] });
  expect(restart).not.toHaveBeenCalled();
  useRun.setState({ configs: [configure("build/dev")] });
  expect(restart).not.toHaveBeenCalled();
  // Another profile.
  useRun.setState({ configs: [configure("build/release")] });
  expect(restart).toHaveBeenCalledTimes(1);

  // The active profile's directory is configured for the first time (by the build task that
  // reloads the CMake project): the configurations come back without the mark.
  useRun.setState({ configs: [configure("build/release", { cmakeNeedsConfigure: "true" })] });
  expect(restart).toHaveBeenCalledTimes(1);
  useRun.setState({ configs: [configure("build/release", { cmakeNeedsConfigure: "true" })] });
  expect(restart).toHaveBeenCalledTimes(1);
  useRun.setState({ configs: [configure("build/release")] });
  expect(restart).toHaveBeenCalledTimes(2);
  useRun.setState({ configs: [configure("build/release")] });
  expect(restart).toHaveBeenCalledTimes(2);
  // A first profile, configured by the IDE once it appears.
  useRun.setState({ configs: [] });
  useRun.setState({ configs: [configure("build/debug", { cmakeNeedsConfigure: "true" })] });
  useRun.setState({ configs: [configure("build/debug")] });
  expect(restart).toHaveBeenCalledTimes(3);

  stop();
  useRun.setState({ configs: [configure("build/dev")] });
  expect(restart).toHaveBeenCalledTimes(3);
});
