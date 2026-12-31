import { afterEach, describe, expect, it, vi } from "vitest";
import { redo, undo } from "@codemirror/commands";
import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { createMemoryBackend } from "@/editor/core/backend";
import { deleteLine } from "@/editor/core/cm/editing";
import { DocumentManager } from "@/editor/core/model/document";
import { EditorSlot, type SlotHost } from "@/editor/core/model/slot";
import { lineRegions } from "@/test/reload";
import {
  currentLine,
  currentRange,
  followEdits,
  moveResults,
  resultEdits,
  setReadFrom,
  type ResultRange,
} from "./resultPositions";

const PATH = "/p/a.ts";
const OPEN = { id: 1, version: 1 };
const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};

let found: { path: string; results: ResultRange[] }[] = [];
followEdits((path) => found.filter((f) => f.path === path).map((f) => f.results));

let memory: ReturnType<typeof createMemoryBackend>;
let manager: DocumentManager;
afterEach(() => {
  manager?.get(PATH)?.slots.forEach((slot) => slot.dispose());
  manager?.releaseProjectDocuments();
  manager?.stop();
  found = [];
});

/** Opens `source` in `tabs` split views and searches it for `pattern`. */
async function open(source: string, pattern = /foo/g, tabs = 1) {
  memory = createMemoryBackend({ [PATH]: source });
  manager = new DocumentManager(memory, { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() });
  manager.start();
  const model = await manager.acquire(PATH);
  const slots = Array.from({ length: tabs }, (_, i) => new EditorSlot(model, `tab${i}`, host));
  const views = slots.map((slot) => slot.mount(document.createElement("div")));
  return { model, slots, views, view: views[0]!, results: search(model.sync.localText, pattern) };
}

function search(doc: Text, pattern: RegExp, path = PATH): ResultRange[] {
  const results = [...doc.toString().matchAll(pattern)].map((m) => {
    const line = doc.lineAt(m.index);
    const col = m.index - line.from;
    return { line: line.number - 1, col, endCol: col + m[0].length };
  });
  found.push({ path, results });
  return results;
}

const lines = (results: ResultRange[]) => results.map((r) => currentRange(r).line);
const texts = (results: ResultRange[]) =>
  results.map((r) => {
    const { line, col, endCol } = currentRange(r);
    return manager
      .get(PATH)!
      .sync.localText.line(line + 1)
      .text.slice(col, endCol);
  });
const lineStart = (view: EditorView, line: number) => view.state.doc.line(line + 1).from;
/** Deletes whole lines with the break after them, as a selection made with Shift+Down is. */
const cutLines = (view: EditorView, from: number, to: number) =>
  view.dispatch({ changes: { from: lineStart(view, from), to: lineStart(view, to) } });

const SOURCE = "start\nfoo(1);\n  foo(2);\nend\n";

describe("results of an open file follow", () => {
  it("lines added and removed, and Undo and Redo of that", async () => {
    const { view, results } = await open(SOURCE);
    view.dispatch({ changes: { from: 0, insert: "// 1\n// 2\n" } });
    view.dispatch({ changes: { from: lineStart(view, 4), insert: "// 3\n" } });
    expect(lines(results)).toEqual([3, 5]);
    expect(texts(results)).toEqual(["foo", "foo"]);
    while (undo(view));
    expect(results.map(currentRange)).toEqual(results);
    while (redo(view));
    expect(lines(results)).toEqual([3, 5]);
  });

  it("an edit once, whichever split, background tab or backend change it comes from", async () => {
    const { views, slots, model, results } = await open(SOURCE, /foo/g, 2);
    views[0]!.dispatch({ changes: { from: 0, insert: "// 1\n" } });
    views[1]!.dispatch({ changes: { from: 0, insert: "// 2\n" } });
    slots[1]!.unmount();
    slots[1]!.dispatchLocal({ changes: { from: 0, insert: "// 3\n" } });
    await model.sync.whenIdle();
    memory.patch(model.doc, [{ from: 0, to: 0, insert: "// 4\n" }]);
    expect(lines(results)).toEqual([5, 6]);
    expect(texts(results)).toEqual(["foo", "foo"]);
  });

  it("only edits of their own file, made after their search", async () => {
    const { view, model, results } = await open(SOURCE);
    const other = search(model.sync.localText, /foo/g, "/p/b.ts");
    view.dispatch({ changes: { from: 0, insert: "// 1\n" } });
    const later = search(model.sync.localText, /foo/g);
    view.dispatch({ changes: { from: 0, insert: "// 2\n" } });
    expect([lines(results), lines(later), lines(other)]).toEqual([
      [3, 4],
      [3, 4],
      [1, 2],
    ]);
    expect(resultEdits("/p/b.ts")).toBe(0);
  });

  it("their code through a replacement around them, without marking more than they had", async () => {
    const { view, results } = await open("foo();\n");
    view.dispatch({ changes: { from: 0, to: 3, insert: "foo();\nbar" } });
    expect(results.map(currentRange)).toEqual([{ line: 0, col: 0, endCol: 3 }]);
    undo(view);
    expect(results.map(currentRange)).toEqual(results);
  });

  it("their lines when a file changed on disk replaces them together", async () => {
    const { model, results } = await open(SOURCE);
    const from = SOURCE.indexOf("foo(1)");
    const to = SOURCE.indexOf("end");
    memory.patch(model.doc, [{ from, to, insert: "bar(1);\n  bar(2);\n" }]);
    expect(lines(results)).toEqual([1, 2]);
    expect(texts(results)).toEqual(["bar", "bar"]);
  });
});

describe("deleted code and Undo", () => {
  const SAME = "start\nfoo();\nfoo();\nend";

  it.each([
    ["Delete Line on the first", 1, true],
    ["Delete Line on the second", 2, true],
    ["a selection of the first", 1, false],
    ["a selection of the second", 2, false],
  ])("leaves equal neighbours on their own lines: %s", async (_name, line, command) => {
    const { view, results } = await open(SAME);
    if (command) {
      view.dispatch({ selection: { anchor: lineStart(view, line) } });
      deleteLine(view);
    } else cutLines(view, line, line + 1);
    expect(currentRange(results[line === 1 ? 1 : 0]!).line).toBe(1);
    undo(view);
    expect(view.state.doc.toString()).toBe(SAME);
    expect(lines(results)).toEqual([1, 2]);
  });

  it("puts all results of a block deleted at once where the block is", async () => {
    const { view, results } = await open("start\nfoo(1);\nfoo(2);\nfoo(3);\nend\nfoo(4);\n");
    cutLines(view, 1, 4);
    expect(lines(results)).toEqual([1, 1, 1, 2]);
    undo(view);
    expect(lines(results)).toEqual([1, 2, 3, 5]);
  });
});

it("leaves results on the lines they had when their file is opened again with another text", () => {
  const doc = Text.of(["foo", "foo"]);
  const results = search(doc, /foo/g);
  const first = ChangeSet.of({ from: 0, insert: "// 1\n" }, doc.length);
  moveResults([PATH], doc, first, first.apply(doc), OPEN);
  const reopened = Text.of(["a", "b", "c", "d"]);
  const next = ChangeSet.of({ from: 0, insert: "// 2\n" }, reopened.length);
  moveResults([PATH], reopened, next, next.apply(reopened), OPEN);
  expect(lines(results)).toEqual([2, 3]);
});

it.each([
  ["the text they were found in", { id: 1, version: 3 }, { id: 1, version: 3 }, [1, 2]],
  ["a later text", { id: 1, version: 2 }, { id: 1, version: 3 }, [0, 1]],
  ["a later text with edits not sent yet", { id: 1, version: 3 }, { id: 1, version: null }, [0, 1]],
  ["an earlier text: they have the edit", { id: 1, version: 4 }, { id: 1, version: 3 }, [0, 1]],
  ["the file opened again since", { id: 1, version: 3 }, { id: 2, version: 1 }, [1, 2]],
])("results that arrive before an edit of %s", (_name, found, edited, expected) => {
  const doc = Text.of(["foo", "foo"]);
  const results = search(doc, /foo/g);
  setReadFrom(results, found);
  const typed = ChangeSet.of({ from: 0, insert: "// 1\n" }, doc.length);
  moveResults([PATH], doc, typed, typed.apply(doc), edited);
  expect(lines(results)).toEqual(expected);
});

it("maps many changes at once as mapPos does", () => {
  const doc = Text.of(Array.from({ length: 200 }, (_, i) => `ab foo${i} cd`));
  const results = search(doc, /foo/g);
  // Insertions, deletions and replacements before, in and after the results, none over a whole one.
  const changes = ChangeSet.of(
    results.map((_, i) => {
      const from = doc.line(i + 1).from + (i % 8);
      return { from, to: from + (i % 3), insert: ["", "xy", "\n", "x\ny"][i % 4]! };
    }),
    doc.length,
  );
  const after = changes.apply(doc);
  moveResults([PATH], doc, changes, after, OPEN);
  for (const [i, r] of results.entries()) {
    const { line, col, endCol } = currentRange(r);
    const { from: start, to: lineEnd } = after.line(line + 1);
    const found = doc.line(i + 1).from + 3;
    const from = changes.mapPos(found, 1);
    const to = changes.mapPos(found + 3, -1);
    expect([start + col, start + endCol]).toEqual([from, Math.min(Math.max(from, to), lineEnd)]);
  }
});

it("maps a change right after text inserted at the same place as mapPos does", () => {
  const doc = Text.of(["foobar foo"]);
  const results = search(doc, /foo/g);
  const changes = ChangeSet.of(
    [
      { from: 3, insert: "x" },
      { from: 3, to: 6 },
      { from: 7, insert: "yy" },
    ],
    doc.length,
  );
  moveResults([PATH], doc, changes, changes.apply(doc), OPEN);
  expect(results.map(currentRange)).toEqual([
    { line: 0, col: 0, endCol: changes.mapPos(3, -1) },
    { line: 0, col: changes.mapPos(7, 1), endCol: changes.mapPos(10, -1) },
  ]);
});

it("handles a file with 600,000 results", () => {
  const doc = Text.of(["header", "x".repeat(600_000)]);
  const results = search(doc, /x/g);
  const changes = ChangeSet.of({ from: 0, insert: "A\n" }, doc.length);
  moveResults([PATH], doc, changes, changes.apply(doc), OPEN);
  expect(currentRange(results.at(-1)!)).toEqual({ line: 2, col: 599_999, endCol: 600_000 });
});

it("reads no text for each of 5,000 deleted results when another line is edited", () => {
  const doc = Text.of(["first", "p".repeat(250_000) + "x".repeat(5000), "last"]);
  const results = search(doc, /x/g);
  const from = doc.line(2).to - 5000;
  const deleted = ChangeSet.of({ from, to: from + 5000 }, doc.length);
  const without = deleted.apply(doc);
  moveResults([PATH], doc, deleted, without, OPEN);
  const typed = ChangeSet.of({ from: without.length, insert: "a" }, without.length);
  const after = typed.apply(without);
  const reads = [without, after].flatMap((text) => [vi.spyOn(text, "lineAt"), vi.spyOn(text, "sliceString")]);
  moveResults([PATH], without, typed, after, OPEN);
  // Only the line that was edited, however many results there are.
  for (const read of reads) expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  vi.restoreAllMocks();
  expect(currentRange(results[4999]!)).toEqual({ line: 1, col: 250_000, endCol: 250_000 });
});

describe("rows shown while an indented file is typed in", () => {
  /** Indents `source`, with the positions of its results asked for after each edit as rows do. */
  async function indented(source: string) {
    const { view, results } = await open(source);
    const { doc } = view.state;
    view.dispatch({
      changes: Array.from({ length: doc.lines }, (_, i) => ({ from: doc.line(i + 1).from, insert: "  " })),
    });
    const found = lines(results);
    const edit = (change: { from: number; to?: number; insert?: string }) => {
      view.dispatch({ changes: change });
      return lines(results);
    };
    return { view, results, found, edit };
  }

  it("don't have the whole file compared again for each key", async () => {
    const { view, results, found, edit } = await indented(SOURCE);
    const reads = vi.spyOn(Object.getPrototypeOf(view.state.doc), "iterLines");
    expect(edit({ from: 0, insert: "x" })).toEqual(found);
    expect(edit({ from: lineStart(view, 1), insert: "y" })).toEqual(found);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(texts(results)).toEqual(["foo", "foo"]);
  });

  it("follow lines added, emptied and typed again after that", async () => {
    const { view, edit } = await indented(SOURCE);
    expect(edit({ from: 0, insert: "x" })).toEqual([1, 2]);
    expect(edit({ from: 0, insert: "// 1\n" })).toEqual([2, 3]);
    const first = view.state.doc.line(3);
    edit({ from: first.from, to: first.to });
    expect(edit({ from: view.state.doc.line(2).from, insert: "z" })).toEqual([2, 3]);
    expect(edit({ from: view.state.doc.line(3).from, insert: first.text })).toEqual([2, 3]);
  });
});

describe("the lines of results", () => {
  /** A file whose text is set as a whole, with each result's line as `currentLine` and `currentRange` tell it. */
  function followed(source: string[], pattern = /\w+/g) {
    let doc = Text.of(source);
    const results = search(doc, pattern);
    const apply = (changes: ChangeSpec, reloaded = false) => {
      const set = ChangeSet.of(changes, doc.length);
      const [before, inverse] = [doc, set.invert(doc)];
      doc = set.apply(doc);
      moveResults([PATH, "/p/link.ts"], before, set, doc, OPEN, reloaded);
      return inverse;
    };
    return {
      results,
      apply,
      text: () => doc,
      reload: (lines: string[]) => apply(lineRegions(doc.toString(), lines.join("\n")), true),
      reopen: (lines: string[]) => (doc = Text.of(lines)),
      found: () => results.map(currentLine),
    };
  }

  it("are those of the lines that are left when a reload removes one, and come back with Undo", () => {
    const { results, reload, apply, found } = followed(["log1", "log2", "log3"]);
    const undoReload = reload(["log2", "log3", "log4"]);
    expect(found()).toEqual([null, 0, 1]);
    apply(undoReload);
    expect(found()).toEqual([0, 1, 2]);
    expect(lines(results)).toEqual([0, 1, 2]);
  });

  it("move with a reload whose changes are within lines, not with the same text typed", () => {
    const reloaded = followed(["foo", "bar"]);
    reloaded.apply(
      [
        { from: 0, to: 3, insert: "bar" },
        { from: 4, to: 7, insert: "baz" },
      ],
      true,
    );
    expect(reloaded.found()).toEqual([null, 0]);
    found = [];
    const typed = followed(["foo", "bar"]);
    typed.apply({ from: 0, to: 3, insert: "bar" });
    typed.apply({ from: 4, to: 7, insert: "baz" });
    expect(typed.found()).toEqual([0, 1]);
  });

  it("stay in a file that is shorter when opened again", () => {
    const { results, reopen, apply } = followed(["a", "b", "c", "d"]);
    apply({ from: 0, insert: "// 1\n" });
    reopen(["x", "y"]);
    apply({ from: 0, insert: "z" });
    expect(lines(results)).toEqual([1, 1, 1, 1]);
  });

  it("move once with each edit when another list takes the results over, and under each path of the file", () => {
    const { results, apply, text } = followed(["a", "b", "c"]);
    // Followed from the same text on, as another window's results are.
    const other = search(text(), /b/g);
    const alias = search(text(), /c/g, "/p/link.ts");
    const edit = (insert: string) => apply({ from: 0, insert });
    edit("// 1\n");
    found[0] = { path: PATH, results: [...results] };
    edit("// 2\n");
    edit("// 3\n");
    expect(lines(results)).toEqual([3, 4, 5]);
    expect(lines(other)).toEqual([4]);
    expect(lines(alias)).toEqual([5]);
  });

  it("are told as if compared anew after each of many edits, reloads and Undo", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const word = () => ["", "  ", "a", "b", "c", "  a"][random(6)]!;
    for (let round = 0; round < 300; round++) {
      found = [];
      const source = Array.from({ length: 8 }, word);
      const shown = followed(source, /^/gm);
      const before = shown.text();
      // Followed apart, and not asked for between the edits: nothing is kept from an earlier one.
      const fresh = search(before, /^/gm, "/p/link.ts");
      const undo: ChangeSet[] = [];
      for (let step = 0; step < 8; step++) {
        const doc = shown.text();
        const line = doc.line(1 + random(doc.lines));
        const last = doc.line(Math.min(doc.lines, line.number + random(3)));
        undo.push(
          random(5)
            ? shown.apply(
                random(2)
                  ? { from: line.from, to: line.to, insert: word() }
                  : { from: line.from, to: last.to, insert: Array.from({ length: 1 + random(4) }, word).join("\n") },
              )
            : shown.reload(Array.from({ length: 1 + random(9) }, word)),
        );
        for (const r of shown.results) expect(currentRange(r).line).toBe(currentLine(r) ?? currentRange(r).line);
      }
      expect(shown.found()).toEqual(fresh.map(currentLine));
      for (const changes of undo.reverse()) shown.apply(changes);
      expect(lines(shown.results)).toEqual(source.map((_, i) => i));
    }
  });
});
