import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CoverageSuite } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ManageReportsOverlay, closeManageReports, openManageReports } from "./reports";
import {
  MAX_SUITES,
  activeSuite,
  addSuite,
  importedReports,
  rememberImport,
  resetCoverage,
  useCoverage,
} from "./store";

const backend = vi.hoisted(() => ({ coverageImport: vi.fn(), notify: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, coverageImport: backend.coverageImport },
  };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: backend.notify }),
  toolWindowService: () => ({ show: () => undefined }),
}));

const root = "/p";
const data = (name: string): CoverageSuite => ({
  runner: "lcov",
  hasBranches: false,
  files: [{ path: `${root}/${name}`, lines: [], linesCovered: 1, linesTotal: 2, branchesCovered: 0, branchesTotal: 0 }],
});
const remember = (name: string) => rememberImport(root, { path: `/ci/${name}`, name, importedAt: 1 });
const openDialog = () => {
  render(<ManageReportsOverlay />);
  act(openManageReports);
};
const row = (name: string) => screen.getByText(name).closest<HTMLElement>('[role="option"]')!;
/** Names of the selected rows; the runner or the file follows the name. */
const selectedRows = () =>
  screen.queryAllByRole("option", { selected: true }).map((r) => r.textContent!.split(/lcov|\/ci/)[0]);
const button = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name });
const toggle = (name: string) => fireEvent.click(row(name), { ctrlKey: true, metaKey: true });

beforeEach(() => {
  // The list is virtualized: give it a viewport.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(500);
  vi.clearAllMocks();
  localStorage.clear();
  resetCoverage();
  useProject.setState({ project: { root } as never });
});
afterEach(() => {
  act(closeManageReports);
  vi.restoreAllMocks();
  useProject.setState({ project: null });
  resetCoverage();
});

it("selects on click and shows the selected suites merged", () => {
  for (const name of ["unit", "other", "e2e"]) addSuite(name, data(name));
  openDialog();
  expect(selectedRows()).toEqual(["e2e"]);
  fireEvent.click(row("unit"));
  expect(selectedRows()).toEqual(["unit"]);
  toggle("e2e");
  expect(selectedRows()).toEqual(["e2e", "unit"]);
  fireEvent.click(button("Show Selected"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(activeSuite()?.name).toBe("e2e + unit");

  // The dialog opens with the shown suites selected.
  act(openManageReports);
  expect(selectedRows()).toEqual(["e2e", "unit"]);
});

it("extends the selection from the keyboard; Enter shows it, a double click only its row", () => {
  for (const name of ["c", "b", "a"]) addSuite(name, data(name));
  openDialog();
  const list = screen.getByRole("listbox", { name: "Coverage reports" });
  fireEvent.keyDown(list, { key: "ArrowDown", shiftKey: true });
  fireEvent.keyDown(list, { key: "Enter" });
  expect(activeSuite()?.name).toBe("a + b");

  act(openManageReports);
  fireEvent.click(row("c"), { detail: 2 });
  expect(activeSuite()?.name).toBe("c");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("loads the selected imports first, even more than the recent suites kept", async () => {
  addSuite("tests", data("tests"));
  const names = Array.from({ length: MAX_SUITES + 1 }, (_, i) => `r${i}.info`);
  names.forEach(remember);
  backend.coverageImport.mockImplementation(async (path: string) => ({ status: "ok", data: data(path.slice(4)) }));
  openDialog();
  names.forEach(toggle);
  fireEvent.click(button("Show Selected"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(
    activeSuite()
      ?.data.files.map((f) => f.path)
      .sort(),
  ).toEqual([...names, "tests"].map((n) => `${root}/${n}`));
});

it("shows the other reports when one cannot be loaded, and stays open when none can", async () => {
  remember("good.info");
  remember("bad.info");
  backend.coverageImport.mockImplementation(async (path: string) =>
    path === "/ci/bad.info"
      ? { status: "error", error: { kind: "notFound", message: "gone" } }
      : { status: "ok", data: data("good.info") },
  );
  openDialog();
  fireEvent.click(row("bad.info"));
  fireEvent.click(button("Show Selected"));
  await waitFor(() => expect(backend.notify).toHaveBeenCalledOnce());
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(activeSuite()).toBeNull();

  toggle("good.info");
  fireEvent.click(button("Show Selected"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(activeSuite()?.name).toBe("good.info");
  const keys = backend.notify.mock.calls.map(([n]) => [n.level, n.key]);
  expect(keys).toContainEqual(["error", "coverage-import:/ci/bad.info"]);
  expect(keys).toContainEqual(["info", "coverage-import:/ci/good.info"]);
});

it("stops loading reports once another project is open", async () => {
  remember("one.info");
  remember("two.info");
  backend.coverageImport.mockImplementation(async () => {
    useProject.setState({ project: { root: "/q" } as never });
    return { status: "ok", data: data("one.info") };
  });
  openDialog();
  toggle("one.info");
  fireEvent.click(button("Show Selected"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(backend.coverageImport).toHaveBeenCalledOnce();
  expect(useCoverage.getState().suites).toEqual([]);
});

it("cannot start again or delete while reports load, and keeps them selected", async () => {
  // The last remembered comes first.
  ["b.info", "a.info"].forEach(remember);
  addSuite("tests", data("tests"));
  let finish!: () => void;
  const second = new Promise<void>((resolve) => (finish = resolve));
  backend.coverageImport.mockImplementation(async (path: string) => {
    if (path === "/ci/b.info") await second;
    return { status: "ok", data: data(path.slice(4)) };
  });
  openDialog();
  toggle("a.info");
  toggle("b.info");
  fireEvent.click(button("Show Selected"));
  await waitFor(() => expect(useCoverage.getState().suites).toHaveLength(2));
  await waitFor(() => expect(backend.coverageImport).toHaveBeenCalledTimes(2));
  expect(selectedRows().sort()).toEqual(["a.info", "b.info", "tests"]);
  for (const name of ["Show Selected", "Delete", "Import…"]) expect(button(name)).toBeDisabled();
  fireEvent.keyDown(screen.getByRole("listbox", { name: "Coverage reports" }), { key: "Enter" });
  finish();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(backend.coverageImport).toHaveBeenCalledTimes(2);
  expect(activeSuite()?.name).toBe("b.info + a.info + tests");
});

it("stops loading and keeps a later choice after Cancel", async () => {
  ["b.info", "a.info"].forEach(remember);
  const tests = addSuite("tests", data("tests"));
  let finish!: () => void;
  const first = new Promise<void>((resolve) => (finish = resolve));
  backend.coverageImport.mockImplementation(async (path: string) => {
    await first;
    return { status: "ok", data: data(path.slice(4)) };
  });
  openDialog();
  fireEvent.click(row("a.info"));
  toggle("b.info");
  fireEvent.click(button("Show Selected"));
  fireEvent.click(button("Cancel"));
  act(openManageReports);
  finish();
  await waitFor(() => expect(useCoverage.getState().suites).toHaveLength(2));
  fireEvent.click(row("tests"), { detail: 2 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(backend.coverageImport).toHaveBeenCalledOnce();
  expect(activeSuite()).toBe(tests);
});

it("keeps the same reports selected when a run adds a suite above them", () => {
  for (const name of ["c", "b", "a"]) addSuite(name, data(name));
  openDialog();
  fireEvent.click(row("b"));
  act(() => void addSuite("run", data("run")));
  expect(selectedRows()).toEqual(["b"]);
  toggle("c");
  act(() => void addSuite("again", data("again")));
  expect(selectedRows()).toEqual(["b", "c"]);
});

it("deletes every selected report and keeps a row selected", () => {
  for (const name of ["c", "b", "a"]) addSuite(name, data(name));
  remember("old.info");
  openDialog();
  fireEvent.click(row("b"));
  toggle("old.info");
  fireEvent.click(button("Delete"));
  expect(useCoverage.getState().suites.map((s) => s.name)).toEqual(["a", "c"]);
  expect(importedReports()).toEqual([]);
  expect(selectedRows()).toEqual(["c"]);
  fireEvent.click(button("Delete"));
  fireEvent.click(button("Delete"));
  expect(button("Delete")).toBeDisabled();
  expect(button("Show Selected")).toBeDisabled();
});
