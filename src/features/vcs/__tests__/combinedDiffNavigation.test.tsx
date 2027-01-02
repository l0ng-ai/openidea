import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { provideEditorService } from "@/workbench/contributions";
import { useProject } from "@/platform/project";
import { applyKeymapSettings, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { registerCompareActions } from "../compare";
import { CombinedDiffView, type CombinedDiffHandle, type CombinedDiffItem } from "../CombinedDiff";
import { focusedDiffNavigator } from "../diffNavigator";
import type { DiffData } from "../diffInput";
import { loadDiffOptions, saveDiffOptions } from "../diffOptions";

const makeLines = (prefix: string, count: number, edits: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    return edits[n] ?? `const ${prefix}_${n} = ${n};`;
  }).join("\n") + "\n";

const textDiff = (path: string, left: string, right: string, extra?: Partial<DiffData>): DiffData => ({
  path,
  left: { type: "text", text: left, label: "Before" },
  right: { type: "text", text: right, label: "After" },
  ...extra,
});

const openFile = vi.fn(async () => undefined);
const openInput = vi.fn(async () => undefined);
const closeInput = vi.fn();
provideEditorService({ openFile, openInput, closeInput } as never);

beforeEach(() => {
  localStorage.clear();
  saveDiffOptions({ ...loadDiffOptions(), mode: "split", collapse: false });
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
  openFile.mockClear();
  openInput.mockClear();
  closeInput.mockClear();
});

function rightViewOf(fileName: string): EditorView {
  const block = screen.getByRole("region", { name: fileName });
  const editors = [...block.querySelectorAll<HTMLElement>(".cm-editor")];
  const target = editors[editors.length - 1]!;
  return EditorView.findFromDOM(target)!;
}

function caretLineOf(fileName: string): number {
  const view = rightViewOf(fileName);
  return view.state.doc.lineAt(view.state.selection.main.head).number;
}

describe("CombinedDiffView difference navigation, overview marks, and reveal (#10708)", () => {
  const aBase = makeLines("a", 30);
  const aAfter = makeLines("a", 30, { 8: 'const a_8 = "first";', 22: 'const a_22 = "second";' });
  const sameBase = makeLines("same", 10);
  const bBase = makeLines("b", 30);
  const bAfter = makeLines("b", 30, { 15: 'const b_15 = "third";' });

  const entries: CombinedDiffItem[] = [
    { key: "k:a", data: textDiff("/p/src/a.ts", aBase, aAfter) },
    { key: "k:same", data: textDiff("/p/src/same.ts", sameBase, sameBase) },
    { key: "k:b", data: textDiff("/p/src/b.ts", bBase, bAfter) },
  ];

  it("steps Next and Previous Difference across chunks and skips unchanged files", async () => {
    render(<CombinedDiffView items={entries} tabKey="changes:nav" />);
    await waitFor(() => expect(screen.getByRole("region", { name: "a.ts" }).querySelector(".cm-editor")).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("region", { name: "b.ts" }).querySelector(".cm-editor")).toBeTruthy());
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    const nextBtn = screen.getByRole("button", { name: "Next Difference" });
    const prevBtn = screen.getByRole("button", { name: "Previous Difference" });

    // Hunk 1 (line 8) -> Hunk 2 (line 22) in a.ts
    fireEvent.click(nextBtn);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));

    // Past last hunk of a.ts -> skips unchanged same.ts -> lands on first hunk (line 15) of b.ts
    fireEvent.click(nextBtn);
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));

    // Previous Difference from first hunk of b.ts -> skips same.ts -> lands on last hunk (line 22) of a.ts
    fireEvent.click(prevBtn);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));

    // Previous Difference inside a.ts -> lands back on first hunk (line 8)
    fireEvent.click(prevBtn);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
  });

  it("routes focusedDiffNavigator next/prev across blocks from both a block editor and the scroller", async () => {
    render(<CombinedDiffView items={entries} tabKey="changes:keys" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    // Focusing the scroller activates the combined navigator
    const scroller = document.querySelector<HTMLElement>("[data-combined-scroll]")!;
    act(() => scroller.focus());
    expect(focusedDiffNavigator()).not.toBeNull();
    act(() => focusedDiffNavigator()!.next());
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));

    // Focusing inside a.ts's editor still routes F7/Shift+F7 across blocks via CombinedDiffView
    act(() => rightViewOf("a.ts").contentDOM.focus());
    act(() => focusedDiffNavigator()!.next());
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));

    act(() => focusedDiffNavigator()!.prev());
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));
  });

  it.each([
    ["split", "left"],
    ["split", "right"],
    ["unified", "right"],
  ] as const)("steps back from inside the first change to the previous file (%s, %s pane)", async (mode, side) => {
    const original = useKeymap.getState();
    applyKeymapSettings("intellij-macos", {});
    const unregister = registerCompareActions();
    const uninstall = installKeyboardDispatcher(window);
    try {
      saveDiffOptions({ ...loadDiffOptions(), mode });
      render(<CombinedDiffView items={entries} tabKey="changes:previous" />);
      await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
      const block = screen.getByRole("region", { name: "b.ts" });
      const view =
        side === "left"
          ? EditorView.findFromDOM(block.querySelector<HTMLElement>(".cm-editor")!)!
          : rightViewOf("b.ts");
      const previous = () => fireEvent.keyDown(view.contentDOM, { key: "F7", code: "F7", shiftKey: true });
      act(() => {
        view.dispatch({ selection: { anchor: view.state.doc.line(16).from } });
        view.focus();
      });
      previous();
      expect(view.state.selection.main.head).toBe(view.state.doc.line(15).from);

      act(() => view.dispatch({ selection: { anchor: view.state.doc.line(15).to } }));
      previous();
      expect(caretLineOf("a.ts")).toBe(22);
      expect(rightViewOf("a.ts").hasFocus).toBe(true);
    } finally {
      uninstall();
      unregister();
      useKeymap.setState(original);
    }
  });

  const cLines = (skip: number[] = [], edited: number[] = []) =>
    Array.from({ length: 12 }, (_, i) => i + 1)
      .filter((n) => !skip.includes(n))
      .map((n) => (edited.includes(n) ? `edited line ${n}` : `line ${n} of c`))
      .join("\n");

  // `first` is where Next Difference comes back to in c.ts after Previous Difference left the file.
  it.each([
    {
      at: "inside a change on the first lines",
      after: cLines([], [1, 2, 3]),
      caret: [2, 6],
      to: ["a.ts", 22],
      first: 1,
    },
    { at: "at the end of a change", after: cLines([], [5, 6]), caret: [6, 13], to: ["a.ts", 22], first: 5 },
    { at: "on the first unchanged line", after: cLines([], [5, 6]), caret: [7, 0], to: ["c.ts", 5] },
    { at: "inside the second of two close changes", after: cLines([], [5, 7]), caret: [7, 6], to: ["c.ts", 5] },
    {
      at: "at the end of a file without a final newline",
      after: cLines([], [11, 12]),
      caret: [12, 14],
      to: ["a.ts", 22],
      first: 11,
    },
    {
      at: "on the blank last line of a change",
      after: cLines([], [5, 6]).replace("edited line 6", ""),
      caret: [6, 0],
      to: ["a.ts", 22],
      first: 5,
    },
    {
      at: "at the start of the line after a deletion",
      after: cLines([5, 6]),
      caret: [5, 0],
      to: ["a.ts", 22],
      first: 5,
    },
    { at: "inside the line after a deletion", after: cLines([5, 6]), caret: [5, 6], to: ["a.ts", 22] },
    { at: "on the second line after a deletion", after: cLines([5, 6]), caret: [6, 0], to: ["c.ts", 5] },
  ] as const)("runs Previous Difference from a caret $at", async ({ after, caret, to, ...rest }) => {
    const c: CombinedDiffItem = { key: "k:c", data: textDiff("/p/src/c.ts", cLines(), after) };
    render(<CombinedDiffView items={[entries[0]!, c]} tabKey="changes:previous-from" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
    await waitFor(() => expect(screen.getByRole("region", { name: "c.ts" }).querySelector(".cm-editor")).toBeTruthy());
    const view = rightViewOf("c.ts");
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.line(caret[0]).from + caret[1] } });
    });

    act(() => focusedDiffNavigator()!.prev());
    expect(rightViewOf(to[0]).hasFocus).toBe(true);
    expect(caretLineOf(to[0])).toBe(to[1]);
    if ("first" in rest) {
      act(() => focusedDiffNavigator()!.next());
      expect(view.hasFocus).toBe(true);
      expect(caretLineOf("c.ts")).toBe(rest.first);
    }
  });

  it("renders viewport overview marks for modified, added, and deleted files and jumps on click", async () => {
    const addedItem: CombinedDiffItem = {
      key: "k:added",
      data: {
        path: "/p/src/added.ts",
        left: { type: "text", text: "", label: "Base", absent: true },
        right: { type: "text", text: "export const x = 1;\n", label: "Working tree" },
      },
    };
    const deletedItem: CombinedDiffItem = {
      key: "k:deleted",
      data: {
        path: "/p/src/deleted.ts",
        left: { type: "text", text: "export const gone = true;\n", label: "Base" },
        right: { type: "text", text: "", label: "(deleted)", absent: true },
      },
    };
    render(<CombinedDiffView items={[entries[0]!, addedItem, deletedItem]} tabKey="changes:overview" />);
    await waitFor(() => {
      const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
      expect(
        marks.some((m) => m.dataset.key === "k:a" && m.dataset.kind === "modified" && m.dataset.chunk === "0"),
      ).toBe(true);
      expect(
        marks.some((m) => m.dataset.key === "k:a" && m.dataset.kind === "modified" && m.dataset.chunk === "1"),
      ).toBe(true);
      expect(
        marks.some((m) => m.dataset.key === "k:added" && m.dataset.kind === "inserted" && m.dataset.chunk === "0"),
      ).toBe(true);
      expect(
        marks.some((m) => m.dataset.key === "k:deleted" && m.dataset.kind === "deleted" && m.dataset.chunk === "0"),
      ).toBe(true);
    });

    // Clicking the second chunk mark of a.ts jumps straight to line 22
    const secondMark = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")].find(
      (m) => m.dataset.key === "k:a" && m.dataset.chunk === "1",
    )!;
    expect(secondMark).toBeTruthy();
    const overview = document.querySelector<HTMLElement>("[data-combined-overview]")!;
    vi.spyOn(overview, "getBoundingClientRect").mockReturnValue({
      left: 500,
      right: 516,
      top: 0,
      bottom: 400,
      width: 16,
      height: 400,
      x: 500,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(secondMark, "getBoundingClientRect").mockReturnValue({
      left: 500,
      right: 506,
      top: 120,
      bottom: 124,
      width: 6,
      height: 4,
      x: 500,
      y: 120,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(overview, { button: 0, clientX: 502, clientY: 122 });
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));
  });

  it("expands a collapsed block and jumps to its first difference on handle.reveal()", async () => {
    const ref: { current: CombinedDiffHandle | null } = { current: null };
    render(<CombinedDiffView items={[entries[0]!, entries[2]!]} tabKey="changes:reveal" handle={ref} />);
    await waitFor(() => expect(screen.getByRole("region", { name: "b.ts" }).querySelector(".cm-editor")).toBeTruthy());

    const bBlock = screen.getByRole("region", { name: "b.ts" });
    fireEvent.click(within(bBlock).getByRole("button", { name: "Collapse File" }));
    expect(bBlock.getAttribute("data-collapsed")).toBe("true");

    act(() => ref.current!.reveal("k:b"));
    await waitFor(() => expect(bBlock.getAttribute("data-collapsed")).toBeNull());
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));
  });

  it("shows Jump to Source in the block header for file-backed diffs too, not only worktree diffs", async () => {
    const fileItem: CombinedDiffItem = {
      key: "k:file",
      data: {
        path: "/p/src/live.ts",
        left: { type: "text", text: "old\n", label: "Base" },
        right: { type: "file", path: "/p/src/live.ts", label: "Working tree" },
      },
    };
    const deletedItem: CombinedDiffItem = {
      key: "k:del",
      data: {
        path: "/p/src/removed.ts",
        left: { type: "text", text: "old\n", label: "Base" },
        right: { type: "text", text: "", label: "(deleted)", absent: true },
      },
    };
    render(<CombinedDiffView items={[fileItem, deletedItem]} tabKey="changes:jump" />);
    const liveBlock = screen.getByRole("region", { name: "live.ts" });
    const delBlock = screen.getByRole("region", { name: "removed.ts" });
    const jumpBtn = within(liveBlock).getByRole("button", { name: "Jump to Source" });
    fireEvent.click(jumpBtn);
    expect(openFile).toHaveBeenCalledWith("/p/src/live.ts", { focus: true });
    expect(within(delBlock).queryByRole("button", { name: "Jump to Source" })).toBeNull();
  });

  it("crosses image blocks without deadlocking and keeps their overview markers after load", async () => {
    const imgItem: CombinedDiffItem = {
      key: "k:img",
      data: {
        path: "/p/assets/logo.png",
        left: { type: "text", text: "", label: "Base", absent: true },
        right: { type: "file", path: "/p/assets/logo.png", label: "Working tree" },
      },
    };
    render(<CombinedDiffView items={[entries[0]!, imgItem, entries[2]!]} tabKey="changes:img" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
    await waitFor(() => expect(screen.getByRole("region", { name: "b.ts" }).querySelector(".cm-editor")).toBeTruthy());

    await waitFor(() => {
      const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
      expect(marks.some((m) => m.dataset.key === "k:img" && m.dataset.kind === "inserted")).toBe(true);
    });

    const nextBtn = screen.getByRole("button", { name: "Next Difference" });
    const prevBtn = screen.getByRole("button", { name: "Previous Difference" });
    fireEvent.click(nextBtn);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));
    fireEvent.click(nextBtn);
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));
    fireEvent.click(prevBtn);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));
  });

  it("does not yank F7 back to a previously focused block after Next File", async () => {
    render(<CombinedDiffView items={[entries[0]!, entries[2]!]} tabKey="changes:stepfile" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
    await waitFor(() => expect(screen.getByRole("region", { name: "b.ts" }).querySelector(".cm-editor")).toBeTruthy());

    act(() => rightViewOf("a.ts").contentDOM.focus());
    fireEvent.click(screen.getByRole("button", { name: "Next File" }));
    expect(focusedDiffNavigator()).not.toBeNull();
    act(() => focusedDiffNavigator()!.next());
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));
  });

  it("syncs left pane selection on reveal so Next Difference does not skip chunks after focusing pane a", async () => {
    const ref: { current: CombinedDiffHandle | null } = { current: null };
    render(<CombinedDiffView items={[entries[0]!, entries[2]!]} tabKey="changes:paneA" handle={ref} />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    const blockA = screen.getByRole("region", { name: "a.ts" });
    const leftView = EditorView.findFromDOM(blockA.querySelector<HTMLElement>(".cm-editor")!)!;
    const line28 = leftView.state.doc.line(28).from;
    act(() => {
      leftView.contentDOM.focus();
      leftView.dispatch({ selection: { anchor: line28 } });
    });

    act(() => ref.current!.reveal("k:a"));
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    fireEvent.click(screen.getByRole("button", { name: "Next Difference" }));
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(22));
  });

  it("invalidates overview chunk cache when diff data changes under the same item key", async () => {
    const { rerender } = render(<CombinedDiffView items={[entries[0]!]} tabKey="changes:cache" />);
    await waitFor(() => {
      const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
      expect(marks.filter((m) => m.dataset.key === "k:a").length).toBe(2);
    });

    const unchanged: CombinedDiffItem = { key: "k:a", data: textDiff("/p/src/a.ts", aBase, aBase) };
    rerender(<CombinedDiffView items={[unchanged]} tabKey="changes:cache" />);
    await waitFor(() => {
      const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
      expect(marks.filter((m) => m.dataset.key === "k:a")).toHaveLength(0);
    });
  });

  it("keeps live scrollHeight when dragging the overview scrollbar thumb as virtualized blocks grow", async () => {
    render(<CombinedDiffView items={[entries[0]!, entries[2]!]} tabKey="changes:drag" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    const scroller = document.querySelector<HTMLElement>("[data-combined-scroll]")!;
    const overview = document.querySelector<HTMLElement>("[data-combined-overview]")!;
    let currentScrollHeight = 1000;
    let currentScrollTop = 0;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => currentScrollHeight });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (v: number) => {
        currentScrollTop = v;
      },
    });
    scroller.scrollTo = ((opts?: ScrollToOptions | number) => {
      currentScrollTop = typeof opts === "number" ? opts : (opts?.top ?? 0);
    }) as typeof scroller.scrollTo;
    vi.spyOn(overview, "getBoundingClientRect").mockReturnValue({
      left: 500,
      right: 516,
      top: 0,
      bottom: 200,
      width: 16,
      height: 200,
      x: 500,
      y: 0,
      toJSON: () => ({}),
    });
    overview.setPointerCapture = vi.fn();
    overview.releasePointerCapture = vi.fn();
    overview.hasPointerCapture = vi.fn(() => true);

    fireEvent.pointerDown(overview, { button: 0, pointerId: 1, clientX: 510, clientY: 5 });
    currentScrollHeight = 5000;
    fireEvent.pointerMove(overview, { pointerId: 1, clientX: 510, clientY: 200 });
    fireEvent.pointerUp(overview, { pointerId: 1 });
    expect(currentScrollTop).toBe(4800);
  });

  it("places split-mode EOF deletions accurately on the overview stripe instead of skewing earlier marks", async () => {
    const longBefore = makeLines("eof", 100);
    const shortAfter = makeLines("eof", 20, { 10: 'const eof_10 = "mod";' });
    const item: CombinedDiffItem = { key: "k:eof", data: textDiff("/p/src/eof.ts", longBefore, shortAfter) };
    render(<CombinedDiffView items={[item]} tabKey="changes:eof" />);
    await waitFor(() => {
      const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
      expect(marks.some((m) => m.dataset.key === "k:eof" && m.dataset.kind === "modified")).toBe(true);
      expect(marks.some((m) => m.dataset.key === "k:eof" && m.dataset.kind === "deleted")).toBe(true);
    });
    const marks = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")];
    const modMark = marks.find((m) => m.dataset.key === "k:eof" && m.dataset.kind === "modified")!;
    const delMark = marks.find((m) => m.dataset.key === "k:eof" && m.dataset.kind === "deleted")!;
    // Modified line 10 of 100 sits near the top (~10%), well above deleted lines 21-100 (~20%..100%)
    const parseTop = (el: HTMLElement) => Number.parseFloat(el.style.top.match(/,\s*([\d.]+)(?:%|px)/)?.[1] ?? "0");
    expect(parseTop(modMark)).toBeLessThan(parseTop(delMark));
  });

  it("moves focus off the prior text block when clicking an image overview mark so F7 advances to the next file", async () => {
    const imgItem: CombinedDiffItem = {
      key: "k:img",
      data: {
        path: "/p/assets/logo.png",
        left: { type: "text", text: "", label: "Base", absent: true },
        right: { type: "file", path: "/p/assets/logo.png", label: "Working tree" },
      },
    };
    render(<CombinedDiffView items={[entries[0]!, imgItem, entries[2]!]} tabKey="changes:img-click" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
    await waitFor(() => expect(screen.getByRole("region", { name: "b.ts" }).querySelector(".cm-editor")).toBeTruthy());

    // Focus a.ts hunk 1 (a.ts still has hunk 2 at line 22)
    act(() => rightViewOf("a.ts").contentDOM.focus());

    const imgMark = [...document.querySelectorAll<HTMLElement>("[data-overview-mark]")].find(
      (m) => m.dataset.key === "k:img",
    )!;
    const overview = document.querySelector<HTMLElement>("[data-combined-overview]")!;
    vi.spyOn(overview, "getBoundingClientRect").mockReturnValue({
      left: 500,
      right: 516,
      top: 0,
      bottom: 400,
      width: 16,
      height: 400,
      x: 500,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(imgMark, "getBoundingClientRect").mockReturnValue({
      left: 500,
      right: 506,
      top: 200,
      bottom: 210,
      width: 6,
      height: 10,
      x: 500,
      y: 200,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(overview, { button: 0, clientX: 502, clientY: 205 });

    // Next Difference from logo.png must advance forward to b.ts (line 15), NOT yank back to a.ts hunk 2
    act(() => focusedDiffNavigator()!.next());
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));
  });

  it("expands a collapsed active single-file diff on Next Difference instead of deadlocking", async () => {
    render(<CombinedDiffView items={[entries[0]!]} tabKey="changes:collapsed-active" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));

    const blockA = screen.getByRole("region", { name: "a.ts" });
    fireEvent.click(within(blockA).getByRole("button", { name: "Collapse File" }));
    expect(blockA.getAttribute("data-collapsed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Next Difference" }));
    await waitFor(() => expect(blockA.getAttribute("data-collapsed")).toBeNull());
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
  });

  it("steps Next File and Previous File across short diffs when scrollTop stays 0", async () => {
    render(<CombinedDiffView items={entries} tabKey="changes:short-files" />);
    await waitFor(() => expect(caretLineOf("a.ts")).toBe(8));
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(1));

    // scrollTop stays 0 in jsdom; Next File twice reaches index 2 (b.ts), then F7 lands in b.ts line 15
    fireEvent.click(screen.getByRole("button", { name: "Next File" }));
    fireEvent.click(screen.getByRole("button", { name: "Next File" }));
    act(() => focusedDiffNavigator()!.next());
    await waitFor(() => expect(caretLineOf("b.ts")).toBe(15));
  });
});
