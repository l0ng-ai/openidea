import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  runSaveConfigs: vi.fn(),
  runConfigs: vi.fn(),
  runTemplates: vi.fn(async () => ({ status: "ok", data: [] })),
  runImportSources: vi.fn(async () => ({ status: "ok", data: [] })),
  runWithoutDerived: vi.fn(async (configs: unknown) => ({ status: "ok", data: configs })),
  runApplySettings: vi.fn(async (configs: unknown) => ({ status: "ok", data: configs })),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerRunConfigType } from "@/workbench/contributions";
import { MessagesHost } from "@/workbench/messages";
import { EditConfigsOverlay } from "./EditConfigsDialog";
import { ConfigChooserOverlay } from "./ConfigChooser";
import {
  adoptTemporary,
  canDeleteConfig,
  deleteConfig,
  dropStaleContextConfigs,
  loadConfigs,
  resetRuns,
  useRun,
} from "./store";
import { registerBuiltinTypes } from "./types";

const config = (kind = "npm"): RunConfig => ({
  id: `${kind}:app`,
  name: "Detected app",
  kind,
  command: "run",
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});
let dispose: () => void;
let backend: RunConfig[];
beforeEach(() => {
  resetRuns();
  localStorage.clear();
  dispose = registerBuiltinTypes();
  backend = [config()];
  useProject.setState({ project: { root: "/test-removal" } as never });
  ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: backend }));
  ipc.runSaveConfigs.mockReset();
  ipc.runSaveConfigs.mockImplementation(async (saved: RunConfig[], removed: string[]) => {
    backend = [...backend.filter((c) => c.detected && !removed.includes(c.id)), ...saved];
    return { status: "ok", data: null };
  });
  useRun.setState({ configs: backend, loaded: true, selectedId: backend[0]!.id, editorOpen: true });
});
afterEach(() => {
  cleanup();
  dispose();
  useProject.setState({ project: null });
});

it("enables minus for detections and stays removed after Apply and backend reload", async () => {
  render(<EditConfigsOverlay />);
  const minus = screen.getByRole("button", { name: "Remove Configuration" });
  expect(minus).toBeEnabled();
  fireEvent.click(minus);
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], ["npm:app"]));
  await act(() => loadConfigs());
  expect(useRun.getState().configs).toEqual([]);
  cleanup();
  render(<EditConfigsOverlay />);
  expect(screen.queryByRole("treeitem", { name: "Detected app" })).not.toBeInTheDocument();
});

it("handles Delete only inside the tree", async () => {
  render(<EditConfigsOverlay />);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "Delete" });
  expect(screen.getByRole("treeitem", { name: "Detected app" })).toBeInTheDocument();
  const tree = screen.getByRole("tree");
  tree.focus();
  fireEvent.keyDown(tree, { key: "Delete" });
  expect(screen.queryByRole("treeitem", { name: "Detected app" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() => expect(useRun.getState().editorOpen).toBe(false));
  expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], ["npm:app"]);
});

it("keeps the override label and removes overrides without suppression", async () => {
  useRun.setState({ configs: [{ ...config(), detected: false }] });
  render(<EditConfigsOverlay />);
  fireEvent.click(screen.getByRole("button", { name: "Remove Override (restore detected)" }));
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], []));
});

it.each(["spring-boot", "application", "maven", "gradle", "npm", "pytest", "cargo", "go"])(
  "chooser deletion suppresses detected %s configurations",
  async (kind) => {
    const c = config(kind);
    backend = [c];
    useRun.setState({ configs: backend, selectedId: c.id });
    expect(canDeleteConfig(c.id)).toBe(true);
    await deleteConfig(c.id);
    expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], [c.id]);
    expect(useRun.getState().configs).toEqual([]);
  },
);

it("temporary deletion does not persist suppression", async () => {
  useRun.setState({ temporary: ["npm:app"] });
  await deleteConfig("npm:app");
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
  expect(useRun.getState().configs).toEqual([]);
});

it("a moved file drops its stale temporary context configuration", async () => {
  const old: RunConfig = { ...config("cc"), id: "context:file:src/main.cxx", name: "main.cxx", detected: false };
  adoptTemporary(old);
  expect(useRun.getState().configs.map((c) => c.id)).toContain("context:file:src/main.cxx");
  dropStaleContextConfigs(["/test-removal/src/main.cxx"]);
  expect(useRun.getState().configs.map((c) => c.id)).not.toContain("context:file:src/main.cxx");
  expect(useRun.getState().temporary).toEqual([]);
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
});

it("keeps other temporary and non-temporary configurations on removal", async () => {
  const moved: RunConfig = { ...config("cc"), id: "context:file:src/main.cxx", name: "main.cxx", detected: false };
  const other: RunConfig = { ...config("go"), id: "context:file:app/main.go", name: "main.go", detected: false };
  adoptTemporary(moved);
  adoptTemporary(other);
  dropStaleContextConfigs(["/test-removal/src/main.cxx"]);
  expect(useRun.getState().temporary).toEqual([other.id]);
  // The saved/detected npm config and an unrelated file stay.
  expect(useRun.getState().configs.map((c) => c.id)).toEqual(expect.arrayContaining(["npm:app", other.id]));
});

it("a moved folder drops the temporary context configurations of the files in it", async () => {
  const inside: RunConfig = { ...config("go"), id: "context:file:src/tools/gen.go", name: "gen.go", detected: false };
  const nested: RunConfig = {
    ...config("cc"),
    id: "context:build:src/tools/c/main.cxx",
    name: "main",
    detected: false,
  };
  const sibling: RunConfig = { ...config("go"), id: "context:file:src/toolsx/gen.go", name: "gen.go", detected: false };
  adoptTemporary(inside);
  adoptTemporary(nested);
  adoptTemporary(sibling);
  dropStaleContextConfigs(["/test-removal/src/tools"]);
  expect(useRun.getState().temporary).toEqual([sibling.id]);
  const ids = useRun.getState().configs.map((c) => c.id);
  expect(ids).not.toContain(inside.id);
  expect(ids).not.toContain(nested.id);
});

it("chooser popup Delete removes the selected detection once confirmed", async () => {
  useRun.setState({ chooserOpen: true, editorOpen: false });
  render(
    <>
      <ConfigChooserOverlay />
      <MessagesHost />
    </>,
  );
  fireEvent.keyDown(document.querySelector("input[data-autofocus]")!, { key: "Delete" });
  const ask = await screen.findByRole("dialog", { name: "Confirmation" });
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
  fireEvent.click(within(ask).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], ["npm:app"]));
  await waitFor(() => expect(useRun.getState().configs).toEqual([]));
});

it("chooser popup Delete edits the search text when the caret is not at its end", async () => {
  useRun.setState({ chooserOpen: true, editorOpen: false });
  render(
    <>
      <ConfigChooserOverlay />
      <MessagesHost />
    </>,
  );
  const input = document.querySelector<HTMLInputElement>("input[data-autofocus]")!;
  fireEvent.change(input, { target: { value: "app" } });
  input.setSelectionRange(1, 1);
  fireEvent.keyDown(input, { key: "Delete" });
  await act(async () => {});
  expect(screen.queryByRole("dialog", { name: "Confirmation" })).toBeNull();
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
});

it("Cancel discards a pending detected removal", () => {
  render(<EditConfigsOverlay />);
  fireEvent.click(screen.getByRole("button", { name: "Remove Configuration" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(ipc.runSaveConfigs).not.toHaveBeenCalled();
  expect(useRun.getState().configs).toEqual([config()]);
});

const temporaryOf = () =>
  JSON.parse(localStorage.getItem("openidea.run.temporary.v2:/test-removal") ?? "[]") as RunConfig[];
const mainGo: RunConfig = { ...config("go"), id: "go:file:/test-removal/app/main.go", name: "main.go" };

it("removes a temporary configuration from Edit Configurations for good", async () => {
  adoptTemporary(mainGo);
  useRun.setState({ editTarget: mainGo.id });
  render(<EditConfigsOverlay />);
  fireEvent.click(screen.getByRole("treeitem", { name: "main.go" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove Configuration" }));
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() => expect(useRun.getState().editorOpen).toBe(false));
  // Not a suppressed detection: it was never detected by the backend.
  expect(ipc.runSaveConfigs).toHaveBeenCalledWith([], []);
  expect(temporaryOf()).toEqual([]);
  await act(() => loadConfigs());
  expect(useRun.getState().configs.map((c) => c.id)).toEqual(["npm:app"]);
  expect(useRun.getState().temporary).toEqual([]);
});

it("keeps unedited temporary configurations temporary and saves edited ones", async () => {
  const goal: RunConfig = { ...config("maven"), id: "maven:goal:pom.xml:test", name: "app [test]", detected: false };
  const other: RunConfig = {
    ...config("maven"),
    id: "maven:goal:pom.xml:verify",
    name: "app [verify]",
    detected: false,
  };
  adoptTemporary(goal);
  adoptTemporary(other);
  useRun.setState({ editTarget: other.id });
  render(<EditConfigsOverlay />);
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "verify app" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() => expect(useRun.getState().editorOpen).toBe(false));
  expect(ipc.runSaveConfigs).toHaveBeenCalledWith([expect.objectContaining({ id: other.id, name: "verify app" })], []);
  expect(useRun.getState().temporary).toEqual([goal.id]);
  expect(temporaryOf().map((c) => c.id)).toEqual([goal.id]);
});

it("names a Maven goal run with other options apart from the earlier one", () => {
  const goal: RunConfig = { ...config("maven"), id: "maven:goal:pom.xml:clean install", name: "app [clean,install]" };
  adoptTemporary({ ...goal, detected: false });
  adoptTemporary({ ...goal, id: "maven:goal:pom.xml:clean install -U", detected: false });
  expect(useRun.getState().configs.map((c) => c.name)).toEqual([
    "Detected app",
    "app [clean,install]",
    "app [clean,install] (2)",
  ]);
});

it("saves an edited configuration next to one that was already invalid", async () => {
  // Saved before temporaries got distinct names: both are flagged, neither blocks the other.
  const goal: RunConfig = { ...config("maven"), id: "maven:goal:pom.xml:test", name: "app [test]", detected: false };
  const twin: RunConfig = { ...goal, id: "maven:goal:pom.xml:test -U" };
  const user: RunConfig = { ...config("npm"), id: "user:app", name: "App", detected: false };
  useRun.setState({ configs: [...backend, goal, twin, user], temporary: [goal.id, twin.id], editTarget: user.id });
  render(<EditConfigsOverlay />);
  expect(screen.getAllByLabelText("Invalid")).toHaveLength(2);
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "App 2" } });
  expect(screen.queryByText("Fix the highlighted fields")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(ipc.runSaveConfigs).toHaveBeenCalledWith([expect.objectContaining({ id: user.id, name: "App 2" })], []),
  );
  // An edit that makes a configuration invalid still blocks saving.
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "app [test]" } });
  expect(screen.getByText("Fix the highlighted fields")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
});

it("blocks saving on a form's own errors only while that unedited configuration is shown", () => {
  const unregister = registerRunConfigType({
    id: "stub",
    label: "Stub",
    icon: "terminal",
    fields: [],
    commandLine: () => null,
    customForm: ({ onFormErrors }) => <button onClick={() => onFormErrors?.({ port: "In use" })}>report</button>,
  });
  const server: RunConfig = { ...config("stub"), id: "user:server", name: "Server", detected: false };
  useRun.setState({ configs: [...backend, server], editTarget: server.id });
  render(<EditConfigsOverlay />);
  fireEvent.click(screen.getByRole("button", { name: "report" }));
  expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
  fireEvent.click(screen.getByRole("treeitem", { name: "Detected app" }));
  expect(screen.getByRole("button", { name: "OK" })).toBeEnabled();
  unregister();
});
