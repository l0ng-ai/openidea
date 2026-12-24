import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { ImportedTestsPanel } from "./ImportedTestsPanel";
import { importTests } from "./importedTests";
import { type ImportedTestsTab, useStackTraces } from "./stackTrace";
import { useRun } from "./store";

const h = vi.hoisted(() => ({
  read: vi.fn<(path: string) => Promise<unknown>>(),
  choose: vi.fn<() => Promise<string | null>>(),
  notify: vi.fn<(n: { title: string; body?: string }) => void>(),
  show: vi.fn<(id: string, focus?: boolean) => void>(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, call: (p: Promise<unknown>) => p, commands: { ...actual.commands, fsReadText: h.read } };
});
vi.mock("@/platform/choosePath", async (original) => ({
  ...(await original<typeof import("@/platform/choosePath")>()),
  choosePath: h.choose,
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
    h.choose.mockResolvedValue("/ci/TEST-cart.xml");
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

  it("does nothing when cancelled, or when the project changed while the file was read", async () => {
    h.choose.mockResolvedValue(null);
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
