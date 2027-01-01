import { history, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { resultMarks } from "../mergeGutters";
import type { MergeIgnore } from "../mergeOptions";
import {
  applyNonConflicting,
  applyTo,
  canApply,
  changesIn,
  changesInSide,
  hasNonConflicting,
  hasSimple,
  isResolved,
  mergeField,
  mergeHistory,
  resolveSimple,
  revertResolved,
  startMerge,
  summarize,
  unresolved,
  type MergeAction,
} from "../mergeModel";

const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");

/** A merge editor's model on a plain editor state, with the history the real one has. */
function merge(left: string, base: string, right: string, ignore: MergeIgnore = "none") {
  const start = startMerge(left, base, right, ignore);
  let state = EditorState.create({
    doc: start.text,
    extensions: [history(), mergeHistory, mergeField.init(() => start.changes), resultMarks(null)],
  });
  const view = {
    get state() {
      return state;
    },
    // The history commands dispatch a finished transaction, detached from the view.
    dispatch: (arg: Transaction | TransactionSpec) => {
      state = arg instanceof Transaction ? arg.state : state.update(arg).state;
    },
  };
  const run = (spec: TransactionSpec | null) => {
    expect(spec).not.toBeNull();
    view.dispatch(spec!);
  };
  return {
    view,
    get text() {
      return state.doc.toString();
    },
    get changes() {
      return state.field(mergeField);
    },
    act: (indexes: number[], action: MergeAction) => run(applyTo(state, indexes, action)),
    run,
    undo: () => undo(view),
    redo: () => redo(view),
  };
}

const base = lines("a", "b", "c", "d", "e", "f", "g");
const left = lines("a", "L", "c", "d", "e", "f", "G");
const right = lines("a", "R", "c", "D", "e", "f", "G");
// changes: 0 conflict (b / L / R), 1 right-only (d), 2 identical on both (g)

describe("the model", () => {
  it("keeps CRLF changes in CodeMirror coordinates after earlier lines", () => {
    const base = "标题😀\r\nunchanged\r\nbase\r\ntail\r\n";
    const left = base.replace("base", "ours中文");
    const right = base.replace("base", "theirs中文");
    const m = merge(left, base, right);
    const c = m.changes[0]!;
    expect(m.view.state.doc.sliceString(c.from, c.to)).toBe("base\n");
    m.act([0], { type: "accept", side: "left", resolve: true });
    expect(m.view.state.doc.sliceString(0, undefined, "\r\n")).toBe(left);
    expect(m.undo()).toBe(true);
    expect(unresolved(m.view.state)).toHaveLength(1);
    expect(m.view.state.doc.sliceString(0, undefined, "\r\n")).toBe(base);
    m.act([0], { type: "accept", side: "right", resolve: true });
    expect(m.view.state.doc.sliceString(0, undefined, "\r\n")).toBe(right);
  });

  it("preserves a missing final newline when resolving after non-ASCII text", () => {
    const base = "标题😀\nunchanged\nbase";
    const m = merge(base.replace("base", "左侧🚀"), base, base.replace("base", "右侧🧪"));
    m.act([0], { type: "accept", side: "left", resolve: true });
    expect(m.text).toBe("标题😀\nunchanged\n左侧🚀");
    m.undo();
    m.act([0], { type: "accept", side: "right", resolve: true });
    expect(m.text).toBe("标题😀\nunchanged\n右侧🧪");
  });

  it("starts from the base with every change pending", () => {
    const m = merge(left, base, right);
    expect(m.text).toBe(base);
    expect(m.changes.map((c) => c.kind)).toEqual(["conflict", "right", "both"]);
    expect(unresolved(m.view.state)).toHaveLength(3);
    expect(m.changes[0]).toMatchObject({ from: 2, to: 4 });
  });

  it("keeps merge result decorations valid when a manual edit spans several changes", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: true });
    m.act([1], { type: "accept", side: "right", resolve: true });
    const before = m.text;
    const combined = lines("a", "combined", "d", "e", "f", "g");
    m.run({ changes: { from: 0, to: before.length, insert: combined }, userEvent: "input" });
    expect(m.text).toBe(combined);
    expect(unresolved(m.view.state)).toHaveLength(1);
    expect(m.undo()).toBe(true);
    expect(m.text).toBe(before);
    expect(m.redo()).toBe(true);
    expect(m.text).toBe(combined);
  });

  it("has no changes for identical versions, and one whole-file conflict for files too different to compare", () => {
    expect(merge(base, base, base).changes).toEqual([]);
    const many = (p: string) => Array.from({ length: 70_000 }, (_, i) => `${p}${i}`).join("\n");
    const big = merge(many("l"), many("b"), many("r"));
    expect(big.changes).toHaveLength(1);
    expect(big.changes[0]).toMatchObject({ kind: "conflict", from: 0 });
  });

  it("keeps what both sides did when the file is too different to compare and they agree", () => {
    const many = (p: string) => Array.from({ length: 70_000 }, (_, i) => `${p}${i}`).join("\n");
    const [b, same, other] = [many("b"), many("s"), many("o")];
    const agreed = merge(same, b, same);
    expect(agreed.changes).toHaveLength(1);
    expect(agreed.changes[0]!.kind).toBe("both");
    agreed.act([0], { type: "accept", side: "left", resolve: false });
    expect(agreed.text).toBe(same);
    // One side left the file as it was: the other's version is the change.
    expect(merge(b, b, other).changes[0]!.kind).toBe("right");
    expect(merge(b, b, b).changes).toEqual([]);
  });

  it("gives the position of a change in each version", () => {
    const m = merge(left, base, right);
    expect(left.slice(...m.changes[0]!.leftRange)).toBe("L\n");
    expect(right.slice(...m.changes[0]!.rightRange)).toBe("R\n");
  });
});

describe("accepting from a side", () => {
  it("takes the text, and leaves a conflict open for the other side", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: false });
    expect(m.text).toBe(lines("a", "L", "c", "d", "e", "f", "g"));
    expect(m.changes[0]).toMatchObject({ oneside: true, done: { left: true, right: false } });
    expect(isResolved(m.changes[0]!)).toBe(false);
    expect(canApply(m.view.state.doc, m.changes[0]!, { type: "accept", side: "left", resolve: false })).toBe(false);
  });

  it("appends the other side after the first, in either order", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "right", resolve: false });
    m.act([0], { type: "accept", side: "left", resolve: false });
    expect(m.text).toBe(lines("a", "R", "L", "c", "d", "e", "f", "g"));
    expect(isResolved(m.changes[0]!)).toBe(true);
    expect(m.changes[0]).toMatchObject({ from: 2, to: 6 });
  });

  it("starts a line of its own when the first side did not end its last line", () => {
    const m = merge("a\nL", "a\nb", "a\nR");
    m.act([0], { type: "accept", side: "left", resolve: false });
    m.act([0], { type: "accept", side: "right", resolve: false });
    expect(m.text).toBe("a\nL\nR");
  });

  it("settles the change at once when resolving using a side", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: true });
    expect(m.text).toBe(lines("a", "L", "c", "d", "e", "f", "g"));
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("settles a conflict whose other side deleted the lines, there being nothing to append", () => {
    const m = merge(lines("a", "c"), lines("a", "b", "c"), lines("a", "B", "c"));
    m.act([0], { type: "accept", side: "right", resolve: false });
    expect(m.text).toBe(lines("a", "B", "c"));
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("applies a one-sided change from its side, and settles it from the other without a text change", () => {
    const m = merge(left, base, right);
    m.act([1], { type: "accept", side: "right", resolve: false });
    expect(m.text).toBe(lines("a", "b", "c", "D", "e", "f", "g"));
    const n = merge(left, base, right);
    n.act([1], { type: "accept", side: "left", resolve: false });
    expect(n.text).toBe(base);
    expect(isResolved(n.changes[1]!)).toBe(true);
  });

  it("keeps the other changes where they are as the text grows and shrinks", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "right", resolve: false });
    m.act([0], { type: "accept", side: "left", resolve: false });
    m.act([1], { type: "accept", side: "right", resolve: false });
    m.act([2], { type: "accept", side: "left", resolve: false });
    expect(m.text).toBe(lines("a", "R", "L", "c", "D", "e", "f", "G"));
  });
});

describe("ignoring", () => {
  it("settles one side of a conflict and leaves the text; the other side then replaces it", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "ignore", side: "left" });
    expect(m.text).toBe(base);
    expect(m.changes[0]).toMatchObject({ done: { left: true, right: false } });
    m.act([0], { type: "accept", side: "right", resolve: false });
    expect(m.text).toBe(lines("a", "R", "c", "d", "e", "f", "g"));
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("settles a conflict with the base when ignoring both sides", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "ignore", side: null });
    expect(m.text).toBe(base);
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("settles a one-sided change whichever side ignores it", () => {
    const m = merge(left, base, right);
    m.act([1], { type: "ignore", side: "right" });
    expect(isResolved(m.changes[1]!)).toBe(true);
  });
});

describe("resolving automatically", () => {
  const b = "let a = 1 + b;\n";
  const l = "let x = 1 + b;\n";
  const r = "let a = 1 + 2;\n";

  it("merges a conflict whose sides changed different words", () => {
    const m = merge(l, b, r);
    expect(hasSimple(m.view.state)).toBe(true);
    m.act([0], { type: "auto", side: "base" });
    expect(m.text).toBe("let x = 1 + 2;\n");
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("does not touch a conflict the user edited, or one already partly decided", () => {
    const m = merge(l, b, r);
    m.view.dispatch({ changes: { from: 0, insert: "// " } });
    expect(canApply(m.view.state.doc, m.changes[0]!, { type: "auto", side: "base" })).toBe(false);
    expect(hasSimple(m.view.state)).toBe(false);
    const n = merge(l, b, r);
    n.act([0], { type: "ignore", side: "left" });
    expect(hasSimple(n.view.state)).toBe(false);
  });

  it("does not offer it for a conflict of the same word", () => {
    const m = merge("let x = 1;\n", "let a = 1;\n", "let y = 1;\n");
    expect(hasSimple(m.view.state)).toBe(false);
    expect(applyTo(m.view.state, [0], { type: "auto", side: "base" })).toBeNull();
  });

  it("resolves the simple conflicts and the non-conflicting changes together, and no more", () => {
    const pad = (mid: string, end: string) => lines("1", "2", "3", "4", mid, "5", "6", "7", end);
    // 0: one side changed a line; 1: a real conflict.
    const m = merge(pad("x", "L"), pad("a", "b"), pad("a", "R"));
    m.run(resolveSimple(m.view.state));
    expect(m.text).toBe(pad("x", "b"));
    expect(m.changes.map(isResolved)).toEqual([true, false]);
  });
});

describe("applying the non-conflicting changes", () => {
  it("applies those of the chosen side only", () => {
    const m = merge(left, base, right);
    expect(hasNonConflicting(m.view.state, "left")).toBe(true);
    m.run(applyNonConflicting(m.view.state, "left"));
    // The right-only change is not the left's to apply; the identical one is.
    expect(m.text).toBe(lines("a", "b", "c", "d", "e", "f", "G"));
    expect(m.changes.map(isResolved)).toEqual([false, false, true]);
    expect(hasNonConflicting(m.view.state, "left")).toBe(false);
    expect(hasNonConflicting(m.view.state, "right")).toBe(true);
  });

  it("applies all of them from the base, and leaves conflicts", () => {
    const m = merge(left, base, right);
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(m.text).toBe(lines("a", "b", "c", "D", "e", "f", "G"));
    expect(m.changes.map(isResolved)).toEqual([false, true, true]);
    expect(applyNonConflicting(m.view.state, "base")).toBeNull();
  });

  it("finds no conflict where both sides changed repeated blocks the same way", () => {
    // Both sides change every `values` line between identical `insert` lines; the right one
    // also adds a line above them. The diff of each side must line the blocks up the same way.
    const settings = (v: string) => Array.from({ length: 6 }, (_, i) => `setting ${i} = ${v}`);
    const blocks = (v: string) =>
      Array.from({ length: 6 }, (_, i) => [
        `insert into items (id, name, version)`,
        `values (${i}, 'item ${i}', ${v});`,
        "",
      ]).flat();
    const base = lines("header", ...settings("old"), "", ...blocks("old"));
    const left = lines("header", "added", ...settings("new"), "", ...blocks("new"));
    const right = lines("header", "added", ...settings("new"), "", "extra line", ...blocks("new"));
    const m = merge(left, base, right);
    expect(summarize(m.view.state).conflicts).toBe(0);
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(m.text).toBe(right);
    expect(unresolved(m.view.state)).toEqual([]);
  });
});

describe("history", () => {
  it("undoes and redoes a resolution with the state of the change", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: false });
    m.act([0], { type: "accept", side: "right", resolve: false });
    expect(isResolved(m.changes[0]!)).toBe(true);

    m.undo();
    expect(m.text).toBe(lines("a", "L", "c", "d", "e", "f", "g"));
    expect(m.changes[0]).toMatchObject({ oneside: true, done: { left: true, right: false }, from: 2, to: 4 });
    m.undo();
    expect(m.text).toBe(base);
    expect(m.changes[0]).toMatchObject({ oneside: false, done: { left: false, right: false }, from: 2, to: 4 });

    m.act([0], { type: "accept", side: "right", resolve: true });
    expect(m.text).toBe(lines("a", "R", "c", "d", "e", "f", "g"));
    m.undo();
    m.redo();
    expect(isResolved(m.changes[0]!)).toBe(true);
  });

  it("undoes an ignore, which changes no text", () => {
    const m = merge(left, base, right);
    m.act([1], { type: "ignore", side: "right" });
    m.undo();
    expect(isResolved(m.changes[1]!)).toBe(false);
    m.redo();
    expect(isResolved(m.changes[1]!)).toBe(true);
  });

  it("undoes a bulk resolution of several changes in one step", () => {
    const m = merge(left, base, right);
    m.run(applyNonConflicting(m.view.state, "base"));
    m.undo();
    expect(m.text).toBe(base);
    expect(m.changes.map(isResolved)).toEqual([false, false, false]);
    expect(m.changes.map((c) => c.from)).toEqual([2, 6, 12]);
  });
});

describe("reverting", () => {
  it("sends the settled changes back to the base and leaves the pending ones", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: true });
    m.act([2], { type: "accept", side: "left", resolve: false });
    m.act([1], { type: "accept", side: "right", resolve: false });
    m.run(revertResolved(m.view.state));
    expect(m.text).toBe(base);
    expect(m.changes.map(isResolved)).toEqual([false, false, false]);
    expect(revertResolved(m.view.state)).toBeNull();
  });

  it("does not revert a conflict that is only half decided", () => {
    const m = merge(left, base, right);
    m.act([0], { type: "accept", side: "left", resolve: false });
    expect(revertResolved(m.view.state)).toBeNull();
  });
});

describe("editing the result", () => {
  it("keeps typing at the edge of a change inside it, and shifts the changes below", () => {
    const m = merge(left, base, right);
    m.view.dispatch({ changes: { from: 0, insert: "top\n" } });
    expect(m.changes[0]).toMatchObject({ from: 6, to: 8 });
    m.view.dispatch({ changes: { from: 8, insert: "x" } });
    expect(m.changes[0]).toMatchObject({ from: 6, to: 9 });
    // "c\n" lies between the first two changes.
    expect(m.changes[1]!.from).toBe(m.changes[0]!.to + 2);
  });
});

describe("selection", () => {
  it("finds the changes in the selected lines of the result", () => {
    const m = merge(left, base, right);
    const state = m.view.state;
    expect(changesIn(state, 2, 2)).toEqual([0]);
    expect(changesIn(state, 0, 0)).toEqual([]);
    // A caret at the start of the line after a change is not in the change.
    expect(changesIn(state, 4, 4)).toEqual([]);
    expect(changesIn(state, 0, state.doc.length)).toEqual([0, 1, 2]);
  });

  it("finds the changes in the selected lines of a side", () => {
    const m = merge(left, base, right);
    const sideDoc = EditorState.create({ doc: left }).doc;
    expect(changesInSide(m.view.state, "left", sideDoc, 2, 2)).toEqual([0]);
    // The left side did not change the second change, so it has nothing there.
    expect(changesInSide(m.view.state, "left", sideDoc, 6, 6)).toEqual([]);
  });

  it("finds an insertion at the point where it sits", () => {
    const m = merge(lines("a", "N", "b"), lines("a", "b"), lines("a", "b"));
    expect(changesIn(m.view.state, 2, 2)).toEqual([0]);
    expect(changesIn(m.view.state, 0, 0)).toEqual([]);
  });
});

describe("summary", () => {
  it("counts what is left and which toolbar commands have something to do (simple conflicts include the non-conflicting changes, as in IntelliJ)", () => {
    const m = merge(left, base, right);
    expect(summarize(m.view.state)).toEqual({
      pending: 3,
      conflicts: 1,
      left: true,
      all: true,
      right: true,
      simple: true,
      revert: false,
    });
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(summarize(m.view.state)).toEqual({
      pending: 1,
      conflicts: 1,
      left: false,
      all: false,
      right: false,
      simple: false,
      revert: true,
    });
  });
});

describe("whitespace ignored by the merge policy", () => {
  const python = lines("def f():", "    run()", "    stop()", "    log(1)", "end");
  const wrapped = lines("def f():", "    if ok:", "        run()", "        stop()", "        log(1)", "end");

  it("keeps the indentation of a block one side wrapped", () => {
    for (const ignore of ["trim", "whitespace"] as const) {
      const m = merge(wrapped, python, python, ignore);
      m.run(applyNonConflicting(m.view.state, "base"));
      expect(m.text).toBe(wrapped);
      expect(unresolved(m.view.state)).toEqual([]);
      m.undo();
      expect(m.text).toBe(python);
      m.redo();
      m.run(revertResolved(m.view.state));
      expect(m.text).toBe(python);
    }
  });

  it("keeps it on the lines the other side edited", () => {
    const m = merge(wrapped, python, python.replace("log(1)", "log(2)"), "whitespace");
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(m.text).toBe(wrapped.replace("log(1)", "log(2)"));
  });

  it("keeps both sides' whitespace on a line both changed", () => {
    const m = merge("a\nrun()\n", "a\nrun() \n", "a\n    run() \n", "trim");
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(m.text).toBe("a\n    run()\n");
  });

  it("applies a side's own text when asked for that side", () => {
    const [l, b, r] = ["  call(b)\n", "call(a)\n", "    call(b)\n"];
    for (const [side, text] of [
      ["left", l],
      ["right", r],
    ] as const) {
      const m = merge(l, b, r, "trim");
      m.run(applyNonConflicting(m.view.state, side));
      expect(m.text).toBe(text);
    }
  });

  it("puts touching changes back where they were when an edit is undone", () => {
    for (const lineCount of [1, 3]) {
      const m = merge(wrapped, python, python, "trim");
      const before = m.changes;
      const { from } = before[1]!;
      const to = m.view.state.doc.line(m.view.state.doc.lineAt(from).number + lineCount).from;
      m.view.dispatch({ changes: { from, to }, userEvent: "delete.selection" });
      m.undo();
      expect(m.text).toBe(python);
      expect(m.changes).toEqual(before);
      m.redo();
      m.undo();
      m.run(applyNonConflicting(m.view.state, "base"));
      expect(m.text).toBe(wrapped);
    }
  });

  it("takes touching changes one at a time, in any order", () => {
    // An insertion, then the lines below it.
    const accept = { type: "accept", side: "left", resolve: false } as const;
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const m = merge(wrapped, python, python, "whitespace");
      const before = m.changes;
      expect(before[0]!.to).toBe(before[1]!.from);
      for (const i of order) m.act([i], accept);
      expect(m.text).toBe(wrapped);
      const [first, second] = m.changes;
      expect(m.text.slice(first!.from, first!.to)).toBe(first!.left);
      expect(m.text.slice(second!.from, second!.to)).toBe(second!.left);
      m.undo();
      m.undo();
      expect(m.text).toBe(python);
      expect(m.changes).toEqual(before);
    }
  });

  it("places every change exactly, however they are resolved, undone and reverted", () => {
    let seed = 41;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 0x100000000) * n);
    };
    const words = ["a", "b", "c", "d"];
    for (let round = 0; round < 300; round++) {
      const baseLines = Array.from({ length: 1 + rnd(8) }, () => words[rnd(4)]!);
      const side = () =>
        lines(
          ...baseLines.flatMap((line) => {
            const kept = rnd(3) === 0 ? `  ${line}` : line;
            const roll = rnd(6);
            return roll === 0 ? [] : roll === 1 ? [`new${rnd(3)}`, kept] : [kept];
          }),
        );
      const [l, r] = [side(), side()];
      const m = merge(l, lines(...baseLines), r, "whitespace");
      const start = m.text;
      const initial = m.changes;
      const indexes = initial.map((_, i) => i).sort(() => rnd(2) - 0.5);
      // Everything from one side gives that side's version, but for changes only the other made.
      const expected = (from: "left" | "right") => {
        let out = "";
        let pos = 0;
        for (const c of initial) {
          const text = c.kind === "both" || c.kind === "conflict" || c.kind === from ? c[from] : c.base;
          out += start.slice(pos, c.from) + text;
          pos = c.to;
        }
        return out + start.slice(pos);
      };
      const from = rnd(2) ? "left" : "right";
      for (const i of indexes) m.act([i], { type: "accept", side: from, resolve: true });
      expect(m.text, `round ${round}`).toBe(expected(from));
      const resolved = m.text;
      while (m.undo());
      expect(m.text).toBe(start);
      expect(m.changes).toEqual(initial);
      while (m.redo());
      expect(m.text).toBe(resolved);
      const revert = revertResolved(m.view.state);
      if (revert) m.run(revert);
      expect(m.text).toBe(start);
      expect(m.changes).toEqual(initial);
    }
  });
});

describe("typing where two changes touch", () => {
  // `if ok:` is inserted above the line it indents.
  const [l, b] = [lines("if ok:", "    run()", "end"), lines("run()", "end")];

  it("edits the later change", () => {
    const m = merge(l, b, b, "trim");
    m.view.dispatch({ changes: { from: 0, insert: "    " } });
    expect(m.changes.map((c) => [c.from, c.to])).toEqual([
      [0, 0],
      [0, 10],
    ]);
    m.run(applyNonConflicting(m.view.state, "base"));
    expect(m.text).toBe(l);
    // The line the user indented is not indented again, and still waits to be settled.
    expect(m.changes.map(isResolved)).toEqual([true, false]);
  });

  it("does so after the first one was accepted", () => {
    const m = merge(l, b, b, "trim");
    m.act([0], { type: "accept", side: "left", resolve: false });
    m.view.dispatch({ changes: { from: 7, insert: "    " } });
    expect(applyNonConflicting(m.view.state, "base")).toBeNull();
    expect(m.text).toBe(l);
  });
});
