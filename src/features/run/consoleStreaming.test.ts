import { describe, expect, it } from "vitest";
import { DOTNET_MESSAGE_INDENT, opensDotnetEntry } from "@/platform/logLevels";
import { AppendedFind, DEFAULT_FIND_OPTIONS, findInCutLines, MAX_MATCHES, type FindOptions } from "@/ui/consoleFind";
import type { LogLevel } from "@/ui/logColors";
import { ConsoleModel, MAX_LINE_LENGTH, type ChunkKind, type ConsoleLine } from "./console";
import { consoleLineLevel, FilteredLines, FoldedRows, foldRows, lineRows } from "./ConsoleView";

const cut = (line: ConsoleLine) => !!line.continues;

/** The one-shot level filter `FilteredLines` must match after any stream of chunks. */
function levelFilterForTest(levels: ReadonlySet<LogLevel>) {
  // stdout and stderr interleave, so each stream has its own open entry
  const streams = new Map<ConsoleLine["kind"], { header: ConsoleLine | null; cut: boolean }>();
  return (line: ConsoleLine) => {
    const last = streams.get(line.kind);
    let header = last && (last.cut || line.text.startsWith(DOTNET_MESSAGE_INDENT)) ? last.header : null;
    if (!header && line.kind !== "system" && opensDotnetEntry(line.text)) header = line;
    streams.set(line.kind, { header, cut: cut(line) });
    const level = consoleLineLevel(header ?? line);
    return !level || levels.has(level);
  };
}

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

describe("console level filter under streamed output", () => {
  const LEVEL_PIECES = [
    "\tat org.junit.Runner.run",
    "Error: boom",
    "info: Shop.Api[0]",
    "fail: Shop.Api[0]",
    "warn: Shop.Api[0]",
    "      indented message",
    "      ERROR in message",
    "plain output",
    "[ERROR] marker",
    "level=debug key",
    "ok",
    "\n",
    "\n",
    "\r",
    "\r\n",
    "",
  ];
  const KINDS_WITH_STDERR: ChunkKind[] = ["stdout", "stdout", "stderr", "system"];
  const LEVEL_CHOICES: LogLevel[] = ["error", "warn", "info", "debug", "trace"];
  const SELECTIONS: ReadonlySet<LogLevel>[] = [
    new Set<LogLevel>(["error"]),
    new Set<LogLevel>(["warn", "info"]),
    new Set<LogLevel>(["error", "warn", "info", "debug"]),
    new Set<LogLevel>(),
  ];

  it("filters incrementally exactly as over the whole buffer, for every level selection", () => {
    for (let seed = 1; seed <= 8; seed++) {
      const rnd = random(seed);
      const pick = <T>(items: readonly T[]) => items[Math.floor(rnd() * items.length)]!;
      const model = new ConsoleModel({ maxLines: 80, maxChars: seed % 2 ? 30_000 : null });
      const filtereds = SELECTIONS.map(() => new FilteredLines());
      let paused: readonly ConsoleLine[] | null = null;
      for (let step = 0; step < 200; step++) {
        let text = "";
        for (let n = Math.floor(rnd() * 10); n > 0; n--) text += pick(LEVEL_PIECES);
        // Now and then a line long enough to be cut, so its continuation is a line of its own.
        if (rnd() < 0.03) text += "x".repeat(MAX_LINE_LENGTH + Math.floor(rnd() * 200));
        model.append({ kind: pick(KINDS_WITH_STDERR), text }, rnd() < 0.15 ? pick(LEVEL_CHOICES) : undefined);
        if (rnd() < 0.05) model.clear();
        // Pause Output: a snapshot the model keeps appending behind.
        if (!paused && rnd() < 0.05) paused = model.lines.map((line) => ({ ...line }));
        else if (paused && rnd() < 0.2) paused = null;
        const source = paused ?? model.lines;
        const context = `seed ${seed}, step ${step}`;
        SELECTIONS.forEach((levels, i) => {
          const got = filtereds[i]!.filter(source, levels);
          expect(got, `${context}, ${[...levels].join("+")}`).toEqual(source.filter(levelFilterForTest(levels)));
        });
        // The same source and selection again keeps the same array, with the same lines.
        const again = filtereds[0]!.filter(source, SELECTIONS[0]!);
        expect(again, `${context}, cached`).toBe(filtereds[0]!.filter(source, SELECTIONS[0]!));
        expect(again, `${context}, cached lines`).toEqual(source.filter(levelFilterForTest(SELECTIONS[0]!)));
      }
    }
  }, 30_000);

  it("maps each visible line to its row and skips fold rows", () => {
    const lines: ConsoleLine[] = [
      { id: 1, kind: "stdout", spans: [], text: "Error 1" },
      { id: 2, kind: "stdout", spans: [], text: "Error 2" },
      { id: 3, kind: "stdout", spans: [], text: "ok" },
    ];
    const rows = foldRows(lines, ["Error"], new Set());
    expect(rows.map((row) => row.kind)).toEqual(["fold", "line"]);
    expect([...lineRows(rows)]).toEqual([[2, 1]]);
    const expanded = foldRows(lines, ["Error"], new Set([1]));
    expect([...lineRows(expanded)]).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });
});
