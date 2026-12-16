import { describe, expect, it } from "vitest";
import { AppendedFind, DEFAULT_FIND_OPTIONS, findInCutLines, type FindOptions } from "@/ui/consoleFind";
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
  it("folds and finds incrementally exactly as over the whole buffer", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = random(seed);
      const pick = <T>(items: readonly T[]) => items[Math.floor(rnd() * items.length)]!;
      const model = new ConsoleModel({ maxLines: 80, maxChars: seed % 2 ? 30_000 : null });
      const folded = new FoldedRows();
      const finders = QUERIES.map(([query, options]) => ({
        query,
        options: { ...DEFAULT_FIND_OPTIONS, ...options },
        find: new AppendedFind(cut),
      }));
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
        // Compared as JSON: a deep equality over thousands of matches per step is too slow.
        for (const { query, options, find } of finders)
          expect(JSON.stringify(find.find(model.lines, query, options)), `${context}, ${query}`).toBe(
            JSON.stringify(findInCutLines(model.lines, cut, query, options)),
          );
      }
    }
  });
});
