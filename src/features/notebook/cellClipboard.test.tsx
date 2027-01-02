import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import type { NotebookCell, NotebookEdit, NotebookSnapshot } from "@/bindings";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { setContext, useContextKeys } from "@/platform/context";
import { IpcError } from "@/platform/ipc";
import { hostBinding } from "@/platform/keymap";
import { _setFocusedCellEditor } from "@/editor/api";
import { provideNotificationService } from "@/workbench/contributions";
import { notificationServiceImpl, useNotifications } from "@/workbench/notificationStore";
import { useContextMenuStore } from "@/ui";
import { activate } from ".";
import { NotebookEditor } from "./NotebookEditor";
import { NotebookSession, notebookBackend } from "./session";

const held = vi.hoisted(() => ({
  session: undefined as unknown,
  /** The system clipboard; null when it cannot be read. */
  clipboard: "" as string | null,
  refuse: false,
}));
vi.mock("./session", async (original) => ({
  ...(await original<typeof import("./session")>()),
  notebookSession: () => held.session,
  existingNotebookSession: () => held.session,
}));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  writeClipboardText: async (text: string) => {
    if (held.refuse) throw new Error("clipboard is busy");
    held.clipboard = text;
  },
  readClipboardPlainText: async () => {
    if (held.clipboard === null) throw new Error("denied");
    return held.clipboard;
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

const PATH = "/p/a.ipynb";
const OUTPUT = { output_type: "stream", name: "stdout", text: "printed" };

function cell(id: string, cellType: string, source: string, more: Partial<NotebookCell> = {}): NotebookCell {
  return { id, cellType, source, metadata: {}, attachments: {}, executionCount: null, outputs: [], ...more };
}

let session: NotebookSession;
let edits: NotebookEdit[];
/** Holds the backend's answers while a test wants them late. */
let gate: Promise<void> | null;
/** What another window makes of the cells just before the next edit arrives. */
let meanwhile: ((cells: NotebookCell[]) => NotebookCell[]) | null;

async function open(cells: NotebookCell[]) {
  let document: NotebookSnapshot = {
    id: "document",
    path: PATH,
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells,
  };
  let added = 0;
  const undo: NotebookCell[][] = [];
  edits = [];
  gate = null;
  meanwhile = null;
  const backend = {
    ...notebookBackend,
    open: async () => structuredClone(document),
    get: async () => structuredClone(document),
    environments: async () => [[], null],
    servers: async () => [],
    cellDocs: async () => [],
    undo: async () => {
      document = { ...document, version: document.version + 1, cells: undo.pop()! };
      return structuredClone(document);
    },
    edit: async (_id: string, version: number, edit: NotebookEdit) => {
      edits.push(structuredClone(edit));
      await gate;
      if (meanwhile) {
        document = { ...document, version: version + 1, cells: meanwhile(document.cells) };
        meanwhile = null;
        throw new IpcError({ kind: "outOfSync", message: "edited elsewhere" });
      }
      undo.push(document.cells);
      const next = structuredClone(document.cells);
      const index = (id: string) => next.findIndex((c) => c.id === id);
      if (edit.type === "setSource") next[index(edit.cell)]!.source = edit.source;
      else if (edit.type === "setCellType")
        Object.assign(next[index(edit.cell)]!, { cellType: edit.cellType, outputs: [] });
      else if (edit.type === "deleteCell") next.splice(index(edit.cell), 1);
      else if (edit.type === "pasteCell")
        next.splice(edit.after === null ? 0 : index(edit.after) + 1, 0, { ...edit.copy, id: `new-${++added}` });
      else throw new Error(`unexpected edit ${edit.type}`);
      document = { ...document, version: version + 1, dirty: true, cells: next };
      return structuredClone(document);
    },
  } as unknown as typeof notebookBackend;
  session = new NotebookSession(PATH, backend, true);
  held.session = session;
  await session.load();
  render(<NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />);
  await settle();
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
const region = (n: number) => screen.getByRole("region", { name: new RegExp(`^Cell ${n}:`) });
const select = (n: number) => act(() => region(n).focus());
const editorIn = (n: number) => EditorView.findFromDOM(region(n).querySelector<HTMLElement>(".cm-editor")!)!;
const sources = () => session.cells().map((c) => c.source);
const enabled = (id: string) => isActionEnabled(getAction(id)!);
async function run(id: string) {
  await act(async () => void (await executeAction(id)));
  await settle();
}
/** Presses ⌘ (Ctrl on other systems) with `key`; false when the notebook took it. */
async function press(key: string, on: Element = document.activeElement!, more: KeyboardEventInit = {}) {
  const primary = hostBinding("Meta+C").startsWith("Meta") ? { metaKey: true } : { ctrlKey: true };
  let passed = true;
  act(() => void (passed = fireEvent.keyDown(on, { key, ...primary, ...more })));
  await settle();
  return passed;
}

let dispose: () => void;
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  provideNotificationService(notificationServiceImpl);
  dispose = activate();
});
afterAll(() => dispose());
beforeEach(() => {
  setContext("projectOpen", true);
  held.clipboard = "";
  held.refuse = false;
});
afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
  _setFocusedCellEditor(null);
  useContextKeys.setState({}, true);
});

describe("Copy and Paste Cell", () => {
  it("pastes the whole cell below the selected one and selects it", async () => {
    const full = cell("a", "code", "print(1)", { outputs: [OUTPUT], executionCount: 3, metadata: { tags: ["x"] } });
    await open([full, cell("b", "code", "b"), cell("c", "code", "c")]);
    select(1);
    await run("notebook.copyCell");
    expect(held.clipboard).toBe("print(1)");
    expect(edits).toEqual([]);
    select(2);
    await run("notebook.pasteCell");
    expect(edits).toEqual([{ type: "pasteCell", after: "b", copy: full }]);
    expect(session.cells().map((c) => c.id)).toEqual(["a", "b", "new-1", "c"]);
    expect(document.activeElement).toBe(region(3));
    await run("notebook.pasteCell");
    expect(sources()).toEqual(["print(1)", "b", "print(1)", "print(1)", "c"]);
  });

  it("goes to another notebook, also one without cells", async () => {
    const image = { "p.png": { "image/png": "AA==" } };
    await open([cell("a", "markdown", "# T", { attachments: image })]);
    select(1);
    await run("notebook.copyCell");
    cleanup();
    await open([]);
    act(() => screen.getAllByRole("button", { name: "Add Code Cell" })[0]!.focus());
    await run("notebook.pasteCell");
    expect(edits).toEqual([
      { type: "pasteCell", after: null, copy: cell("a", "markdown", "# T", { attachments: image }) },
    ]);
  });

  it("copies the text as typed, before the backend has it", async () => {
    await open([cell("a", "code", "one")]);
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => {
      editorIn(1).focus();
      editorIn(1).dispatch({ changes: { from: 3, insert: "!" } });
    });
    await run("notebook.copyCell");
    expect(held.clipboard).toBe("one!");
    release();
    await settle();
  });

  it("makes a code cell of text copied since", async () => {
    await open([cell("a", "markdown", "text")]);
    select(1);
    await run("notebook.copyCell");
    held.clipboard = "x = 1\r\ny = 2";
    await run("notebook.pasteCell");
    expect(session.cells()[1]).toEqual(cell("new-1", "code", "x = 1\ny = 2"));
  });

  it.each([
    ["with the line ends of Windows", "a\r\nb"],
    ["when the clipboard cannot be read", null],
  ])("still knows the copied cell %s", async (_, clipboard) => {
    await open([cell("a", "markdown", "a\nb")]);
    select(1);
    await run("notebook.copyCell");
    held.clipboard = clipboard;
    await run("notebook.pasteCell");
    expect(session.cells()[1]).toEqual(cell("new-1", "markdown", "a\nb"));
  });

  it("pastes an empty cell, and nothing from a clipboard without text", async () => {
    await open([cell("a", "code", "a"), cell("e", "markdown", "")]);
    select(1);
    await run("notebook.copyCell");
    held.clipboard = "";
    await run("notebook.pasteCell");
    expect(edits).toEqual([]);
    select(2);
    await run("notebook.copyCell");
    await run("notebook.pasteCell");
    expect(session.cells().map((c) => c.cellType)).toEqual(["code", "markdown", "markdown"]);
  });

  it("copies, but does not cut, paste or duplicate, while cells run", async () => {
    await open([cell("a", "code", "a")]);
    select(1);
    vi.spyOn(session, "getState").mockReturnValue({ ...session.getState(), running: true });
    expect(enabled("notebook.copyCell")).toBe(true);
    for (const id of ["cutCell", "pasteCell", "duplicateCell"]) expect(enabled(`notebook.${id}`)).toBe(false);
  });

  it("leaves a cell of an unknown type alone", async () => {
    await open([cell("v", "vendor.future", "opaque"), cell("a", "code", "a")]);
    select(1);
    for (const id of ["copyCell", "cutCell", "duplicateCell"]) expect(enabled(`notebook.${id}`)).toBe(false);
    expect(enabled("notebook.pasteCell")).toBe(true);
  });
});

describe("Cut Cell", () => {
  it("removes the cell, selects the next one and pastes the cell back", async () => {
    await open([cell("a", "code", "a", { outputs: [OUTPUT] }), cell("b", "code", "b")]);
    select(1);
    await run("notebook.cutCell");
    expect(sources()).toEqual(["b"]);
    expect(document.activeElement).toBe(region(1));
    await run("notebook.pasteCell");
    expect(sources()).toEqual(["b", "a"]);
    expect(session.cells()[1]!.outputs).toEqual([OUTPUT]);
    // The last cell: the one above it is selected.
    await run("notebook.cutCell");
    expect(document.activeElement).toBe(region(1));
  });

  it("keeps the cell when the clipboard refuses it", async () => {
    await open([cell("a", "code", "a")]);
    select(1);
    held.refuse = true;
    await run("notebook.cutCell");
    expect(edits).toEqual([]);
    expect(useNotifications.getState().items.map((n) => n.title)).toEqual(["Cannot copy the cell"]);
  });

  it("pressed right before Paste puts the cell back below the next one", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b"), cell("c", "code", "c")]);
    select(1);
    act(() => {
      void executeAction("notebook.cutCell");
      void executeAction("notebook.pasteCell");
    });
    await settle();
    expect(sources()).toEqual(["b", "a", "c"]);
  });

  it("takes text typed just before, and leaves a cell changed meanwhile", async () => {
    await open([cell("a", "code", "one"), cell("b", "code", "b")]);
    const view = editorIn(1);
    act(() => {
      view.focus();
      view.dispatch({ changes: { from: 3, insert: "!" } });
    });
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => view.dispatch({ changes: { from: 4, insert: "!" } }));
    act(() => void executeAction("notebook.cutCell"));
    await settle();
    expect(held.clipboard).toBe("one!!");
    act(() => view.dispatch({ changes: { from: 5, insert: "?" } }));
    release();
    await settle();
    expect(sources()).toEqual(["one!!?", "b"]);
    await run("notebook.cutCell");
    expect(sources()).toEqual(["b"]);
  });

  it("acts on the cell selected when it was chosen, though a paste is under way", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b")]);
    select(1);
    await run("notebook.copyCell");
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => void executeAction("notebook.pasteCell"));
    await settle();
    select(2);
    act(() => void executeAction("notebook.cutCell"));
    await settle();
    release();
    await settle();
    expect(sources()).toEqual(["a", "a"]);
    expect(held.clipboard).toBe("b");
  });

  it("keeps the type chosen just before", async () => {
    await open([cell("a", "code", "a", { outputs: [OUTPUT] }), cell("b", "code", "b")]);
    select(1);
    act(() => session.edit({ type: "setCellType", cell: "a", cellType: "markdown" }));
    await run("notebook.cutCell");
    await run("notebook.pasteCell");
    expect(session.cells()[1]).toEqual(cell("new-1", "markdown", "a"));
  });

  it("of the only cell is taken back with the keys", async () => {
    await open([cell("a", "code", "a")]);
    select(1);
    await press("x");
    expect(sources()).toEqual([]);
    await press("v");
    expect(sources()).toEqual(["a"]);
    expect(document.activeElement).toBe(region(1));
  });
});

it("Duplicate Cell Below leaves the clipboard alone", async () => {
  held.clipboard = "mine";
  await open([cell("a", "raw", "a"), cell("b", "code", "b")]);
  select(1);
  await run("notebook.duplicateCell");
  expect(sources()).toEqual(["a", "a", "b"]);
  expect(session.cells()[1]!.cellType).toBe("raw");
  expect(document.activeElement).toBe(region(2));
  expect(held.clipboard).toBe("mine");
});

describe("the clipboard keys", () => {
  it("work on a selected cell", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b")]);
    select(1);
    expect(await press("c")).toBe(false);
    expect(await press("v")).toBe(false);
    expect(sources()).toEqual(["a", "a", "b"]);
    expect(await press("x")).toBe(false);
    expect(sources()).toEqual(["a", "b"]);
  });

  it("belong to the text while it is edited, and to other shortcuts with more modifiers", async () => {
    await open([cell("a", "code", "a")]);
    act(() => editorIn(1).focus());
    await press("c", editorIn(1).contentDOM);
    await press("x", editorIn(1).contentDOM);
    select(1);
    expect(await press("c", region(1), { shiftKey: true })).toBe(true);
    expect(await press("v", region(1), { altKey: true })).toBe(true);
    expect(held.clipboard).toBe("");
    expect(sources()).toEqual(["a"]);
  });

  it("are the letters of the keys in a layout without them, once per press", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b"), cell("c", "code", "c")]);
    select(1);
    expect(await press("ч", region(1), { code: "KeyX" })).toBe(false);
    expect(await press("x", region(1), { repeat: true })).toBe(false);
    expect(sources()).toEqual(["b", "c"]);
  });

  it("copy text selected in the cell as text", async () => {
    await open([cell("a", "markdown", "some words"), cell("b", "code", "b")]);
    select(1);
    act(() => window.getSelection()!.selectAllChildren(region(1).querySelector("p")!));
    expect(await press("c")).toBe(true);
    expect(held.clipboard).toBe("");
    // A selection left in another cell does not matter.
    select(2);
    expect(await press("c")).toBe(false);
    expect(held.clipboard).toBe("b");
    // Nor does one left in the editor of the cell.
    held.clipboard = "";
    act(() => window.getSelection()!.selectAllChildren(editorIn(2).contentDOM));
    expect(await press("c", region(2))).toBe(false);
    expect(held.clipboard).toBe("b");
  });
});

it("undoing a paste selects the cell now in its place, with the focus", async () => {
  await open([cell("a", "code", "a"), cell("b", "code", "b")]);
  select(2);
  await run("notebook.duplicateCell");
  expect(document.activeElement).toBe(region(3));
  await act(async () => void (await session.undo()));
  await settle();
  expect(session.selectedCell).toBe("b");
  expect(document.activeElement).toBe(region(2));
});

it.each(["duplicateCell", "cutCell"])(
  "%s of a cell another window has deleted is a conflict, not a stuck edit",
  async (id) => {
    await open([cell("a", "code", "a"), cell("b", "code", "b")]);
    select(1);
    meanwhile = (cells) => cells.filter((c) => c.id !== "a");
    await run(`notebook.${id}`);
    expect(edits).toHaveLength(1);
    expect(session.getState().error).toContain("reload the notebook");
  },
);

it("a paste selects its own cell when another window has changed the notebook", async () => {
  await open([cell("a", "code", "a"), cell("b", "code", "b"), cell("c", "code", "c")]);
  select(3);
  meanwhile = (cells) => cells.filter((c) => c.id !== "a");
  await run("notebook.duplicateCell");
  expect(sources()).toEqual(["b", "c", "c"]);
  expect(session.selectedCell).toBe("new-1");
});

it("does not cut a cell another window has edited", async () => {
  await open([cell("a", "code", "a"), cell("b", "code", "b")]);
  select(1);
  meanwhile = (cells) => cells.map((c) => (c.id === "a" ? { ...c, source: "newer" } : c));
  await run("notebook.cutCell");
  expect(sources()).toEqual(["newer", "b"]);
  expect(session.getState().error).toContain("reload the notebook");
});

describe("Copy Cell Output actions and context menu", () => {
  beforeEach(() => {
    useNotifications.setState({ items: [] });
  });

  it("copies normal and error outputs separately for the selected cell", async () => {
    await open([
      cell("a", "code", "print(1)", {
        outputs: [
          { output_type: "stream", name: "stdout", text: "normal\n" },
          { output_type: "execute_result", data: { "text/plain": "42" } },
          { output_type: "stream", name: "stderr", text: "warn\n" },
          { output_type: "error", traceback: ["\x1b[31mBoom\x1b[0m"] },
        ],
      }),
      cell("b", "code", "x = 1"),
    ]);

    select(1);
    expect(enabled("notebook.copyOutput")).toBe(true);
    expect(enabled("notebook.copyErrorOutput")).toBe(true);

    await run("notebook.copyOutput");
    expect(held.clipboard).toBe("normal\n42");
    expect(useNotifications.getState().items[0]?.title).toBe("Copied to the clipboard");

    await run("notebook.copyErrorOutput");
    expect(held.clipboard).toBe("warn\nBoom");

    select(2);
    expect(enabled("notebook.copyOutput")).toBe(false);
    expect(enabled("notebook.copyErrorOutput")).toBe(false);
  });

  it("offers per-block Copy Output and Copy Error Output in the output context menu", async () => {
    await open([
      cell("a", "code", "print(1)", {
        outputs: [
          { output_type: "stream", name: "stdout", text: "stdout text" },
          { output_type: "error", ename: "RuntimeError", evalue: "failed" },
        ],
      }),
    ]);

    const blocks = region(1).querySelectorAll<HTMLElement>("[data-output-index]");
    expect(blocks).toHaveLength(2);

    fireEvent.contextMenu(blocks[0]!);
    const normalMenu = useContextMenuStore.getState().menu!.items as Array<{ label?: string; run?: () => void }>;
    const copyNormal = normalMenu.find((item) => item.label === "Copy Output");
    expect(copyNormal).toBeDefined();
    act(() => copyNormal!.run?.());
    await settle();
    expect(held.clipboard).toBe("stdout text");

    fireEvent.contextMenu(blocks[1]!);
    const errorMenu = useContextMenuStore.getState().menu!.items as Array<{ label?: string; run?: () => void }>;
    const copyError = errorMenu.find((item) => item.label === "Copy Error Output");
    expect(copyError).toBeDefined();
    act(() => copyError!.run?.());
    await settle();
    expect(held.clipboard).toBe("RuntimeError: failed");
  });

  it("reports a clipboard error when copying cell output fails", async () => {
    await open([cell("a", "code", "print(1)", { outputs: [OUTPUT] })]);
    select(1);
    held.refuse = true;
    await run("notebook.copyOutput");
    expect(useNotifications.getState().items.map((n) => n.title)).toEqual(["Cannot copy the output"]);
  });
});
