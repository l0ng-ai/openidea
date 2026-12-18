import { describe, expect, it } from "vitest";
import { AppendedFind, DEFAULT_FIND_OPTIONS, findInCutLines, MAX_MATCHES, type FindOptions } from "@/ui/consoleFind";
import { ConsoleModel, type ChunkKind, type ConsoleLine } from "./console";
import { FoldedRows, foldRows } from "./ConsoleView";

const cut = (line: ConsoleLine) => !!line.continues;

/** Deterministic random numbers (mulberry32), so a failing seed can be replayed. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = ["\tat org.junit.Runner.run", "\tat app.Main.main", "Error: boom", "ok", "\n", "\n", "\r", "\r\n", ""];
const KINDS: ChunkKind[] = ["stdout", "stdout", "stderr", "system"];
const PATTERNS = ["at org.junit.", "Error"];
const QUERIES: [string, Partial<FindOptions>][] = [
  ["a", {}],
  ["junit", {}],
  ["at", { wholeWord: true }],
  ["o\\w+t", { regex: true }],
  // Runs to the end of a cut line, so it grows with the line's last row.
  ["b\\w*", { regex: true }],
  ["runner", { caseSensitive: true }],
  ["[", { regex: true }],
  ["", {}],
];

describe("console under streamed output", () => {
  it("folds and finds incrementally exactly as over the whole buffer, from the top and from a line in view", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = random(seed);
      const pick = <T>(items: readonly T[]) => items[Math.floor(rnd() * items.length)]!;
      const model = new ConsoleModel({ maxLines: 80, maxChars: seed % 2 ? 30_000 : null });
      const folded = new FoldedRows();
      const finders = QUERIES.map(([query, options]) => ({
        query,
        options: { ...DEFAULT_FIND_OPTIONS, ...options },
        find: new AppendedFind(cut),
        // From a line in view, over the model's array and over copies like the Debug console's store makes.
        anchored: new AppendedFind(cut),
        copied: new AppendedFind(cut),
      }));
      const anchor = 40;
      let copy: ConsoleLine[] = [];
      let expanded: ReadonlySet<number> = new Set();
      for (let step = 0; step < 200; step++) {
        let text = "";
        for (let n = Math.floor(rnd() * 12); n > 0; n--) text += pick(PIECES);
        // Now and then a line long enough to be cut into several rows, with matches across the cuts.
        if (rnd() < 0.03) text += "ab".repeat(4_000 + Math.floor(rnd() * 5_000));
        model.append({ kind: pick(KINDS), text });
        if (rnd() < 0.1) model.flush();
        const rows = foldRows(model.lines, PATTERNS, expanded);
        if (rnd() < 0.1) {
          const folds = rows.flatMap((r) => (r.kind === "fold" ? [r.fold] : r.fold ? [r.fold] : []));
          if (folds.length) {
            const next = new Set(expanded);
            const id = pick(folds).id;
            if (!next.delete(id)) next.add(id);
            expanded = next;
          }
        }
        const context = `seed ${seed}, step ${step}`;
        expect(folded.rows(model.lines, PATTERNS, expanded), context).toStrictEqual(
          foldRows(model.lines, PATTERNS, expanded),
        );
        // A new array each step, keeping the earlier rows but a copy of the last, unless output was trimmed.
        const lines = model.lines;
        copy =
          copy.length && copy[0]!.id === lines[0]?.id && lines.length >= copy.length
            ? [...copy.slice(0, -1), ...lines.slice(copy.length - 1).map((line) => ({ ...line }))]
            : lines.map((line) => ({ ...line }));
        // Compared as JSON: a deep equality over thousands of matches per step is too slow.
        for (const { query, options, find, anchored, copied } of finders) {
          expect(JSON.stringify(find.find(lines, query, options)), `${context}, ${query}`).toBe(
            JSON.stringify(findInCutLines(lines, cut, query, options)),
          );
          const near = anchored.find(lines, query, options, anchor);
          // Over copies the same as over the array changed in place.
          expect(JSON.stringify(copied.find(copy, query, options, anchor)), `${context}, ${query} copied`).toBe(
            JSON.stringify(near),
          );
          const all = findInCutLines(lines, cut, query, options, MAX_MATCHES);
          if (!all.overflow) {
            // Under the cap: every match, as a new search finds them.
            expect(JSON.stringify(near), `${context}, ${query} @${anchor}`).toBe(JSON.stringify(all));
          } else {
            // Past it: as many as the cap allows, in order.
            expect(near.overflow, `${context}, ${query} @${anchor}`).toBe(true);
            expect(near.matches.length).toBeLessThanOrEqual(MAX_MATCHES);
            const ordered = near.matches.every((m, i) => {
              const prev = near.matches[i - 1];
              return !prev || prev.line < m.line || (prev.line === m.line && prev.start < m.start);
            });
            expect(ordered, `${context}, ${query} @${anchor} in order`).toBe(true);
          }
        }
      }
    }
  }, 30_000);
});
