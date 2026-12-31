import { beforeEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { selectFlutterDevice, useFlutterDevices } from "@/workbench/flutterDevices";
import {
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type ToolWindowService,
} from "@/workbench/contributions";
import { selectedTarget } from "./sessionTargets";
import { rerunConfig, resetRuns, startRun, stopRunningInstances, useRun } from "./store";

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./dialogs", () => ({
  confirmRerun: confirm,
  confirmTerminate: vi.fn(async () => true),
  promptValue: vi.fn(),
  RunDialogsOverlay: () => null,
}));

const A = "emulator-5554";
const B = "emulator-5556";
const device = { platformType: null, category: "mobile", emulator: true, unavailable: null };
// As saved: no device of its own, so launches use the toolbar's.
const app: RunConfig = {
  id: "flutter:run",
  name: "flutter run",
  kind: "flutter",
  command: "flutter",
  args: ["run", "-t", "lib/main.dart"],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: "dart",
};

const connect = (...ids: string[]) =>
  useFlutterDevices.setState({
    list: { status: { kind: "ready" }, devices: ids.map((id) => ({ ...device, id, name: id })) },
  });
const sessions = () => useRun.getState().sessions;
const devices = () => sessions().map((s) => s.config.args.at(-1));

/** Starts `app` on the toolbar's device; without a backend the process is only pretended to run. */
async function run() {
  const session = (await startRun(app))!;
  useRun.setState((s) => ({
    sessions: s.sessions.map((x) => (x.id === session.id ? { ...x, status: "running", endedAt: null } : x)),
  }));
  return session.id;
}

beforeEach(() => {
  resetRuns();
  useRun.setState({ configs: [app], selectedId: app.id });
  useDebugRunSessions.setState({ sessions: [], serviceSessions: [] });
  confirm.mockClear();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify: () => undefined });
  connect(A, B);
  selectFlutterDevice(A);
});

it("keeps the first emulator's run when the second is chosen in the toolbar and run", async () => {
  const first = await run();
  selectFlutterDevice(B);
  // The toolbar offers Run, not Rerun, for the idle device.
  expect(selectedTarget(app.id, sessions(), [], app)).toBeNull();
  const second = await run();

  expect(confirm).not.toHaveBeenCalled();
  expect(sessions().map((s) => [s.id, s.status])).toEqual([
    [first, "running"],
    [second, "running"],
  ]);
  expect(devices()).toEqual([A, B]);
});

it("still restarts the run on the same emulator, and only that one", async () => {
  await run();
  selectFlutterDevice(B);
  await run();
  expect(selectedTarget(app.id, sessions(), [], app)).not.toBeNull();
  confirm.mockResolvedValueOnce(false);
  expect(await startRun(app)).toBeNull();
  expect(confirm).toHaveBeenCalledWith(app.name, 1);
});

it("reruns a tab on its own emulator whatever the toolbar shows, while it is connected", async () => {
  await run();
  selectFlutterDevice(B);
  expect(rerunConfig(sessions()[0]!).args).toEqual([...app.args, "-d", A]);
  connect(B);
  expect(rerunConfig(sessions()[0]!).args).toEqual([...app.args, "-d", B]);
});

it("debugs on the second emulator without stopping the debugger of the first", async () => {
  const stop = vi.fn(async () => {});
  const onA = { ...app, args: [...app.args, "-d", A] };
  const debug = {
    id: 1,
    configId: app.id,
    config: onA,
    name: app.name,
    startedAt: 0,
    paused: false,
    stop,
    resume: () => {},
    show: () => {},
    rerun: null,
  };
  useDebugRunSessions.setState({
    serviceSessions: [
      { id: 1, config: onA, startedAt: 0, status: "running", processId: null, rerun: null, stop, show: () => {} },
    ],
  });
  selectFlutterDevice(B);
  expect(selectedTarget(app.id, [], [debug], app)).toBeNull();
  expect(await stopRunningInstances(app)).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  selectFlutterDevice(A);
  expect(selectedTarget(app.id, [], [debug], app)?.debug).toBe(true);
  expect(await stopRunningInstances(app)).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
});

it("keeps the launch device out of the saved configuration and respects a later explicit pin", async () => {
  const saved = { ...app, args: [...app.args], detected: false };
  useRun.setState({ configs: [saved] });
  const session = (await startRun(saved))!;
  expect(session.config.args).toEqual([...app.args, "-d", A]);
  expect(useRun.getState().configs).toEqual([{ ...app, detected: false }]);
  const edited = { ...saved, args: [...saved.args, "--device-id", B] };
  useRun.setState({ configs: [edited] });
  expect(rerunConfig(session)).toBe(edited);
});

it("falls back when only a different device with the old ID as a prefix remains", async () => {
  await run();
  selectFlutterDevice(B);
  connect(A + "0", B);
  expect(rerunConfig(sessions()[0]!).args).toEqual([...app.args, "-d", B]);
  connect();
  expect(rerunConfig(sessions()[0]!)).toBe(app);
});

it("reruns a non-Flutter configuration with its latest saved arguments", () => {
  const original = { ...app, kind: "shell", command: "echo", args: ["-d", A], debugAdapter: null };
  const edited = { ...original, args: ["updated"] };
  useRun.setState({ configs: [edited] });
  selectFlutterDevice(B);
  expect(rerunConfig({ config: original })).toBe(edited);
});
