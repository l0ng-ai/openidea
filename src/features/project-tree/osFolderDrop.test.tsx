import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { registerProjectViewRoot } from "@/workbench/contributions";
import { activate } from "./index";
import { MemoryFs, setProjectFsForTests } from "./fs";
import { ProjectView } from "./ProjectView";
import styles from "./ProjectView.module.css";
import { initProjectTree, selectModel, useProjectTree } from "./store";

type Payload =
  | { type: "enter"; paths: string[]; position: { x: number; y: number } }
  | { type: "over"; position: { x: number; y: number } }
  | { type: "drop"; paths: string[]; position: { x: number; y: number } }
  | { type: "leave" };

const os = vi.hoisted(() => ({ handler: null as ((e: { payload: Payload }) => void) | null }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (h: (e: { payload: Payload }) => void) => {
      os.handler = h;
      return () => (os.handler = null);
    },
  }),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      // Paths ending in `.txt` are files, the rest folders.
      fsEntryKind: async (p: string) => ({ status: "ok", data: p.endsWith(".txt") ? "file" : "dir" }),
    },
  };
});
const ops = vi.hoisted(() => ({ importExternal: vi.fn(async () => {}) }));
const { importExternal } = ops;
vi.mock("./operations", async (orig) => ({ ...(await orig<typeof import("./operations")>()), ...ops }));

const ROOT = "/w/acme";
const attach = vi.fn();
let pointAt: Element | null = null;
let disposers: (() => void)[] = [];

beforeEach(() => {
  // A tree state another test persisted would keep the root collapsed.
  localStorage.clear();
  setProjectFsForTests(new MemoryFs({ "/w/acme/src/App.kt": "x", "/lib/a.jar": "x" }, ROOT), ROOT);
  disposers = [
    activate(),
    registerAction({
      id: "project.attachDroppedFolders",
      title: "Attach Project…",
      when: "projectLocal",
      run: ({ arg }) => attach(arg),
    }),
  ];
  setContext("projectLocal", true);
  document.elementFromPoint = () => pointAt;
  attach.mockClear();
  importExternal.mockClear();
  initProjectTree(ROOT, "acme");
});

afterEach(() => {
  for (const d of disposers) d();
  setProjectFsForTests(null);
  setContext("projectLocal", false);
});

/** The folder row highlighted while the last `dragTo` was over its point. */
let rowTarget: string | null = null;
const rootKey = () => selectModel(useProjectTree.getState()).keyOfPath.get(ROOT);

async function setup() {
  render(<ProjectView />);
  const view = document.querySelector<HTMLElement>("[data-project-view]")!;
  const tree = screen.getByRole("tree", { name: "Project" });
  await waitFor(() => expect(within(tree).getByText("acme")).toBeTruthy());
  await waitFor(() => expect(os.handler).not.toBeNull());
  const send = async (payload: Payload) => {
    await act(async () => os.handler!({ payload }));
    // `enter` checks the dragged paths' kinds before the view shows the indicator.
    await act(async () => {});
  };
  const position = { x: 1, y: 1 };
  /** OS drag of `paths` that ends over `at`. */
  const dragTo = async (at: Element, paths: string[], drop = true) => {
    pointAt = at;
    await send({ type: "enter", paths, position });
    await send({ type: "over", position });
    const shown = view.classList.contains(styles.viewDropTarget!);
    rowTarget = useProjectTree.getState().dropTarget;
    if (drop) await send({ type: "drop", paths, position });
    await act(async () => {});
    return shown;
  };
  const row = (name: string) => within(tree).getByText(name);
  return { view, row, dragTo, send };
}

describe("OS folders dropped on the Project view", () => {
  it("offers to attach one folder dropped on the blank area, with a whole-view indicator", async () => {
    const { view, dragTo } = await setup();
    expect(await dragTo(view, ["/x/one"])).toBe(true);
    // The view border replaces the first root's row highlight.
    expect(rowTarget).toBeNull();
    expect(attach).toHaveBeenCalledWith(["/x/one"]);
    expect(importExternal).not.toHaveBeenCalled();
    expect(view.classList.contains(styles.viewDropTarget!)).toBe(false);
  });

  it("passes every folder of a multi-folder drop", async () => {
    const { view, dragTo } = await setup();
    expect(await dragTo(view, ["/x/one", "/x/two"])).toBe(true);
    expect(attach).toHaveBeenCalledWith(["/x/one", "/x/two"]);
  });

  it("keeps copying files dropped on the blank area into the first root", async () => {
    const { view, dragTo } = await setup();
    expect(await dragTo(view, ["/x/notes.txt"])).toBe(false);
    expect(rowTarget).toBe(rootKey());
    expect(importExternal).toHaveBeenCalledWith(["/x/notes.txt"], ROOT);
    expect(attach).not.toHaveBeenCalled();
  });

  it("keeps copying a mix of files and folders into the first root", async () => {
    const { view, dragTo } = await setup();
    expect(await dragTo(view, ["/x/one", "/x/notes.txt"])).toBe(false);
    expect(rowTarget).toBe(rootKey());
    expect(importExternal).toHaveBeenCalledWith(["/x/one", "/x/notes.txt"], ROOT);
    expect(attach).not.toHaveBeenCalled();
  });

  it("passes a folder already attached to the action, which says so", async () => {
    const { view, dragTo } = await setup();
    await dragTo(view, [ROOT]);
    expect(attach).toHaveBeenCalledWith([ROOT]);
  });

  it("keeps copying into a folder row, with the row highlight only", async () => {
    const { view, row, dragTo } = await setup();
    expect(await dragTo(row("acme"), ["/x/one"])).toBe(false);
    expect(importExternal).toHaveBeenCalledWith(["/x/one"], ROOT);
    expect(attach).not.toHaveBeenCalled();
    expect(view.classList.contains(styles.viewDropTarget!)).toBe(false);
  });

  it("ignores a drop on a read-only row instead of attaching", async () => {
    disposers.push(
      registerProjectViewRoot({ id: "libs", label: "Libraries", icon: "library", path: "/lib", readOnly: true }),
    );
    const { row, dragTo } = await setup();
    await waitFor(() => expect(row("Libraries")).toBeTruthy());
    expect(await dragTo(row("Libraries"), ["/x/one"])).toBe(false);
    expect(importExternal).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
  });

  it("keeps the old blank-area drop where nothing can be attached (remote, LightEdit)", async () => {
    setContext("projectLocal", false);
    const { view, dragTo } = await setup();
    expect(await dragTo(view, ["/x/one"])).toBe(false);
    expect(attach).not.toHaveBeenCalled();
    expect(importExternal).toHaveBeenCalledWith(["/x/one"], ROOT);
  });

  it("ignores a drop outside the view and clears the indicator on leave", async () => {
    const { view, dragTo, send } = await setup();
    expect(await dragTo(view, ["/x/one"], false)).toBe(true);
    await send({ type: "leave" });
    expect(view.classList.contains(styles.viewDropTarget!)).toBe(false);
    await dragTo(document.body, ["/x/one"]);
    expect(attach).not.toHaveBeenCalled();
  });
});
