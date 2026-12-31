import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as TauriCore from "@tauri-apps/api/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { autocompletion, completionStatus, startCompletion } from "@codemirror/autocomplete";
import { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { NotebookCell, NotebookEdit, NotebookSnapshot } from "@/bindings";
import type * as Ipc from "@/platform/ipc";
import type * as Contributions from "@/workbench/contributions";
import { selectableText } from "@/ui/selectableText";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { getContext, setContext, useContextKeys } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { _setFocusedCellEditor } from "@/editor/api";
import { registerEditorActions } from "@/editor/core/actions";
import { editorController } from "@/editor/core/controller";
import { EditorTabIdProvider, useEditorOutlines } from "@/workbench/contributions";
import { activate } from ".";
import { NotebookEditor } from "./NotebookEditor";
import { NotebookSession, notebookBackend } from "./session";

const held = vi.hoisted(() => ({ sessions: new Map<string, unknown>(), fileChanged: () => {} }));
vi.mock("./session", async (original) => ({
  ...(await original<typeof import("./session")>()),
  notebookSession: (path: string) => held.sessions.get(path),
  existingNotebookSession: (path: string) => held.sessions.get(path),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof Ipc>()),
  onIdeEvent: (type: string, listener: (event: unknown) => void) => {
    if (type === "fsChanged") held.fileChanged = () => listener({ created: [], modified: [PATH] });
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof TauriCore>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));
// jsdom has no layout: show every cell.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string }) => ({
    getTotalSize: () => count * 100,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: 0 })),
    measureElement: () => {},
    scrollToIndex: () => {},
    takeSnapshot: () => [],
  }),
}));

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof Contributions>()),
  notifications: () => ({ notify }),
}));

const PATH = "/p/a.ipynb";
const OTHER = "/p/b.ipynb";

function cell(id: string, cellType: string, source: string): NotebookCell {
  return { id, cellType, source, metadata: {}, attachments: {}, executionCount: null, outputs: [] };
}

function notebook(path: string, cells: NotebookCell[]) {
  let document: NotebookSnapshot = {
    id: `document:${path}`,
    path,
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells,
  };
  let inserted = 0;
  const execute = vi.fn<(id: string, ids: string[]) => Promise<NotebookSnapshot>>(async () =>
    structuredClone(document),
  );
  const edit = vi.fn(async (_id: string, version: number, change: NotebookEdit) => {
    const next = [...document.cells];
    if (change.type === "setSource") {
      const at = next.findIndex((c) => c.id === change.cell);
      next[at] = { ...next[at]!, source: change.source };
    } else if (change.type === "insertCell") {
      const at = next.findIndex((c) => c.id === change.after) + 1;
      next.splice(at, 0, cell(`new-${++inserted}`, change.cellType, ""));
    } else if (change.type === "deleteCell")
      next.splice(
        next.findIndex((c) => c.id === change.cell),
        1,
      );
    else if (change.type === "moveCell") {
      const [moved] = next.splice(
        next.findIndex((c) => c.id === change.cell),
        1,
      );
      const at = next.findIndex((c) => c.id === change.before);
      next.splice(at < 0 ? next.length : at, 0, moved!);
    } else throw new Error(`unexpected edit ${change.type}`);
    document = { ...document, version: version + 1, dirty: true, cells: next };
    return structuredClone(document);
  });
  const backend = {
    ...notebookBackend,
    open: async () => structuredClone(document),
    get: async () => structuredClone(document),
    environments: async () => [[], null],
    servers: async () => [],
    cellDocs: async () => [],
    close: async () => null,
    cancel: async () => {},
    interrupt: async () => null,
    edit,
    execute,
  } as unknown as typeof notebookBackend;
  const session = new NotebookSession(path, backend, true);
  held.sessions.set(path, session);
  return {
    session,
    async holdReload(change: (cells: NotebookCell[]) => void) {
      let release!: () => void;
      backend.reloadExternal = () => {
        change(document.cells);
        document.version++;
        const snapshot = structuredClone(document);
        return new Promise((resolve) => (release = () => resolve(snapshot)));
      };
      held.fileChanged();
      await Promise.resolve();
      return release;
    },
    execute,
    edit,
    ran: () => execute.mock.calls.map(([, ids]) => ids).flat(),
    ids: () => session.cells().map((c) => c.id),
  };
}

const controller = editorController();
let disposers: Array<() => void>;
const initialPreset = useKeymap.getState().preset;
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  disposers = [registerEditorActions(), activate()];
  controller.start();
});
afterAll(() => {
  controller.stop();
  disposers.forEach((dispose) => dispose());
});

let main: ReturnType<typeof notebook>;
let offDispatcher: () => void;
beforeEach(() => {
  main = notebook(PATH, [
    cell("code-a", "code", "a = 1"),
    cell("text", "markdown", "# Title"),
    cell("code-b", "code", "b = 2"),
  ]);
  offDispatcher = installKeyboardDispatcher();
  useKeymap.setState({ preset: "intellij-windows", overrides: {} });
  setContext("projectOpen", true);
});
afterEach(() => {
  cleanup();
  offDispatcher();
  held.sessions.clear();
  _setFocusedCellEditor(null);
  useContextKeys.setState({}, true);
  useKeymap.setState({ preset: initialPreset });
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

async function open(path = PATH) {
  await (held.sessions.get(path) as NotebookSession).load();
  const { container } = render(<NotebookEditor input={{ kind: "notebook", key: path, path }} />);
  await settle();
  return within(container);
}

const region = (n: number, scope: ReturnType<typeof within> = screen) =>
  scope.getByRole("region", { name: new RegExp(`^Cell ${n}:`) });
const editorIn = (element: HTMLElement) => EditorView.findFromDOM(element.querySelector<HTMLElement>(".cm-editor")!)!;

async function focusText(n: number, scope?: ReturnType<typeof within>) {
  const view = editorIn(region(n, scope));
  act(() => view.focus());
  await vi.waitFor(() => expect(getContext().editorTextFocus).toBe(true));
  return view;
}

const TRUNCATION_NOTICE =
  "Output truncated: this cell printed more than the notebook keeps. The kernel keeps running and its variables are intact.";

it("shows the truncation notice only on the truncated cell until that cell runs again", async () => {
  main.session.truncated.add("code-a");
  const scope = await open();
  expect(within(region(1, scope)).getByText(TRUNCATION_NOTICE)).toBeTruthy();
  expect(within(region(3, scope)).queryByText(TRUNCATION_NOTICE)).toBeNull();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.push(frame);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  try {
    const id = main.session.getState().snapshot!.id;
    main.execute.mockImplementation((async (...args: unknown[]) => {
      const channel = args[4] as { onmessage: (event: unknown) => void };
      channel.onmessage({
        id,
        path: PATH,
        cell: "code-a",
        msgId: "parent",
        kind: "execution_timing",
        content: { key: "iopub.status.busy", date: "2026-01-01T00:00:00.000Z" },
        version: 1,
        dirty: false,
        changedCells: ["code-a"],
      });
      return main.session.getState().snapshot!;
    }) as typeof main.execute);
    await main.session.execute(["code-a"]);
    await act(async () => {
      frames.splice(0).forEach((frame) => frame(0));
    });
    expect(main.session.truncated.has("code-a")).toBe(false);
    expect(within(region(1, scope)).queryByText(TRUNCATION_NOTICE)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the typed cell and its caret through a disk change in another cell", async () => {
  const scope = await open();
  const view = editorIn(region(1, scope));
  await act(async () => {
    const release = await main.holdReload((cells) => {
      cells[2]!.source = "b = 20";
    });
    view.dispatch({ changes: { from: 5, insert: "!" }, selection: { anchor: 6 } });
    release();
    await main.session.settled();
  });
  expect(view.state.doc.toString()).toBe("a = 1!");
  expect(view.state.selection.main.head).toBe(6);
  expect(editorIn(region(3, scope)).state.doc.toString()).toBe("b = 20");
});

it("keeps the draft selectable in the alert after its cell disappears on disk", async () => {
  const scope = await open();
  const view = editorIn(region(1, scope));
  await act(async () => {
    const release = await main.holdReload((cells) => cells.shift());
    view.dispatch({ changes: { from: 5, insert: "!" } });
    release();
    await main.session.settled();
  });
  const alert = scope.getByRole("alert");
  fireEvent.click(within(alert).getByText("Uncommitted source edits"));
  expect(within(alert).getByText("a = 1!")).toHaveClass(selectableText);
});

const CTRL = { ctrlKey: true };
const SHIFT = { shiftKey: true };
const META = { metaKey: true };
const ALT = { altKey: true };

async function press(mods: KeyboardEventInit, target: Element = document.activeElement!) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    bubbles: true,
    cancelable: true,
    ...mods,
  });
  await act(async () => void target.dispatchEvent(event));
  await settle();
  return event;
}

const PRESETS = {
  "intellij-windows": CTRL,
  "intellij-macos": META,
  "vscode-windows": CTRL,
  "vscode-macos": META,
  "eclipse-windows": CTRL,
  "eclipse-macos": META,
  "netbeans-windows": CTRL,
  "netbeans-macos": META,
};

describe.each(Object.entries(PRESETS))("%s", (preset, runKey) => {
  beforeEach(() => useKeymap.setState({ preset }));

  it("runs the cell whose text has focus and stays in it", async () => {
    await open();
    const view = await focusText(1);
    view.dispatch({ selection: { anchor: 2 } });
    await press(runKey);
    expect(main.ran()).toEqual(["code-a"]);
    expect(view.state.doc.toString()).toBe("a = 1");
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(2);
  });

  it("keeps Ctrl+Enter as Run Cell", async () => {
    await open();
    const view = await focusText(1);
    await press(CTRL);
    expect(main.ran()).toEqual(["code-a"]);
    expect(view.state.doc.toString()).toBe("a = 1");
  });

  it("runs the cell and selects the next one on Shift+Enter", async () => {
    await open();
    const view = await focusText(1);
    await press(SHIFT);
    expect(main.ran()).toEqual(["code-a"]);
    expect(view.state.doc.toString()).toBe("a = 1");
    expect(main.session.selectedCell).toBe("text");
    expect(document.activeElement).toBe(region(2));
  });
});

describe("Alt+Enter", () => {
  it("runs the cell and inserts one below in the VS Code presets", async () => {
    useKeymap.setState({ preset: "vscode-windows" });
    await open();
    await focusText(1);
    await press(ALT);
    expect(main.ran()).toEqual(["code-a"]);
    expect(main.ids()).toEqual(["code-a", "new-1", "text", "code-b"]);
  });

  it("does not run the cell in the IntelliJ presets", async () => {
    await open();
    await focusText(1);
    await press(ALT);
    expect(main.ran()).toEqual([]);
    expect(main.ids()).toEqual(["code-a", "text", "code-b"]);
  });
});

describe("Run Cell and Select Below", () => {
  it("steps through the notebook and adds a cell at its end", async () => {
    await open();
    await focusText(1);
    await press(SHIFT);
    expect(document.activeElement).toBe(region(2));
    await press(SHIFT);
    expect(document.activeElement).toBe(region(3));
    await press(SHIFT);
    expect(main.ran()).toEqual(["code-a", "code-b"]);
    expect(main.ids()).toEqual(["code-a", "text", "code-b", "new-1"]);
    expect(main.session.selectedCell).toBe("new-1");
    expect(editorIn(region(4)).hasFocus).toBe(true);
    expect(main.session.cells().at(-1)!.cellType).toBe("code");
  });

  it("renders a Markdown cell being edited and moves on", async () => {
    await open();
    fireEvent.click(within(region(2)).getByRole("button", { name: "Edit Markdown" }));
    const view = await focusText(2);
    act(() => view.dispatch({ changes: { from: 2, to: 7, insert: "Heading" } }));
    await press(SHIFT);
    expect(main.ran()).toEqual([]);
    expect(region(2).querySelector(".cm-editor")).toBeNull();
    expect(within(region(2)).getByRole("heading", { name: "Heading" })).toBeDefined();
    expect(document.activeElement).toBe(region(3));
  });

  it("starts editing the selected cell on Enter", async () => {
    await open();
    await focusText(1);
    await press(SHIFT);
    await press({});
    expect(editorIn(region(2)).hasFocus).toBe(true);
    expect(editorIn(region(2)).state.doc.toString()).toBe("# Title");
    await press(SHIFT);
    await press({});
    expect(editorIn(region(3)).hasFocus).toBe(true);
    expect(editorIn(region(3)).state.doc.toString()).toBe("b = 2");
  });

  it("selects a folded cell without unfolding it; Enter unfolds and edits it", async () => {
    main.session.collapsedCells.add("code-b");
    main.session.selectedCell = "text";
    await open();
    act(() => region(2).focus());
    await press(SHIFT);
    expect(document.activeElement).toBe(region(3));
    expect(region(3).querySelector(".cm-editor")).toBeNull();
    await press({});
    expect(editorIn(region(3)).hasFocus).toBe(true);
  });

  it("keeps the cell selected since when the notebook is shown again", async () => {
    await open();
    await focusText(1);
    await press(SHIFT);
    await focusText(3);
    cleanup();
    await open();
    expect(main.session.selectedCell).toBe("code-b");
    expect(region(3).className).toMatch(/selected/);
  });

  it("does not run or insert anything past a raw cell", async () => {
    main = notebook(PATH, [cell("raw", "raw", "raw text"), cell("code", "code", "a")]);
    main.session.selectedCell = "raw";
    await open();
    act(() => region(1).focus());
    await press(SHIFT);
    expect(main.ran()).toEqual([]);
    expect(main.session.selectedCell).toBe("code");
    expect(document.activeElement).toBe(region(2));
  });
});

describe("Run Cell", () => {
  it("renders a Markdown cell being edited and keeps it selected", async () => {
    await open();
    fireEvent.click(within(region(2)).getByRole("button", { name: "Edit Markdown" }));
    await focusText(2);
    await press(CTRL);
    expect(main.ran()).toEqual([]);
    expect(region(2).querySelector(".cm-editor")).toBeNull();
    expect(document.activeElement).toBe(region(2));
    expect(getContext().editorTextFocus).toBe(false);
  });

  it.each([
    ["one of its buttons", () => within(region(3)).getByRole("button", { name: "Run Cell" })],
    ["the cell itself, as after a click on its output", () => region(3)],
    ["the notebook toolbar", () => screen.getByRole("button", { name: "Restart Kernel" })],
  ])("runs the selected cell while %s has focus", async (_name, find) => {
    main.session.selectedCell = "code-b";
    await open();
    act(() => find().focus());
    await press(CTRL);
    expect(main.ran()).toEqual(["code-b"]);
  });

  it("runs the first code cell of a notebook that was just opened", async () => {
    await main.session.load();
    render(
      <div data-editor-focus="" tabIndex={-1} data-testid="host">
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </div>,
    );
    await settle();
    act(() => screen.getByTestId("host").focus());
    await press(CTRL);
    expect(main.ran()).toEqual(["code-a"]);
  });

  it("closes an open completion popup", async () => {
    await open();
    const view = await focusText(1);
    const source = () => ({ from: 0, options: [{ label: "abs" }] });
    act(() => view.dispatch({ effects: StateEffect.appendConfig.of(autocompletion({ override: [source] })) }));
    act(() => void startCompletion(view));
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    await press(CTRL);
    expect(main.ran()).toEqual(["code-a"]);
    expect(completionStatus(view.state)).toBeNull();
    expect(view.state.doc.toString()).toBe("a = 1");
  });

  it("leaves the keys to other views", async () => {
    await open();
    await focusText(1);
    const outside = document.body.appendChild(document.createElement("button"));
    act(() => outside.focus());
    await settle();
    expect((await press(CTRL)).defaultPrevented).toBe(false);
    expect((await press(SHIFT)).defaultPrevented).toBe(false);
    expect(main.ran()).toEqual([]);
    outside.remove();
  });

  it("gives up the keys when the notebook closes", async () => {
    await open();
    await focusText(1);
    expect(getContext().notebookFocus).toBe(true);
    cleanup();
    expect(getContext().notebookFocus).toBe(false);
  });

  it("runs the notebook that has focus when several are open", async () => {
    const other = notebook(OTHER, [cell("other-code", "code", "c = 3")]);
    const first = await open();
    const second = await open(OTHER);
    await focusText(1, second);
    await press(CTRL);
    await focusText(1, first);
    await press(CTRL);
    expect(other.ran()).toEqual(["other-code"]);
    expect(main.ran()).toEqual(["code-a"]);
  });

  it("moves within the pane that has focus when two show the same notebook", async () => {
    await open();
    const second = await open();
    await focusText(1, second);
    await press(SHIFT);
    expect(document.activeElement).toBe(region(2, second));
  });
});

describe("Run Cell and Insert Below", () => {
  it("runs the cell and edits a new code cell below it", async () => {
    await open();
    await focusText(1);
    await act(async () => void (await executeAction("notebook.runCellInsertBelow")));
    await settle();
    expect(main.ran()).toEqual(["code-a"]);
    expect(main.ids()).toEqual(["code-a", "new-1", "text", "code-b"]);
    expect(editorIn(region(2)).hasFocus).toBe(true);
  });

  it("commits the new cell before the run starts", async () => {
    await open();
    await focusText(1);
    await act(async () => void (await executeAction("notebook.runCellInsertBelow")));
    await settle();
    expect(main.edit.mock.invocationCallOrder[0]).toBeLessThan(main.execute.mock.invocationCallOrder[0]!);
  });
});

describe("Run Above Cells and Run Cell and Below", () => {
  const run = async (id: string) => {
    await act(async () => void (await executeAction(id)));
    await settle();
  };
  beforeEach(() => {
    main = notebook(PATH, [
      cell("code-a", "code", "a = 1"),
      cell("raw", "raw", "raw text"),
      cell("code-b", "code", "b = 2"),
      cell("text", "markdown", "# Title"),
      cell("code-c", "code", "c = 3"),
    ]);
  });

  it("run the code cells before the selected one, and it with those after, in one batch", async () => {
    await open();
    const view = await focusText(3);
    await run("notebook.runAboveCells");
    await run("notebook.runCellAndBelow");
    expect(main.execute.mock.calls.map(([, ids]) => ids)).toEqual([["code-a"], ["code-b", "code-c"]]);
    expect(main.session.selectedCell).toBe("code-b");
    expect(view.hasFocus).toBe(true);
  });

  it("take a Markdown cell as the place to split at", async () => {
    await open();
    act(() => region(4).focus());
    await run("notebook.runAboveCells");
    await run("notebook.runCellAndBelow");
    expect(main.execute.mock.calls.map(([, ids]) => ids)).toEqual([["code-a", "code-b"], ["code-c"]]);
  });

  it.each([
    ["notebook.runAboveCells", ["code-a"]],
    ["notebook.runCellAndBelow", ["code-b", "code-c"]],
  ])("%s sends the text just typed in the selected cell first", async (id, ran) => {
    await open();
    const view = await focusText(3);
    await act(async () => {
      view.dispatch({ changes: { from: 4, to: 5, insert: "5" } });
      await executeAction(id);
    });
    await settle();
    expect(main.ran()).toEqual(ran);
    expect(main.edit.mock.calls.map(([, , change]) => change)).toEqual([
      { type: "setSource", cell: "code-b", source: "b = 5" },
    ]);
    expect(main.edit.mock.invocationCallOrder[0]).toBeLessThan(main.execute.mock.invocationCallOrder[0]!);
  });

  it("do nothing, without an error, when no code cell is there to run", async () => {
    main = notebook(PATH, [cell("code", "code", "a"), cell("text", "markdown", "# End")]);
    await open();
    act(() => region(1).focus());
    await run("notebook.runAboveCells");
    act(() => region(2).focus());
    await run("notebook.runCellAndBelow");
    expect(main.ran()).toEqual([]);
    expect(main.session.getState()).toMatchObject({ running: false, error: null });
  });

  it("start at the first code cell while nothing is selected", async () => {
    await open();
    act(() => screen.getByRole("button", { name: "Restart Kernel" }).focus());
    await run("notebook.runAboveCells");
    expect(main.ran()).toEqual([]);
    await run("notebook.runCellAndBelow");
    expect(main.ran()).toEqual(["code-a", "code-b", "code-c"]);
  });

  it.each([
    ["deleteCell", { type: "deleteCell", cell: "code-c" }, ["code-b"]],
    ["moveCell", { type: "moveCell", cell: "code-a", before: null }, ["code-b", "code-c", "code-a"]],
    ["insertCell", { type: "insertCell", after: "code-b", cellType: "code" }, ["code-b", "new-1", "code-c"]],
  ] as Array<[string, NotebookEdit, string[]]>)("see a %s that is still being saved", async (_name, edit, ran) => {
    await open();
    await focusText(3);
    await act(async () => {
      main.session.edit(edit);
      await executeAction("notebook.runCellAndBelow");
    });
    await settle();
    expect(main.ran()).toEqual(ran);
    expect(main.session.getState().error).toBeNull();
  });

  it("ask for a cell, rather than run everything, once the selected one is deleted", async () => {
    await open();
    act(() => region(3).focus());
    await act(async () => {
      main.session.edit({ type: "deleteCell", cell: "code-b" });
      await main.session.flush();
    });
    notify.mockClear();
    await run("notebook.runCellAndBelow");
    expect(notify).toHaveBeenCalledExactlyOnceWith({ level: "info", title: "Select a cell to run from" });
    await run("notebook.runAboveCells");
    expect(main.ran()).toEqual([]);
  });

  it("keep their key from the editor when there is nothing to run", async () => {
    useKeymap.setState({ overrides: { "notebook.runAboveCells": ["Ctrl+Shift+Enter"] } });
    await open();
    const view = await focusText(1);
    const event = await press({ ctrlKey: true, shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(main.ran()).toEqual([]);
    expect(view.state.doc.toString()).toBe("a = 1");
  });
});

describe("while a cell runs", () => {
  it("neither runs, moves nor inserts, and leaves the text alone", async () => {
    let finish!: () => void;
    main.execute.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve(main.session.getState().snapshot!))),
    );
    await open();
    const view = await focusText(1);
    await press(CTRL);
    expect(main.session.getState().running).toBe(true);
    await press(SHIFT);
    await press(CTRL);
    await act(async () => void (await executeAction("notebook.runCellInsertBelow")));
    await act(async () => void (await executeAction("notebook.runCellAndBelow")));
    expect(main.ran()).toEqual(["code-a"]);
    expect(main.ids()).toEqual(["code-a", "text", "code-b"]);
    expect(view.hasFocus).toBe(true);
    expect(view.state.doc.toString()).toBe("a = 1");
    expect(main.session.getState().error).toBeNull();
    await act(async () => finish());
    await settle();
  });

  it("still renders Markdown", async () => {
    let finish!: () => void;
    main.execute.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve(main.session.getState().snapshot!))),
    );
    await open();
    fireEvent.click(within(region(2)).getByRole("button", { name: "Edit Markdown" }));
    await focusText(1);
    await press(CTRL);
    await focusText(2);
    await press(SHIFT);
    expect(region(2).querySelector(".cm-editor")).toBeNull();
    expect(document.activeElement).toBe(region(3));
    await act(async () => finish());
    await settle();
  });

  it("does nothing while the notebook is closing", async () => {
    await open();
    const view = await focusText(1);
    await act(async () => void (await main.session.prepareClose()));
    await press(CTRL);
    await press(SHIFT);
    expect(main.ran()).toEqual([]);
    expect(view.state.doc.toString()).toBe("a = 1");
    expect(main.session.getState().error).toBeNull();
  });
});

describe("Structure outline", () => {
  it("lists the cells, reveals a cell on navigate, and clears the outline when closed", async () => {
    await main.session.load();
    const tabId = "notebook-tab";
    const { container } = render(
      <EditorTabIdProvider value={tabId}>
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </EditorTabIdProvider>,
    );
    await settle();
    const outline = () => useEditorOutlines.getState().byTab.get(tabId);
    expect(outline()?.nodes.map((node) => [node.id, node.label])).toEqual([
      ["code-a", "a = 1"],
      ["text", "Title"],
      ["code-b", "b = 2"],
    ]);

    act(() => outline()!.navigate("text"));
    await settle();
    expect(main.session.selectedCell).toBe("text");
    expect(region(2, within(container)).className).toMatch(/selected/);
    cleanup();
    expect(outline()).toBeUndefined();
  });

  it("updates a cell's label when its first line changes, and leaves the outline alone for later lines", async () => {
    main = notebook(PATH, [cell("code-a", "code", "a = 1\nb = 2"), cell("text", "markdown", "# Title")]);
    await main.session.load();
    const tabId = "notebook-tab";
    const { container } = render(
      <EditorTabIdProvider value={tabId}>
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </EditorTabIdProvider>,
    );
    await settle();
    const outline = () => useEditorOutlines.getState().byTab.get(tabId);
    const labels = () => outline()?.nodes.map((node) => [node.id, node.label]);
    expect(labels()).toEqual([
      ["code-a", "a = 1"],
      ["text", "Title"],
    ]);

    const view = editorIn(region(1, within(container)));
    await act(async () => {
      view.dispatch({ changes: { from: 6, insert: "changed = " } });
      await main.session.settled();
    });
    await settle();
    expect(labels()).toEqual([
      ["code-a", "a = 1"],
      ["text", "Title"],
    ]);
    const before = outline();

    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 1, insert: "changed" } });
      await main.session.settled();
    });
    await settle();
    expect(labels()).toEqual([
      ["code-a", "changed = 1"],
      ["text", "Title"],
    ]);
    expect(outline()).not.toBe(before);
  });

  it("renumbers blank cells from their current position when an empty cell is inserted first", async () => {
    main = notebook(PATH, [cell("blank", "code", ""), cell("code-a", "code", "a = 1")]);
    await main.session.load();
    const tabId = "notebook-tab";
    render(
      <EditorTabIdProvider value={tabId}>
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </EditorTabIdProvider>,
    );
    await settle();
    const outline = () => useEditorOutlines.getState().byTab.get(tabId);
    const labels = () => outline()?.nodes.map((node) => [node.id, node.label]);
    expect(labels()).toEqual([
      ["blank", "Cell 1"],
      ["code-a", "a = 1"],
    ]);

    await act(async () => {
      main.session.edit({ type: "insertCell", after: null, cellType: "code" });
      await main.session.settled();
    });
    await settle();
    expect(labels()).toEqual([
      ["new-1", "Cell 1"],
      ["blank", "Cell 2"],
      ["code-a", "a = 1"],
    ]);
  });

  it("reveals the cell only in the pane whose outline navigated", async () => {
    await main.session.load();
    const first = render(
      <EditorTabIdProvider value="notebook-one">
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </EditorTabIdProvider>,
    );
    const second = render(
      <EditorTabIdProvider value="notebook-two">
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
      </EditorTabIdProvider>,
    );
    await settle();
    const outline = (tabId: string) => useEditorOutlines.getState().byTab.get(tabId);
    act(() => outline("notebook-one")!.navigate("text"));
    await settle();
    expect(region(2, within(first.container)).className).toMatch(/selected/);
    expect(region(2, within(second.container)).className).not.toMatch(/selected/);
    expect(document.activeElement).toBe(region(2, within(first.container)));
  });

  it("selects a cell while keeping focus in the structure tree and focuses it on activation", async () => {
    await main.session.load();
    const tabId = "notebook-tab";
    const { container } = render(
      <EditorTabIdProvider value={tabId}>
        <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
        <button type="button">Structure row</button>
      </EditorTabIdProvider>,
    );
    await settle();
    const row = screen.getByRole("button", { name: "Structure row" });
    act(() => row.focus());
    const outline = useEditorOutlines.getState().byTab.get(tabId)!;
    act(() => outline.navigate("text", false));
    await settle();
    expect(main.session.selectedCell).toBe("text");
    expect(region(2, within(container)).className).toMatch(/selected/);
    expect(document.activeElement).toBe(row);

    act(() => outline.navigate("text", true));
    await settle();
    expect(document.activeElement).toBe(region(2, within(container)));
  });
});

describe("the actions", () => {
  it("are listed in Find Action and the keymap settings, for an open notebook only", async () => {
    const actions = [
      "notebook.runCell",
      "notebook.runCellSelectBelow",
      "notebook.runCellInsertBelow",
      "notebook.runAboveCells",
      "notebook.runCellAndBelow",
    ].map((id) => getAction(id)!);
    expect(actions.map((action) => action.title)).toEqual([
      "Run Cell",
      "Run Cell and Select Below",
      "Run Cell and Insert Below",
      "Run Above Cells",
      "Run Cell and Below",
    ]);
    for (const action of actions) {
      expect(action.hidden).toBeFalsy();
      expect(isActionEnabled(action)).toBe(false);
    }
    await open();
    await focusText(1);
    for (const action of actions) expect(isActionEnabled(action)).toBe(true);
  });
});
