import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  started: 0,
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok", data: { id: ++ipc.started } })),
  runList: vi.fn(async () => []),
  runStop: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
const openTarget = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./navigate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./navigate")>()),
  openTarget,
}));

import { registerActions } from "@/platform/actions";
import { provideToolWindowService, type ToolWindowService } from "@/workbench/contributions";
import { noteTestSelection, recentTests, recordRecentTests, useRecentTests } from "./recentTests";
import { RecentTestsOverlay } from "./RecentTestsPopup";
import { onRunExited, resetRuns, runtime, startRun, stopSession, useRun } from "./store";
import { TestResults, type TestEvent } from "./testing";
import { useProject } from "@/platform/project";

const config = (id: string, over: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "npx",
  args: ["vitest", "run"],
  cwd: null,
  env: {},
  detected: false,
  isTest: true,
  debugAdapter: null,
  ...over,
});
const all = config("all tests");

type Outcomes = Record<string, "passed" | "failed" | "skipped">;
const events = (outcomes: Outcomes): TestEvent[] =>
  Object.entries(outcomes).map(([name, status]) => ({ type: "result", path: ["cart.test.ts", name], status }));

function record(
  launch: { config: RunConfig; baseConfig?: RunConfig },
  outcomes: Outcomes,
  outcome: Parameters<typeof recordRecentTests>[2] = {
    exitCode: Object.values(outcomes).includes("failed") ? 1 : 0,
    stopped: false,
  },
  at?: number,
) {
  const results = new TestResults();
  results.apply(events(outcomes));
  results.finish(outcome?.exitCode ?? 0);
  recordRecentTests(launch, results, outcome, at);
}
const listed = (now?: number) =>
  recentTests(now).map((e) => (e.kind === "test" ? e.path.at(-1) : `[${e.config.name}]`));

beforeEach(() => {
  ipc.runStart.mockClear();
  openTarget.mockClear();
  provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService);
});
afterEach(() => {
  cleanup();
  resetRuns();
});

it("lists failed tests one by one and a run without failures as a whole, newest first", () => {
  record({ config: config("api") }, { ok: "passed" }, undefined, 1000);
  record({ config: all }, { adds: "failed", removes: "passed", totals: "failed" }, undefined, 2000);
  expect(listed(3000)).toEqual(["adds", "totals", "[api]"]);
});

it("lists the run once each of its failed tests has passed", () => {
  record({ config: all }, { adds: "failed", removes: "passed" });
  record({ config: config("one", { name: "adds" }), baseConfig: all }, { adds: "passed" });
  expect(listed().sort()).toEqual(["[adds]", "[all tests]"]);
});

it("keeps the whole run when Rerun Failed Tests narrows it under the same id", () => {
  record({ config: all }, { adds: "failed", removes: "passed" });
  record({ config: { ...all, name: "Failed: all tests" }, baseConfig: all }, { adds: "passed", removes: "skipped" });
  const entries = recentTests();
  expect(entries.map((e) => e.config.name)).toEqual(["all tests"]);
});

it("lists a run whose every test failed once they pass, counting them all", () => {
  record({ config: all }, { adds: "failed", totals: "failed" });
  record({ config: config("one"), baseConfig: all }, { adds: "passed", totals: "passed" });
  expect(recentTests().map((e) => e.kind === "run" && [e.config.name, e.count])).toContainEqual(["all tests", 2]);
});

it("forgets a failed test its configuration no longer has, but not one that was skipped or not reached", () => {
  record({ config: all }, { adds: "failed", old: "failed", slow: "failed" });
  record({ config: all }, {}, { exitCode: 130, stopped: true });
  record({ config: all }, {}, { exitCode: 1, stopped: false });
  record({ config: config("other") }, { ping: "failed" });
  expect(listed().sort()).toEqual(["adds", "old", "ping", "slow"]);
  // Fail-fast: it may not have reached the others.
  record({ config: all }, { adds: "failed" });
  expect(listed().sort()).toEqual(["adds", "old", "ping", "slow"]);
  record({ config: all }, { adds: "passed", slow: "skipped" });
  expect(listed().sort()).toEqual(["ping", "slow"]);
});

it("doesn't list a fail-fast run as passed while a test it didn't reach still fails", () => {
  record({ config: all }, { adds: "passed", ships: "failed" });
  record({ config: all }, { adds: "failed" });
  record({ config: config("one"), baseConfig: all }, { adds: "passed" });
  expect(listed().sort()).toEqual(["[one]", "ships"]);
});

it("forgets a renamed test that last failed when run alone", () => {
  record({ config: all }, { adds: "failed" });
  record({ config: config("one"), baseConfig: all }, { adds: "failed" });
  record({ config: all }, { sums: "passed" });
  expect(listed()).toEqual(["[all tests]"]);
});

it("takes a passed selection's tests as passed when the report names only their file", () => {
  record({ config: all }, { adds: "failed", totals: "failed" });
  const one = config("one");
  noteTestSelection(one, all, [["cart.test.ts", "adds"]]);
  const file = new TestResults();
  file.apply([{ type: "result", path: ["cart.test.ts"], status: "passed" }]);
  recordRecentTests({ config: one, baseConfig: all }, file, { exitCode: 0, stopped: false });
  expect(listed().sort()).toEqual(["[one]", "totals"]);
});

it("keeps a selected test that was skipped, and one another launch of the same id didn't select", () => {
  const rerun = (outcomes: Outcomes, args: string[]) =>
    record({ config: { ...all, args }, baseConfig: all }, outcomes, { exitCode: 0, stopped: false });
  const both = [
    ["cart.test.ts", "adds"],
    ["cart.test.ts", "ships"],
  ];
  record({ config: all }, { adds: "failed", ships: "failed" });
  noteTestSelection({ ...all, args: ["-t", "adds|ships"] }, all, both);
  rerun({ adds: "passed" }, ["-t", "adds", "-u"]);
  expect(listed()).toEqual(["ships"]);
  rerun({ adds: "passed", ships: "skipped" }, ["-t", "adds|ships"]);
  expect(listed()).toEqual(["ships"]);
});

it("doesn't take a documentation test Cargo can't select as rerun", () => {
  const doctest = ["Doc-tests a", "src/lib.rs - foo (line 3)"];
  const results = new TestResults();
  results.apply([...events({ adds: "failed" }), { type: "result", path: doctest, status: "failed" }]);
  recordRecentTests({ config: all }, results, { exitCode: 1, stopped: false });
  const one = config("one");
  noteTestSelection(one, all, [["cart.test.ts", "adds"], doctest]);
  record({ config: one, baseConfig: all }, { adds: "passed" });
  expect(listed()).toContain(doctest[1]);
});

it("keeps failed tests when the whole run passed without running any", () => {
  record({ config: all }, { adds: "failed" });
  record({ config: all }, {});
  expect(listed()).toEqual(["adds"]);
});

it("doesn't take a test narrowed out of a part of the run as removed", () => {
  const part = config("context:tests:all:pkg1");
  record({ config: part, baseConfig: all }, { adds: "failed", ships: "failed" });
  record({ config: part, baseConfig: all }, { adds: "passed" });
  expect(listed()).toEqual(["ships"]);
});

it("takes a debugged selection of the base's own id as that, not as the whole run", () => {
  record({ config: all }, { adds: "failed", ships: "failed" });
  const plugin = { ...all, args: ["--only", "adds"] };
  noteTestSelection(plugin, all, [["cart.test.ts", "adds"]]);
  record({ config: plugin }, { adds: "passed" });
  expect(listed()).toEqual(["ships"]);
});

it("keeps a failed test when running it alone found no test", () => {
  record({ config: all }, { adds: "failed" });
  noteTestSelection(config("one"), all, [["cart.test.ts", "adds"]]);
  record({ config: config("one"), baseConfig: all }, {});
  expect(listed()).toEqual(["adds"]);
});

it("keeps a test's own configuration when it fails again in a debug session, which has no base", () => {
  record({ config: all }, { adds: "failed" });
  noteTestSelection(config("one"), all, [["cart.test.ts", "adds"]]);
  record({ config: config("one") }, { adds: "failed" });
  expect(recentTests().map((e) => [e.config.id, e.baseConfig?.id])).toEqual([["one", "all tests"]]);
});

it("doesn't list a run that only counted its failures", () => {
  const results = new TestResults();
  results.apply([...events({ adds: "passed" }), { type: "summary", passed: 1, failed: 2 }]);
  recordRecentTests({ config: all }, results, { exitCode: 1, stopped: false });
  expect(listed()).toEqual([]);
});

it("takes a watch mode cycle for some of the tests, not for the whole run", () => {
  record({ config: all }, { adds: "failed", totals: "failed" });
  record({ config: all }, { adds: "passed" }, null);
  expect(listed()).toEqual(["totals"]);
});

it("doesn't list a run that was stopped, ran nothing, or failed outside its tests", () => {
  record({ config: config("stopped") }, { a: "passed" }, { exitCode: 130, stopped: true });
  record({ config: config("skipped") }, { a: "skipped" });
  record({ config: config("coverage") }, { a: "passed" }, { exitCode: 1, stopped: false });
  expect(listed()).toEqual([]);
});

it("tells apart tests of the same path in two folders", () => {
  record({ config: config("web", { cwd: "web" }) }, { adds: "failed" });
  record({ config: config("api", { cwd: "api" }) }, { adds: "passed" });
  expect(listed().sort()).toEqual(["[api]", "adds"]);
});

it("matches a JVM class whatever module folder it ran in, and a folder written as the project's", () => {
  const maven = (id: string, cwd: string | null) => config(id, { kind: "maven", command: "mvn", args: ["test"], cwd });
  const ran = (c: RunConfig, status: "passed" | "failed") => {
    const results = new TestResults();
    results.apply([{ type: "result", path: ["com.acme.OrderTest", "ships"], status }]);
    recordRecentTests({ config: c }, results, { exitCode: status === "passed" ? 0 : 1, stopped: false });
  };
  ran(maven("root", null), "failed");
  ran(maven("api", "api"), "passed");
  expect(listed().sort()).toEqual(["[api]", "[root]"]);
  // Another module can have a class of the same name.
  ran(maven("api", "api"), "failed");
  ran(maven("web", "web"), "passed");
  expect(listed().sort()).toEqual(["[web]", "ships"]);

  useProject.setState({ project: { root: "/p", name: "p" } as never });
  record({ config: config("web", { cwd: "/p/web" }) }, { adds: "failed" });
  record({ config: config("one", { cwd: "web" }) }, { adds: "passed" });
  expect(listed()).not.toContain("adds");
  useProject.setState({ project: null });
});

it("replaces a suite that failed as a whole with its tests", () => {
  const suite = new TestResults();
  suite.apply([{ type: "result", path: ["cart.test.ts"], status: "failed" }]);
  recordRecentTests({ config: all }, suite, { exitCode: 1, stopped: false });
  expect(listed()).toEqual(["cart.test.ts"]);
  record({ config: all }, { adds: "failed" });
  expect(listed()).toEqual(["adds"]);
});

it("forgets results after a day", () => {
  const day = 24 * 60 * 60 * 1000;
  record({ config: all }, { adds: "failed" }, undefined, 1000);
  expect(listed(1000 + day)).toEqual(["adds"]);
  expect(listed(1001 + day)).toEqual([]);
});

/** A run through the store that ends with `outcomes`. */
async function finishRun(c: RunConfig, outcomes: Outcomes, code: number) {
  const session = (await startRun(c, undefined, undefined, { prepared: true }))!;
  runtime(session.id)!.tests!.apply(events(outcomes));
  onRunExited(ipc.started as never, code);
  await vi.waitFor(() => expect(useRun.getState().sessions.find((s) => s.id === session.id)!.status).toBe("finished"));
  return session.id;
}
async function watcher() {
  const session = (await startRun({ ...all, watch: true }, undefined, undefined, { prepared: true }))!;
  useRun.setState((s) => ({ sessions: s.sessions.map((x) => (x.id === session.id ? { ...x, watching: true } : x)) }));
  return { id: session.id, tests: runtime(session.id)!.tests! };
}
const open = () => {
  useRecentTests.setState({ open: true });
  render(<RecentTestsOverlay />);
  return screen.getByRole("textbox", { name: "Search tests" });
};
const options = () => screen.getAllByRole("option").map((o) => o.textContent);

it("runs only the failed test on Enter, and it leaves the list when it passes", async () => {
  await finishRun(all, { "adds (1)": "failed", removes: "passed" }, 1);
  ipc.runStart.mockClear();
  const input = open();
  expect(options()).toEqual(["adds (1)cart.test.ts"]);
  fireEvent.keyDown(input, { key: "Enter" });
  await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledOnce());
  expect(ipc.runStart.mock.calls[0]![0].args).toEqual(["vitest", "run", "cart.test.ts", "-t", "^(?:adds \\(1\\))$"]);
  expect(screen.queryByRole("dialog")).toBeNull();

  const session = useRun.getState().sessions.find((s) => s.config.name === "adds (1)")!;
  expect(session.baseConfig?.id).toBe(all.id);
  runtime(session.id)!.tests!.apply(events({ "adds (1)": "passed" }));
  onRunExited(ipc.started as never, 0);
  await vi.waitFor(() => expect(listed().sort()).toEqual(["[adds (1)]", "[all tests]"]));
});

it("still runs a failed test whose tab was closed, with the configuration as saved now", async () => {
  const id = await finishRun(all, { adds: "failed" }, 1);
  const { closeSession } = await import("./store");
  closeSession(id);
  useRun.setState({ configs: [{ ...all, args: ["vitest", "run", "--bail=1"] }] });
  ipc.runStart.mockClear();
  fireEvent.keyDown(open(), { key: "Enter" });
  await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledOnce());
  expect(ipc.runStart.mock.calls[0]![0].args).toEqual([
    "vitest",
    "run",
    "--bail=1",
    "cart.test.ts",
    "-t",
    "^(?:adds)$",
  ]);
});

it("takes the chosen test as passed when Vitest prints only its file", async () => {
  await finishRun(all, { adds: "failed", ships: "failed" }, 1);
  fireEvent.keyDown(open(), { key: "Enter" });
  await vi.waitFor(() => expect(useRun.getState().sessions.some((s) => s.config.name === "adds")).toBe(true));
  await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledTimes(2));
  const session = useRun.getState().sessions.find((s) => s.config.name === "adds")!;
  await vi.waitFor(() => expect(useRun.getState().sessions.find((s) => s.id === session.id)!.runId).toBe(ipc.started));
  runtime(session.id)!.tests!.apply([{ type: "result", path: ["cart.test.ts"], status: "passed" }]);
  onRunExited(ipc.started as never, 0);
  await vi.waitFor(() => expect(listed().sort()).toEqual(["[adds]", "ships"]));
});

it("runs the whole configuration when its tool can't run one test", async () => {
  const script = config("script", { command: "./check.sh", args: ["--all"] });
  record({ config: script }, { adds: "failed" });
  fireEvent.keyDown(open(), { key: "Enter" });
  await vi.waitFor(() => expect(ipc.runStart).toHaveBeenCalledOnce());
  expect(ipc.runStart.mock.calls[0]![0]).toMatchObject({ command: "./check.sh", args: ["--all"] });
});

it("debugs on Shift+Enter and says so while Shift is held", async () => {
  const debug = vi.fn();
  const dispose = registerActions([
    { id: "run.debugConfig", title: "Debug", category: "Run", run: ({ arg }) => debug(arg) },
  ]);
  record({ config: all }, { adds: "failed" });
  const input = open();
  expect(screen.getByText("Run Recent Tests")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Shift", shiftKey: true });
  expect(screen.getByText("Debug Recent Tests")).toBeTruthy();
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  await vi.waitFor(() => expect(debug).toHaveBeenCalledOnce());
  expect(debug.mock.calls[0]![0]).toMatchObject({ name: "adds" });
  expect(ipc.runStart).not.toHaveBeenCalled();
  dispose();
});

it("filters by test and suite, and F4 opens the chosen test's source without running it", () => {
  const results = new TestResults();
  const location = { path: "src/cart.test.ts", line: 7, resolve: "path" as const };
  results.apply([
    { type: "result", path: ["CartTest", "adds"], status: "failed" },
    { type: "result", path: ["OrderTest", "ships"], status: "failed" },
    { type: "location", path: ["OrderTest", "ships"], location },
  ]);
  recordRecentTests({ config: all }, results, { exitCode: 1, stopped: false });
  const input = open();
  act(() => void fireEvent.change(input, { target: { value: "order" } }));
  expect(options()).toEqual(["shipsOrderTest"]);
  fireEvent.keyDown(input, { key: "F4" });
  expect(openTarget).toHaveBeenCalledWith(location, "/", true, undefined, undefined);
  expect(ipc.runStart).not.toHaveBeenCalled();
});

it("ignores F4 on a passed run and Enter with nothing found", () => {
  record({ config: all }, { adds: "passed" });
  const input = open();
  expect(options()).toEqual(["all tests1 passed"]);
  fireEvent.keyDown(input, { key: "F4" });
  act(() => void fireEvent.change(input, { target: { value: "zzz" } }));
  fireEvent.keyDown(input, { key: "Enter" });
  expect(useRecentTests.getState().open).toBe(true);
  expect(ipc.runStart).not.toHaveBeenCalled();
});

it("doesn't bring back a watcher's old failure when the watcher is stopped", async () => {
  const { id, tests } = await watcher();
  tests.apply(events({ adds: "failed" }));
  tests.apply([{ type: "end" }]);
  record({ config: all }, { adds: "failed" }, null);
  record({ config: config("one"), baseConfig: all }, { adds: "passed" });
  onRunExited(ipc.started as never, 143);
  await vi.waitFor(() => expect(useRun.getState().sessions.find((s) => s.id === id)!.status).toBe("finished"));
  expect(listed()).toEqual(["[one]"]);
});

it("runs nothing when another project is opened while the launch is prepared", async () => {
  record({ config: all }, { adds: "failed" });
  fireEvent.keyDown(open(), { key: "Enter" });
  useProject.setState({ project: { root: "/other", name: "other" } as never });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(ipc.runStart).not.toHaveBeenCalled();
  expect(useRun.getState().configs).toEqual([]);
  useProject.setState({ project: null });
});

it("a stopped run reports no pass, and another project starts with an empty list", async () => {
  const session = (await startRun(all, undefined, undefined, { prepared: true }))!;
  runtime(session.id)!.tests!.apply(events({ adds: "failed", removes: "passed" }));
  await stopSession(session.id);
  onRunExited(ipc.started as never, 143);
  await vi.waitFor(() => expect(listed()).toEqual(["adds"]));

  const again = (await startRun(all, undefined, undefined, { prepared: true }))!;
  runtime(again.id)!.tests!.apply([{ type: "start", path: ["cart.test.ts", "adds"] }]);
  await stopSession(again.id);
  onRunExited(ipc.started as never, 0);
  await vi.waitFor(() => expect(useRun.getState().sessions.find((s) => s.id === again.id)!.status).toBe("finished"));
  expect(listed()).toEqual(["adds"]);
  resetRuns();
  expect(listed()).toEqual([]);
});
