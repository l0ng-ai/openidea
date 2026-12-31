import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

/** The data folder: path → text and modification time. */
const disk = vi.hoisted(() => ({ files: new Map<string, { text: string; mtimeMs: number }>(), clock: 0 }));
const ok = vi.hoisted(
  () =>
    <T>(data: T) =>
      Promise.resolve({ status: "ok", data }),
);
const ipc = vi.hoisted(() => ({
  runStart: vi.fn(async (_config: RunConfig, _options: unknown, _channel: unknown) => ({
    status: "ok",
    data: { id: 7, pty: false },
  })),
  runStop: () => ok(null),
  fsScratchesDir: () => ok("/data/scratches"),
  fsReadDir: vi.fn(async (dir: string) => {
    const entries = [...disk.files]
      .filter(([path]) => path.startsWith(`${dir}/`))
      .map(([path, { mtimeMs }]) => ({ path, name: path.slice(dir.length + 1), kind: "file", mtimeMs }));
    return entries.length
      ? { status: "ok", data: entries }
      : { status: "error", error: { kind: "notFound", message: "no such folder", data: null } };
  }),
  fsReadRange: (path: string, offset: number, len: number) => {
    const bytes = new TextEncoder().encode(disk.files.get(path)!.text).slice(offset, offset + len);
    return ok({ offset, data: btoa(String.fromCharCode(...bytes)), total: 0 });
  },
  fsReadText: (path: string) => ok(disk.files.get(path)?.text ?? '{"scripts":{"test":"vitest run"}}'),
  vcsWritePatch: vi.fn(async (path: string, text: string): Promise<unknown> => {
    disk.files.set(path, { text, mtimeMs: ++disk.clock });
    return ok(null);
  }),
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

import { useProject } from "@/platform/project";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { type ImportedTestsTab, useStackTraces } from "./stackTrace";
import { onRunExited, resetRuns, runtime, startRun, stopSession } from "./store";
import { pastRuns, recordTestRun, showTestHistory } from "./testHistory";
import { TestResults, type TestEvent } from "./testing";
import { testResultsXml } from "./testing/export";

const ROOT = "/work/app";
const openProject = (root: string | null) => useProject.setState({ project: root ? ({ root } as never) : null });

function results(...events: TestEvent[]) {
  const r = new TestResults();
  r.apply(events);
  r.finish(0);
  return r;
}
const passed = (...path: string[]): TestEvent => ({ type: "result", path, status: "passed" });
const failed = (...path: string[]): TestEvent => ({ type: "result", path, status: "failed" });
const xml = (name: string, ...events: TestEvent[]) =>
  testResultsXml(results(...events), { name, cwd: ROOT, date: new Date() });
const record = (name: string, ...events: TestEvent[]) => recordTestRun(ROOT, xml(name, ...events));
const names = async (root = ROOT) => (await pastRuns(root)).map((r) => r.name);
const items = () =>
  useContextMenuStore.getState().menu!.items as {
    label: string;
    icon?: string;
    shortcut?: string;
    disabled?: boolean;
    run?: () => void;
  }[];
const tabs = () => useStackTraces.getState().tabs as ImportedTestsTab[];

beforeEach(() => {
  vi.clearAllMocks();
  disk.files.clear();
  openProject(ROOT);
  useStackTraces.setState({ tabs: [], dialog: null });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show: vi.fn(), hide: vi.fn() } as unknown as ToolWindowService);
});
afterEach(() => {
  hideContextMenu();
  resetRuns();
});

describe("the kept runs", () => {
  it("are listed latest first with their counts", async () => {
    await record("first", passed("a"), passed("b"));
    await record("second", passed("s", "a"), failed("s", "b"), { type: "result", path: ["s", "c"], status: "skipped" });
    expect(await pastRuns(ROOT)).toMatchObject([
      { name: "second", passed: 1, failed: 1, skipped: 1 },
      { name: "first", passed: 2, failed: 0, skipped: 0 },
    ]);
  });

  it("are the last ten: a new one replaces the oldest", async () => {
    for (let i = 1; i <= 12; i++) void record(`run ${i}`, passed("a"));
    expect(await names()).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => `run ${i}`));
    expect(disk.files.size).toBe(10);
  });

  it("keep names XML and a cut multi-byte character could break", async () => {
    const name = 'pytest "a & <b>"\nпроверка';
    await record(name, passed("ж".repeat(5000)));
    expect(await names()).toEqual([name]);
  });

  it("belong to one project, also when another folder has the same name", async () => {
    await record("mine", passed("a"));
    await recordTestRun("/other/app", xml("theirs", passed("a")));
    expect(await names()).toEqual(["mine"]);
    expect(await names("/other/app")).toEqual(["theirs"]);
  });

  it("lose what the tests printed when that is too long", async () => {
    const line = "<x>".repeat(1000);
    const printed = Array.from({ length: 700 }, (): TestEvent => ({ type: "output", path: ["s", "b"], line }));
    const tests = Array.from({ length: 4 }, (_, i) =>
      printed.map((e) => ({ ...e, path: ["s", `b${i}`] }) as TestEvent),
    );
    await record("chatty", passed("s", "a"), failed("s", "b"), ...tests.flat());
    const { text } = [...disk.files.values()][0]!;
    expect(text).not.toContain("<output");
    expect(text).toContain('<test name="b3"');
    expect(await pastRuns(ROOT)).toMatchObject([{ name: "chatty", passed: 1, failed: 1 }]);
  });

  it("leave out files that aren't runs", async () => {
    await record("kept", passed("a"));
    const [path] = disk.files.keys();
    disk.files.set(path!.replace(/\d\.xml$/, "5.xml"), { text: "<testrun", mtimeMs: 99 });
    disk.files.set(path!.replace(/\d\.xml$/, "notes.xml"), { text: "", mtimeMs: 100 });
    expect(await names()).toEqual(["kept"]);
  });

  it("go on after a failed write", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ipc.vcsWritePatch.mockResolvedValueOnce({ status: "error", error: { kind: "io", message: "disk full" } });
    await record("lost", passed("a"));
    await record("kept", passed("a"));
    expect(await names()).toEqual(["kept"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("Test History", () => {
  it("opens the chosen run in a tab named after it and its time", async () => {
    await record("api", passed("a"));
    await record("web", failed("s", "b"), { type: "output", path: ["s", "b"], line: "boom", failure: true });
    await showTestHistory();
    const [title, web, api] = items();
    expect(title!.label).toBe("Test History");
    expect(web).toMatchObject({ label: "web", icon: "test-failed", shortcut: expect.stringMatching(/^1 failing · /) });
    expect(api).toMatchObject({ label: "api", icon: "test-passed", shortcut: expect.stringMatching(/^1 passed · /) });
    web!.run!();
    await vi.waitFor(() => expect(tabs()).toHaveLength(1));
    expect(tabs()[0]!.title).toMatch(/^web \(.+\)$/);
    expect(tabs()[0]!.results.roots[0]!.children[0]).toMatchObject({ name: "b", own: "failed", output: ["boom"] });
  });

  it("lists again instead of opening a run that a newer one has replaced", async () => {
    for (let i = 1; i <= 10; i++) void record(`run ${i}`, passed("a"));
    await showTestHistory();
    const oldest = items().at(-1)!;
    expect(oldest.label).toBe("run 1");
    hideContextMenu();
    await record("run 11", passed("a"));
    oldest.run!();
    await vi.waitFor(() => expect(items()[1]!.label).toBe("run 11"));
    expect(tabs()).toEqual([]);
  });

  it("says when there is nothing to show, and stays closed without a project", async () => {
    await showTestHistory();
    expect(items()[1]).toMatchObject({ label: "No finished test runs", disabled: true });
    hideContextMenu();
    openProject(null);
    await showTestHistory();
    expect(useContextMenuStore.getState().menu).toBeNull();
  });
});

describe("a run", () => {
  const config = (over: Partial<RunConfig> = {}): RunConfig =>
    ({
      id: "npm:test",
      name: "npm run test",
      kind: "npm",
      command: "npm",
      args: ["run", "test"],
      cwd: null,
      env: {},
      isTest: true,
      ...over,
    }) as RunConfig;
  const print = (id: string, text: string) => {
    const { console } = runtime(id)!;
    console.append({ kind: "stdout", text });
    console.flush();
  };
  const settled = () => new Promise((r) => setTimeout(r, 200));
  const cycle = (mark: string, count: string) => ` ${mark} a.test.js > adds 1ms\n\n      Tests  ${count}\n`;

  it("is kept when it ends", async () => {
    const session = await startRun(config(), undefined, undefined, { prepared: true });
    print(session!.id, cycle("✓", "1 passed (1)"));
    expect(await names()).toEqual([]);
    onRunExited(7 as never, 0);
    await vi.waitFor(async () => expect(await names()).toEqual(["npm run test"]));
  });

  it.each<[string, Partial<RunConfig>, string, boolean]>([
    ["isn't a test run", { isTest: false }, cycle("✓", "1 passed (1)"), false],
    ["ran no tests", {}, "No test files found\n", false],
    ["was stopped", {}, cycle("✓", "1 passed (2)"), true],
  ])("is not kept when it %s", async (_, over, output, stop) => {
    const session = await startRun(config(over), undefined, undefined, { prepared: true });
    print(session!.id, output);
    if (stop) await stopSession(session!.id);
    onRunExited(7 as never, stop ? 143 : 0);
    await settled();
    expect(ipc.vcsWritePatch).not.toHaveBeenCalled();
  });

  it("is listed as failed when only a suite failed", async () => {
    const session = await startRun(config(), undefined, undefined, { prepared: true });
    print(session!.id, ` FAIL  a.test.js [ a.test.js ]\nError: tear-down\n${cycle("✓", "1 passed (1)")}`);
    onRunExited(7 as never, 1);
    await vi.waitFor(async () => expect(await pastRuns(ROOT)).toMatchObject([{ status: "failed", passed: 1 }]));
  });

  it("is listed as failed when the runner crashed after passed tests", async () => {
    const session = await startRun(config(), undefined, undefined, { prepared: true });
    print(session!.id, cycle("✓", "1 passed (1)"));
    onRunExited(7 as never, 139);
    await vi.waitFor(async () => expect(await pastRuns(ROOT)).toMatchObject([{ status: "failed", failed: 0 }]));
  });

  it("in watch mode is kept once per cycle, and not again when the watcher stops", async () => {
    const session = await startRun(config({ watch: true }), undefined, undefined, { prepared: true });
    print(session!.id, cycle("✓", "1 passed (1)"));
    await vi.waitFor(async () => expect(await pastRuns(ROOT)).toHaveLength(1));
    print(session!.id, cycle("×", "1 failed (1)"));
    await vi.waitFor(async () => expect(await pastRuns(ROOT)).toHaveLength(2));
    onRunExited(7 as never, 0);
    await settled();
    expect(await pastRuns(ROOT)).toMatchObject([
      { passed: 0, failed: 1 },
      { passed: 1, failed: 0 },
    ]);
  });

  it("in watch mode is kept as it was when the next cycle starts in the same batch of output", async () => {
    const session = await startRun(config({ watch: true }), undefined, undefined, { prepared: true });
    print(session!.id, `${cycle("×", "1 failed (1)")}\n RERUN  a.test.js x1\n\n ✓ a.test.js > adds 1ms\n`);
    await settled();
    expect(await pastRuns(ROOT)).toMatchObject([{ passed: 0, failed: 1 }]);
  });
});
