import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useProject } from "@/platform/project";
import { ImportedTestsPanel } from "./ImportedTestsPanel";
import { importTests } from "./importedTests";
import { type ImportedTestsTab, useStackTraces } from "./stackTrace";
import { useRun } from "./store";

const h = vi.hoisted(() => ({
  read: vi.fn<(path: string) => Promise<unknown>>(),
  choose: vi.fn<() => Promise<string[]>>(),
  notify: vi.fn<(n: { title: string; body?: string }) => void>(),
  show: vi.fn<(id: string, focus?: boolean) => void>(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, call: (p: Promise<unknown>) => p, commands: { ...actual.commands, fsReadText: h.read } };
});
vi.mock("@/platform/choosePath", async (original) => ({
  ...(await original<typeof import("@/platform/choosePath")>()),
  choosePaths: h.choose,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: h.notify }),
  toolWindowService: () => ({ show: h.show }),
}));

const REPORT = `<testsuite name="cart"><testcase name="sums"><system-out>adding</system-out></testcase>
  <testcase name="pays"><failure message="declined"/></testcase></testsuite>`;
const openProject = (root: string) => useProject.setState({ project: { root, name: "app" } as never });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  openProject("/work/app");
  useStackTraces.setState({ tabs: [], dialog: null });
  useRun.setState({ sessions: [], activeSession: null });
});
afterEach(cleanup);

describe("Import Tests from File", () => {
  it("opens the picked report as the active Run tab, without a run session", async () => {
    h.choose.mockResolvedValue(["/ci/TEST-cart.xml"]);
    h.read.mockResolvedValue(REPORT);
    expect(await importTests()).toBe(true);
    expect(h.read).toHaveBeenCalledWith("/ci/TEST-cart.xml");
    const [tab] = useStackTraces.getState().tabs;
    expect(tab).toMatchObject({ kind: "tests", title: "TEST-cart.xml" });
    expect(useRun.getState()).toMatchObject({ sessions: [], activeSession: tab!.id });
    expect(h.show).toHaveBeenCalledWith("run", true);
  });

  it("names the tab after the exported run and takes a path without asking", async () => {
    h.read.mockResolvedValue('<testrun name="go test ./calc"><test name="a" status="passed"/></testrun>');
    expect(await importTests("/ci/out.xml")).toBe(true);
    expect(h.choose).not.toHaveBeenCalled();
    expect(useStackTraces.getState().tabs[0]!.title).toBe("go test ./calc");
  });

  it.each([
    ["another file", async () => "<project/>", "The file is not a JUnit XML report or exported test results."],
    ["an empty report", async () => "<testsuites/>", "The report has no tests."],
    ["an unreadable file", () => Promise.reject(new Error("Permission denied")), "Permission denied"],
  ])("says why %s can't be imported", async (_, read, body) => {
    h.read.mockImplementation(read);
    expect(await importTests("/ci/x.xml")).toBe(false);
    expect(h.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Cannot import test results", body }));
    expect(useStackTraces.getState().tabs).toEqual([]);
  });

  describe("with several files", () => {
    const pick = (files: Record<string, string | Error>) => {
      h.choose.mockResolvedValue(Object.keys(files));
      h.read.mockImplementation(async (path) => {
        const text = files[path]!;
        if (text instanceof Error) throw text;
        return text;
      });
    };
    const suite = (name: string, ...tests: string[]) =>
      `<testsuite name="${name}">${tests.map((t) => `<testcase classname="${name}" name="${t}"/>`).join("")}</testsuite>`;
    const tabs = () =>
      (useStackTraces.getState().tabs as ImportedTestsTab[]).map(({ title, results }) => ({
        title,
        tests: results.roots.map((r) => [r.name, ...r.children.map((c) => c.name)]),
      }));

    it("shows JUnit reports as one tree, in the order of their names, titled after the folder", async () => {
      pick({
        "/app/surefire-reports/TEST-b.xml": suite("com.acme.B", "pays"),
        "/app/surefire-reports/TEST-a.xml": suite("com.acme.A", "adds", "sums"),
      });
      expect(await importTests()).toBe(true);
      expect(tabs()).toEqual([
        {
          title: "surefire-reports",
          tests: [
            ["com.acme.A", "adds", "sums"],
            ["com.acme.B", "pays"],
          ],
        },
      ]);
      expect(h.notify).not.toHaveBeenCalled();
    });

    it("keeps tests that two reports share, and what the suites of each printed", async () => {
      const printed = (text: string) =>
        `<testsuites><testsuite name="s"><system-out>${text}</system-out></testsuite></testsuites>`;
      pick({
        "/r/1.xml": suite("A", "x"),
        "/r/2.xml": suite("A", "x"),
        "/r/3.xml": printed("one"),
        "/r/4.xml": printed("two"),
      });
      await importTests();
      const [tab] = useStackTraces.getState().tabs as ImportedTestsTab[];
      expect(tab!.results.counts()).toMatchObject({ passed: 2, total: 2 });
      expect(tab!.output).toEqual(["one", "two"]);
    });

    it("counts a test named like a group of another report, whichever comes first", async () => {
      const leaf = '<testsuite name="cart"><testcase classname="test" name="total"><failure/></testcase></testsuite>';
      const group =
        '<testsuite name="cart"><testsuite name="total"><testcase classname="test" name="adds"/></testsuite></testsuite>';
      for (const [first, second] of [
        [leaf, group],
        [group, leaf],
      ]) {
        useStackTraces.setState({ tabs: [] });
        pick({ "/r/1.xml": first!, "/r/2.xml": second! });
        // oxlint-disable-next-line no-await-in-loop -- one import at a time
        await importTests();
        const [tab] = useStackTraces.getState().tabs as ImportedTestsTab[];
        expect(tab!.results.counts()).toMatchObject({ passed: 1, failed: 1, total: 2 });
      }
    });

    it("reports a file whose parsing fails and imports the rest", async () => {
      pick({ "/r/a.xml": suite("A", "x"), "/r/deep.xml": suite("B", "x") });
      const parse = DOMParser.prototype.parseFromString;
      vi.spyOn(DOMParser.prototype, "parseFromString").mockImplementation(function (this: DOMParser, text, type) {
        if (String(text).includes('"B"')) throw new RangeError("Maximum call stack size exceeded");
        return parse.call(this, text, type);
      });
      onTestFinished(() => void vi.restoreAllMocks());
      expect(await importTests()).toBe(true);
      expect(tabs()).toEqual([{ title: "a.xml", tests: [["A", "x"]] }]);
      expect(h.notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ level: "warning", body: "deep.xml: Maximum call stack size exceeded" }),
      );
    });

    it("opens exported runs in tabs of their own", async () => {
      const run = (name: string) => `<testrun name="${name}"><test name="t" status="passed"/></testrun>`;
      pick({ "/r/1.xml": run("api"), "/r/2.xml": suite("A", "x"), "/r/3.xml": run("web") });
      await importTests();
      expect(tabs().map((t) => t.title)).toEqual(["api", "web", "2.xml"]);
    });

    it("opens the reports it can read and names the other files", async () => {
      pick({
        "/r/TEST-a.xml": suite("A", "x"),
        "/r/TEST-empty.xml": "<testsuite name='Empty' tests='0'/>",
        "/r/gone.xml": new Error("Permission denied"),
        "/r/testng-failed.xml": "<suite/>",
      });
      expect(await importTests()).toBe(true);
      expect(tabs()).toHaveLength(1);
      expect(h.notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          level: "warning",
          title: "Some files were not imported",
          body: "gone.xml: Permission denied\ntestng-failed.xml: The file is not a JUnit XML report or exported test results.",
        }),
      );
    });

    it("opens no tab when none has tests, and cuts a long list of files", async () => {
      pick(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/r/${i}.xml`, "<testsuites/>"])));
      expect(await importTests()).toBe(false);
      expect(tabs()).toEqual([]);
      const [notification] = h.notify.mock.calls[0]!;
      expect(notification.title).toBe("Cannot import test results");
      expect(notification.body!.split("\n")).toHaveLength(7);
      expect(notification.body).toMatch(/^0\.xml: The report has no tests\.\n[^]*\n…$/);
    });
  });

  it("does nothing when cancelled, or when the project changed while the file was read", async () => {
    h.choose.mockResolvedValue([]);
    expect(await importTests()).toBe(false);
    expect(h.read).not.toHaveBeenCalled();
    h.read.mockImplementation(async () => {
      openProject("/work/other");
      return REPORT;
    });
    expect(await importTests("/ci/x.xml")).toBe(false);
    expect(useStackTraces.getState().tabs).toEqual([]);
    expect(h.notify).not.toHaveBeenCalled();
  });
});

it("shows output longer than a run's console keeps, from its first line", async () => {
  const lines = Array.from({ length: 60_000 }, (_, i) => `line ${i};`).join("\n");
  h.read.mockResolvedValue(
    `<testsuite name="s"><testcase name="a"><system-out>${lines}</system-out></testcase></testsuite>`,
  );
  await importTests("/ci/long.xml");
  render(<ImportedTestsPanel tab={useStackTraces.getState().tabs[0] as ImportedTestsTab} />);
  expect(screen.getByRole("log")).toHaveTextContent(/^line 0;/);
});

it("shows every test's output, or the selected one's, and offers no way to run them", async () => {
  h.read.mockResolvedValue(REPORT);
  await importTests("/ci/TEST-cart.xml");
  render(<ImportedTestsPanel tab={useStackTraces.getState().tabs[0] as ImportedTestsTab} />);
  expect(screen.getByRole("status")).toHaveTextContent("1 failing");
  const log = screen.getByRole("log");
  expect(log).toHaveTextContent("adding");
  expect(log).toHaveTextContent("declined");
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /pays/ }));
  expect(screen.getByRole("log")).not.toHaveTextContent("adding");
  expect(screen.queryByRole("button", { name: "Rerun Automatically" })).toBeNull();
  fireEvent.contextMenu(screen.getByRole("treeitem", { name: /pays/ }));
  expect(screen.queryByText(/^Run '/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show all output" }));
  expect(screen.getByRole("log")).toHaveTextContent("adding");
});
