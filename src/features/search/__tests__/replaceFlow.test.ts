import { describe, expect, it, vi } from "vitest";
import type { FileMatches, Pos, ReplaceEvent, ReplaceSummary, SearchQuery, TextEdit } from "@/platform/ipc";
import { txTemplate, useI18n } from "@/platform/i18n";
import zhTW from "@/platform/locales/text/zh-TW.json";
import { preserveCase } from "@/platform/search";
import { matchRows, previewReplacement } from "../find/session";
import {
  NO_MARKS,
  confirmText,
  countUsages,
  groupState,
  markDone,
  mayMatchLineBreak,
  nextPending,
  pendingUsages,
  remapExcluded,
  replacePreviewLines,
  replaceTargets,
  replacedText,
  skipTargets,
  startReplace,
  summaryText,
  toggleExcluded,
  type ReplaceDeps,
} from "../find/replaceFlow";
import { buildFindTree, nodeGroups } from "../find/findTree";

const q: SearchQuery = {
  pattern: "foo",
  isRegex: false,
  caseSensitive: false,
  wholeWord: false,
  include: [],
  exclude: [],
  scope: { kind: "project" },
  maxMatches: 100,
};

const files: FileMatches[] = [
  {
    path: "/p/a.ts",
    relPath: "a.ts",
    matches: [
      {
        line: 0,
        text: "foo foo",
        ranges: [
          [0, 3],
          [4, 7],
        ],
        textOffset: 0,
      },
      { line: 3, text: "  x foo", ranges: [[4, 7]], textOffset: 0 },
    ],
  },
  { path: "/p/b.ts", relPath: "b.ts", matches: [{ line: 1, text: "foo", ranges: [[0, 3]], textOffset: 10 }] },
];

function edit(start: [number, number], end: [number, number], newText: string): TextEdit {
  return { range: { start: { line: start[0], col: start[1] }, end: { line: end[0], col: end[1] } }, new_text: newText };
}

describe("Find exclusions after replacement", () => {
  const path = "C:/project/a.txt";
  const group = (starts: Pos[], file = path) => ({ path: file, key: file, starts });

  it.each([
    {
      name: "adds lines and maps the start on a later line",
      change: edit([0, 0], [0, 6], "new\r\ntext"),
      before: { line: 2, col: 0 },
      after: { line: 3, col: 0 },
    },
    {
      name: "removes lines and preserves the suffix of the ending line",
      change: edit([0, 3], [2, 4], "😀"),
      before: { line: 2, col: 6 },
      after: { line: 0, col: 7 },
    },
    {
      name: "widens a replacement on the same line in UTF-16",
      change: edit([0, 2], [0, 5], "bigger😀"),
      before: { line: 0, col: 6 },
      after: { line: 0, col: 11 },
    },
    {
      name: "shortens a replacement at the next match's boundary",
      change: edit([0, 2], [0, 5], "x"),
      before: { line: 0, col: 5 },
      after: { line: 0, col: 3 },
    },
  ])("$name", ({ change, before, after }) => {
    const marks = toggleExcluded(NO_MARKS, [group([before])]);
    const refreshed = group([after]);
    const next = remapExcluded(marks, [{ path, edits: [change] }]);
    expect(groupState(refreshed, next)).toBe("excluded");
    expect(next.excluded.size).toBe(1);
    expect(replaceTargets(pendingUsages([refreshed], next), () => undefined)).toEqual([]);
  });

  it("composes edits before and between exclusions and keeps skips outside refreshed results", () => {
    const other = "C:/project/b.txt";
    const otherMatch = group([{ line: 3, col: 1 }], other);
    const marks = toggleExcluded(NO_MARKS, [
      group([
        { line: 1, col: 4 },
        { line: 2, col: 8 },
      ]),
      otherMatch,
    ]);
    const next = remapExcluded(marks, [
      { path, edits: [edit([0, 0], [0, 6], "x\n😀"), edit([2, 3], [2, 5], "\nq\n😀")] },
    ]);
    const between = group([{ line: 2, col: 4 }]);
    expect(groupState(between, next)).toBe("excluded");
    expect(groupState(otherMatch, next)).toBe("excluded");
    expect(next.excluded.size).toBe(3);
    expect(skipTargets(next)).toEqual([
      {
        path,
        skip: [
          { line: 2, col: 4 },
          { line: 5, col: 5 },
        ],
      },
      { path: other, skip: [{ line: 3, col: 1 }] },
    ]);
  });
});

describe("replace flow model", () => {
  const rows = matchRows(files);

  it("rows carry the start of every usage on the line", () => {
    expect(rows.map((r) => r.starts)).toEqual([
      [
        { line: 0, col: 0 },
        { line: 0, col: 4 },
      ],
      [{ line: 3, col: 4 }],
      [{ line: 1, col: 10 }],
    ]);
  });

  it("builds one target per file with explicit positions", () => {
    const usages = pendingUsages(rows, NO_MARKS);
    expect(countUsages(usages)).toEqual({ usages: 4, files: 2 });
    expect(replaceTargets(usages, (path) => files.find((f) => f.path === path))).toEqual([
      {
        path: "/p/a.ts",
        only: [
          { line: 0, col: 0 },
          { line: 0, col: 4 },
          { line: 3, col: 4 },
        ],
        found: files[0]!.matches,
      },
      { path: "/p/b.ts", only: [{ line: 1, col: 10 }], found: files[1]!.matches },
    ]);
  });

  it("excluded (⌫) and replaced usages are skipped; exclusion toggles", () => {
    let marks = toggleExcluded(NO_MARKS, [rows[1]!]);
    expect(groupState(rows[1]!, marks)).toBe("excluded");
    marks = markDone(marks, pendingUsages([rows[0]!], marks));
    expect(groupState(rows[0]!, marks)).toBe("done");
    expect(pendingUsages(rows, marks)).toEqual([{ path: "/p/b.ts", line: 1, col: 10 }]);
    // Skip / Replace move to the next row with something left to do.
    expect(nextPending(rows, 0, marks)).toBe(2);
    expect(nextPending(rows, 2, marks)).toBe(-1);
    marks = toggleExcluded(marks, [rows[1]!]);
    expect(groupState(rows[1]!, marks)).toBe("pending");
  });

  it("excluding a file node excludes all of its usages", () => {
    const [dir] = buildFindTree(files);
    const fileNode = dir!.kind === "dir" ? dir!.children[0]! : dir!;
    const marks = toggleExcluded(NO_MARKS, nodeGroups(fileNode));
    expect(pendingUsages(rows, marks)).toEqual([{ path: "/p/b.ts", line: 1, col: 10 }]);
  });

  it("confirmation and summary texts carry the counts", () => {
    expect(confirmText({ usages: 1, files: 1 })).toBe("Replace 1 occurrence in 1 file?");
    expect(confirmText({ usages: 3, files: 1 })).toBe("Replace 3 occurrences in 1 file?");
    expect(confirmText({ usages: 3, files: 2 })).toBe("Replace 3 occurrences in 2 files?");
    expect(summaryText({ files: 2, replacements: 1, failed: 0, unsaved: 0, cancelled: false, elapsedMs: 3 })).toBe(
      "Replaced 1 occurrence in 2 files",
    );
    expect(summaryText({ files: 1, replacements: 4, failed: 1, unsaved: 0, cancelled: true, elapsedMs: 3 })).toBe(
      "Stopped after replacing 4 occurrences in 1 file (1 failed)",
    );
    expect(summaryText({ files: 3, replacements: 3, failed: 0, unsaved: 1, cancelled: false, elapsedMs: 3 })).toBe(
      "Replaced 3 occurrences in 3 files (1 not saved: changed on disk)",
    );
    expect(summaryText({ files: 1, replacements: 1, failed: 2, unsaved: 1, cancelled: false, elapsedMs: 3 })).toBe(
      "Replaced 1 occurrence in 1 file (2 failed, 1 not saved: changed on disk)",
    );
  });

  it("translates the replace summaries, and no other text (zh-TW catalog)", () => {
    const previous = useI18n.getState().texts;
    const added = (key: string) => /^(Replaced|Stopped after replacing) .* occurrence|^\{replaced\}/.test(key);
    const before = Object.fromEntries(Object.entries(zhTW).filter(([key]) => !added(key)));
    const summary = (over: Partial<ReplaceSummary>) =>
      summaryText({ files: 3, replacements: 3, failed: 0, unsaved: 0, cancelled: false, elapsedMs: 3, ...over });
    const unchanged = [
      "Replaced notes.txt",
      "build (1 failed)",
      "build (compile failed)",
      "x (1 not saved: changed on disk)",
    ];
    try {
      const shown = (texts: Record<string, string>, text: string) => {
        useI18n.setState({ texts });
        return txTemplate(text);
      };
      for (const text of unchanged) expect(shown(zhTW, text), text).toBe(shown(before, text));
      const skipped = { files: 2, replacements: 3, failed: 0, unsaved: 0, skipped: 1, cancelled: false, elapsedMs: 3 };
      useI18n.setState({ texts: zhTW });
      expect(replacedText(skipped)).toBe("已取代 2 個檔案中的 3 處相符項目，略過 1 處：檔案已變更");
      expect(replacedText({ ...skipped, failed: 1, cancelled: true })).toBe(
        "已停止，已取代 2 個檔案中的 3 處相符項目（1 個失敗），略過 1 處：檔案已變更",
      );
      expect(replacedText({ ...skipped, unsaved: 1 })).toBe(
        "已取代 2 個檔案中的 3 處相符項目（1 個未儲存：已在磁碟上更改），略過 1 處：檔案已變更",
      );
      expect(shown(zhTW, summary({}))).toBe("已取代 3 個檔案中的 3 處相符項目");
      expect(shown(zhTW, summary({ cancelled: true, failed: 1 }))).toBe(
        "已停止，已取代 3 個檔案中的 3 處相符項目（1 個失敗）",
      );
      expect(shown(zhTW, summary({ unsaved: 1 }))).toBe(
        "已取代 3 個檔案中的 3 處相符項目（1 個未儲存：已在磁碟上更改）",
      );
      expect(shown(zhTW, summary({ files: 1, replacements: 1, unsaved: 1 }))).toBe(
        "已取代 1 個檔案中的 1 處相符項目（1 個未儲存：已在磁碟上更改）",
      );
      expect(shown(zhTW, summary({ files: 1, replacements: 4, failed: 2, unsaved: 1, cancelled: true }))).toBe(
        "已停止，已取代 1 個檔案中的 4 處相符項目（2 個失敗，1 個未儲存：已在磁碟上更改）",
      );
    } finally {
      useI18n.setState({ texts: previous });
    }
  });
});

describe("startReplace", () => {
  function deps(events: ReplaceEvent[]) {
    const d: ReplaceDeps = {
      synced: vi.fn(async () => {}),
      start: vi.fn(async (_req, _r, onEvent) => events.forEach(onEvent)),
      cancel: vi.fn(),
      nextRequestId: () => 7,
    };
    return d;
  }

  it("waits for editor sync, streams progress and resolves with the summary", async () => {
    const summary = { files: 1, replacements: 2, failed: 1, unsaved: 0, cancelled: false, elapsedMs: 1 };
    const d = deps([
      { type: "file", path: "/p/a.ts", replacements: 2, edits: [], done: 1, total: 2 },
      { type: "failed", path: "/p/b.ts", message: "read-only", edits: [], done: 2, total: 2 },
      { type: "done", summary },
    ]);
    const progress = vi.fn();
    const targets = [{ path: "/p/a.ts", only: null }];
    const run = startReplace(
      { query: q, replacement: "bar", preserveCase: true, targets },
      { onProgress: progress },
      d,
    );
    await expect(run.result).resolves.toEqual(summary);
    expect(d.synced).toHaveBeenCalledWith(["/p/a.ts"]);
    expect(d.start).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ preserveCase: true, targets }),
      expect.any(Function),
    );
    expect(progress).toHaveBeenLastCalledWith({
      done: 2,
      total: 2,
      replacements: 2,
      failures: [{ path: "/p/b.ts", message: "read-only" }],
    });
  });

  it("Replace All past the limit syncs every editor and skips excluded or replaced usages", async () => {
    const d = deps([]);
    const marks = { excluded: new Set(["/p/a.ts:0:0"]), done: new Set(["/p/a.ts:2:0"]) };
    const targets = skipTargets(marks);
    expect(targets).toEqual([
      {
        path: "/p/a.ts",
        skip: [
          { line: 0, col: 0 },
          { line: 2, col: 0 },
        ],
      },
    ]);
    expect(skipTargets(NO_MARKS)).toEqual([]);
    await startReplace({ query: q, replacement: "x", preserveCase: false, targets, allInScope: true }, undefined, d)
      .result;
    expect(d.synced).toHaveBeenCalledWith(null);
  });

  it("cancel goes to the backend request", async () => {
    const d = deps([]);
    const run = startReplace({ query: q, replacement: "x", preserveCase: false, targets: [] }, undefined, d);
    run.cancel();
    expect(d.cancel).toHaveBeenCalledWith(7);
    await expect(run.result).resolves.toMatchObject({ cancelled: true });
  });

  it("reports edits from completed files and buffers still edited after a save failure", async () => {
    const edits = [edit([0, 0], [0, 3], "bar\nabc")];
    const summary = { files: 1, replacements: 1, failed: 2, unsaved: 0, cancelled: true, elapsedMs: 1 };
    const d = deps([
      { type: "file", path: "/p/a.ts", edits, replacements: 1, done: 1, total: 4 },
      { type: "failed", path: "/p/b.ts", message: "read-only", edits: [], done: 2, total: 4 },
      { type: "failed", path: "/p/c.ts", edits, message: "could not save", done: 3, total: 4 },
      { type: "done", summary },
    ]);
    const onApplied = vi.fn();
    const run = startReplace({ query: q, replacement: "bar", preserveCase: false, targets: [] }, { onApplied }, d);
    await expect(run.result).resolves.toEqual(summary);
    expect(onApplied.mock.calls).toEqual([[{ path: "/p/a.ts", edits }], [{ path: "/p/c.ts", edits }]]);
  });
});

describe("replace previews", () => {
  it("preserve case and regex groups in the inline preview", () => {
    expect(preserveCase("FOO", "bar")).toBe("BAR");
    expect(preserveCase("Foo", "bar")).toBe("Bar");
    expect(preserveCase("foo", "Bar")).toBe("bar");
    expect(
      previewReplacement("Foo1", { pattern: "foo(\\d)", isRegex: true, caseSensitive: false }, "bar$1", true),
    ).toBe("Bar1");
  });

  it.each([
    ["link", "URL", "url"],
    ["Link", "URL", "Url"],
    ["LINK", "URL", "URL"],
    ["GitHub", "GH", "GH"],
    ["MAX link", "MAX URL", "MAX URL"],
    ["Link ID", "URL ID", "URL ID"],
    ["LINK链接", "URL", "URL"],
    ["link链接", "URL", "url"],
    ["link", "URL Nº", "url nº"],
    ["x", "ID", "id"],
    ["L", "URL", "URL"],
    ["link", "MAX_SIZE_2", "max_size_2"],
    ["Link", "_URL", "_Url"],
    ["link", "É2É", "é2é"],
    ["link", "myURL", "myURL"],
    ["Link", "myURL", "MyURL"],
    ["link", "X", "x"],
    ["123", "URL", "URL"],
    ["链接", "URL", "URL"],
  ])("preserve case of %s replaced with %s", (found, replacement, expected) => {
    expect(preserveCase(found, replacement)).toBe(expected);
  });

  it("unified line preview of the edits", () => {
    const before = "a\nfoo x foo\nb\nfoo";
    const edits = [
      { range: { start: { line: 1, col: 0 }, end: { line: 1, col: 3 } }, new_text: "bar" },
      { range: { start: { line: 1, col: 6 }, end: { line: 1, col: 9 } }, new_text: "q\nq" },
      { range: { start: { line: 3, col: 0 }, end: { line: 3, col: 3 } }, new_text: "z" },
    ];
    expect(replacePreviewLines(before, edits)).toEqual([
      { kind: "same", line: 0, text: "a" },
      { kind: "del", line: 1, text: "foo x foo" },
      { kind: "add", line: 1, text: "bar x q" },
      { kind: "add", line: 2, text: "q" },
      { kind: "same", line: 2, text: "b" },
      { kind: "del", line: 3, text: "foo" },
      { kind: "add", line: 4, text: "z" },
    ]);
  });
});

describe("mayMatchLineBreak", () => {
  it("tells patterns whose matches can span lines (#4082)", () => {
    expect(mayMatchLineBreak("JOIN\\nTARGET", true)).toBe(true);
    expect(mayMatchLineBreak("a\\s+b", true)).toBe(true);
    expect(mayMatchLineBreak("[^x]", true)).toBe(true);
    expect(mayMatchLineBreak("JOIN.TARGET", true)).toBe(false);
    expect(mayMatchLineBreak("JOIN\nTARGET", false)).toBe(true);
    expect(mayMatchLineBreak("a\\nb", false)).toBe(false);
  });
});
