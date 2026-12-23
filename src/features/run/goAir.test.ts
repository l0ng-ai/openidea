import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { airPromptEnabled, airPromptKey } from "@/platform/goAirPrompt";
import type { commands, OutputChunk, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import type { Ask } from "@/workbench/messages";
import { runBeforeLaunch } from "./beforeLaunch";
import { runConfigurationToCompletion } from "./configurationChecks";
import { onRunExited, resetRuns, runtime, startRun, stopSession, useRun } from "./store";

const { runStart, ask } = vi.hoisted(() => ({ runStart: vi.fn<typeof commands.runStart>(), ask: vi.fn<Ask>() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, runStart, cancelRequest: async () => undefined },
  };
});
vi.mock("@/workbench/messages", async (original) => ({ ...(await original<object>()), ask }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  Channel: class {
    onmessage?: (chunk: OutputChunk) => void;
    constructor(handler?: (chunk: OutputChunk) => void) {
      this.onmessage = handler;
    }
  },
}));

const config: RunConfig = {
  id: "go:run:api",
  name: "go run ./cmd/api",
  kind: "go",
  command: "go",
  args: ["run", "./cmd/api"],
  params: { module: "service" },
  cwd: "service",
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
};
const compound: RunConfig = { ...config, id: "group", kind: "compound", command: "", compound: [config.id] };
const install = vi.fn<(name: unknown) => Promise<void>>().mockResolvedValue(undefined);
const notify = vi.fn();
function airError(missing = true) {
  runStart.mockResolvedValueOnce({
    status: "error",
    error: { kind: "notFound", message: "Air unavailable", data: { type: "tool", tool: "air", missing } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useProject.setState({ project: { root: "/p", name: "p", trusted: true, isGit: false, settings: {} } });
  provideNotificationService({ notify });
  runStart.mockResolvedValue({
    status: "ok",
    data: { id: 7, configId: config.id, name: config.name, pid: 42, running: true, pty: false },
  });
  return registerAction({ id: "tools.install", title: "Install", run: ({ arg }) => install(arg) });
});
afterEach(() => {
  resetRuns(false);
  useProject.setState({ project: null });
  localStorage.clear();
});

it.each(["install", "cancel"])("asks once and retries Go with a fresh output channel after %s", async (button) => {
  airError();
  ask.mockResolvedValueOnce({ button, checked: false });
  const session = await startRun(config);
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]![0].checkbox).toBe("Don't ask again for this project");
  expect(airPromptEnabled(airPromptKey("/p"))).toBe(true);
  if (button === "install") expect(install).toHaveBeenCalledExactlyOnceWith("air");
  else expect(install).not.toHaveBeenCalled();
  expect(runStart).toHaveBeenCalledTimes(2);
  const [first, retry] = runStart.mock.calls;
  expect(first![0].params).toEqual({ module: "service", __airLaunch: "prompt" });
  expect(retry![0].params).toEqual(button === "install" ? config.params : { module: "service", __airLaunch: "skip" });
  expect(config.params).toEqual({ module: "service" });
  expect(session?.config.params).toEqual(config.params);
  expect(session?.status).toBe("running");
  expect(retry![1]).not.toBe(first![1]);
  retry![1].onmessage({ kind: "stdout", text: "listening\n" });
  await vi.waitFor(() => expect(runtime(session!.id)!.console.text()).toContain("listening"));
});

it("remembers a missing-Air dismissal for the owning project and still detects a later installation", async () => {
  const project = useProject.getState().project!;
  const workspace = { version: 1, name: "services", projects: ["/p", "/other"] };
  useProject.setState({ project: { ...project, workspace } });
  const other = { ...config, params: { module: "/other/service" } };
  ask.mockResolvedValueOnce({ button: "cancel", checked: true });
  airError();
  await startRun(other);
  expect(airPromptEnabled(airPromptKey("/other"))).toBe(false);
  expect(airPromptEnabled(airPromptKey("/p"))).toBe(true);
  resetRuns(false);
  useProject.setState({ project: { ...project, root: "/other" } });
  airError();
  expect((await startRun(config))?.status).toBe("running");
  expect(runStart.mock.calls.at(-1)![0].params?.__airLaunch).toBe("skip");
  expect(ask).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
  resetRuns(false);
  await startRun(config);
  expect(runStart.mock.calls.at(-1)![0].params?.__airLaunch).toBe("prompt");
  expect(ask).toHaveBeenCalledOnce();
});

it("keeps a network share's reminder separate from the other workspace members", async () => {
  const project = useProject.getState().project!;
  const root = "//server/share/worker";
  const workspace = { version: 1, name: "services", projects: ["/p", root] };
  useProject.setState({ project: { ...project, workspace } });
  ask.mockResolvedValueOnce({ button: "cancel", checked: true });
  airError();
  await startRun({ ...config, params: { module: root + "/cmd" } });
  expect(airPromptEnabled(airPromptKey(root))).toBe(false);
  expect(airPromptEnabled(airPromptKey("/p"))).toBe(true);
});

it("discards a checked answer after the project closes and reopens", async () => {
  airError();
  ask.mockImplementationOnce(async () => {
    const { project } = useProject.getState();
    useProject.setState({ project: null });
    useProject.setState({ project });
    return { button: "install", checked: true };
  });
  await startRun(config);
  expect(runStart).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
  expect(airPromptEnabled(airPromptKey("/p"))).toBe(true);
});

it("runs without Air and offers to fix an invalid executable instead of installing", async () => {
  airError(false);
  expect((await startRun(config))?.status).toBe("running");
  expect(ask).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();
  expect(runStart.mock.calls[1]![0].params?.__airLaunch).toBe("skip");
});

it("never starts a process when the session is stopped during installation", async () => {
  airError();
  ask.mockResolvedValueOnce({ button: "install", checked: false });
  let finish!: () => void;
  install.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
  const starting = startRun(config);
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  await stopSession(useRun.getState().sessions[0]!.id);
  finish();
  await starting;
  expect(runStart).toHaveBeenCalledOnce();
  expect(useRun.getState().sessions[0]).toMatchObject({ stopped: true, status: "finished" });
});

it("does not request an installation prompt on unattended runs", async () => {
  await startRun(config, undefined, undefined, { unattended: () => true });
  expect(runStart).toHaveBeenCalledOnce();
  expect(runStart.mock.calls[0]![0].params?.__airLaunch).not.toBe("prompt");
  expect(ask).not.toHaveBeenCalled();
});

it("skips even installed Air for a before launch task", async () => {
  useRun.setState({ configs: [config] });
  const app = { ...config, id: "app", beforeLaunch: [{ kind: "run", target: config.id }] };
  onRunExited(7, 0);
  expect(await runBeforeLaunch(app, [app.id])).toBe(true);
  expect(runStart).toHaveBeenCalledOnce();
  expect(runStart.mock.calls[0]![0].params).toEqual({ ...config.params, __airLaunch: "skip" });
  expect(useRun.getState().sessions[0]!.config.params).toEqual(config.params);
  expect(ask).not.toHaveBeenCalled();
});

it.each([0, 1])("waits for a compound before launch task without Air, last exit code %i", async (code) => {
  const migrate = { ...config, id: "go:run:migrate", name: "Migrate", args: ["run", "./cmd/migrate"] };
  const group = { ...compound, compound: [migrate.id, config.id] };
  useRun.setState({ configs: [migrate, config, group] });
  const app = { ...config, id: "app", beforeLaunch: [{ kind: "run", target: group.id }] };
  runStart.mockResolvedValueOnce({
    status: "ok",
    data: { id: 6, configId: migrate.id, name: migrate.name, pid: 41, running: true, pty: false },
  });
  onRunExited(6, 0);
  onRunExited(7, code);
  expect(await runBeforeLaunch(app, [app.id])).toBe(code === 0);
  expect(runStart.mock.calls.map(([run]) => [run.id, run.params?.__airLaunch])).toEqual([
    [migrate.id, "skip"],
    [config.id, "skip"],
  ]);
  expect(ask).not.toHaveBeenCalled();
});

it("runs background checks to completion without Air", async () => {
  onRunExited(7, 0);
  const results = await runConfigurationToCompletion(config, new AbortController().signal);
  expect(results).toMatchObject([{ status: "finished", exitCode: 0 }]);
  expect(runStart.mock.calls[0]![0].params?.__airLaunch).toBe("skip");
  expect(ask).not.toHaveBeenCalled();
});

it("keeps the configured Air mode for ordinary compound members", async () => {
  useRun.setState({ configs: [config, compound] });
  await startRun(compound);
  expect(runStart.mock.calls[0]![0].params).toEqual(config.params);
});
