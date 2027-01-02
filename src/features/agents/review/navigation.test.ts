import { history } from "@codemirror/commands";
import { codeFolding, foldEffect, foldedRanges } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile, AgentReviewHunks, LineHunk } from "@/bindings";
import { useEditorRegistry } from "@/editor/api";
import { reviewExtension } from "./editor";
import { reviewField, reviewHunks } from "./hunks";
import { keepInEditor } from "./keep";
import { goToChange, goToFile } from "./navigation";
import { receiveReview, resetReview } from "./store";
import { undoInEditor } from "./undo";

const backend = vi.hoisted(() => ({
  agentReviewHunks: vi.fn<(path: string) => Promise<AgentReviewHunks>>(),
  agentReviewKeep: vi.fn<(targets: unknown) => Promise<unknown[]>>(),
  docAutosave: vi.fn<(doc: number) => Promise<boolean>>(),
  fsCanonicalize: vi.fn<(path: string) => Promise<string>>(),
}));
const workbench = vi.hoisted(() => ({
  openFile: vi.fn<(path: string) => Promise<void>>(),
  active: null as unknown,
  notify: vi.fn<(n: { title: string }) => void>(),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: Promise<unknown>) => result,
  commands: backend,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile: workbench.openFile }),
  notifications: () => ({ notify: workbench.notify }),
}));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => workbench.active,
}));

const BASE = ["one", "two", "three", "four", "five", "six", "seven", "eight", ""];
/** Lines 1, 3, 5 and 7 carry the agent's word. */
const AGENT = BASE.map((line, i) => (i % 2 === 1 ? `the agent ${line}` : line));
const hunk = (start: number): LineHunk => ({
  kind: "modified",
  start,
  lines: 1,
  oldStart: start,
  oldLines: 1,
  oldText: `the ${BASE[start]}\n`,
});
const HUNKS = [1, 3, 5, 7].map(hunk);

const file = (path: string, hunks = 4): AgentReviewFile => ({
  path,
  revision: 7,
  hunks,
  newFile: false,
  pending: false,
  unconfirmed: false,
});

const views = new Map<string, EditorView>();
const context = (path: string) => ({ doc: 3, path, language: "typescript", uiMode: null, readOnly: false });

function mount(path: string) {
  const view = new EditorView({
    doc: AGENT.join("\n"),
    extensions: [history(), codeFolding(), reviewExtension(context(path))],
    parent: document.body,
  });
  views.set(path, view);
  workbench.active = { view, ctx: context(path) };
  return view;
}

/** The backend's answer: `hunks` of the text each file's editor holds. */
const answer = (hunks: LineHunk[], revision = 7) =>
  backend.agentReviewHunks.mockImplementation(async (path) => {
    const text = views.get(path)?.state.doc.toString() ?? "";
    return { path, revision, pending: false, text, exact: true, hunks };
  });

async function open(...queue: AgentReviewFile[]) {
  const view = mount("/p/a.ts");
  receiveReview(queue.length ? queue : [file("/p/a.ts")]);
  await vi.advanceTimersByTimeAsync(400);
  return view;
}

/** The caret as `line:column`, 0-based. */
function caret(view: EditorView) {
  const { head } = view.state.selection.main;
  const line = view.state.doc.lineAt(head);
  return `${line.number - 1}:${head - line.from}`;
}
const at = (view: EditorView, line: number) =>
  view.dispatch({ selection: { anchor: view.state.doc.line(line + 1).from } });

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(backend)) mock.mockReset();
  answer(HUNKS);
  backend.agentReviewKeep.mockResolvedValue([]);
  backend.docAutosave.mockResolvedValue(true);
  backend.fsCanonicalize.mockImplementation(async (path) => path);
  workbench.notify.mockReset();
  workbench.openFile.mockReset().mockImplementation(async (path) => {
    const view = views.get(path);
    if (view) workbench.active = { view, ctx: context(path) };
    else mount(path);
  });
});

afterEach(() => {
  for (const view of views.values()) view.destroy();
  views.clear();
  workbench.active = null;
  resetReview();
  vi.useRealTimers();
});

describe("moving between the changes", () => {
  it("puts the caret on the first changed word, hunk after hunk and back", async () => {
    const view = await open();
    at(view, 0);
    // "the agent two": the agent's word starts at column 4.
    await goToChange(1);
    expect(caret(view)).toBe("1:4");
    await goToChange(1);
    expect(caret(view)).toBe("3:4");
    await goToChange(-1);
    expect(caret(view)).toBe("1:4");
  });

  it("goes on into the next file after the last hunk, and round the queue", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    at(view, 7);
    await goToChange(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(workbench.openFile).toHaveBeenLastCalledWith("/p/b.ts", expect.anything());
    expect(caret(views.get("/p/b.ts")!)).toBe("1:4");
    // Back over the start of the file: the last hunk of the one before.
    await goToChange(-1);
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(view)).toBe("7:4");
  });

  it("switches files without touching the hunks of the one left", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    await goToFile(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(views.get("/p/b.ts")!)).toBe("1:4");
    expect(reviewHunks(view.state)).toHaveLength(4);
    expect(backend.agentReviewKeep).not.toHaveBeenCalled();
  });

  describe("from a file outside the queue", () => {
    /** `m.ts` is open and has no changes; by path it stands between the files that wait. */
    async function outside(...queue: AgentReviewFile[]) {
      backend.agentReviewHunks.mockImplementation(async (path) => {
        const text = views.get(path)?.state.doc.toString() ?? "";
        return { path, revision: 7, pending: false, text, exact: true, hunks: path === "/p/m.ts" ? [] : HUNKS };
      });
      mount("/p/m.ts");
      receiveReview(queue);
      await vi.advanceTimersByTimeAsync(400);
    }
    const queue = [file("/p/a.ts"), file("/p/b.ts"), file("/p/z.ts")];

    it.each([
      ["the next file", () => goToFile(1), "/p/a.ts", "1:4"],
      ["the next change", () => goToChange(1), "/p/a.ts", "1:4"],
      ["the previous file", () => goToFile(-1), "/p/z.ts", "1:4"],
      ["the previous change", () => goToChange(-1), "/p/z.ts", "7:4"],
    ])("leads %s to an end of the queue, not to a neighbour by path", async (_, move, path, place) => {
      await outside(...queue);
      await move();
      await vi.advanceTimersByTimeAsync(400);
      expect(workbench.openFile).toHaveBeenLastCalledWith(path, expect.anything());
      expect(caret(views.get(path)!)).toBe(place);
    });

    it("leads both ways to the only file that waits", async () => {
      await outside(file("/p/z.ts"));
      const here = { view: views.get("/p/m.ts")!, ctx: context("/p/m.ts") };
      await goToFile(-1, here);
      await goToFile(1, here);
      expect(workbench.openFile.mock.calls.map(([path]) => path)).toEqual(["/p/z.ts", "/p/z.ts"]);
    });
  });

  it("moves an editor that is shown only after the file has been opened", async () => {
    const view = await open();
    at(view, 0);
    view.contentDOM.blur();
    // Another tab is in front: the kept editor takes the focus a moment after the call returns.
    workbench.active = null;
    workbench.openFile.mockImplementation(async () => {
      setTimeout(() => view.focus(), 5);
    });
    await goToChange(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(view)).toBe("1:4");
  });

  it("lands on the change in an editor that gets its review parts only now", async () => {
    // Review is off and nothing waits: the editor is opened without any of it.
    const view = mount("/p/a.ts");
    expect(view.state.field(reviewField, false)).toBeUndefined();
    receiveReview([file("/p/a.ts")]);
    await goToChange(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(view)).toBe("1:4");
  });

  it("stays with a file whose changes are not drawn yet, before the next one", async () => {
    const view = mount("/p/a.ts");
    receiveReview([file("/p/a.ts"), file("/p/b.ts")]);
    await goToChange(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(workbench.openFile).toHaveBeenLastCalledWith("/p/a.ts", expect.anything());
    expect(caret(view)).toBe("1:4");
  });

  // jsdom has no layout: the review's parts are given the height they take in a browser.
  it("keeps the line at the caret in place when the last change leaves the queue", async () => {
    const view = await open();
    const shown = () => !!view.state.field(reviewField, false);
    view.coordsAtPos = () => ({ top: shown() ? 300 : 169, bottom: 320, left: 0, right: 0 });
    // The bar takes from the top of the pane.
    view.scrollDOM.getBoundingClientRect = () => ({ top: shown() ? 141 : 100, bottom: 600 }) as DOMRect;
    Object.defineProperty(view.scrollDOM, "scrollTop", { value: 1000, writable: true });
    receiveReview([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(shown()).toBe(false);
    expect(view.scrollDOM.scrollTop).toBe(1000 - 131);
  });

  it("opens a folded block that hides the change", async () => {
    const view = await open();
    at(view, 0);
    const from = view.state.doc.line(3).to;
    view.dispatch({ effects: foldEffect.of({ from, to: view.state.doc.line(5).to }) });
    await goToChange(1);
    await goToChange(1);
    expect(caret(view)).toBe("3:4");
    expect(foldedRanges(view.state).size).toBe(0);
  });
});

describe("after Keep and Undo", () => {
  it("goes to the hunk after the one kept, wherever the caret was", async () => {
    const view = await open();
    at(view, 8);
    await keepInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[0]);
    expect(caret(view)).toBe("3:4");
  });

  it("goes to the hunk after the one undone, counted in the new text", async () => {
    const view = await open();
    at(view, 8);
    // Two lines come back for one.
    const two = [{ ...HUNKS[0]!, oldLines: 2, oldText: "old\nolder\n" }, ...HUNKS.slice(1)];
    answer(two, 8);
    receiveReview([{ ...file("/p/a.ts"), revision: 8 }]);
    await vi.advanceTimersByTimeAsync(400);
    await undoInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[0]);
    expect(caret(view)).toBe("4:4");
  });

  it("stays at the edit if autosave finds a disk conflict", async () => {
    const view = await open();
    at(view, 8);
    backend.docAutosave.mockResolvedValueOnce(false);
    await undoInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[0]);
    expect(caret(view)).toBe("8:0");
    expect(workbench.notify).toHaveBeenCalled();
    expect(backend.docAutosave).toHaveBeenCalledTimes(1);
  });

  it("opens the next file after the last hunk of this one", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    await undoInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[3]);
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(views.get("/p/b.ts")!)).toBe("1:4");
  });

  it("opens the next file after the whole of this one is kept", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    await keepInEditor(view, context("/p/a.ts"));
    await vi.advanceTimersByTimeAsync(400);
    expect(workbench.openFile).toHaveBeenLastCalledWith("/p/b.ts", expect.anything());
  });

  it("opens the next file by path, not the first of the queue, once this one is kept", async () => {
    const view = await open(file("/p/A.ts"), file("/p/a.ts"), file("/p/b.ts"));
    // The queue without this file comes before the move, as from the backend.
    backend.agentReviewKeep.mockImplementation(async () => {
      receiveReview([file("/p/A.ts"), file("/p/b.ts")]);
      return [];
    });
    await keepInEditor(view, context("/p/a.ts"));
    await vi.advanceTimersByTimeAsync(400);
    expect(workbench.openFile).toHaveBeenLastCalledWith("/p/b.ts", expect.anything());
  });

  it("goes back to the first hunk after the last one of the only file", async () => {
    const view = await open();
    await keepInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[3]);
    expect(caret(view)).toBe("1:4");
  });

  it("stays where it is when nothing is left or the Keep is refused", async () => {
    const view = await open();
    backend.agentReviewKeep.mockResolvedValue([{}]);
    at(view, 8);
    await keepInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[0]);
    expect(caret(view)).toBe("8:0");
    backend.agentReviewKeep.mockResolvedValue([]);
    await keepInEditor(view, context("/p/a.ts"));
    expect(caret(view)).toBe("8:0");
    expect(workbench.openFile).not.toHaveBeenCalled();
  });
});

/** A call that answers when the test lets it. */
function held<T>(mock: { mockImplementation: (f: () => Promise<T>) => unknown }) {
  let release!: (value: T) => void;
  mock.mockImplementation(() => new Promise<T>((resolve) => (release = resolve)));
  return (value: T) => release(value);
}
const press = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
const click = () => window.dispatchEvent(new MouseEvent("pointerdown"));
/** The user brings another file's editor to the front, by whatever means. */
const switchTab = (path: string) =>
  useEditorRegistry.setState({ active: { view: views.get(path) ?? mount(path), ctx: context(path) } });

describe("a move gives way to the user", () => {
  it.each([
    [
      "types",
      (view: EditorView) => {
        press();
        view.dispatch({ changes: { from: view.state.doc.length, insert: "typed" }, userEvent: "input.type" });
      },
    ],
    [
      "puts the caret elsewhere",
      (view: EditorView) => {
        click();
        at(view, 6);
      },
    ],
    ["does anything", () => press()],
    // Not by the user, but the place worked out before it is no longer that hunk.
    [
      "did not touch a document another pane changed",
      (view: EditorView) => view.dispatch({ changes: { from: 0, insert: "new line\n" } }),
    ],
  ])("after Keep when the user %s meanwhile", async (_, act) => {
    const view = await open();
    at(view, 8);
    const answer = held<unknown[]>(backend.agentReviewKeep);
    const kept = keepInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[0]);
    await vi.advanceTimersByTimeAsync(10);
    act(view);
    const stays = caret(view);
    answer([]);
    await kept;
    expect(caret(view)).toBe(stays);
  });

  it.each([
    ["types", press],
    ["switches to another tab", () => switchTab("/p/c.ts")],
  ])("after Undo of the last hunk when the user %s while it is saved", async (_, act) => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    const saved = held<boolean>(backend.docAutosave);
    const undone = undoInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[3]);
    await vi.advanceTimersByTimeAsync(10);
    act();
    saved(true);
    await undone;
    expect(workbench.openFile).not.toHaveBeenCalled();
  });

  it("after Undo when the user acts while the hunks are being asked for", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    const asked = held<AgentReviewHunks>(backend.agentReviewHunks);
    const undone = undoInEditor(view, context("/p/a.ts"), reviewHunks(view.state)[3]);
    await vi.advanceTimersByTimeAsync(10);
    click();
    const text = view.state.doc.toString();
    asked({ path: "/p/a.ts", revision: 7, pending: false, text, exact: true, hunks: HUNKS });
    await undone;
    expect(workbench.openFile).not.toHaveBeenCalled();
  });

  it.each([
    ["types", press],
    ["clicks", click],
    ["opens another file and comes back", () => (switchTab("/p/c.ts"), switchTab("/p/a.ts"))],
  ])("in a file opened for a change when the user %s before it is drawn", async (_, act) => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    workbench.openFile.mockImplementation(async () => {});
    await goToFile(1);
    act();
    const other = mount("/p/b.ts");
    await vi.advanceTimersByTimeAsync(400);
    expect(caret(other)).toBe("0:0");
    expect(view).toBeDefined();
  });

  it("says that the next file did not open, not that the Keep failed", async () => {
    const view = await open(file("/p/a.ts"), file("/p/b.ts"));
    workbench.openFile.mockRejectedValue(new Error("denied"));
    await keepInEditor(view, context("/p/a.ts"));
    expect(workbench.notify.mock.calls.map(([n]) => n.title)).toEqual([
      "Couldn't open the next file with agent changes",
    ]);
  });
});
