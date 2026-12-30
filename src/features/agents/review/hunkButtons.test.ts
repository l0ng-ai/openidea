import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentReviewFile, AgentReviewHunks, AgentTask, LineHunk } from "@/bindings";
import { evaluateWhen, getContext } from "@/platform/context";
import { lineInlays, setLineInlays } from "@/workbench/review/lineInlays";
import { useAgents } from "../storeState";
import { reviewExtension } from "./editor";
import { receiveReview, resetReview, useReview } from "./store";

const backend = vi.hoisted(() => ({
  agentReviewHunks: vi.fn<(path: string) => Promise<AgentReviewHunks>>(),
  docAutosave: vi.fn(async () => true),
  agentReviewKeep: vi.fn(async (_targets: unknown) => [] as string[]),
  fsCanonicalize: vi.fn(async (path: string) => path),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  call: (result: Promise<unknown>) => result,
  commands: backend,
}));

const PATH = "/p/a.ts";
const modified = (start: number, oldText: string): LineHunk => ({
  kind: "modified",
  start,
  lines: 1,
  oldStart: start,
  oldLines: 1,
  oldText,
});
const HUNKS = [modified(1, "two\n"), modified(3, "four\n")];
const AGENT = "one\nagent two\nthree\nagent four\nfive\n";
const file = (over: Partial<AgentReviewFile> = {}): AgentReviewFile => ({
  path: PATH,
  revision: 1,
  hunks: 2,
  newFile: false,
  pending: false,
  unconfirmed: false,
  ...over,
});

let view: EditorView;

/** The backend's answer for the text the buffer holds when asked. */
const answers = (revision: number, hunks: LineHunk[]) =>
  backend.agentReviewHunks.mockImplementation(async () => ({
    revision,
    path: PATH,
    pending: false,
    text: view.state.doc.toString(),
    exact: true,
    hunks,
  }));

async function open(doc = AGENT, hunks = HUNKS, also: Extension = []) {
  answers(1, hunks);
  view = new EditorView({
    doc,
    extensions: [reviewExtension({ doc: 1, path: PATH, language: "typescript", uiMode: null, readOnly: false }), also],
    parent: document.body,
  });
  receiveReview([file()]);
  await vi.advanceTimersByTimeAsync(400);
}

const buttons = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-openidea-reviewActions button")];
const named = (word: string) => buttons().filter((b) => b.firstChild?.textContent === word);
/** The document's lines and, between them, the button rows. */
const rows = () =>
  [...view.contentDOM.children].map((el) =>
    el.classList.contains("cm-openidea-reviewActions")
      ? "[buttons]"
      : el.classList.contains("cm-openidea-reviewRemoved")
        ? "[removed]"
        : el.textContent,
  );

beforeEach(() => {
  vi.useFakeTimers();
  backend.agentReviewKeep.mockClear();
  useAgents.setState({ tasks: new Map() });
});

afterEach(() => {
  view.destroy();
  resetReview();
  vi.useRealTimers();
});

describe("the buttons under a hunk", () => {
  it("stand under every hunk with a name and a tooltip, adding no lines", async () => {
    await open();
    expect(rows()).toEqual([
      "one",
      "[removed]",
      "agent two",
      "[buttons]",
      "three",
      "[removed]",
      "agent four",
      "[buttons]",
      "five",
      "",
    ]);
    expect(buttons().map((b) => b.firstChild?.textContent)).toEqual(["Undo", "Keep", "Undo", "Keep"]);
    expect(
      buttons()
        .map((b) => b.dataset.tooltip)
        .slice(0, 2),
    ).toEqual(["Undo Agent Change", "Keep Agent Change"]);
    expect(view.state.doc.toString()).toBe(AGENT);
  });

  it("stand under the removed lines of a deletion", async () => {
    await open("a\nc\n", [{ kind: "deleted", start: 1, lines: 0, oldStart: 1, oldLines: 1, oldText: "b\n" }]);
    expect(rows()).toEqual(["a", "[removed]", "[buttons]", "c", ""]);
  });

  it("undo their own hunk only and move the caret to the one left", async () => {
    await open();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    named("Undo")[1]!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    named("Undo")[1]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.state.doc.toString()).toBe("one\nagent two\nthree\nfour\nfive\n");
    // The first pending hunk, at its changed word.
    expect(view.state.selection.main.head).toBe("one\n".length);
  });

  it("keep their own hunk as it was shown, writing nothing and moving on", async () => {
    await open();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    named("Keep")[1]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(backend.agentReviewKeep).toHaveBeenCalledWith([{ path: PATH, revision: 1, hunk: { start: 3, lines: 1 } }]);
    expect(view.state.doc.toString()).toBe(AGENT);
    expect(view.state.selection.main.head).toBe("one\n".length);
    expect(backend.docAutosave).not.toHaveBeenCalled();
  });

  it("answer the file with the Keep of its last change", async () => {
    await open();
    const answered = () => useReview.getState().answered.has(PATH);
    named("Keep")[1]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(answered()).toBe(false);
    answers(2, [HUNKS[0]!]);
    receiveReview([file({ revision: 2, hunks: 1 })]);
    await vi.advanceTimersByTimeAsync(400);
    named("Keep")[0]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(answered()).toBe(true);
  });

  it("ask anew after a refused Keep and show what is pending now", async () => {
    await open();
    backend.agentReviewKeep.mockResolvedValueOnce([PATH]);
    answers(2, [HUNKS[0]!]);
    named("Keep")[1]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(named("Keep")).toHaveLength(1);
  });

  it("disable Undo while an agent works, and say why", async () => {
    await open();
    useAgents.setState({ tasks: new Map([["t", { isolation: "local", status: "running" } as AgentTask]]) });
    expect(named("Undo").map((b) => b.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    // Keep writes nothing: the agent at work is no reason to hold it.
    expect(named("Keep").map((b) => b.getAttribute("aria-disabled"))).toEqual([null, null]);
    named("Keep")[0]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(backend.agentReviewKeep).toHaveBeenCalled();
    expect(buttons()[0]!.dataset.tooltip).toContain("stop it to undo");
    buttons()[0]!.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(view.state.doc.toString()).toBe(AGENT);
    useAgents.setState({ tasks: new Map() });
    expect(buttons()[0]!.getAttribute("aria-disabled")).toBeNull();
  });

  it("hide while a change waits for its author", async () => {
    await open();
    receiveReview([file({ pending: true })]);
    expect(buttons()).toEqual([]);
    receiveReview([file()]);
    expect(buttons()).toHaveLength(4);
  });

  it("give the Undo shortcut to the hunk at the caret of the focused editor", async () => {
    await open();
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from } });
    await vi.advanceTimersByTimeAsync(20);
    expect(evaluateWhen("agentReviewHunk", getContext())).toBe(true);
    view.dispatch({ selection: { anchor: 0 } });
    await vi.advanceTimersByTimeAsync(20);
    expect(evaluateWhen("agentReviewHunk", getContext())).toBe(false);
  });

  // GitHub's review mode puts its threads into the same editor as block widgets under lines.
  it("stand beside the GitHub review's threads under the same lines", async () => {
    await open(AGENT, HUNKS, lineInlays([{ key: "thread", line: 1, content: "a comment" }]));
    const threads = () => [...view.dom.querySelectorAll(".cm-lineInlay")].map((el) => el.textContent);
    // React renders an inlay by its own scheduler, which fake timers do not drive.
    vi.useRealTimers();
    await vi.waitFor(() => expect(threads()).toEqual(["a comment"]));
    expect(buttons()).toHaveLength(4);
    // The threads are replaced as a whole; the hunks' rows are not theirs to replace.
    view.dispatch({ effects: setLineInlays.of([{ key: "other", line: 2, content: "another" }]) });
    await vi.waitFor(() => expect(threads()).toEqual(["another"]));
    expect(buttons()).toHaveLength(4);
    named("Undo")[1]!.click();
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("one\nagent two\nthree\nfour\nfive\n"));
    expect(threads()).toEqual(["another"]);
  });
});
