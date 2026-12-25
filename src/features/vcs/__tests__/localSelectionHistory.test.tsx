import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HistoryEntry } from "@/bindings";

const historyList = vi.fn();
const historyContent = vi.fn();
const openInput = vi.fn();
const notify = vi.fn();
const editor = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      historyList: (p: string) => historyList(p),
      historyContent: (id: string) => historyContent(id),
    },
  };
});
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  activeEditor: () => editor.current,
  focusedCellEditor: () => null,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput }),
  notifications: () => ({ notify }),
}));
vi.mock("../DiffEditor", () => ({
  DiffEditor: ({
    input,
  }: {
    input: { data: { left: { label: string; text: string }; right: { label: string; text: string } } };
  }) => (
    <div data-testid="diff">
      {`${input.data.left.label}: ${input.data.left.text}| ${input.data.right.label}: ${input.data.right.text}`}
    </div>
  ),
}));

import { EditorState, EditorSelection } from "@codemirror/state";
import { LocalSelectionHistoryEditor, linesBefore, localBlockHistory } from "../LocalSelectionHistory";
import {
  LOCAL_SELECTION_HISTORY_KIND,
  localSelectionHistoryInput,
  showLocalSelectionHistory,
} from "../localHistoryKind";

const snap = (c: string, t: number, label = "Saved"): HistoryEntry => ({
  id: c.repeat(64),
  path: "/p/a.ts",
  timestampMs: t,
  label,
  size: 1,
  kind: "snapshot",
});
const labelEntry = (t: number, name: string): HistoryEntry => ({
  id: "",
  path: "/p",
  timestampMs: t,
  label: name,
  size: 0,
  kind: "label",
});
const lines = (...l: string[]) => `${l.join("\n")}\n`;

beforeEach(() => {
  historyList.mockReset();
  historyContent.mockReset();
  openInput.mockReset();
  notify.mockReset();
  editor.current = null;
});

describe("linesBefore", () => {
  it("shifts the lines by what was added or removed above them", () => {
    expect(linesBefore(["a", "b", "c"], ["x", "y", "a", "b", "c"], [3, 4])).toEqual([1, 2]);
    expect(linesBefore(["x", "y", "a", "b", "c"], ["a", "b", "c"], [1, 2])).toEqual([3, 4]);
  });

  it("ignores changes below the lines", () => {
    expect(linesBefore(["a", "b", "c", "d"], ["a", "b", "z"], [0, 1])).toEqual([0, 1]);
  });

  it("takes a whole change that touches either end", () => {
    // newer line 1 ("B") replaced older lines 1..2 ("b1", "b2").
    expect(linesBefore(["a", "b1", "b2", "c"], ["a", "B", "c"], [1, 2])).toEqual([1, 3]);
    expect(linesBefore(["a", "b1", "b2", "c"], ["a", "B", "c"], [0, 1])).toEqual([0, 2]);
  });

  it("keeps lines removed inside the block and leaves out those removed right around it", () => {
    expect(linesBefore(["a", "gone", "b", "c"], ["a", "b", "c"], [0, 1])).toEqual([0, 2]);
    expect(linesBefore(["gone", "a", "b", "gone", "c"], ["a", "b", "c"], [0, 1])).toEqual([1, 2]);
  });

  it("reports lines that were all added later", () => {
    expect(linesBefore(["a", "c"], ["a", "new1", "new2", "c"], [1, 2])).toBe("absent");
  });
});

describe("localBlockHistory", () => {
  const current = lines("header", "function f() {", "  return 3;", "}", "footer");
  /** The snapshots of `texts` (newest first, ids from their first letters) and a reader of them. */
  const history = (texts: [string, number, string][]) => {
    const byId = new Map(texts.map(([c, , text]) => [snap(c, 0).id, text]));
    const read = vi.fn((id: string) => {
      const text = byId.get(id);
      return text === undefined ? Promise.reject(new Error(`unreadable ${id[0]}`)) : Promise.resolve(text);
    });
    return { entries: texts.map(([c, t]) => snap(c, t)), read };
  };

  it("lists the revisions where the selected lines were different, following them as lines move", async () => {
    const { entries, read } = history([
      // Newest: only the footer differs, the block is as now.
      ["a", 50, lines("header", "function f() {", "  return 3;", "}", "old footer")],
      // Two lines added above: the block moved down, still unchanged.
      ["b", 40, lines("x", "y", "header", "function f() {", "  return 3;", "}")],
      // The body was different here.
      ["c", 30, lines("x", "y", "header", "function f() {", "  return 2;", "}")],
      // Same block as the newer revision: nothing changed at this one.
      ["d", 20, lines("x", "header", "function f() {", "  return 2;", "}")],
      // The function did not exist yet; older revisions are not read.
      ["e", 10, lines("header")],
      ["f", 5, lines("header", "function f() {", "}")],
    ]);
    const rows = await localBlockHistory(current, [1, 3], entries, read);
    expect(rows.map((r) => [r.entry.id[0], r.block])).toEqual([
      ["c", lines("function f() {", "  return 2;", "}")],
      ["e", ""],
    ]);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("is empty when no revision touched the lines", async () => {
    const { entries, read } = history([["a", 50, lines("header", "function f() {", "  return 3;", "}")]]);
    expect(await localBlockHistory(current, [1, 3], entries, read)).toEqual([]);
  });

  it("reads CRLF revisions line by line", async () => {
    const { entries, read } = history([["a", 50, "header\r\nfunction f() {\r\n  return 1;\r\n}\r\nfooter\r\n"]]);
    const rows = await localBlockHistory(current, [2, 2], entries, read);
    expect(rows.map((r) => r.block)).toEqual(["  return 1;\n"]);
  });

  it("follows the lines past a change of thousands of lines elsewhere in the file", async () => {
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    const { entries, read } = history([
      ["a", 50, lines(...big, "header", "function f() {", "  return 3;", "}")],
      ["b", 40, lines("header", "function f() {", "  return 1;", "}")],
    ]);
    const rows = await localBlockHistory(current, [2, 2], entries, read);
    expect(rows.map((r) => [r.entry.id[0], r.block])).toEqual([["b", "  return 1;\n"]]);
  });

  it("keeps what it found before a revision it cannot read", async () => {
    const { entries, read } = history([["a", 50, lines("header", "function f() {", "  return 2;", "}")]]);
    const rows = await localBlockHistory(current, [2, 2], [...entries, snap("z", 40), snap("a", 30)], read);
    expect(rows.map((r) => r.entry.timestampMs)).toEqual([50]);
  });

  it("fails when the newest revision cannot be read", async () => {
    const { read } = history([]);
    await expect(localBlockHistory(current, [2, 2], [snap("z", 50)], read)).rejects.toThrow("unreadable z");
  });
});

describe("Local History › Show History for Selection", () => {
  it("opens a tab for the selected lines of the active editor", () => {
    const state = EditorState.create({
      doc: "a\nb\nc\nd\n",
      selection: EditorSelection.range(2, 6),
    });
    editor.current = { ctx: { path: "/p/a.ts" }, view: { state } };
    showLocalSelectionHistory();
    expect(openInput).toHaveBeenCalledWith(
      localSelectionHistoryInput({ path: "/p/a.ts", lines: [1, 2], text: "a\nb\nc\nd\n" }),
      { focus: true },
    );
    expect(openInput.mock.calls[0]![0].kind).toBe(LOCAL_SELECTION_HISTORY_KIND);
  });

  it("asks for a file without an editor", () => {
    showLocalSelectionHistory();
    expect(openInput).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Open a file to show the history of its selection" }),
    );
  });

  it("shows the changed revisions and diffs the block then with the block now", async () => {
    historyList.mockResolvedValue({
      status: "ok",
      data: [labelEntry(60, "Before Git checkout"), snap("a", 50, "External change"), snap("b", 40), snap("a", 30)],
    });
    const texts: Record<string, string> = {
      a: lines("one", "two", "three"),
      b: lines("one", "TWO", "three"),
    };
    historyContent.mockImplementation((id: string) => Promise.resolve({ status: "ok", data: texts[id[0]!] }));
    const data = { path: "/p/a.ts", lines: [1, 1] as [number, number], text: lines("one", "2", "three") };
    render(<LocalSelectionHistoryEditor input={localSelectionHistoryInput(data)} />);

    const list = await screen.findByRole("listbox", { name: "Revisions" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(3));
    // Labels have no text: the history of the file's snapshots only.
    expect(historyList).toHaveBeenCalledWith("/p/a.ts");
    expect(historyContent).toHaveBeenCalledTimes(3);
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      expect.stringContaining("External change"),
      expect.stringContaining("Saved"),
      expect.stringContaining("Saved"),
    ]);
    expect(screen.getByTestId("diff").textContent).toMatch(/External change: two\n\| Current: 2\n$/);
    fireEvent.click(within(list).getAllByRole("option")[1]!);
    await waitFor(() => expect(screen.getByTestId("diff").textContent).toMatch(/Saved: TWO\n\| Current: 2\n$/));
  });

  it("says so when no revision changed the lines", async () => {
    historyList.mockResolvedValue({ status: "ok", data: [snap("a", 50)] });
    historyContent.mockResolvedValue({ status: "ok", data: lines("one", "two") });
    const data = { path: "/p/a.ts", lines: [0, 0] as [number, number], text: lines("one", "changed") };
    render(<LocalSelectionHistoryEditor input={localSelectionHistoryInput(data)} />);
    expect(await screen.findByText("No local history for these lines yet")).toBeTruthy();
  });

  it("shows a failure to read the history", async () => {
    historyList.mockResolvedValue({ status: "error", error: { kind: "io", message: "disk gone" } });
    const data = { path: "/p/a.ts", lines: [0, 0] as [number, number], text: "x\n" };
    render(<LocalSelectionHistoryEditor input={localSelectionHistoryInput(data)} />);
    expect(await screen.findByText(/disk gone/)).toBeTruthy();
  });
});
