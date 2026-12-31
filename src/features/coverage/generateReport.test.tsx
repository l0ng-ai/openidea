import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CoverageSuite } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { GenerateReportOverlay, closeGenerateReport, openGenerateReport } from "./GenerateReportDialog";
import { addSuite, resetCoverage, showSuites } from "./store";

const backend = vi.hoisted(() => ({ write: vi.fn(), notify: vi.fn(), execute: vi.fn(), choose: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, coverageWriteReport: backend.write },
  };
});
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: backend.execute,
}));
vi.mock("@/platform/choosePath", () => ({ choosePath: backend.choose }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: backend.notify }),
}));

const suite = (hits: number): CoverageSuite => ({
  runner: "lcov",
  hasBranches: false,
  files: [
    {
      path: "/p/a.ts",
      lines: [{ line: 0, hits, branchesCovered: 0, branchesTotal: 0 }],
      linesCovered: 1,
      linesTotal: 1,
      branchesCovered: 0,
      branchesTotal: 0,
    },
  ],
});
const openDialog = () => {
  render(<GenerateReportOverlay />);
  act(openGenerateReport);
};
const directory = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Output directory:" });
const browser = () => screen.getByRole("checkbox", { name: "Open generated HTML in browser" });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  resetCoverage();
  useProject.setState({ project: { root: "/p" } as never });
  backend.write.mockImplementation(async (_suite, _name, dir: string) => ({
    status: "ok",
    data: `${dir}/index.html`,
  }));
});
afterEach(() => {
  act(closeGenerateReport);
  useProject.setState({ project: null });
  resetCoverage();
});

it("writes the shown suite into the project and opens it in the browser", async () => {
  addSuite("unit", suite(1));
  openDialog();
  expect(directory().value).toBe("/p/htmlReport");
  save();
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() =>
    expect(backend.execute).toHaveBeenCalledWith("web.openInBrowser", { path: "/p/htmlReport/index.html" }),
  );
  expect(backend.write).toHaveBeenCalledWith(suite(1), "unit", "/p/htmlReport");
  expect(backend.notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "info", body: "/p/htmlReport/index.html", actions: [] }),
  );
});

it("remembers the directory and offers the browser when it wasn't opened", async () => {
  addSuite("unit", suite(1));
  backend.choose.mockResolvedValue("/reports");
  openDialog();
  fireEvent.click(browser());
  fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
  await waitFor(() => expect(directory().value).toBe("/reports"));
  save();
  await waitFor(() => expect(backend.notify).toHaveBeenCalled());
  expect(backend.execute).not.toHaveBeenCalled();
  backend.notify.mock.calls[0]![0].actions[0].run();
  expect(backend.execute).toHaveBeenCalledWith("web.openInBrowser", { path: "/reports/index.html" });

  act(openGenerateReport);
  expect(directory().value).toBe("/reports");
  expect(browser()).not.toBeChecked();
});

it("reports merged suites, with hits the backend can count", async () => {
  const a = addSuite("unit", suite(0xffffffff));
  const b = addSuite("e2e", suite(0xffffffff));
  showSuites([a.id, b.id]);
  openDialog();
  save();
  await waitFor(() => expect(backend.write).toHaveBeenCalled());
  const [data, name] = backend.write.mock.calls[0]!;
  expect(name).toBe("e2e + unit");
  expect(data.files[0].lines[0].hits).toBe(0xffffffff);
});

it("needs a directory and shows why a report can't be written", async () => {
  addSuite("unit", suite(1));
  backend.write.mockResolvedValue({ status: "error", error: { kind: "invalidInput", message: "taken" } });
  openDialog();
  fireEvent.change(directory(), { target: { value: " " } });
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  fireEvent.change(directory(), { target: { value: "site" } });
  save();
  await waitFor(() =>
    expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "taken" })),
  );
  expect(backend.execute).not.toHaveBeenCalled();
});

it("says nothing about a report of a project that was closed meanwhile", async () => {
  addSuite("unit", suite(1));
  let finish = (_: unknown) => {};
  backend.write.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  openDialog();
  save();
  // One report at a time: two could write the same directory.
  act(openGenerateReport);
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  act(closeGenerateReport);
  useProject.setState({ project: { root: "/other" } as never });
  await act(async () => finish({ status: "ok", data: "/p/htmlReport/index.html" }));
  expect(backend.notify).not.toHaveBeenCalled();
  expect(backend.execute).not.toHaveBeenCalled();
});
