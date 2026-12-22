import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { caretFromDom } from "@/ui/consoleCaret";
import { ConsoleModel } from "./console";
import { ConsoleView, foldRows, selectionText, type ConsoleInput } from "./ConsoleView";
import { PopupDocument } from "@/ui/popupDocument";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn(async (_text: string) => {}) }));
const scrolled = vi.hoisted(() => [] as number[]);
/** How many rows the virtualizer mounts, from the top. */
const mounted = vi.hoisted(() => ({ limit: Infinity }));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, mounted.limit) }, (_, index) => ({
        index,
        start: index * 20,
        size: 20,
        key: index,
      })),
    scrollToIndex: (index: number) => scrolled.push(index),
    scrollToOffset: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  usePlatform.setState({ os: "linux" });
  clipboard.writeText.mockClear();
  scrolled.length = 0;
  mounted.limit = Infinity;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  window.getSelection()?.removeAllRanges();
});

function setup(text: string, options: { follow?: boolean; input?: ConsoleInput; open?: boolean } = {}) {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text });
  if (!options.open) model.flush();
  const follows: boolean[] = [];
  function Console() {
    const [follow, setFollow] = useState(options.follow ?? false);
    return (
      <ConsoleView
        model={model}
        version={1}
        softWrap={false}
        follow={follow}
        onFollowChange={(next) => {
          follows.push(next);
          setFollow(next);
        }}
        cwd="/"
        input={options.input}
      />
    );
  }
  render(<Console />);
  const log = screen.getByRole("log");
  const row = (index: number) => log.querySelector<HTMLElement>(`[data-index="${index}"]`)!;
  /** Clicks into a row's text, as the browser leaves a collapsed selection there. */
  const click = (index: number, offset: number) =>
    act(() => {
      const text = row(index).querySelector("span")!.firstChild!;
      window.getSelection()!.collapse(text, offset);
      document.dispatchEvent(new Event("selectionchange"));
    });
  const press = (key: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}) =>
    act(() => {
      fireEvent.keyDown(log, { key, ...mods });
    });
  const caret = () => {
    const s = window.getSelection()!;
    return {
      focus: caretFromDom(log, s.focusNode, s.focusOffset),
      anchor: caretFromDom(log, s.anchorNode, s.anchorOffset),
    };
  };
  return { model, log, click, press, caret, follows };
}

const OUTPUT = "first line\nsecond\n\nfourth line here\nlast";

describe("the Run console's caret", () => {
  it("moves the caret of a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      const doc = frame.contentDocument!;
      const model = new ConsoleModel();
      model.append({ kind: "stdout", text: OUTPUT });
      model.flush();
      const view = (owner: Document) => (
        <PopupDocument.Provider value={owner}>
          <ConsoleView model={model} version={1} softWrap={false} follow={false} onFollowChange={() => {}} cwd="/" />
        </PopupDocument.Provider>
      );
      const { container, rerender } = render(view(document));
      // ToolWindowSurface moves the mounted panel into the child window's document without remounting it.
      doc.body.append(container);
      rerender(view(doc));
      const log = container.querySelector<HTMLElement>("[role=log]")!;
      act(() => {
        const text = log.querySelector('[data-index="1"] span')!.firstChild!;
        doc.getSelection()!.collapse(text, 2);
        doc.dispatchEvent(new Event("selectionchange"));
      });
      act(() => {
        fireEvent.keyDown(log, { key: "End" });
      });
      const s = doc.getSelection()!;
      expect(caretFromDom(log, s.focusNode, s.focusOffset)).toEqual({ row: 1, offset: 6 });
    } finally {
      frame.remove();
    }
  });

  it("moves through rows the console mounts after it moved into a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      const doc = frame.contentDocument!;
      const model = new ConsoleModel();
      model.append({ kind: "stdout", text: "first\nsecond\n" });
      model.flush();
      const view = (owner: Document, version: number) => (
        <PopupDocument.Provider value={owner}>
          <ConsoleView
            model={model}
            version={version}
            softWrap={false}
            follow={false}
            onFollowChange={() => {}}
            cwd="/"
          />
        </PopupDocument.Provider>
      );
      const { container, rerender } = render(view(document, 1));
      doc.body.append(container);
      rerender(view(doc, 1));
      // Rows mounted now are created by the detached window's document.
      model.append({ kind: "stdout", text: "\nfourth" });
      model.flush();
      rerender(view(doc, 2));
      const log = container.querySelector<HTMLElement>("[role=log]")!;
      act(() => {
        doc.getSelection()!.collapse(log.querySelector('[data-index="1"] span')!.firstChild!, 2);
        doc.dispatchEvent(new Event("selectionchange"));
      });
      act(() => {
        fireEvent.keyDown(log, { key: "ArrowDown" });
      });
      act(() => {
        fireEvent.keyDown(log, { key: "ArrowDown" });
      });
      const s = doc.getSelection()!;
      expect(caretFromDom(log, s.focusNode, s.focusOffset)?.row).toBe(3);
    } finally {
      frame.remove();
    }
  });

  it("drops a caret move still waiting for its row when the console moves into a detached window's document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      const doc = frame.contentDocument!;
      const model = new ConsoleModel();
      model.append({ kind: "stdout", text: OUTPUT });
      model.flush();
      const view = (owner: Document, version: number) => (
        <PopupDocument.Provider value={owner}>
          <ConsoleView
            model={model}
            version={version}
            softWrap={false}
            follow={false}
            onFollowChange={() => {}}
            cwd="/"
          />
        </PopupDocument.Provider>
      );
      // Only the first rows are mounted: Ctrl+End waits for the last row to mount.
      mounted.limit = 2;
      const { container, rerender } = render(view(document, 1));
      const log = container.querySelector<HTMLElement>("[role=log]")!;
      act(() => {
        window.getSelection()!.collapse(log.querySelector('[data-index="0"] span')!.firstChild!, 2);
        document.dispatchEvent(new Event("selectionchange"));
      });
      act(() => {
        fireEvent.keyDown(log, { key: "End", ctrlKey: true });
      });
      expect(log.querySelector('[data-index="4"]')).toBeNull();
      // ToolWindowSurface moves the mounted panel into the child window's document; then the row mounts.
      const source = vi.spyOn(window.getSelection()!, "setBaseAndExtent");
      doc.body.append(container);
      mounted.limit = Infinity;
      rerender(view(doc, 2));
      expect(doc.getSelection()!.rangeCount).toBe(0);
      expect(source).not.toHaveBeenCalled();
    } finally {
      frame.remove();
    }
  });

  it("puts Home / End on the line's start / end instead of scrolling the output", () => {
    const { click, press, caret } = setup(OUTPUT);
    click(1, 2);
    press("End");
    expect(caret().focus).toEqual({ row: 1, offset: 6 });
    press("Home");
    expect(caret().focus).toEqual({ row: 1, offset: 0 });
    expect(window.getSelection()!.isCollapsed).toBe(true);
  });

  it("goes to the start / end of the output with Ctrl+Home / Ctrl+End, following it at the end", () => {
    const { click, press, caret, follows } = setup(OUTPUT);
    click(1, 2);
    // Output that ends with a line break ends on an empty line, as in IDEA.
    press("End", { ctrlKey: true });
    expect(caret().focus).toEqual({ row: 5, offset: 0 });
    expect(follows.at(-1)).toBe(true);
    press("Home", { ctrlKey: true });
    expect(caret().focus).toEqual({ row: 0, offset: 0 });
    expect(follows.at(-1)).toBe(false);
  });

  it("stops following when the caret leaves the end of the output", () => {
    const { press, caret, follows } = setup(OUTPUT, { follow: true });
    // No caret yet in followed output: it starts at the end.
    press("ArrowUp");
    expect(caret().focus).toEqual({ row: 4, offset: 0 });
    expect(follows).toEqual([false]);
  });

  it("ends on the line still being written when the output has no last line break", () => {
    const { log, click, press, caret } = setup("first\nprompt> ", { open: true });
    expect(log.querySelectorAll("[data-index]")).toHaveLength(2);
    click(0, 1);
    press("End", { ctrlKey: true });
    expect(caret().focus).toEqual({ row: 1, offset: 8 });
  });

  it("copies the last line break with a selection that ends on the empty line", async () => {
    const { log, click, press, caret } = setup("first\nsecond\n");
    click(1, 0);
    press("End", { ctrlKey: true, shiftKey: true });
    expect(caret()).toEqual({ anchor: { row: 1, offset: 0 }, focus: { row: 2, offset: 0 } });
    fireEvent.keyDown(log, { key: "c", code: "KeyC", ctrlKey: true });
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("second\n"));
  });

  it("moves through lines keeping the column, and a page with PageUp / PageDown", () => {
    const { click, press, caret } = setup(OUTPUT);
    click(0, 8);
    press("ArrowDown");
    expect(caret().focus).toEqual({ row: 1, offset: 6 });
    press("ArrowDown");
    expect(caret().focus).toEqual({ row: 2, offset: 0 });
    press("ArrowDown");
    expect(caret().focus).toEqual({ row: 3, offset: 8 });
    press("ArrowLeft");
    press("ArrowRight");
    press("ArrowRight");
    expect(caret().focus).toEqual({ row: 3, offset: 9 });
    // The whole output fits in a page: PageUp / PageDown stop at its first / last line, in the column.
    press("PageUp");
    expect(caret().focus).toEqual({ row: 0, offset: 9 });
    press("PageDown");
    expect(caret().focus).toEqual({ row: 5, offset: 0 });
  });

  it("extends the selection with Shift and copies the selected output", async () => {
    const { log, click, press, caret } = setup(OUTPUT);
    click(0, 6);
    press("ArrowDown", { shiftKey: true });
    press("End", { shiftKey: true });
    expect(caret()).toEqual({ anchor: { row: 0, offset: 6 }, focus: { row: 1, offset: 6 } });
    const dom = window.getSelection()!.toString();
    expect(dom).toBe("line\nsecond");
    fireEvent.keyDown(log, { key: "c", code: "KeyC", ctrlKey: true });
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1));
    expect(clipboard.writeText.mock.calls[0]![0]).toBe(dom);
    press("Home", { ctrlKey: true, shiftKey: true });
    expect(caret()).toEqual({ anchor: { row: 0, offset: 6 }, focus: { row: 0, offset: 0 } });
  });

  it("keeps a click in the output there, and types after a click on the input row", () => {
    const input: ConsoleInput = { pending: "", onChange: vi.fn(), onSubmit: vi.fn(), onEof: vi.fn() };
    const { log, click } = setup("first\nsecond\nprompt> ", { input });
    const sink = screen.getByLabelText("Console input");
    click(0, 2);
    fireEvent.pointerDown(log);
    fireEvent.pointerUp(log);
    expect(document.activeElement).not.toBe(sink);
    expect(window.getSelection()!.focusOffset).toBe(2);
    click(2, 3);
    fireEvent.pointerDown(log);
    fireEvent.pointerUp(log);
    expect(document.activeElement).toBe(sink);
  });

  it("draws one caret: typed input takes it back to the end", () => {
    const input: ConsoleInput = { pending: "", onChange: vi.fn(), onSubmit: vi.fn(), onEof: vi.fn() };
    const { log, click, press } = setup("prompt> ", { input });
    click(0, 2);
    press("End");
    const drawn = log.firstElementChild!.firstElementChild as HTMLElement;
    expect(drawn.hidden).toBe(false);
    press("x");
    expect(input.onChange).toHaveBeenCalledWith("x");
    // Typing moves focus to the input's textarea, which takes the next keys (and input methods).
    expect(document.activeElement).toBe(screen.getByLabelText("Console input"));
    expect(drawn.hidden).toBe(true);
  });
});

describe("text of a caret selection", () => {
  it("joins lines as the model does, keeps cut lines whole and includes folded lines", () => {
    const model = new ConsoleModel();
    model.append({ kind: "stdout", text: "keep 1\nskip a\nskip b\nkeep 2\n" });
    model.flush();
    const rows = foldRows(model.lines, ["skip"], new Set());
    // Row 0 carries the fold of lines 1–2; row 1 is "keep 2".
    expect(rows).toHaveLength(2);
    expect(selectionText(model.lines, rows, { row: 1, offset: 4 }, { row: 0, offset: 2 })).toBe(
      "ep 1\nskip a\nskip b\nkeep",
    );
    const cut = [
      { ...model.lines[0]!, continues: true },
      { ...model.lines[3]!, id: 99 },
    ];
    expect(selectionText(cut, foldRows(cut, [], new Set()), { row: 0, offset: 5 }, { row: 1, offset: 2 })).toBe("1ke");
  });
});
