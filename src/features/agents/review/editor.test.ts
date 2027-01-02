import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewHunks, LineHunk } from "@/bindings";
import { registerEditorContribution, scrollbarMarks } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { DocumentManager } from "@/editor/core/model/document";
import { EditorSlot, releaseKeptViews } from "@/editor/core/model/slot";
import { deferred } from "@/test/deferred";
import { reviewExtension } from "./editor";
import { reviewHunks } from "./hunks";
import { useProject } from "@/platform/project";
import { receiveReview, resetReview } from "./store";
import { compareLineFragments } from "@/editor/comparison";

const agentReviewHunks = vi.hoisted(() => vi.fn<(path: string) => Promise<AgentReviewHunks>>());
const fsCanonicalize = vi.hoisted(() => vi.fn(async (path: string) => path.replace("/link/", "/p/")));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: Promise<unknown>) => result,
  commands: { agentReviewHunks, fsCanonicalize },
}));

vi.mock("@/editor/comparison", async (original) => {
  const comparison = await original<typeof import("@/editor/comparison")>();
  return { ...comparison, compareLineFragments: vi.fn(comparison.compareLineFragments) };
});

const PATH = "/p/a.ts";
const hunk = (start: number, lines: number, oldText: string): LineHunk => ({
  kind: lines === 0 ? "deleted" : oldText ? "modified" : "added",
  start,
  lines,
  oldStart: start,
  oldLines: oldText ? oldText.split("\n").length - 1 : 0,
  oldText,
});

const queue = (revision: number) =>
  receiveReview([{ path: PATH, revision, hunks: 1, newFile: false, pending: false, unconfirmed: false }]);

let view: EditorView;

async function open(doc: string, hunks: LineHunk[]) {
  agentReviewHunks.mockResolvedValue({ revision: 1, path: PATH, pending: false, text: "", exact: true, hunks });
  view = new EditorView({
    doc,
    extensions: reviewExtension({ doc: 1, path: PATH, language: "typescript", uiMode: null, readOnly: false }),
    parent: document.body,
  });
  queue(1);
  await vi.advanceTimersByTimeAsync(400);
}

const texts = (selector: string) => [...view.dom.querySelectorAll(selector)].map((el) => el.textContent);
const lineTexts = () => texts(".cm-line.cm-openidea-reviewLine");

beforeEach(() => {
  vi.useFakeTimers();
  agentReviewHunks.mockReset();
});

afterEach(() => {
  view.destroy();
  resetReview();
  vi.useRealTimers();
});

describe("agent review in the editor", () => {
  it("highlights changed lines, their words and the removed text outside the document", async () => {
    const doc = "one\nconst a = 2;\nthree\n";
    await open(doc, [hunk(1, 1, "const a = 1;\n")]);
    expect(lineTexts()).toEqual(["const a = 2;"]);
    expect(texts(".cm-line .cm-openidea-reviewWord")).toEqual(["2"]);
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual(["const a = 1;"]);
    expect(texts(".cm-openidea-reviewRemovedRow .cm-openidea-reviewWord")).toEqual(["1"]);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.facet(scrollbarMarks)).toEqual([
      expect.objectContaining({ from: 4, to: 17, kind: "full", color: "var(--accent)" }),
    ]);
  });

  it("shows removed lines at the place of a deletion, also past the last line", async () => {
    await open("a\nb", [hunk(2, 0, "c\nd\n")]);
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual(["c", "d"]);
    expect(lineTexts()).toEqual([]);
  });

  it("moves hunks and their words with edits and computes nothing per keystroke", async () => {
    await open("one\nalpha beta gamma\nthree\n", [hunk(1, 1, "alpha delta gamma\n")]);
    vi.mocked(compareLineFragments).mockClear();
    view.dispatch({ changes: { from: 0, insert: "zero\n" } });
    view.dispatch({ changes: { from: 9, insert: "X " } });
    expect(lineTexts()).toEqual(["X alpha beta gamma"]);
    expect(texts(".cm-line .cm-openidea-reviewWord")).toEqual(["beta"]);
    expect(reviewHunks(view.state).map((h) => view.state.sliceDoc(h.from, h.to))).toEqual(["X alpha beta gamma\n"]);
    expect(compareLineFragments).not.toHaveBeenCalled();
  });
  it("gives a line typed into a hunk the background of its neighbours", async () => {
    await open("alpha beta gamma\n", [hunk(0, 1, "alpha delta gamma\n")]);
    view.dispatch({ changes: { from: 0, insert: "above\n" } });
    view.dispatch({ changes: { from: view.state.doc.line(2).to, insert: "\nbelow" } });
    expect(lineTexts()).toEqual(["above", "alpha beta gamma", "below"]);
    expect(texts(".cm-line.cm-openidea-reviewFine")).toEqual(["above", "alpha beta gamma", "below"]);
  });

  // Required by the maintainer: the user edits the file while it is highlighted.
  it("moves the highlight under a line typed above the hunk, and keeps an edit inside it", async () => {
    await open("one\ntwo\nagent line\nfour\n", [hunk(2, 1, "old line\n")]);
    view.dispatch({ changes: { from: view.state.doc.line(2).from, insert: "typed by hand\n" } });
    expect(lineTexts()).toEqual(["agent line"]);
    view.dispatch({ changes: { from: view.state.doc.line(4).to, insert: " and mine" } });
    expect(lineTexts()).toEqual(["agent line and mine"]);
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual(["old line"]);
  });

  it("shows the queue of the real file in an editor opened through a link", async () => {
    agentReviewHunks.mockResolvedValue({
      path: PATH,
      revision: 1,
      pending: false,
      text: "",
      exact: true,
      hunks: [hunk(0, 1, "z\n")],
    });
    view = new EditorView({
      doc: "a\n",
      extensions: reviewExtension({
        doc: 1,
        path: "/link/a.ts",
        language: "typescript",
        uiMode: null,
        readOnly: false,
      }),
      parent: document.body,
    });
    queue(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(lineTexts()).toEqual(["a"]);
  });

  it("keeps text typed after a hunk out of it", async () => {
    await open("a\nb\n", [hunk(0, 1, "z\n")]);
    view.dispatch({ changes: { from: 2, insert: "typed " } });
    expect(lineTexts()).toEqual(["a"]);
  });

  it("drops an answer that the document has outrun", async () => {
    await open("a\nb\n", [hunk(0, 1, "z\n")]);
    const late = deferred<AgentReviewHunks>();
    agentReviewHunks.mockReturnValueOnce(late.promise);
    queue(2);
    await vi.advanceTimersByTimeAsync(100);
    agentReviewHunks.mockResolvedValue({
      path: PATH,
      revision: 3,
      pending: false,
      text: "",
      exact: true,
      hunks: [hunk(1, 1, "z\n")],
    });
    view.dispatch({ changes: { from: 0, insert: "new\n" } });
    late.resolve({ revision: 2, path: PATH, pending: false, text: "", exact: true, hunks: [hunk(0, 1, "stale\n")] });
    await vi.advanceTimersByTimeAsync(0);
    // Still the first answer, moved along: the line typed into the hunk is part of it.
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual(["z"]);
    expect(lineTexts()).toEqual(["new", "a"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(lineTexts()).toEqual(["a"]);
  });

  it("clears the file that left the queue", async () => {
    await open("a\n", [hunk(0, 1, "z\n")]);
    receiveReview([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(lineTexts()).toEqual([]);
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual([]);
  });

  it("marks the hunk under the caret, else the next one below, as current", async () => {
    await open("a\nb\nc\nd\n", [hunk(1, 1, "x\n"), hunk(3, 1, "y\n")]);
    expect(texts(".cm-line.cm-openidea-reviewCurrent")).toEqual(["b"]);
    view.dispatch({ selection: { anchor: 4 } });
    expect(texts(".cm-line.cm-openidea-reviewCurrent")).toEqual(["d"]);
  });
});

describe("an editor while there is nothing to review", () => {
  const editor = () =>
    new EditorView({
      doc: "a\n",
      extensions: reviewExtension({ doc: 1, path: PATH, language: "typescript", uiMode: null, readOnly: false }),
      parent: document.body,
    });
  const option = (reviewEdits: boolean) => useProject.setState({ settings: { agents: { reviewEdits } } as never });

  afterEach(() => {
    receiveReview([]);
    useProject.setState({ settings: null });
  });

  it("asks the backend nothing, until a file is queued or the option is switched on", async () => {
    option(false);
    fsCanonicalize.mockClear();
    view = editor();
    await vi.advanceTimersByTimeAsync(400);
    expect(fsCanonicalize).not.toHaveBeenCalled();
    agentReviewHunks.mockResolvedValue({
      revision: 1,
      path: PATH,
      pending: false,
      text: "a\n",
      exact: true,
      hunks: [hunk(0, 1, "z\n")],
    });
    queue(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(fsCanonicalize).toHaveBeenCalledTimes(1);
    expect(lineTexts()).toEqual(["a"]);
    receiveReview([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(lineTexts()).toEqual([]);
    option(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(fsCanonicalize).toHaveBeenCalledTimes(2);
  });
});

describe("an editor shown again after its view was released", () => {
  const OTHER = "/p/b.ts";
  const entry = (path: string, revision: number) => ({
    path,
    revision,
    hunks: 1,
    newFile: false,
    pending: false,
    unconfirmed: false,
  });
  const option = (reviewEdits: boolean) => useProject.setState({ settings: { agents: { reviewEdits } } as never });
  const answer = (revision: number, hunks: LineHunk[]) =>
    agentReviewHunks.mockResolvedValue({ revision, path: PATH, pending: false, text: "", exact: true, hunks });
  const bar = () => view.dom.querySelector("[data-agent-review-bar]")?.textContent ?? null;

  let manager: DocumentManager;
  let slot: EditorSlot;
  let unregister: () => void;

  /** Shows the file while its first line waits for an answer. */
  beforeEach(async () => {
    option(true);
    unregister = registerEditorContribution({ id: "test.review", extensions: reviewExtension });
    manager = new DocumentManager(
      createMemoryBackend({ [PATH]: "a\nb\n" }),
      { settings: () => ({}), notify: vi.fn() },
      (fn) => fn(),
    );
    manager.start();
    const host = {
      onFocus: () => {},
      onBlur: () => {},
      onSelection: () => {},
      onUserEdit: () => {},
      onContextMenu: () => {},
    };
    slot = new EditorSlot(await manager.acquire(PATH), "t1", host);
    answer(1, [hunk(0, 1, "z\n")]);
    receiveReview([entry(PATH, 1)]);
    await show();
    expect(lineTexts()).toEqual(["a"]);
    expect(bar()).toContain("1 of 1 File");
  });

  afterEach(() => {
    slot.dispose();
    manager.stop();
    unregister();
    useProject.setState({ settings: null });
  });

  async function show() {
    slot.mount(document.body);
    view = slot.view!;
    await vi.advanceTimersByTimeAsync(400);
  }

  /** As when other tabs push a hidden one out of the kept views: only its state stays. */
  function release() {
    slot.unmount();
    releaseKeptViews();
    expect(slot.view).toBeNull();
  }

  it("has no highlight and no bar when its file left the queue meanwhile", async () => {
    release();
    receiveReview([]);
    await show();
    expect(reviewHunks(view.state)).toEqual([]);
    expect(lineTexts()).toEqual([]);
    expect(bar()).toBeNull();
  });

  it("only leads to the next file when another one waits, also with the option switched off", async () => {
    release();
    option(false);
    receiveReview([entry(OTHER, 2)]);
    await show();
    expect(reviewHunks(view.state)).toEqual([]);
    expect(lineTexts()).toEqual([]);
    expect(bar()).toContain("1 file");
    expect(bar()).not.toContain("Keep File");
  });

  it("shows the new hunks of a file that left the queue and came back", async () => {
    release();
    receiveReview([]);
    answer(2, [hunk(1, 1, "y\n")]);
    receiveReview([entry(PATH, 2)]);
    await show();
    expect(lineTexts()).toEqual(["b"]);
    expect(texts(".cm-openidea-reviewRemovedRow")).toEqual(["y"]);
  });
});
