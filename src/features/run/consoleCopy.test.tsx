import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { usePlatform } from "@/platform/platformInfo";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";
import { PopupDocument } from "@/ui/popupDocument";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn(async (_text: string) => {}) }));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  clipboard.writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  window.getSelection()?.removeAllRanges();
});

function setup(text: string, softWrap = false) {
  const model = new ConsoleModel();
  model.append({ kind: "stdout", text });
  model.flush();
  const view = render(
    <ConsoleView model={model} version={1} softWrap={softWrap} follow={false} onFollowChange={() => {}} cwd="/" />,
  );
  return { model, log: screen.getByRole("log"), view };
}

/** The text a Select All + Copy takes: every mounted row, in order. */
function selectedText(log: HTMLElement) {
  const inner = log.firstElementChild!;
  const range = document.createRange();
  range.selectNodeContents(inner);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection.toString();
}

describe("Copying run output", () => {
  it("takes blank lines from the buffer, adding no zero-width space", () => {
    const { model, log } = setup("first\n\nsecond\n");
    expect(model.text()).toBe("first\n\nsecond");
    // A blank line is one empty row: it may only contribute its own line break.
    expect(selectedText(log).split("\n")).toEqual(["first", "", "second", ""]);
    expect(log.textContent).not.toContain("\u200b");
  });

  it("keeps the zero-width space out of soft-wrapped output too", () => {
    const { log } = setup("first\n\nsecond\n", true);
    expect(selectedText(log).split("\n")).toEqual(["first", "", "second", ""]);
    expect(log.textContent).not.toContain("\u200b");
  });

  it("still renders a row for every line, blank ones and the empty one at the end included", () => {
    const { model, log } = setup("first\n\n\nsecond\n");
    expect(model.lines).toHaveLength(4);
    expect(log.querySelectorAll("[data-index]")).toHaveLength(model.lines.length + 1);
    expect(log.textContent?.replace(/\n/g, "")).toBe("first" + "second");
  });

  it("puts the same text on the clipboard when a selection is copied with ⌘C", async () => {
    const { log } = setup("first\n\nsecond\n");
    // Selecting through the last row includes its line break, unlike Select All.
    const rows = log.querySelectorAll("[data-index]");
    const range = document.createRange();
    range.setStart(rows[0]!, 0);
    range.setEnd(rows[2]!, rows[2]!.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.keyDown(log, { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1));
    // Three rows, each ending in its own break: the blank one contributes nothing else.
    expect(clipboard.writeText.mock.calls[0]![0]).toBe("first\n\nsecond\n");
  });

  it.each(["forward", "backward"])("copies a %s mouse range across unmounted output rows", (direction) => {
    const { log } = setup("prefix start\nmissing one\n\nmissing two\nend suffix\n", true);
    const rows = log.querySelectorAll("[data-index]");
    const start = rows[0]!.firstChild!.firstChild!;
    const end = rows[4]!.firstChild!.firstChild!;
    // Only the two ends remain mounted after scrolling.
    for (const row of [...rows].slice(1, 4)) row.remove();
    const selection = window.getSelection()!;
    if (direction === "forward") selection.setBaseAndExtent(start, 7, end, 3);
    else selection.setBaseAndExtent(end, 3, start, 7);
    expect(selection.toString()).toBe("start\nend");
    const expected = "start\nmissing one\n\nmissing two\nend";
    fireEvent.keyDown(log, { key: "c", code: "KeyC", ctrlKey: true });
    expect(clipboard.writeText).toHaveBeenCalledWith(expected);
    const setData = vi.fn();
    fireEvent.copy(log, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", expected);
  });

  it.each(["prompt> ", "prompt> \n"])("keeps selected pending input after %j", (prompt) => {
    const model = new ConsoleModel();
    model.append({ kind: "stdout", text: "first\n" + prompt });
    const input = { pending: "typed", onChange: vi.fn(), onSubmit: vi.fn(), onEof: vi.fn() };
    render(
      <ConsoleView
        model={model}
        version={1}
        softWrap={false}
        follow={false}
        onFollowChange={() => {}}
        cwd="/"
        input={input}
      />,
    );
    const log = screen.getByRole("log");
    const start = screen.getByText("first").firstChild!;
    const end = screen.getByText("typed").firstChild!;
    window.getSelection()!.setBaseAndExtent(start, 1, end, 3);
    fireEvent.keyDown(log, { key: "c", ctrlKey: true });
    expect(clipboard.writeText).toHaveBeenCalledWith("irst\n" + prompt + "typ");
  });

  it("copies the selection after the console moves into a detached window's document", async () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      const doc = frame.contentDocument!;
      const model = new ConsoleModel();
      model.append({ kind: "stdout", text: "first\nsecond\n" });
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
      const rows = log.querySelectorAll("[data-index]");
      doc.getSelection()!.setBaseAndExtent(rows[0]!, 0, rows[1]!, rows[1]!.childNodes.length);
      fireEvent.keyDown(log, { key: "c", code: "KeyC", ctrlKey: true });
      await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(1));
      expect(clipboard.writeText.mock.calls[0]![0]).toBe("first\nsecond\n");
      fireEvent.keyDown(log, { key: "a", code: "KeyA", metaKey: true });
      const setData = vi.fn();
      fireEvent.copy(log, { clipboardData: { setData } });
      expect(setData).toHaveBeenCalledWith("text/plain", "first\nsecond");
    } finally {
      frame.remove();
    }
  });
});
