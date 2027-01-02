import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ContextMenuHost } from "@/ui";
import { usePlatform } from "@/platform/platformInfo";
import { adoptSession, appendConsole, useDebug } from "../state";
import { DebugConsole } from "../ui/DebugConsole";

const clipboard = vi.hoisted(() => ({ writeText: vi.fn(async () => {}) }));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 18, size: 18, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  usePlatform.setState({ os: "macos" });
  useDebug.setState({ sessions: {}, console: {}, active: null });
  clipboard.writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
  window.getSelection()?.removeAllRanges();
});

function setup(text = "alpha beta\ngamma Beta\nbeta again\n") {
  const session = adoptSession(1);
  appendConsole(1, "stdout", text);
  const view = render(
    <>
      <DebugConsole session={session} />
      <ContextMenuHost />
      <div data-testid="outside">outside text</div>
    </>,
  );
  const log = screen.getByRole("log");
  return { session, log, view };
}

function openFind(log: HTMLElement) {
  fireEvent.keyDown(log, { key: "f", code: "KeyF", metaKey: true });
  return screen.getByRole("search");
}

function input() {
  return screen.getByRole("textbox", { name: "Find in console" });
}

function type(query: string) {
  fireEvent.change(input(), { target: { value: query } });
}

function markCount(container: HTMLElement) {
  return container.querySelectorAll("[data-find-match]").length;
}

describe("Debug console find", () => {
  it("finds a string across the 8,000-character cut of a long line, highlighted on both rows", () => {
    const { log } = setup(`${"x".repeat(7_997)}t3boundary${"z".repeat(300)}\n`);
    openFind(log);
    type("t3boundary");
    expect(screen.getByText("1/1")).toBeInTheDocument();
    const marks = [...log.querySelectorAll("[data-find-current]")];
    expect(marks.map((m) => m.textContent).join("")).toBe("t3boundary");
    expect(marks.map((m) => m.closest("[data-index]")?.getAttribute("data-index"))).toEqual(["0", "1"]);
  });

  it("scrolls the current match on a wide line into view sideways", () => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const { log } = setup(`short\n${"x".repeat(3_000)} needle\n`);
      openFind(log);
      type("needle");
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(reveal).toHaveBeenLastCalledWith({ block: "nearest", inline: "nearest" });
      expect((reveal.mock.contexts[0] as Element).textContent).toBe("needle");
    } finally {
      reveal.mockRestore();
    }
  });

  it("reveals the match again as typing grows it from the same start", () => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const { log } = setup(`${"x".repeat(3_000)} farneedle\n`);
      openFind(log);
      type("f");
      expect(reveal).toHaveBeenCalledTimes(1);
      type("farneedle");
      expect(reveal).toHaveBeenCalledTimes(2);
      expect((reveal.mock.contexts[1] as Element).textContent).toBe("farneedle");
    } finally {
      reveal.mockRestore();
    }
  });

  it("does not reveal again when output grows the matched open line", () => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const { log } = setup("short\nDownloading...");
      openFind(log);
      fireEvent.click(screen.getByRole("button", { name: "Regex" }));
      type("Downloading.*");
      expect(reveal).toHaveBeenCalledTimes(1);
      act(() => appendConsole(1, "stdout", "...."));
      expect(log.querySelector("[data-find-current]")?.textContent).toBe("Downloading.......");
      expect(reveal).toHaveBeenCalledTimes(1);
    } finally {
      reveal.mockRestore();
    }
  });

  it("does not turn Scroll to End back on when the reveal scrolls sideways", async () => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const { log } = setup(`${"x".repeat(3_000)} farneedle\n`);
      // Let the initial pin to the end settle (it ignores scroll events for two frames).
      await new Promise((resolve) => setTimeout(resolve, 100));
      const scrollToEnd = screen.getByRole("button", { name: "Scroll to End" });
      openFind(log);
      type("farneedle");
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(scrollToEnd).toHaveAttribute("aria-pressed", "false");
      // The output fits, so the console is at the end; only scrollLeft moved.
      fireEvent.scroll(log);
      expect(scrollToEnd).toHaveAttribute("aria-pressed", "false");
      // A vertical scroll in the same frame still counts, as before.
      Object.defineProperty(log, "scrollTop", { get: () => 40, set: () => {}, configurable: true });
      fireEvent.scroll(log);
      expect(scrollToEnd).toHaveAttribute("aria-pressed", "true");
    } finally {
      reveal.mockRestore();
    }
  });

  it("opens on ⌘F, searches as you type and highlights every match", () => {
    const { log, view } = setup();
    expect(openFind(log)).toBeInTheDocument();
    expect(input()).toHaveFocus();

    type("beta");
    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(markCount(view.container)).toBe(3);
    expect(view.container.querySelectorAll("[data-find-current]")).toHaveLength(1);
  });

  it("moves through matches with Enter / Shift+Enter and wraps around", () => {
    const { log } = setup();
    openFind(log);
    type("beta");
    const bar = screen.getByRole("search");
    expect(screen.getByText("1/3")).toBeInTheDocument();

    fireEvent.keyDown(bar, { key: "Enter" });
    expect(screen.getByText("2/3")).toBeInTheDocument();
    fireEvent.keyDown(bar, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1/3")).toBeInTheDocument();
    fireEvent.keyDown(bar, { key: "Enter", shiftKey: true });
    expect(screen.getByText("3/3")).toBeInTheDocument();
  });

  it("supports match case and regex", () => {
    const { log, view } = setup();
    openFind(log);
    type("beta");
    expect(screen.getByText("1/3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(markCount(view.container)).toBe(2);

    fireEvent.change(input(), { target: { value: "(" } });
    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    expect(screen.getByText("Bad regex")).toBeInTheDocument();
  });

  it("closes on Escape, clears the highlights and returns focus to the console", () => {
    const { log, view } = setup();
    openFind(log);
    type("beta");
    expect(markCount(view.container)).toBe(3);

    fireEvent.keyDown(input(), { key: "Escape" });
    expect(screen.queryByRole("search")).not.toBeInTheDocument();
    expect(markCount(view.container)).toBe(0);
    expect(log).toHaveFocus();
  });

  it("offers the Run console's context menu", () => {
    const { log } = setup();
    fireEvent.contextMenu(log);
    for (const label of ["Copy", "Select All", "Copy All", "Find…", "Clear All"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Nothing is selected, so Copy has nothing to copy.
    expect(screen.getByText("Copy").closest("[aria-disabled]")).not.toBeNull();
    // Send EOF is the Run console's stdin; the debug console has no such input.
    expect(screen.queryByText("Send EOF")).not.toBeInTheDocument();
  });

  it("opens the find bar from the context menu", () => {
    const { log } = setup();
    fireEvent.contextMenu(log);
    fireEvent.click(screen.getByText("Find…"));
    expect(screen.getByRole("search")).toBeInTheDocument();
    expect(input()).toHaveFocus();
  });

  it("copies the whole buffer without doubling the line breaks", async () => {
    // Console lines keep their trailing "\n", so joining them with one would add blank lines.
    const { log } = setup();
    fireEvent.contextMenu(log);
    fireEvent.click(screen.getByText("Copy All"));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("alpha beta\ngamma Beta\nbeta again\n"));
  });

  it("leaves Enter over a toggle button to the button, not to the next match", () => {
    const { log } = setup();
    openFind(log);
    type("beta");
    expect(screen.getByText("1/3")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("button", { name: "Match Case" }), { key: "Enter" });
    expect(screen.getByText("1/3")).toBeInTheDocument();
  });

  it("keeps the span's styling on a highlighted match", () => {
    const { log, view } = setup("\u001b[3mitalic beta\u001b[0m\n");
    openFind(log);
    type("beta");
    const mark = view.container.querySelector("[data-find-match]") as HTMLElement;
    expect(mark).not.toBeNull();
    expect(mark.style.fontStyle).toBe("italic");
  });

  it("keeps Copy disabled when the selection is outside the console", () => {
    const { log } = setup();
    const outside = screen.getByTestId("outside");
    const range = document.createRange();
    range.selectNodeContents(outside);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    fireEvent.contextMenu(log);
    expect(screen.getByText("Copy").closest("[aria-disabled]")).not.toBeNull();
  });

  it("finds from the line in view when the first letter matches more than the cap above it", () => {
    const text = Array.from({ length: 3_000 }, (_, i) => `line ${i} a\n`).join("");
    const { log } = setup(text);
    log.scrollTop = 2_500 * 18;
    openFind(log);
    type("a");
    // The 500 lines from the one in view, after the 1 500 nearest above it: not the first 2 000 lines.
    expect(screen.getByText("1501/2000+")).toBeInTheDocument();
    expect(log.querySelector("[data-find-current]")?.closest("[data-index]")?.getAttribute("data-index")).toBe("2500");
  });
});
