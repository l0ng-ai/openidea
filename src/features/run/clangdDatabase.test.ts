import { afterEach, expect, it, vi } from "vitest";
import { emitLocalIdeEvent, type RunConfig } from "@/platform/ipc";
import { activeCMakeBuildDir, syncClangdDatabase } from "./clangdDatabase";
import { resetRuns, useRun, type RunSession } from "./store";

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

  const session = (run: number, config: RunConfig) => ({ runId: run, config }) as unknown as RunSession;
  useRun.setState({
    sessions: [
      session(1, configure("build/release", { cmakeNeedsConfigure: "true" })),
      session(2, configure("build/release")),
    ],
  });
  emitLocalIdeEvent({ type: "runExited", run: 2, code: 0 });
  expect(restart).toHaveBeenCalledTimes(1);
  emitLocalIdeEvent({ type: "runExited", run: 1, code: 1 });
  expect(restart).toHaveBeenCalledTimes(1);
  emitLocalIdeEvent({ type: "runExited", run: 1, code: 0 });
  expect(restart).toHaveBeenCalledTimes(2);

  stop();
  useRun.setState({ configs: [configure("build/dev")] });
  expect(restart).toHaveBeenCalledTimes(2);
});
