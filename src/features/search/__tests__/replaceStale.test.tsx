import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { MenuItem } from "@/ui";
import type { LineMatch, ReplaceEvent, ReplaceTarget, SearchQuery } from "@/platform/ipc";

/** The files on the "backend", and what it replaced in them. */
const disk = new Map<string, string[]>();
const written: string[] = [];
const notify = vi.fn();
let beforeReply: (() => Promise<void> | void) | null = null;
/** Runs between a replace being asked for and its writing. */
let beforeWrite: (() => Promise<void>) | null = null;
let doneAfterReply = 0;
/** Runs between a search reading the files and its results. */
let beforeResults: (() => Promise<void>) | null = null;
let limitHit = false;
/** Runs while a confirmation is open; then it is accepted. */
let whileAsked: (() => Promise<void> | void) | null = null;
let asked = 0;
let menu: MenuItem[] = [];

const matchesOf = (lines: readonly string[], pattern: string): LineMatch[] =>
  lines.flatMap((text, line) => {
    const starts = [...text.matchAll(new RegExp(pattern.replace("(", "\\("), "g"))].map((m) => m.index);
    // A very long line comes in parts.
    if (text.length > 500)
      return starts.map((start) => ({
        line,
        text: text.slice(start, start + 100),
        ranges: [[0, pattern.length] as [number, number]],
        textOffset: start,
      }));
    const ranges = starts.map((start): [number, number] => [start, start + pattern.length]);
    return ranges.length ? [{ line, text, ranges, textOffset: 0 }] : [];
  });

/** As the backend does: only where the result still is what was found. */
function check(query: SearchQuery, { path, only, found }: ReplaceTarget) {
  const row = (rows: LineMatch[], p: { line: number; col: number }) =>
    rows.find((m) => m.line === p.line && m.ranges.some(([start]) => m.textOffset + start === p.col));
  const now = matchesOf(disk.get(path)!, query.pattern);
  const there = (p: { line: number; col: number }) =>
    !found?.some((m) => m.line === p.line) || row(found, p)?.text === row(now, p)?.text;
  const kept = only!.filter(there);
  return { kept: kept.filter((p) => row(now, p)), skipped: only!.length - kept.length };
}

vi.mock(import("@/platform/textSearch"), async (orig) => ({
  ...(await orig()),
  streamSearch: async (_id, query, onFile) => {
    const files = [...disk].map(([path, lines]) => [path, [...lines]] as const);
    await beforeResults?.();
    for (const [path, lines] of files) {
      const matches = matchesOf(lines, query.pattern);
      if (matches.length) onFile({ path, relPath: path.slice(3), matches });
    }
    return { files: 1, matches: 1, limitHit, cancelled: false, elapsedMs: 1 };
  },
}));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (e: unknown) => void = () => {};
  },
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (result: unknown) => result,
    commands: {
      ...real.commands,
      searchValidate: async () => null,
      replacePreview: async () => ({ before: "", after: "", edits: [] }),
      replaceInFiles: async (
        _id: number,
        query: SearchQuery,
        replacement: string,
        _case: boolean,
        targets: ReplaceTarget[],
        allInScope: boolean,
        channel: { onmessage: (e: ReplaceEvent) => void },
      ) => {
        const summary = {
          files: 0,
          replacements: 0,
          failed: 0,
          unsaved: 0,
          skipped: 0,
          cancelled: false,
          elapsedMs: 1,
        };
        await beforeWrite?.();
        // Past the limit, a file with two names is replaced in once.
        const files = new Map([...disk].map(([path, lines]) => [lines, path]));
        const all = [...files].map(([lines, path]): ReplaceTarget => {
          const skip = targets.find((t) => t.path === path)?.skip ?? [];
          const at = matchesOf(lines, query.pattern).flatMap((m) =>
            m.ranges.map(([start]) => ({ line: m.line, col: m.textOffset + start })),
          );
          return { path, only: at.filter((p) => !skip.some((s) => s.line === p.line && s.col === p.col)) };
        });
        for (const target of allInScope ? all : targets) {
          const { kept, skipped } = check(query, target);
          const lines = disk.get(target.path)!;
          for (const p of kept.toSorted((a, b) => b.line - a.line || b.col - a.col)) {
            const line = lines[p.line]!;
            written.push(line);
            const now = line.slice(0, p.col) + replacement + line.slice(p.col + query.pattern.length);
            lines.splice(p.line, 1, ...now.split("\n"));
          }
          const edits = kept.map((p) => ({
            range: { start: p, end: { line: p.line, col: p.col + query.pattern.length } },
            new_text: replacement,
          }));
          channel.onmessage({ type: "file", path: target.path, replacements: kept.length, edits, done: 1, total: 1 });
          summary.files += kept.length ? 1 : 0;
          summary.replacements += kept.length;
          summary.skipped += skipped;
        }
        await beforeReply?.();
        const done = () => channel.onmessage({ type: "done", summary });
        if (doneAfterReply) setTimeout(done, doneAfterReply);
        else done();
        return null;
      },
    },
  };
});
vi.mock(import("@/workbench/contributions"), async (orig) => ({
  ...(await orig()),
  notifications: () => ({ notify }) as never,
}));
vi.mock(import("@/workbench/messages"), async (orig) => ({
  ...(await orig()),
  confirm: async () => {
    asked++;
    await whileAsked?.();
    return true as never;
  },
}));
vi.mock(import("@/ui"), async (orig) => ({
  ...(await orig()),
  showContextMenu: (_e: unknown, items: MenuItem[]) => void (menu = items),
}));

const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { FindInFilesOverlay } = await import("../find/FindInFiles");
const { FindToolWindow } = await import("../find/FindToolWindow");
const { hideFindPopup, runFindPopupCommand, showFindPopup, useFindPopup } = await import("../find/store");
const { disposeFindWindow, openInFindWindow, rerunActiveFindTab, useFindViewOptions, useFindMarks } =
  await import("../find/windowStore");
const { SEARCH_AGAIN_NOTICE } = await import("../find/replaceFlow");

const PATH = "/p/a.txt";
/** In steps: what a render schedules runs in the next one. */
const settle = async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other
  for (let i = 0; i < 4; i++) await act(() => vi.advanceTimersByTimeAsync(100));
};
const titles = () => notify.mock.calls.map(([n]) => (n as { title: string }).title);

beforeEach(() => {
  vi.useFakeTimers();
  disk.clear();
  disk.set(PATH, ["price(1)", "price(2)", "price(3)"]);
  written.length = 0;
  notify.mockClear();
  beforeReply = null;
  beforeWrite = null;
  doneAfterReply = 0;
  beforeResults = null;
  limitHit = false;
  whileAsked = null;
  asked = 0;
  localStorage.clear();
});

afterEach(() => vi.useRealTimers());

describe("Replace in the popup after the file changed", () => {
  const field = () => screen.getByLabelText("Text to find");
  const rows = () => within(screen.getByRole("listbox", { name: "Matches" })).getAllByRole("option");
  const selected = () => rows().filter((o) => o.getAttribute("aria-selected") === "true");
  const enter = () => fireEvent.keyDown(field(), { key: "Enter" });

  async function open(replacement = "cost") {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "price" }));
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: replacement } });
    await settle();
  }

  afterEach(() => {
    act(() => {
      hideFindPopup();
      useFindPopup.setState({ pattern: "", replacement: "" });
    });
  });

  const button = (name: string) => screen.getByRole("button", { name });
  const replaceAll = () => fireEvent.click(button("Replace All"));

  it.each([
    ["added above", ["// new", "price(1)", "price(2)", "price(3)"]],
    ["removed above", ["price(2)", "price(3)"]],
    ["changed", ["price(1)", "price(20)", "price(3)"]],
    ["removed", ["price(1)", "price(3)"]],
  ])("a line %s: skips it and stays there, then lists what is there now", async (_name, now) => {
    await open();
    fireEvent.click(rows()[1]!, { detail: 1 });
    disk.set(PATH, [...now]);
    enter();
    await settle();
    expect(titles()).toEqual(["Replaced 0 occurrences in 0 files, 1 skipped because the file changed"]);
    expect(selected().map((o) => o.textContent)).toEqual([expect.stringContaining("price(2)")]);
    // Asked again it only searches, and selects nothing: ↵ has nothing to replace.
    for (const _ of [1, 2]) {
      enter();
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
      expect(titles().slice(1)).toEqual([SEARCH_AGAIN_NOTICE.title]);
      expect(selected()).toEqual([]);
      expect(button("Replace")).toBeDisabled();
    }
    expect(rows()).toHaveLength(now.filter((line) => line.startsWith("price")).length);
    expect(disk.get(PATH)).toEqual(now);
    act(() => void runFindPopupCommand("previousResult"));
    enter();
    await settle();
    expect(written).toEqual(["price(3)"]);
  });

  it("selects the first result of another search after a skip", async () => {
    await open();
    disk.set(PATH, ["price(10)", "price(2)", "price(3)"]);
    enter();
    await settle();
    fireEvent.change(field(), { target: { value: "price(" } });
    await settle();
    expect(selected().map((o) => o.textContent)).toEqual([expect.stringContaining("price(10)")]);
  });

  const allKey = { key: "Enter", altKey: true, shiftKey: true };
  it.each([
    ["↵", enter],
    ["Replace", () => fireEvent.click(button("Replace"))],
    ["Replace All", replaceAll],
    ["⇧⌥↵", () => fireEvent.keyDown(field(), allKey)],
    ["⌥A", () => fireEvent.keyDown(field(), { key: "a", code: "KeyA", altKey: true })],
  ])("%s writes nothing at lines moved by a replacement that skipped", async (_name, again) => {
    disk.set(PATH, ["price()", "price()", "price()", "price(3)"]);
    await open("x\ny");
    fireEvent.click(rows()[0]!, { detail: 1 });
    fireEvent.click(rows()[3]!, { detail: 1, metaKey: true });
    disk.set(PATH, ["price()", "price()", "price()", "price(30)"]);
    enter();
    await settle();
    // What was on the second line is where the third was, and reads the same.
    const after = ["x", "y()", "price()", "price()", "price(30)"];
    expect(disk.get(PATH)).toEqual(after);
    fireEvent.click(rows()[2]!, { detail: 1 });
    again();
    again();
    await settle();
    expect(disk.get(PATH)).toEqual(after);
    expect(titles().slice(1)).toEqual([SEARCH_AGAIN_NOTICE.title]);
    expect(selected()).toEqual([]);
  });

  it("searches again when a search is running as a replacement that skipped ends", async () => {
    await open("x\ny");
    fireEvent.click(rows()[0]!, { detail: 1 });
    fireEvent.click(rows()[2]!, { detail: 1, metaKey: true });
    disk.set(PATH, ["price(1)", "price(2)", "price(30)"]);
    // That search reads the file before the replacement.
    beforeResults = () => new Promise((r) => setTimeout(r, 300));
    beforeWrite = async () => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: ["/p"] });
      await new Promise((r) => setTimeout(r, 400));
    };
    enter();
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    for (const _ of [1, 2, 3, 4]) await settle();
    expect(disk.get(PATH)).toEqual(["x", "y(1)", "price(2)", "price(30)"]);
    expect(rows().map((o) => o.textContent)).toEqual([
      expect.stringContaining("price(2)"),
      expect.stringContaining("price(30)"),
    ]);
  });

  it("shows no replace preview of outdated results", async () => {
    await open();
    fireEvent.click(screen.getByRole("checkbox", { name: "Preview" }));
    await settle();
    expect(screen.getByRole("region", { name: "Replace preview" })).toBeInTheDocument();
    disk.set(PATH, ["", "price(1)", "price(2)", "price(3)"]);
    enter();
    await settle();
    expect(screen.queryByRole("region", { name: "Replace preview" })).toBeNull();
  });

  const long = (a: string, b: string) => `${a}(1)${"-".repeat(600)}${b}(2)`;
  it.each([
    ["contains the search text", ["price(1)", "price(2)", "price(3)"], ["priceX(1)", "priceX(2)", "price(30)"]],
    ["reads like another line", ["price(1)", "priceX(1)", "price(3)"], ["priceX(1)", "priceXX(1)", "price(30)"]],
    ["is on a line with others", ["price price", "price", "price(3)"], ["priceX priceX", "priceX", "price(30)"]],
    ["is on a very long line", [long("price", "price"), "price(3)"], [long("priceX", "priceX"), "price(30)"]],
  ])("replaces nothing twice when what it wrote %s", async (_name, before, after) => {
    disk.set(PATH, [...before]);
    await open("priceX");
    // One on its own first, for the rows that go by position from then on.
    fireEvent.click(rows()[1]!, { detail: 1 });
    enter();
    await settle();
    const lines = disk.get(PATH)!;
    lines[lines.length - 1] = "price(30)";
    for (const again of [replaceAll, enter, enter]) {
      again();
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
      expect(disk.get(PATH)).toEqual(after);
    }
  });

  it.each([[false], [true]])("replaces once in a file listed under two names (limit hit: %j)", async (hit) => {
    limitHit = hit;
    disk.set("/p/link.txt", disk.get(PATH)!);
    await open("priceX");
    replaceAll();
    await settle();
    // Past the limit all is replaced, so the popup is closed and ↵ has nothing to do.
    expect(screen.queryByLabelText("Text to find") === null).toBe(hit);
    if (!hit) enter();
    await settle();
    expect(disk.get(PATH)).toEqual(["priceX(1)", "priceX(2)", "priceX(3)"]);
  });

  it("searches again before Replace All past the search's limit", async () => {
    limitHit = true;
    await open("priceX");
    fireEvent.click(rows()[0]!, { detail: 1 });
    fireEvent.click(rows()[1]!, { detail: 1, shiftKey: true });
    disk.set(PATH, ["price(1)", "price(20)", "price(3)"]);
    enter();
    await settle();
    const after = ["priceX(1)", "price(20)", "price(3)"];
    expect(disk.get(PATH)).toEqual(after);
    replaceAll();
    await settle();
    expect(asked).toBe(0);
    expect(disk.get(PATH)).toEqual(after);
    expect(titles().at(-1)).toBe(SEARCH_AGAIN_NOTICE.title);
    expect(rows().map((o) => o.textContent)).toContainEqual(expect.stringContaining("price(20)"));
    // The results are current: asked again, it replaces.
    replaceAll();
    await settle();
    expect(disk.get(PATH)).toEqual(["priceXX(1)", "priceX(20)", "priceX(3)"]);
  });

  it("waits for the summary when it arrives after the reply", async () => {
    await open();
    disk.set(PATH, ["", "price(1)", "price(2)", "price(3)"]);
    doneAfterReply = 100;
    enter();
    await settle();
    expect(titles()).toEqual(["Replaced 0 occurrences in 0 files, 1 skipped because the file changed"]);
  });

  it("goes on to the next result when nothing changed", async () => {
    await open();
    enter();
    await settle();
    enter();
    await settle();
    expect(written).toEqual(["price(1)", "price(2)"]);
    expect(titles()).toEqual(["Replaced 1 occurrence in 1 file", "Replaced 1 occurrence in 1 file"]);
  });

  it("replaces each match of a very long line once", async () => {
    disk.set(PATH, [long("price", "price")]);
    await open("priceX");
    fireEvent.click(rows()[1]!, { detail: 1 });
    enter();
    await settle();
    replaceAll();
    await settle();
    expect(disk.get(PATH)).toEqual([long("priceX", "priceX")]);
  });
});

describe("Replace in the Find tool window after the file changed", () => {
  const query: SearchQuery = {
    pattern: "price",
    isRegex: false,
    caseSensitive: true,
    wholeWord: false,
    include: [],
    exclude: [],
    scope: { kind: "project" },
    maxMatches: 0,
  };
  // A row shows the match and what replaces it.
  const row = (n: number) => screen.getByRole("treeitem", { name: new RegExp(`\\(${n}\\)$`) });
  const button = (name: string) => screen.getByRole("button", { name });

  async function open(replacement = "cost") {
    useFindViewOptions.setState({ preview: false, groupByDirectory: false });
    openInFindWindow(query, "price", { replacement });
    render(<FindToolWindow />);
    await settle();
  }

  afterEach(() => {
    act(disposeFindWindow);
    useFindMarks.setState({ byTab: {} });
  });

  const openMenu = () => fireEvent.contextMenu(screen.getAllByRole("treeitem", { selected: true })[0]!);
  /** Replace Selected of the open context menu. */
  const chooseReplace = () =>
    act(() => (menu.find((i) => "id" in i && i.id === "replace") as { run: () => void }).run());

  it.each([
    ["the button", () => fireEvent.click(button("Replace Selected"))],
    ["the menu", () => (openMenu(), chooseReplace())],
  ])("skips, then lists what is there now with nothing selected (%s)", async (_name, replaceSelected) => {
    await open();
    fireEvent.mouseDown(row(2), { button: 0 });
    // At the second line is the first match now.
    disk.set(PATH, ["", "price(1)", "price(2)", "price(30)"]);
    replaceSelected();
    await settle();
    expect(titles()).toEqual(["Replaced 0 occurrences in 0 files, 1 skipped because the file changed"]);
    expect(row(30)).toBeInTheDocument();
    expect(screen.queryAllByRole("treeitem", { selected: true })).toEqual([]);
    expect(button("Replace Selected")).toBeDisabled();
    expect(written).toEqual([]);
    fireEvent.mouseDown(row(2), { button: 0 });
    replaceSelected();
    await settle();
    expect(written).toEqual(["price(2)"]);
  });

  it("never replaces what is excluded when its own replacements moved it", async () => {
    disk.set(PATH, ["price()", "price()", "price()", "price(3)"]);
    await open("x\ny");
    const second = screen.getAllByRole("treeitem", { name: /\(\)$/ })[1]!;
    fireEvent.mouseDown(second, { button: 0 });
    fireEvent.keyDown(second, { key: "Backspace" });
    disk.set(PATH, ["price()", "price()", "price()", "price(30)"]);
    fireEvent.click(button("Replace All"));
    await settle();
    expect(disk.get(PATH)).toEqual(["x", "y()", "price()", "x", "y()", "price(30)"]);
    fireEvent.click(button("Replace All"));
    await settle();
    expect(disk.get(PATH)).toEqual(["x", "y()", "price()", "x", "y()", "x", "y(30)"]);
  });

  it("keeps what is excluded among the replaced lines after a skip", async () => {
    await open("price2");
    disk.set(PATH, ["price(1)", "price(2)", "price(30)"]);
    fireEvent.click(button("Replace All"));
    await settle();
    fireEvent.mouseDown(row(2), { button: 0 });
    fireEvent.keyDown(row(2), { key: "Backspace" });
    for (const _ of [1, 2]) {
      fireEvent.click(button("Replace All"));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
    }
    expect(disk.get(PATH)![1]).toBe("price2(2)");
  });

  it("keeps what is excluded after a skip that wrote nothing", async () => {
    disk.set(PATH, ["price(1)", "x", "price(2)", "price(3)"]);
    await open();
    fireEvent.mouseDown(row(1), { button: 0 });
    disk.set(PATH, ["", "price(1)", "x", "price(2)", "price(3)"]);
    fireEvent.click(button("Replace Selected"));
    await settle();
    fireEvent.mouseDown(row(3), { button: 0 });
    fireEvent.keyDown(row(3), { key: "Backspace" });
    for (const _ of [1, 2]) {
      fireEvent.click(button("Replace All"));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
    }
    expect(disk.get(PATH)).toEqual(["", "cost(1)", "x", "cost(2)", "price(3)"]);
  });

  it("moves what is excluded when a search is running as a replacement that skipped ends", async () => {
    await open("a\ncost");
    fireEvent.mouseDown(row(2), { button: 0 });
    fireEvent.keyDown(row(2), { key: "Backspace" });
    disk.set(PATH, ["price(1)", "price(2)", "price(30)"]);
    beforeResults = () => new Promise((r) => setTimeout(r, 50));
    beforeReply = rerunActiveFindTab;
    fireEvent.click(button("Replace All"));
    await settle();
    expect(row(30)).toBeInTheDocument();
    fireEvent.click(button("Replace All"));
    await settle();
    expect(disk.get(PATH)).toEqual(["a", "cost(1)", "price(2)", "a", "cost(30)"]);
  });

  it("replaces what was listed when it asked, also when the search ran again meanwhile", async () => {
    disk.set(PATH, ["price(1)"]);
    await open();
    whileAsked = async () => {
      disk.set(PATH, ["price(99)"]);
      rerunActiveFindTab();
      await new Promise((r) => setTimeout(r, 100));
    };
    fireEvent.click(button("Replace All"));
    await settle();
    expect(row(99)).toBeInTheDocument();
    expect(written).toEqual([]);
  });

  it("replaces what was listed when the menu opened, also when the search ran again meanwhile", async () => {
    await open();
    fireEvent.mouseDown(row(2), { button: 0 });
    openMenu();
    disk.set(PATH, ["", "price(1)", "price(2)", "price(30)"]);
    act(rerunActiveFindTab);
    await settle();
    expect(row(30)).toBeInTheDocument();
    chooseReplace();
    await settle();
    expect(written).toEqual([]);
  });

  it("selects nothing after a skip, also when a search ran during the replacement", async () => {
    disk.set(PATH, ["price(1)", "price(2)", "price(3)"]);
    await open("a\nprice");
    fireEvent.mouseDown(row(3), { button: 0 });
    disk.set(PATH, ["price(10)", "price(2)", "price(3)"]);
    beforeReply = async () => {
      rerunActiveFindTab();
      await new Promise((r) => setTimeout(r, 50));
    };
    fireEvent.click(button("Replace All"));
    await settle();
    expect(titles()).toEqual(["Replaced 2 occurrences in 1 file, 1 skipped because the file changed"]);
    // At the third line is the second match now.
    expect(screen.queryAllByRole("treeitem", { selected: true })).toEqual([]);
    expect(button("Replace Selected")).toBeDisabled();
  });

  it("keeps what is excluded after a search that ran during a replacement that skipped", async () => {
    disk.set(PATH, ["price(1)", "price(2)", "price(3)", "price(4)"]);
    await open("a\ncost");
    fireEvent.mouseDown(row(1), { button: 0 });
    fireEvent.mouseDown(row(4), { button: 0, metaKey: true });
    disk.set(PATH, ["price(1)", "price(2)", "price(3)", "price(40)"]);
    beforeReply = async () => {
      rerunActiveFindTab();
      await new Promise((r) => setTimeout(r, 50));
    };
    fireEvent.click(button("Replace Selected"));
    await settle();
    beforeReply = null;
    fireEvent.mouseDown(row(3), { button: 0 });
    fireEvent.keyDown(row(3), { key: "Backspace" });
    for (const _ of [1, 2]) {
      fireEvent.click(button("Replace All"));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
    }
    expect(disk.get(PATH)).toEqual(["a", "cost(1)", "a", "cost(2)", "price(3)", "a", "cost(40)"]);
  });
});
