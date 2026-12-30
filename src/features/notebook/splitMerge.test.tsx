import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { NotebookCell, NotebookEdit, NotebookSnapshot } from "@/bindings";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { IpcError } from "@/platform/ipc";
import { setContext, useContextKeys } from "@/platform/context";
import { _setFocusedCellEditor, mirroredChange } from "@/editor/api";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { EditorTabIdProvider, useEditorOutlines } from "@/workbench/contributions";
import { activate } from ".";
import { NotebookEditor } from "./NotebookEditor";
import { NotebookSession, notebookBackend } from "./session";

const held = vi.hoisted(() => ({ session: undefined as unknown }));
vi.mock("./session", async (original) => ({
  ...(await original<typeof import("./session")>()),
  notebookSession: () => held.session,
  existingNotebookSession: () => held.session,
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
const TAB = "notebook-tab";

function cell(id: string, cellType: string, source: string, attachments: unknown = {}): NotebookCell {
  return { id, cellType, source, metadata: {}, attachments, executionCount: null, outputs: [] };
}

let session: NotebookSession;
let edits: NotebookEdit[];
/** Held answers of the backend, while a test wants them late. */
let gate: Promise<void> | null;
/** A change another window makes just before the next edit arrives. */
let meanwhile: ((cells: NotebookCell[]) => void) | null;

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
    edit: async (_id: string, version: number, edit: NotebookEdit) => {
      edits.push(structuredClone(edit));
      await gate;
      if (meanwhile) {
        meanwhile(document.cells);
        meanwhile = null;
        document.version++;
        throw new IpcError({ kind: "outOfSync", message: "edited elsewhere" });
      }
      const next = structuredClone(document.cells);
      const at = next.findIndex((c) => "cell" in edit && c.id === edit.cell);
      if (edit.type === "setSource") next[at]!.source = edit.source;
      else if (edit.type === "splitCell") {
        next[at]!.source = edit.below;
        next.splice(at, 0, cell("new", next[at]!.cellType, edit.above));
      } else if (edit.type === "mergeCells") {
        next[at]!.source = edit.source;
        next.splice(
          next.findIndex((c) => c.id === edit.with),
          1,
        );
      } else throw new Error(`unexpected edit ${edit.type}`);
      document = { ...document, version: version + 1, dirty: true, cells: next };
      return structuredClone(document);
    },
  } as unknown as typeof notebookBackend;
  session = new NotebookSession(PATH, backend, true);
  held.session = session;
  await session.load();
  render(
    <EditorTabIdProvider value={TAB}>
      <NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />
    </EditorTabIdProvider>,
  );
  await settle();
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
const outlineLabels = () =>
  useEditorOutlines
    .getState()
    .byTab.get(TAB)
    ?.nodes.map((node) => [node.id, node.label]);
const region = (n: number) => screen.getByRole("region", { name: new RegExp(`^Cell ${n}:`) });
const select = (n: number) => act(() => region(n).focus());
const editorIn = (n: number) => EditorView.findFromDOM(region(n).querySelector<HTMLElement>(".cm-editor")!)!;
const sources = () => session.cells().map((c) => c.source);
const enabled = (id: string) => isActionEnabled(getAction(id)!);

function caret(n: number, at: number) {
  const view = editorIn(n);
  act(() => {
    view.focus();
    view.dispatch({ selection: { anchor: at } });
  });
  return view;
}
async function run(id: string) {
  await act(async () => void (await executeAction(id)));
  await settle();
}

let dispose: () => void;
beforeAll(() => {
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  dispose = activate();
});
afterAll(() => dispose());
beforeEach(() => setContext("projectOpen", true));
afterEach(() => {
  cleanup();
  hideContextMenu();
  _setFocusedCellEditor(null);
  useContextKeys.setState({}, true);
});

describe("Split Cell", () => {
  it("splits at the caret without the line breaks there and goes on in the lower part", async () => {
    await open([cell("a", "code", "x = 1\n\n\ny = 2\n"), cell("b", "code", "z")]);
    const view = caret(1, 6);
    await run("notebook.splitCell");
    expect(edits).toEqual([{ type: "splitCell", cell: "a", above: "x = 1", below: "y = 2\n" }]);
    expect(session.cells().map((c) => c.id)).toEqual(["new", "a", "b"]);
    expect(editorIn(2)).toBe(view);
    expect(view.hasFocus).toBe(true);
    expect(view.state.selection.main.head).toBe(0);
    expect(editorIn(1).state.doc.toString()).toBe("x = 1");
  });

  it("updates the outline label of the reused cell after a split", async () => {
    await open([cell("a", "code", "one\ntwo"), cell("b", "code", "z")]);
    expect(outlineLabels()).toEqual([
      ["a", "one"],
      ["b", "z"],
    ]);
    caret(1, 3);
    await run("notebook.splitCell");
    expect(outlineLabels()).toEqual([
      ["new", "one"],
      ["a", "two"],
      ["b", "z"],
    ]);
  });

  it.each([
    [0, "", "ab\ncd"],
    [1, "a", "b\ncd"],
    [5, "ab\ncd", ""],
  ])("splits at offset %i, also inside a line and at the ends", async (at, above, below) => {
    await open([cell("a", "code", "ab\ncd")]);
    caret(1, at);
    await run("notebook.splitCell");
    expect(sources()).toEqual([above, below]);
  });

  it("counts the caret as the editor does in a cell with CRLF line ends and an emoji", async () => {
    await open([cell("a", "code", "a\r\n😀\r\nb = 1")]);
    caret(1, "a\n😀\n".length);
    await run("notebook.splitCell");
    expect(sources()).toEqual(["a\n😀", "b = 1"]);
  });

  it("keeps what is typed before and during the split", async () => {
    await open([cell("a", "code", "one\ntwo")]);
    const view = caret(1, 3);
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => view.dispatch({ changes: { from: 3, insert: "!" }, selection: { anchor: 4 } }));
    act(() => void executeAction("notebook.splitCell"));
    await settle();
    release();
    gate = new Promise((resolve) => (release = resolve));
    await settle();
    expect(view.state.doc.toString()).toBe("two");
    act(() => view.dispatch({ changes: { from: 3, insert: "?" }, selection: { anchor: 4 } }));
    release();
    await settle();
    expect(sources()).toEqual(["one!", "two?"]);
    expect(view.state.doc.toString()).toBe("two?");
  });

  it("splits the cell it was invoked on when another is chosen meanwhile", async () => {
    await open([cell("a", "code", "one\ntwo"), cell("b", "code", "three\nfour")]);
    const view = caret(1, 3);
    caret(2, 5);
    caret(1, 3);
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => view.dispatch({ changes: { from: 0, insert: "x" } }));
    act(() => void executeAction("notebook.splitCell"));
    act(() => editorIn(2).focus());
    release();
    await settle();
    expect(sources()).toEqual(["xone", "two", "three\nfour"]);
  });

  it("shows both halves among the uncommitted edits when the split is refused", async () => {
    await open([cell("a", "code", "one\ntwo")]);
    const view = caret(1, 3);
    let refuse!: (error: Error) => void;
    gate = new Promise((_, reject) => (refuse = reject));
    act(() => void executeAction("notebook.splitCell"));
    await settle();
    act(() => view.dispatch({ changes: { from: 3, insert: "!" } }));
    refuse(new Error("refused"));
    await settle();
    expect(session.getState().error).toBe("refused");
    expect(session.pendingSources()).toEqual([{ cell: "a", source: "one\ntwo!" }]);
  });

  it("uses the caret of the pane that has focus", async () => {
    await open([cell("a", "code", "one\ntwo")]);
    const other = render(<NotebookEditor input={{ kind: "notebook", key: PATH, path: PATH }} />);
    await settle();
    const [left, right] = screen
      .getAllByRole("region", { name: /^Cell 1:/ })
      .map((r) => EditorView.findFromDOM(r.querySelector<HTMLElement>(".cm-editor")!)!) as [EditorView, EditorView];
    act(() => {
      left.focus();
      left.dispatch({ changes: { from: 3, insert: "!" }, selection: { anchor: 4 } });
    });
    await settle();
    expect(right.state.selection.main.head).toBe(0);
    const mirrored = (view: EditorView) => {
      const seen: boolean[] = [];
      const plain = view.dispatch.bind(view);
      vi.spyOn(view, "dispatch").mockImplementation((...specs: unknown[]) => {
        const tr = view.state.update(...(specs as TransactionSpec[]));
        if (tr.docChanged) seen.push(!!tr.annotation(mirroredChange));
        plain(...(specs as TransactionSpec[]));
      });
      return seen;
    };
    const [inLeft, inRight] = [mirrored(left), mirrored(right)];
    await run("notebook.splitCell");
    expect(sources()).toEqual(["one!", "two"]);
    // One pane moves the breakpoints.
    expect([inLeft, inRight]).toEqual([[false], [true]]);
    other.unmount();
  });

  it("does not cut at a caret from before the text changed out of view", async () => {
    await open([cell("a", "code", "one\ntwo")]);
    caret(1, 7);
    act(() => session.editors.set("a", editorIn(1).state));
    cleanup();
    expect(session.caret("a")).toBe(7);
    session.edit({ type: "setSource", cell: "a", source: "one" });
    await settle();
    expect(session.caret("a")).toBeNull();
  });

  it("needs a cell that shows its text and no run", async () => {
    await open([cell("text", "markdown", "# T\n\nbody"), cell("raw", "raw", "x"), cell("a", "code", "a")]);
    select(1);
    expect(enabled("notebook.splitCell")).toBe(false);
    act(() => session.setMarkdownEditing("text", true));
    await settle();
    expect(enabled("notebook.splitCell")).toBe(true);
    session.collapsedCells.add("text");
    expect(enabled("notebook.splitCell")).toBe(false);
    select(2);
    expect(enabled("notebook.splitCell")).toBe(false);

    select(3);
    expect(enabled("notebook.splitCell")).toBe(true);
    vi.spyOn(session, "getState").mockReturnValue({ ...session.getState(), running: true });
    expect(enabled("notebook.splitCell")).toBe(false);
    expect(enabled("notebook.mergeCellAbove")).toBe(false);
  });
});

describe("Merge Cell", () => {
  it.each([
    ["notebook.mergeCellAbove", "a", "aa\n\nbb", 5],
    ["notebook.mergeCellBelow", "c", "bb\n\ncc", 1],
  ])("%s keeps the current cell and its caret", async (action, other, source, head) => {
    await open([cell("a", "code", "aa"), cell("b", "code", "bb"), cell("c", "code", "cc")]);
    const view = caret(2, 1);
    await run(action);
    expect(edits).toEqual([{ type: "mergeCells", cell: "b", with: other, source }]);
    expect(view.state.doc.toString()).toBe(source);
    expect(view.state.selection.main.head).toBe(head);
    expect(view.hasFocus).toBe(true);
  });

  it("updates the outline label of the surviving cell after a merge", async () => {
    await open([cell("a", "code", "aa"), cell("b", "code", "bb")]);
    expect(outlineLabels()).toEqual([
      ["a", "aa"],
      ["b", "bb"],
    ]);
    caret(2, 1);
    await run("notebook.mergeCellAbove");
    expect(outlineLabels()).toEqual([["b", "aa"]]);
  });

  it("waits for a split under way to know its neighbour", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "one\ntwo")]);
    caret(2, 3);
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    act(() => void executeAction("notebook.splitCell"));
    await settle();
    act(() => void executeAction("notebook.mergeCellAbove"));
    await settle();
    expect(edits).toHaveLength(1);
    release();
    await settle();
    expect(edits.at(-1)).toEqual({ type: "mergeCells", cell: "b", with: "new", source: "one\n\ntwo" });
    expect(sources()).toEqual(["a", "one\n\ntwo"]);
  });

  it("changes only the start or the end of the text, so that breakpoints keep to their lines", async () => {
    await open([cell("a", "code", "x\nx"), cell("b", "code", "x\ny")]);
    const view = caret(2, 0);
    const kept = vi.spyOn(view, "dispatch");
    const changes = () =>
      kept.mock.calls.flatMap(([spec]) => ("changes" in spec! ? [(spec as { changes: unknown }).changes] : []));
    await run("notebook.mergeCellAbove");
    expect(changes()).toEqual([{ from: 0, to: 0, insert: "x\nx\n\n" }]);
    kept.mockClear();
    act(() => view.dispatch({ selection: { anchor: 3 } }));
    await run("notebook.splitCell");
    expect(changes()).toEqual([{ from: 0, to: 5, insert: "" }]);
  });

  it("takes the neighbour away at once, and the notice about its own output", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b")]);
    session.truncated.add("a");
    caret(1, 0);
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    await run("notebook.mergeCellBelow");
    expect(session.cells().map((c) => c.id)).toEqual(["a"]);
    expect(session.truncated.has("a")).toBe(false);
    release();
    await settle();
    expect(sources()).toEqual(["a\n\nb"]);
  });

  it.each([
    ["put a cell between the two", (cells: NotebookCell[]) => void cells.splice(1, 0, cell("x", "code", "x"))],
    ["edited the neighbour", (cells: NotebookCell[]) => void (cells[1]!.source = "bb")],
  ])("is a conflict, not a stuck edit, when another window %s", async (_, change) => {
    await open([cell("a", "code", "a"), cell("b", "code", "b")]);
    caret(1, 0);
    meanwhile = change;
    await run("notebook.mergeCellBelow");
    expect(edits).toHaveLength(1);
    expect(session.getState().error).toContain("reload the notebook");
  });

  it("adds no blank line next to an empty cell", async () => {
    await open([cell("a", "code", ""), cell("b", "code", "bb")]);
    caret(2, 0);
    await run("notebook.mergeCellAbove");
    expect(sources()).toEqual(["bb"]);
  });

  it("selects the merged cell when it is rendered Markdown", async () => {
    await open([cell("a", "markdown", "one"), cell("b", "markdown", "two")]);
    select(1);
    await run("notebook.mergeCellBelow");
    expect(region(1).textContent).toContain("two");
    expect(document.activeElement).toBe(region(1));
  });

  it("is offered only towards a cell of the same type", async () => {
    await open([cell("a", "code", "a"), cell("b", "code", "b"), cell("c", "markdown", "c"), cell("r", "raw", "r")]);
    const offered = (n: number) => {
      select(n);
      return [enabled("notebook.mergeCellAbove"), enabled("notebook.mergeCellBelow")];
    };
    expect(offered(1)).toEqual([false, true]);
    expect(offered(2)).toEqual([true, false]);
    expect(offered(3)).toEqual([false, false]);
    expect(offered(4)).toEqual([false, false]);
  });

  it("refuses two different attachments of one name, and says so until the next edit", async () => {
    const file = (data: string) => ({ "image.png": { "image/png": data } });
    await open([
      cell("a", "markdown", "a", file("AA==")),
      cell("b", "markdown", "b", file("BB==")),
      cell("c", "markdown", "c", file("BB==")),
    ]);
    select(2);
    await run("notebook.mergeCellAbove");
    expect(edits).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain("image.png");
    await run("notebook.mergeCellBelow");
    expect(sources()).toEqual(["a", "b\n\nc"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("offers the actions for the right-clicked cell, after the text ones", async () => {
  await open([cell("a", "code", "aa"), cell("b", "code", "bb")]);
  caret(1, 0);
  const view = editorIn(2);
  vi.spyOn(view, "posAtCoords").mockReturnValue(2);
  fireEvent.contextMenu(view.contentDOM);
  expect(session.selectedCell).toBe("b");
  expect(view.state.selection.main.head).toBe(2);
  const before = useContextMenuStore.getState().menu;
  const items = useContextMenuStore.getState().menu!.items as Array<{ label?: string; action?: string }>;
  expect(items.map((item) => item.label ?? item.action).filter(Boolean)).toEqual([
    "Cut",
    "Copy",
    "Paste",
    "Select All",
    "notebook.cutCell",
    "notebook.copyCell",
    "notebook.pasteCell",
    "notebook.duplicateCell",
    "notebook.splitCell",
    "notebook.mergeCellAbove",
    "notebook.mergeCellBelow",
  ]);

  // A gutter breakpoint has shown its own popover.
  view.contentDOM.addEventListener("contextmenu", (event) => event.preventDefault(), { once: true });
  fireEvent.contextMenu(view.contentDOM);
  expect(useContextMenuStore.getState().menu).toBe(before);
});
