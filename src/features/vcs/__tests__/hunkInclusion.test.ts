import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LineHunk } from "@/bindings";

const hunks = vi.hoisted(() => ({
  current: [] as LineHunk[] | Error,
  pending: null as Promise<LineHunk[]> | null,
  bases: [] as string[],
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const vcsDiffHunks = (base: string) => {
    hunks.bases.push(base);
    const pending = hunks.pending;
    hunks.pending = null;
    if (pending) return pending;
    return hunks.current instanceof Error ? Promise.reject(hunks.current) : Promise.resolve(hunks.current);
  };
  return { ...real, commands: { ...real.commands, vcsDiffHunks } };
});

import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useCommit } from "../commitStore";
import { inclusionBaseChanged, inclusionGutter } from "../hunkInclusion";
import { useVcs } from "../store";

const path = "/p/a.ts";
const added: LineHunk = { kind: "added", start: 2, lines: 1, oldStart: 2, oldLines: 0, oldText: "" };

beforeEach(() => {
  vi.useFakeTimers();
  hunks.current = [added];
  hunks.pending = null;
  hunks.bases = [];
  useVcs.setState({
    roots: ["/p"],
    kinds: { "/p": "git" },
    byPath: new Map([[path, { path, relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null }]]),
  });
});

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {}, byPath: new Map() });
  vi.useRealTimers();
  document.body.textContent = "";
});

let base = Text.of(["one", "two", ""]);

async function open(unified = false) {
  base = Text.of(["one", "two", ""]);
  const extensions = inclusionGutter(
    path,
    () => base,
    () => {},
    unified ? () => {} : undefined,
  );
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: "one\ntwo\nadded\n", extensions }),
  });
  await vi.runAllTimersAsync();
  return view;
}

const boxes = (view: EditorView) => view.dom.querySelectorAll(".cm-include-hunk").length;
const places = (view: EditorView) => view.dom.querySelectorAll(".cm-include-control").length;
const edit = (view: EditorView) => view.dispatch({ changes: { from: view.state.doc.line(3).to, insert: "x" } });

it("keeps an edited addition unchecked and lets the user include it again", async () => {
  hunks.current = [{ ...added, kind: "modified", start: 0, oldStart: 0, oldLines: 1, oldText: "old\n" }, added];
  const view = await open();
  const checkbox = () => view.dom.querySelectorAll<HTMLInputElement>(".cm-include-hunk")[1]!;
  try {
    checkbox().click();
    await vi.runAllTimersAsync();
    expect(checkbox().checked).toBe(false);
    edit(view);
    await vi.runAllTimersAsync();
    expect(checkbox().checked).toBe(false);
    checkbox().click();
    await vi.runAllTimersAsync();
    expect(useCommit.getState().checks.get(path)).toBe("all");
  } finally {
    view.destroy();
    useCommit.setState({ checks: new Map(), excludedHunks: new Map() });
  }
});

// #9508: the column emptied on every edit until the blocks were rechecked, shifting the text under the caret.
it("holds the checkboxes' places, without their state, while an edit is rechecked", async () => {
  const view = await open();
  expect([boxes(view), places(view)]).toEqual([1, 1]);

  edit(view);
  expect([boxes(view), places(view)]).toEqual([0, 1]);

  await vi.runAllTimersAsync();
  expect([boxes(view), places(view)]).toEqual([1, 1]);
  view.destroy();
});

it.each([false, true])("drops the held places when the recheck fails (unified=%s)", async (unified) => {
  const view = await open(unified);
  hunks.current = new Error("unavailable");
  edit(view);
  await vi.runAllTimersAsync();
  expect(places(view)).toBe(0);
  view.destroy();
});

it("holds the places for a newer edit when an older recheck fails", async () => {
  const view = await open();
  let fail = (_: Error) => {};
  hunks.pending = new Promise((_, reject) => (fail = reject));
  edit(view);
  await vi.advanceTimersByTimeAsync(250);
  edit(view);
  fail(new Error("unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect([boxes(view), places(view)]).toEqual([0, 1]);

  await vi.runAllTimersAsync();
  expect([boxes(view), places(view)]).toEqual([1, 1]);
  view.destroy();
});

it("holds the places when an older recheck of the same text fails after an edit and undo", async () => {
  const view = await open();
  let fail = (_: Error) => {};
  hunks.pending = new Promise((_, reject) => (fail = reject));
  edit(view);
  await vi.advanceTimersByTimeAsync(250);
  edit(view);
  const end = view.state.doc.line(3).to;
  view.dispatch({ changes: { from: end - 1, to: end } });
  fail(new Error("unavailable"));
  await vi.advanceTimersByTimeAsync(0);
  expect([boxes(view), places(view)]).toEqual([0, 1]);

  await vi.runAllTimersAsync();
  expect([boxes(view), places(view)]).toEqual([1, 1]);
  view.destroy();
});

it("keeps checkboxes already rechecked when a later recheck of the same text fails", async () => {
  const view = await open();
  edit(view);
  let answer = (_: LineHunk[]) => {};
  hunks.pending = new Promise((resolve) => (answer = resolve));
  await vi.advanceTimersByTimeAsync(250);
  // Typed and undone while that recheck runs: the text is the one being rechecked again.
  const line = () => view.state.doc.line(3).to;
  view.dispatch({ changes: { from: line(), insert: "y" } });
  view.dispatch({ changes: { from: line() - 1, to: line() } });
  answer([added]);
  await vi.advanceTimersByTimeAsync(0);
  expect(boxes(view)).toBe(1);

  hunks.current = new Error("unavailable");
  await vi.runAllTimersAsync();
  expect(boxes(view)).toBe(1);
  view.destroy();
});

it("checks the blocks again against a base that moved", async () => {
  const view = await open();
  expect(hunks.bases).toEqual(["one\ntwo\n"]);

  // HEAD moved to a commit with the added line: nothing is left to include.
  base = Text.of(["one", "two", "added", ""]);
  hunks.current = [];
  view.dispatch({ effects: inclusionBaseChanged.of(null) });
  await vi.runAllTimersAsync();
  expect(hunks.bases.at(-1)).toBe("one\ntwo\nadded\n");
  expect(boxes(view)).toBe(0);
  view.destroy();
});
