import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext } from "@/platform/context";
import type { MavenProject, ProjectInfo, RemoteSession, SpringStarters } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { menuGroupItems, provideEditorService, useContributions, type EditorService } from "@/workbench/contributions";
import { activate } from "./index";
import { useBuild } from "./store";

const ipc = vi.hoisted(() => ({
  load: vi.fn(),
  edit: vi.fn(),
  cancel: vi.fn(async () => {}),
  sync: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    commands: {
      ...real.commands,
      mavenSpringStarters: ipc.load,
      mavenEditStarters: ipc.edit,
      cancelRequest: ipc.cancel,
      buildSync: ipc.sync,
    },
  };
});

const action = "spring.editStarters";
const path = "/p/app/pom.xml";
const catalog: SpringStarters = {
  bootVersion: "3.4.2",
  groups: [
    {
      name: "Web",
      items: [
        { id: "web", name: "Spring Web", description: "MVC" },
        { id: "webflux", name: "Spring Reactive Web", description: "Flux" },
      ],
    },
  ],
  selected: ["web"],
  stamp: "original",
};
let dispose: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  ipc.load.mockResolvedValue({ status: "ok", data: catalog });
  ipc.edit.mockResolvedValue({ status: "ok", data: null });
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
  setContext("projectOpen", true);
  provideEditorService({ activePath: () => path } as EditorService);
  dispose = activate();
  useBuild.setState({
    root: "/p",
    model: {
      maven: {
        syncedAt: 1,
        stale: false,
        syncError: null,
        profiles: [],
        projects: [
          { pom: "app/pom.xml", springBootVersion: "3.4.2" },
          { pom: "pom.xml", springBootVersion: null },
          { pom: "empty/pom.xml", springBootVersion: "" },
          { pom: "/other/pom.xml", projectRoot: "/other", springBootVersion: "3.4.2" },
        ] as MavenProject[],
      },
      gradle: [],
    },
  });
  const Host = useContributions.getState().overlays.get(action)!.component;
  render(<Host />);
});

afterEach(() => {
  act(() => dispose());
  provideEditorService(undefined);
  useProject.setState({ project: null });
  useRemote.setState({ session: null });
  setContext("projectOpen", false);
});

it("only offers Edit Starters for a single trusted Spring Boot module's exact pom.xml", async () => {
  const item = expect.objectContaining({ action, arg: { path } });
  for (const menu of ["editor", "editorTab", "projectView"] as const) {
    expect(menuGroupItems(menu, { paths: [path] })).toContainEqual(item);
    expect(menuGroupItems(menu, { paths: [path], dirs: [true] })).not.toContainEqual(item);
    expect(menuGroupItems(menu, { paths: [path, "/other/pom.xml"] })).not.toContainEqual(item);
  }
  for (const other of ["/p/pom.xml", "/p/empty/pom.xml", "/p/unknown/pom.xml", "/p/app/build.gradle", path + ".bak"]) {
    expect(menuGroupItems("editor", { paths: [other] })).not.toContainEqual(expect.objectContaining({ action }));
    expect(isActionEnabled(getAction(action)!, undefined, { path: other })).toBe(false);
  }
  const model = useBuild.getState().model;
  act(() => {
    useProject.setState({ project: { root: "/p", trusted: false } as ProjectInfo });
    useBuild.setState({ model });
  });
  expect(menuGroupItems("editor", { paths: [path] })).not.toContainEqual(item);
  expect(await executeAction(action)).toBe(false);
  expect(ipc.load).not.toHaveBeenCalled();
});

it("loads direct starters on demand, filters and applies a stamped change without reloading", async () => {
  await act(async () => executeAction(action));
  expect(ipc.load).toHaveBeenCalledWith(path, expect.any(Number));
  expect(screen.getByText("Spring Boot 3.4.2")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "Spring Web", checked: true })).toBeTruthy();
  const apply = screen.getByRole("button", { name: "Apply" });
  expect(apply).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "Search" })).toHaveFocus();
  fireEvent.change(screen.getByRole("textbox", { name: "Search" }), { target: { value: "flux" } });
  expect(screen.queryByRole("checkbox", { name: "Spring Web" })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "Spring Reactive Web", checked: false }));
  fireEvent.click(screen.getByRole("button", { name: "Remove Spring Web" }));
  await act(async () => fireEvent.click(apply));
  expect(ipc.edit).toHaveBeenCalledWith(path, "original", ["webflux"]);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ipc.sync).not.toHaveBeenCalled();
  expect(ipc.cancel).not.toHaveBeenCalled();
});

it("cancels the pending workspace POM request and ignores late data", async () => {
  let finish!: () => void;
  ipc.load.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ status: "ok", data: catalog });
    }),
  );
  await act(async () => executeAction(action, { path: "/other/pom.xml" }));
  expect(screen.getByRole("status").textContent).toBe("Loading…");
  expect(ipc.load).toHaveBeenCalledWith("/other/pom.xml", expect.any(Number));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(ipc.cancel).toHaveBeenCalledWith(ipc.load.mock.calls[0]![1]);
  await act(async () => finish());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ipc.edit).not.toHaveBeenCalled();
});

it("shows load and stale-edit errors without discarding the user's selection", async () => {
  ipc.load.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => executeAction(action, { path }));
  expect(screen.getByRole("alert").textContent).toBe("Offline");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  ipc.edit.mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message: "POM changed" } });
  await act(async () => executeAction(action, { path }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Spring Web" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  expect(ipc.edit).toHaveBeenCalledWith(path, "original", []);
  expect(screen.getByRole("alert").textContent).toBe("POM changed");
  expect(screen.getByRole("checkbox", { name: "Spring Web", checked: false })).toBeTruthy();
});

it("rechecks the module before applying and never edits a removed module", async () => {
  await act(async () => executeAction(action, { path }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Spring Web" }));
  act(() => useBuild.setState({ model: null }));
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ipc.edit).not.toHaveBeenCalled();
});

it("invalidates the dialog when a new backend reuses the project root", async () => {
  await act(async () => executeAction(action, { path }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Spring Web" }));
  act(() => useRemote.setState({ session: { root: "/p" } as RemoteSession }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ipc.edit).not.toHaveBeenCalled();
});
