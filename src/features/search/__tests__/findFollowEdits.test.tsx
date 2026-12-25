import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { undo } from "@codemirror/commands";
import type { MemoryBackend } from "@/editor/core/backend";
import { deleteLine } from "@/editor/core/cm/editing";
import type { LineMatch, ReplaceEvent, ReplaceTarget, SearchQuery } from "@/platform/ipc";
import { openTestEditor } from "@/test/editorController";

const PATH = "/p/a.ts";
let editor: Awaited<ReturnType<typeof openTestEditor>>;
/** What Replace changed: the line it was on, and that line before. */
const replaced: string[] = [];
let limitHit = false;
/** Runs between a search reading the file and its results. */
let beforeResults: (() => void) | null = null;

const backend = () => editor.controller.manager.backend as MemoryBackend;
const backendDoc = () => [...backend().docs.values()].find((d) => d.path === PATH);

function matchesOf(text: string, { pattern, isRegex }: SearchQuery): LineMatch[] {
  const regex = new RegExp(isRegex ? pattern : pattern.replace(/[()]/g, "\\$&"), "g");
  return text.split("\n").flatMap((line, i) => {
    const ranges = [...line.matchAll(regex)].map((m): [number, number] => [m.index, m.index + m[0].length]);
    return ranges.length ? [{ line: i, text: line, ranges, textOffset: 0 }] : [];
  });
}

/** As the backend does: a match is replaced only where its line still reads as it was found. */
function replaceIn(query: SearchQuery, replacement: string, target: ReplaceTarget | undefined, all: boolean) {
  const doc = backendDoc()!;
  const lines = doc.text.split("\n");
  const starts = matchesOf(doc.text, query).flatMap((m) =>
    m.ranges.map(([a, b]) => ({ line: m.line, col: a, end: b })),
  );
  const has = (list: readonly { line: number; col: number }[] | null | undefined, p: { line: number; col: number }) =>
    !!list?.some((q) => q.line === p.line && q.col === p.col);
  const kept = starts.filter((p) => {
    if (all) return !has(target?.skip, p);
    const found = target?.found?.filter((m) => m.line === p.line);
    return has(target?.only, p) && (!found?.length || found.some((m) => m.text === lines[p.line] && m.ranges.length));
  });
  const offset = (line: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
  replaced.push(...kept.map((p) => p.line + 1 + ": " + lines[p.line]));
  backend().patch(
    doc.id,
    kept.map((p) => ({ from: offset(p.line) + p.col, to: offset(p.line) + p.end, insert: replacement })),
  );
  const edits = kept.map((p) => ({
    range: { start: { line: p.line, col: p.col }, end: { line: p.line, col: p.end } },
    new_text: replacement,
  }));
  return { edits, skipped: all ? 0 : (target?.only?.length ?? 0) - kept.length };
}

vi.mock(import("@/platform/textSearch"), async (original) => ({
  ...(await original()),
  streamSearch: async (_id, query, onFile) => {
    const { id, version, text } = backendDoc()!;
    const matches = matchesOf(text, query);
    beforeResults?.();
    await Promise.resolve();
    onFile({ path: PATH, relPath: "a.ts", matches, doc: { id, version } } as never);
    return { files: 1, matches: matches.length, limitHit, cancelled: false, elapsedMs: 0 };
  },
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: (e: unknown) => void = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (result: unknown) => result,
    commands: {
      ...real.commands,
      searchValidate: async () => null,
      syntaxFunctions: async () => [],
      replaceInFiles: async (
        _id: number,
        query: SearchQuery,
        replacement: string,
        _case: boolean,
        targets: ReplaceTarget[],
        allInScope: boolean,
        channel: { onmessage: (e: ReplaceEvent) => void },
      ) => {
        const { edits, skipped } = replaceIn(query, replacement, targets[0], allInScope);
        const n = edits.length;
        channel.onmessage({ type: "file", path: PATH, replacements: n, edits, done: 1, total: 1 });
        const summary = { files: Math.min(n, 1), replacements: n, failed: 0, unsaved: 0, skipped };
        channel.onmessage({ type: "done", summary: { ...summary, cancelled: false, elapsedMs: 0 } });
        return null;
      },
    },
  };
});
vi.mock(import("@/workbench/contributions"), async (original) => ({
  ...(await original()),
  notifications: () => ({ notify: () => {} }) as never,
}));
vi.mock(import("@/workbench/messages"), async (original) => ({
  ...(await original()),
  confirm: async () => true as never,
}));

const { FindInFilesOverlay } = await import("../find/FindInFiles");
const { FindToolWindow } = await import("../find/FindToolWindow");
const { hideFindPopup, setFindPopupPinned, showFindPopup, useFindPopup } = await import("../find/store");
const { disposeFindWindow, openInFindWindow, rerunActiveFindTab, useFindViewOptions } =
  await import("../find/windowStore");

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 120)));
const change = (from: number, to: number, insert = "") =>
  act(() => editor.view().dispatch({ changes: { from, to, insert } }));
const text = () => editor.view().state.doc.toString();

beforeEach(() => {
  replaced.length = 0;
  limitHit = false;
  beforeResults = null;
  localStorage.clear();
});

afterEach(async () => {
  cleanup();
  act(disposeFindWindow);
  editor.controller.stop();
});

describe("Find window", () => {
  const query: SearchQuery = {
    pattern: "foo",
    isRegex: false,
    wholeWord: false,
    caseSensitive: true,
    include: [],
    exclude: [],
    scope: { kind: "project" },
    maxMatches: 0,
  };
  const row = (n: number) => screen.getAllByRole("treeitem", { name: /./ }).filter((r) => r.ariaLevel !== "1")[n - 1]!;
  const button = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const select = (n: number) => fireEvent.mouseDown(row(n), { button: 0 });
  const exclude = (n: number) => {
    select(n);
    fireEvent.keyDown(row(n), { key: "Backspace" });
  };

  async function find(content: string, pattern = "foo", isRegex = false, replacement = "bar") {
    editor = await openTestEditor({ [PATH]: content });
    useFindViewOptions.setState({ preview: false, groupByDirectory: false });
    openInFindWindow({ ...query, pattern, isRegex }, pattern, { replacement });
    render(<FindToolWindow />);
    await settle();
  }

  it("opens a match at its code after lines were added above it", async () => {
    await find("one\nfoo(1)\nfoo(2)\nend");
    act(() => editor.prepend("a\nb\n"));
    fireEvent.doubleClick(row(2));
    await waitFor(() => expect(editor.atCaret()).toBe("foo(2)"));
  });

  it("replaces the selected one of lines that read the same", async () => {
    await find("foo\nfoo\nfoo\nend");
    select(2);
    act(() => editor.prepend("a\n"));
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual(["3: foo"]);
  });

  it("does not replace text pasted over a match", async () => {
    await find("foo(1)\nfoo(2)\nfoo(3)");
    select(2);
    change(7, 13, "foo(9)");
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([]);
  });

  it("replaces a match that was rewritten with all lines and typed again", async () => {
    await find("foo();\nbar();");
    select(1);
    change(0, 13, "bar();\nbaz();");
    // The rows show where it is now.
    await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
    change(0, 3, "foo");
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual(["1: foo();"]);
  });

  it("does not replace a neighbour that reads the same as a deleted match", async () => {
    await find("foo\nfoo\nfoo");
    select(2);
    change(4, 8);
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([]);
  });

  it("does not replace an empty match whose line was deleted", async () => {
    await find("a\nb\nc", "^", true);
    select(2);
    change(0, 4);
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([]);
  });

  it("keeps an excluded empty match when its line is indented", async () => {
    limitHit = true;
    await find("a\nb\nc", "^", true);
    exclude(1);
    change(0, 0, "  ");
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: b", "3: c"]);
  });

  it("does not replace the line above when the last one is deleted", async () => {
    await find("a\na", "$", true);
    select(2);
    act(() => {
      editor.view().dispatch({ selection: { anchor: 3 } });
      deleteLine(editor.view());
    });
    expect(text()).toBe("a");
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([]);
  });

  it("replaces the selected match after its line was deleted and brought back", async () => {
    await find("foo\nfoo\nfoo");
    select(2);
    act(() => {
      editor.view().dispatch({ selection: { anchor: 5 } });
      deleteLine(editor.view());
    });
    act(() => void undo(editor.view()));
    expect(text()).toBe("foo\nfoo\nfoo");
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual(["2: foo"]);
  });

  it("does not replace what was typed between the matches of a line", async () => {
    await find("foo foo");
    select(1);
    change(3, 3, "\nabc foo;");
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([]);
  });

  it.each([[false], [true]])("keeps a match excluded that now starts before it (limit hit: %j)", async (hit) => {
    limitHit = hit;
    await find("foo\nfoo", "^\\s*foo", true);
    exclude(1);
    change(0, 0, "  ");
    await settle();
    if (!hit) {
      act(rerunActiveFindTab);
      await settle();
    }
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: foo"]);
  });

  it("keeps a match excluded when it is edited around a replace that adds lines", async () => {
    await find("foo(1)\nfoo(2)\nfoo(3)", "foo", false, "x\ny");
    exclude(2);
    act(() => editor.prepend("a\n"));
    select(1);
    button("Replace Selected");
    await settle();
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: foo(1)", "5: foo(3)"]);
  });

  it.each([["foo(1)\nfoo(2)\nfoo(3)"], ["foo\nfoo\nfoo"]])(
    "replaces the selected match when a line is removed while the edits are sent (%j)",
    async (content) => {
      await find(content);
      select(2);
      backend().latency = 40;
      act(() => editor.prepend("a\n"));
      button("Replace Selected");
      change(0, 2);
      await settle();
      expect(replaced).toEqual([content.includes("(") ? "2: foo(2)" : "2: foo"]);
    },
  );

  it("keeps the same match excluded when the search runs again after an edit", async () => {
    await find("foo(1)\nfoo(2)\nfoo(3)");
    exclude(2);
    act(() => editor.prepend("a\n"));
    await settle();
    act(rerunActiveFindTab);
    await settle();
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: foo(1)", "4: foo(3)"]);
  });

  it.each([
    ["added above", 0, 0, "a\n", 3, "5: foo"],
    ["removed above", 0, 6, "", 2, "2: foo"],
  ])("selects no other match after a replace with a line %s", async (_, from, to, insert, selected, line) => {
    await find("start\nfoo\nfoo\nfoo\nend");
    select(selected);
    change(from, to, insert);
    button("Replace Selected");
    await settle();
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual([line]);
  });

  it("keeps the same match excluded when the search runs again before the backend has the edit", async () => {
    await find("a\nfoo(1)\nfoo(2)\nfoo(3)");
    exclude(3);
    backend().latency = 40;
    change(0, 2);
    act(rerunActiveFindTab);
    await settle();
    act(() => editor.prepend("a\n"));
    await settle();
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: foo(1)", "3: foo(2)"]);
  });

  it("keeps the excluded match when every match in the scope is replaced", async () => {
    limitHit = true;
    await find("foo(1)\nfoo(2)\nfoo(3)");
    exclude(2);
    act(() => editor.prepend("a\n"));
    button("Replace All");
    await settle();
    expect(replaced).toEqual(["2: foo(1)", "4: foo(3)"]);
  });

  it("opens and replaces a match when a line added before the results came is removed", async () => {
    editor = await openTestEditor({ [PATH]: "foo\nfoo\nfoo\nend" });
    beforeResults = () => editor.prepend("a\n");
    useFindViewOptions.setState({ preview: false, groupByDirectory: false });
    openInFindWindow(query, "foo", { replacement: "bar" });
    render(<FindToolWindow />);
    await settle();
    change(0, 2);
    await settle();
    fireEvent.doubleClick(row(2));
    await waitFor(() => expect(editor.view().state.selection.main.from).toBe(4));
    select(2);
    button("Replace Selected");
    await settle();
    expect(replaced).toEqual(["2: foo"]);
  });
});

describe("Find in Files popup", () => {
  const rows = () => screen.getAllByRole("option");

  async function open(content: string) {
    editor = await openTestEditor({ [PATH]: content });
    render(<FindInFilesOverlay />);
    act(() => {
      setFindPopupPinned(true);
      showFindPopup(true, { query: "foo" });
      useFindPopup.setState({ replacement: "bar" });
    });
    await waitFor(() => expect(rows().length).toBeGreaterThan(1));
    await settle();
  }

  afterEach(() => act(hideFindPopup));

  it("opens a match at its code after lines were added above it", async () => {
    await open("one\nfoo(1)\nfoo(2)\nend");
    act(() => editor.prepend("a\nb\n"));
    fireEvent.click(rows()[1]!, { detail: 2 });
    await waitFor(() => expect(editor.atCaret()).toBe("foo(2)"));
  });

  it("replaces the selected one of lines that read the same", async () => {
    await open("foo\nfoo\nfoo\nend");
    fireEvent.click(rows()[1]!, { detail: 1 });
    act(() => editor.prepend("a\n"));
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    await settle();
    expect(replaced).toEqual(["3: foo"]);
    expect(text()).toBe("a\nfoo\nbar\nfoo\nend");
  });
});
