import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  runSaveConfigs: vi.fn(),
  runConfigs: vi.fn(),
  runTemplates: vi.fn(async () => ({ status: "ok", data: [] })),
  runImportSources: vi.fn(async () => ({ status: "ok", data: [] })),
  runApplySettings: vi.fn(async (configs: unknown) => ({ status: "ok", data: configs })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { EditConfigsOverlay, sortConfigs } from "./EditConfigsDialog";
import { resetRuns, useRun } from "./store";
import { registerBuiltinTypes } from "./types";

const config = (name: string, kind = "npm", folder: string | null = null): RunConfig => ({
  id: `user:${kind}:${name}`,
  name,
  kind,
  command: "run",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  folder,
});

let dispose: () => void;
beforeEach(() => {
  resetRuns();
  localStorage.clear();
  dispose = registerBuiltinTypes();
  useProject.setState({ project: { root: "/test-sort" } as never });
  ipc.runSaveConfigs.mockReset().mockResolvedValue({ status: "ok", data: null });
  ipc.runConfigs.mockReset().mockResolvedValue({ status: "ok", data: [] });
});
afterEach(() => {
  cleanup();
  dispose();
  useProject.setState({ project: null });
});

const open = (configs: RunConfig[], selectedId: string, temporary: string[] = []) => {
  useRun.setState({ configs, temporary, loaded: true, selectedId, editorOpen: true });
  render(<EditConfigsOverlay />);
};
const rowNames = () =>
  Array.from(
    screen.getByRole("tree", { name: "Run configurations" }).querySelectorAll("[role=treeitem]"),
    // A user configuration's row ends with its "user" scope badge.
    (row) => row.textContent?.replace(/user$/, ""),
  );
const sort = () => fireEvent.click(screen.getByRole("button", { name: "Sort Configurations" }));

it("sorts the selected configuration's list by name and keeps that order after Apply", async () => {
  const detected = { ...config("start"), id: "npm:start", detected: true };
  // The backend lists detected configurations first, then the saved ones in their saved order.
  ipc.runSaveConfigs.mockImplementation(async (saved: RunConfig[]) => {
    ipc.runConfigs.mockResolvedValue({ status: "ok", data: [detected, ...saved] });
    return { status: "ok", data: null };
  });
  open(
    [
      detected,
      config("serve"),
      config("lint", "npm", "Checks"),
      config("build"),
      config("audit", "npm", "Checks"),
      config("Deploy"),
      config("zz", "shell"),
      config("app", "shell"),
    ],
    "user:npm:serve",
  );
  sort();
  const sorted = ["npm", "Checks", "lint", "audit", "start", "build", "Deploy", "serve", "Shell Script", "zz", "app"];
  expect(rowNames()).toEqual(sorted);
  expect(screen.getAllByRole("treeitem", { selected: true }).map((row) => row.textContent)).toEqual(["serveuser"]);
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(useRun.getState().configs.map((c) => c.name)).toEqual([
      "start",
      "build",
      "lint",
      "Deploy",
      "audit",
      "serve",
      "zz",
      "app",
    ]),
  );
  cleanup();
  useRun.setState({ selectedId: "user:npm:serve", editorOpen: true });
  render(<EditConfigsOverlay />);
  expect(rowNames()).toEqual(sorted);
});

it("sorts a selected folder's configurations and leaves the type's other configurations alone", () => {
  open([config("zeta"), config("lint", "npm", "Checks"), config("alpha"), config("audit", "npm", "Checks")], "");
  fireEvent.click(screen.getByRole("treeitem", { name: "Checks" }));
  sort();
  expect(rowNames()).toEqual(["npm", "Checks", "audit", "lint", "zeta", "alpha"]);
});

it("leaves temporary configurations in place", () => {
  open([config("c"), config("a-temp"), config("b")], "user:npm:c", ["user:npm:a-temp"]);
  sort();
  expect(rowNames()).toEqual(["npm", "b", "a-temp", "c"]);
});

it("does not mark the dialog modified when the list is already sorted", () => {
  open([config("a"), config("b")], "user:npm:a");
  sort();
  expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
});

it("sorts the top level of every type when nothing is selected", () => {
  const configs = [config("b"), config("y", "shell"), config("z", "npm", "F"), config("a"), config("x", "shell")];
  expect(sortConfigs(configs, []).map((c) => c.name)).toEqual(["a", "x", "z", "b", "y"]);
});
