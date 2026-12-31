import { ChangeSet, EditorState, MapMode, Text } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { describe, expect, it } from "vitest";

// patches/@codemirror__state: the changes of one edit are applied in one pass, and a position is looked up among them.
describe("an edit of many changes", () => {
  it("gives the text that applying them one by one gives", () => {
    let seed = 5;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let round = 0; round < 400; round++) {
      const doc = Text.of(Array.from({ length: 1 + random(90) }, () => "abcé😀 ".repeat(random(6))));
      const changes: { from: number; to: number; insert: string }[] = [];
      for (let from = random(9); from <= doc.length; from += 1 + random(25)) {
        const to = Math.min(doc.length, from + random(round % 5 ? 12 : 400));
        changes.push({ from, to, insert: ["", "x", "\n", "a\nb\n", "\n  ", "q\n".repeat(70)][random(6)]! });
        from = to;
      }
      const expected = changes.reduceRight((text, c) => text.replace(c.from, c.to, Text.of(c.insert.split("\n"))), doc);
      const got = ChangeSet.of(changes, doc.length).apply(doc);
      expect(got.toString()).toBe(expected.toString());
      expect([got.lines, got.length]).toEqual([expected.lines, expected.length]);
      expect(got.line(got.lines).to).toBe(expected.length);
    }
  });

  it("maps positions as an edit of a few changes does", () => {
    // The same changes, alone and between a thousand others.
    const few = [
      { from: 0, to: 0, insert: "ab" },
      { from: 3, to: 7, insert: "" },
      { from: 9, to: 12, insert: "x" },
      { from: 12, to: 12, insert: "y" },
      { from: 15, to: 16, insert: "long text" },
    ];
    const others = Array.from({ length: 500 }, (_, i) => ({ from: i * 4 + 1, to: i * 4 + 2, insert: "zz" }));
    const at = (changes: typeof few, by: number) => changes.map((c) => ({ ...c, from: c.from + by, to: c.to + by }));
    const alone = ChangeSet.of(few, 20);
    const between = ChangeSet.of([...others, ...at(few, 2000), ...at(others, 2020)], 4020);
    for (let pos = 0; pos <= 20; pos++)
      for (const mode of [MapMode.Simple, MapMode.TrackDel, MapMode.TrackBefore, MapMode.TrackAfter])
        for (const assoc of [-1, 1]) {
          const mapped = alone.mapPos(pos, assoc, mode);
          expect(between.mapPos(2000 + pos, assoc, mode)).toBe(mapped === null ? null : mapped + 2500);
        }
    expect(() => between.mapPos(4021)).toThrow(RangeError);
  });

  it("doesn't keep a copy of a long line for each of them: undoing a Replace All that joined the lines", () => {
    const text = JSON.stringify(
      Array.from({ length: 2500 }, (_, id) => ({ id, name: "a longer name", ok: true, at: [id, 7] })),
      null,
      2,
    );
    const changes = [...text.matchAll(/\n */g)].map((m) => ({ from: m.index, to: m.index + m[0].length }));
    let state = EditorState.create({ doc: text, extensions: history() }).update({ changes }).state;
    expect(state.doc.lines).toBe(1);
    const before = process.memoryUsage().heapUsed;
    undo({ state, dispatch: (tr) => (state = tr.state) });
    expect(state.doc.toString()).toBe(text);
    expect((process.memoryUsage().heapUsed - before) / 1e6).toBeLessThan(200);
  });
});
