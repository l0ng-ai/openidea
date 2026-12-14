import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileMatches, SearchQuery } from "@/platform/ipc";
import type { FindTab } from "../find/windowStore";
import type { ReplaceMarks } from "../find/replaceFlow";

const save = vi.fn(async (_options?: unknown): Promise<string | null> => "/tmp/find.txt");
const writeDesktopText = vi.fn(async (_path: string, _text: string) => {});
const notify = vi.fn();
vi.mock(import("@/platform/dialog"), async (importOriginal) => ({ ...(await importOriginal()), save }));
vi.mock(import("@/platform/desktopFiles"), async (importOriginal) => ({
  ...(await importOriginal()),
  writeDesktopText,
}));
vi.mock(import("@/workbench/contributions"), async (importOriginal) => ({
  ...(await importOriginal()),
  notifications: () => ({ notify }) as never,
}));

const { buildFindTree } = await import("../find/findTree");
const { canExportFind, exportFindToTextFile, findReportText, setFindMarks, useFindMarks } =
  await import("../find/findExport");
const { toggleExcluded } = await import("../find/replaceFlow");
const { disposeFindWindow, useFindWindow } = await import("../find/windowStore");

const query: SearchQuery = {
  pattern: "total",
  isRegex: false,
  caseSensitive: false,
  wholeWord: false,
  include: [],
  exclude: [],
  scope: { kind: "project" },
  maxMatches: 100,
};

const file = (rel: string, matches: FileMatches["matches"]): FileMatches => ({
  path: `/p/${rel}`,
  relPath: rel,
  matches,
});

const line = (
  lineNo: number,
  text: string,
  ranges: Array<[number, number]> = [[0, text.length]],
): FileMatches["matches"][number] => ({
  line: lineNo,
  text,
  ranges,
  textOffset: 0,
});

function files(): FileMatches[] {
  return [
    file("src/cart/cart.ts", [line(11, "    return total;", [[11, 16]]), line(3, "total = 0;", [[0, 5]])]),
    file("main.ts", [line(0, "print(total)", [[6, 11]])]),
  ];
}

const NO_MARKS: ReplaceMarks = { excluded: new Set(), done: new Set() };

/** A tab with the finished results; no IPC (the deps never start a search). */
function tab(over: Partial<FindTab> = {}): FindTab {
  const result: FindTab = {
    id: 42,
    title: "total",
    query,
    replacement: null,
    state: {
      status: "done",
      query,
      stale: false,
      files: files(),
      matchCount: 3,
      summary: null,
      error: null,
    },
    ...over,
  };
  return result;
}

function show(t: FindTab) {
  useFindWindow.setState({ tabs: [t], active: t.id });
}

afterEach(() => {
  disposeFindWindow();
  useFindMarks.setState({ byTab: {} });
  save.mockClear();
  writeDesktopText.mockReset();
  notify.mockClear();
});

describe("findReportText", () => {
  it("writes the tab as shown: title, summary, files with their folder and 1-based lines", () => {
    const t = tab();
    expect(findReportText(t, buildFindTree(t.state.files), NO_MARKS)).toBe(
      [
        "total",
        "3 matches in 2 files",
        "    main.ts  (1 match)",
        "        1  print(total)",
        "    cart.ts  src/cart  (2 matches)",
        "        12  return total;",
        "        4  total = 0;",
        "",
      ].join("\n"),
    );
  });

  it("uses single plural forms and covers a limit-hit summary", () => {
    const t = tab({
      title: "needle",
      state: {
        status: "done",
        query,
        stale: false,
        files: [file("a.ts", [line(0, "needle")])],
        matchCount: 1,
        summary: { files: 1, matches: 1, limitHit: true, cancelled: false, elapsedMs: 1 },
        error: null,
      },
    });
    expect(findReportText(t, buildFindTree(t.state.files), NO_MARKS)).toBe(
      ["needle", "1 match in 1 file", "    a.ts  (1 match)", "        1  needle", ""].join("\n"),
    );
  });

  it("counts every occurrence on a matching line and writes the line once", () => {
    const roots = buildFindTree([
      file("sample.txt", [
        line(0, "foo foo foo", [
          [0, 3],
          [4, 7],
          [8, 11],
        ]),
      ]),
    ]);
    expect(findReportText(tab({ title: "foo" }), roots, NO_MARKS)).toBe(
      ["foo", "3 matches in 1 file", "    sample.txt  (3 matches)", "        1  foo foo foo", ""].join("\n"),
    );
  });

  it("counts only included occurrences on a partially excluded line", () => {
    const f = file("sample.txt", [
      line(0, "foo foo", [
        [0, 3],
        [4, 7],
      ]),
    ]);
    const marks = toggleExcluded(NO_MARKS, [{ key: "first", path: f.path, starts: [{ line: 0, col: 0 }] }]);
    expect(findReportText(tab({ title: "foo" }), buildFindTree([f]), marks)).toBe(
      ["foo", "1 match in 1 file", "    sample.txt  (1 match)", "        1  foo foo", ""].join("\n"),
    );
  });

  it("drops fully excluded files and match lines", () => {
    const t = tab();
    const roots = buildFindTree(t.state.files);
    const marks = toggleExcluded(NO_MARKS, [
      { key: "excluded", path: "/p/src/cart/cart.ts", starts: [{ line: 11, col: 11 }] },
    ]);
    expect(findReportText(t, roots, marks)).toBe(
      [
        "total",
        "2 matches in 2 files",
        "    main.ts  (1 match)",
        "        1  print(total)",
        "    cart.ts  src/cart  (1 match)",
        "        4  total = 0;",
        "",
      ].join("\n"),
    );
  });

  it("writes only the summary when nothing is left", () => {
    const t = tab({ state: { ...tab().state, files: [], matchCount: 0 } });
    expect(findReportText(t, buildFindTree(t.state.files), NO_MARKS)).toBe("total\n0 matches in 0 files\n");
  });
});

describe("exportFindToTextFile", () => {
  it("saves the active tab to the picked file, named after the tab", async () => {
    show(tab());
    expect(canExportFind()).toBe(true);
    await exportFindToTextFile();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "total.txt",
        filters: [{ name: "Text file", extensions: ["txt"] }],
      }),
    );
    expect(writeDesktopText).toHaveBeenCalledWith(
      "/tmp/find.txt",
      [
        "total",
        "3 matches in 2 files",
        "    main.ts  (1 match)",
        "        1  print(total)",
        "    cart.ts  src/cart  (2 matches)",
        "        12  return total;",
        "        4  total = 0;",
        "",
      ].join("\n"),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it("writes nothing when the dialog is cancelled", async () => {
    show(tab());
    save.mockResolvedValueOnce(null);
    await exportFindToTextFile();
    expect(writeDesktopText).not.toHaveBeenCalled();
  });

  it("reports a failed write", async () => {
    show(tab());
    writeDesktopText.mockRejectedValueOnce(new Error("disk full"));
    await exportFindToTextFile();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot export the results", body: "disk full" }),
    );
  });

  it("is unavailable while searching or with no matches left", async () => {
    expect(canExportFind()).toBe(false);
    show(tab({ id: 43, state: { ...tab().state, status: "searching" } }));
    expect(canExportFind()).toBe(false);
    show(tab({ id: 44, state: { ...tab().state, files: [], matchCount: 0 } }));
    expect(canExportFind()).toBe(false);
    await exportFindToTextFile();
    expect(save).not.toHaveBeenCalled();
  });

  it("remembers exclusions per tab", () => {
    const t = tab({ id: 45 });
    show(t);
    setFindMarks(
      t.id,
      toggleExcluded(NO_MARKS, [
        { key: "excluded", path: "/p/src/cart/cart.ts", starts: [{ line: 11, col: 11 }] },
        { key: "excluded", path: "/p/main.ts", starts: [{ line: 0, col: 6 }] },
      ]),
    );
    expect(canExportFind()).toBe(true);
    expect(writeDesktopText).not.toHaveBeenCalled();
  });
});

describe("action registration", () => {
  it("registers find.exportToTextFile when the Find tool window is active", async () => {
    const { getAction } = await import("@/platform/actions");
    const { setContext } = await import("@/platform/context");
    const { activate } = await import("../index");
    const dispose = activate();
    setContext("projectOpen", true);
    setContext("activeToolWindow", "find");
    expect(getAction("find.exportToTextFile")).toMatchObject({
      id: "find.exportToTextFile",
      title: "Export to Text File…",
      category: "Find",
    });
    dispose?.();
    setContext("projectOpen", false);
    setContext("activeToolWindow", null);
  });
});
