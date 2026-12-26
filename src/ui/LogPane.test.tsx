import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { LogPane, type LogLine } from "./LogPane";
import { PopupDocument } from "./popupDocument";

type Push = (l: LogLine) => void;

function source() {
  const pushes: Push[] = [];
  const exits: ((code: number | null) => void)[] = [];
  const stops: ReturnType<typeof vi.fn>[] = [];
  const start = vi.fn(
    (
      onLine: Push,
      _onError: (message: string) => void,
      _on: ReadonlySet<string>,
      onExit: (code: number | null) => void,
    ) => {
      pushes.push(onLine);
      exits.push(onExit);
      const stop = vi.fn();
      stops.push(stop);
      return stop;
    },
  );
  const push = (text: string, stderr = false) => pushes.at(-1)!({ text, stderr });
  const exit = (code: number | null) => act(() => exits.at(-1)!(code));
  return { start, stops, push, exit };
}

let frames: FrameRequestCallback[] = [];
const runFrames = () =>
  act(() => {
    const run = frames;
    frames = [];
    run.forEach((f) => f(0));
  });

beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => frames.push(fn));
  // jsdom has no layout: the setup makes every element 600px tall, but a log row is one code line.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(22);
});

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
  useProject.setState({ settings: null });
});

describe("LogPane", () => {
  it("drops output that arrives after the source was stopped", () => {
    const s = source();
    const { unmount } = render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    const late = s.start.mock.calls.at(-1)![0];
    unmount();
    expect(() => late({ text: "late", stderr: false })).not.toThrow();
    expect(frames).toHaveLength(0);
  });

  it("says when the program finished, after its last lines", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    s.push("done");
    s.exit(3);
    expect(screen.getByRole("log").textContent).toBe("doneProcess finished with exit code 3");
  });

  it("appends lines and strips ANSI", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    s.push("\x1b[31mred\x1b[0m");
    runFrames();
    expect(screen.getByRole("log").textContent).toBe("red");
  });

  it("keeps the last 5000 lines", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    for (let i = 0; i <= 5000; i++) s.push(`line ${i}`);
    runFrames();
    // Rows are virtualized: the container is as tall as the buffer, and the first mounted row is line 1.
    const rows = screen.getByRole("log").firstElementChild as HTMLElement;
    expect(rows.style.height).toBe(`${5000 * 22}px`);
    expect(rows.firstElementChild?.textContent).toBe("line 1");
  });

  it("mounts only the rows near the viewport", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    for (let i = 0; i < 500; i++) s.push(`line ${i}`);
    runFrames();
    const rows = screen.getByRole("log").firstElementChild!.children;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(screen.queryByText("line 499")).toBeNull();
  });

  it("copies the whole buffer after Select All, though only the visible rows are mounted", () => {
    usePlatform.setState({ os: "macos" });
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    for (let i = 0; i < 500; i++) s.push(`line ${i}`);
    runFrames();
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "a", code: "KeyA", metaKey: true });
    const setData = vi.fn();
    fireEvent.copy(log, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith("text/plain", Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n"));
  });

  it("selects and copies the whole buffer after the pane moves into a detached window's document", () => {
    usePlatform.setState({ os: "macos" });
    const frame = document.body.appendChild(document.createElement("iframe"));
    try {
      const doc = frame.contentDocument!;
      const s = source();
      const view = (owner: Document) => (
        <PopupDocument.Provider value={owner}>
          <LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />
        </PopupDocument.Provider>
      );
      const { container, rerender } = render(view(document));
      for (let i = 0; i < 500; i++) s.push(`line ${i}`);
      runFrames();
      // ToolWindowSurface moves the mounted panel into the child window's document without remounting it.
      doc.body.append(container);
      rerender(view(doc));
      const log = container.querySelector<HTMLElement>("[role=log]")!;
      log.focus();
      // macOS Edit › Select All asks the body with `selectstart` first.
      const selectStart = new Event("selectstart", { bubbles: true, cancelable: true });
      doc.body.dispatchEvent(selectStart);
      expect(selectStart.defaultPrevented).toBe(true);
      const setData = vi.fn();
      fireEvent.copy(log, { clipboardData: { setData } });
      expect(setData).toHaveBeenCalledWith("text/plain", Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n"));
    } finally {
      frame.remove();
    }
  });

  it("restarts the source when a toggle flips", () => {
    const s = source();
    render(
      <LogPane
        start={s.start}
        sourceKey="a"
        live
        ariaLabel="Log"
        toggles={[{ id: "timestamps", label: "Timestamps" }]}
      />,
    );
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.start.mock.calls[0]?.[2]).toEqual(new Set());
    fireEvent.click(screen.getByRole("switch", { name: "Timestamps" }));
    expect(s.start).toHaveBeenCalledTimes(2);
    expect(s.start.mock.calls[1]?.[2]).toEqual(new Set(["timestamps"]));
    expect(s.stops.at(0)).toHaveBeenCalled();
  });

  it("stops the source on unmount", () => {
    const s = source();
    const { unmount } = render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    unmount();
    expect(s.stops.at(0)).toHaveBeenCalled();
  });
  it("shows ANSI colours and log level colours instead of escape codes", () => {
    useProject.setState({ settings: { console: { logColors: { enabled: true } } } as never });
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    s.push("\x1b[32mstarted\x1b[0m on port 8080");
    s.push("2026-11-21 ERROR boom");
    runFrames();
    const log = screen.getByRole("log", { name: "Log" });
    expect(log.textContent).not.toContain("\x1b");
    expect(screen.getByText("started")).toHaveStyle({ color: "var(--ansi-green)" });
    expect(screen.getByText("2026-11-21 ERROR boom").closest("div")!.style.color).not.toBe("");
  });

  it("finds text in the log, highlights matches and keeps the query across restarts and Clear", () => {
    usePlatform.setState({ os: "macos" });
    const s = source();
    render(
      <LogPane
        start={s.start}
        sourceKey="a"
        live
        searchable
        ariaLabel="Log"
        toggles={[{ id: "timestamps", label: "Timestamps" }]}
      />,
    );
    s.push("\x1b[31mfirst ERROR\x1b[0m");
    s.push("second error");
    runFrames();
    const log = screen.getByRole("log", { name: "Log" });
    fireEvent.keyDown(log, { key: "f", code: "KeyF", metaKey: true });
    const input = screen.getByLabelText("Find") as HTMLInputElement;
    expect(screen.getByRole("search")).toBeInTheDocument();
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "error" } });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(log.querySelectorAll("mark")).toHaveLength(2);
    expect(log.querySelector("mark[data-current]")?.textContent).toBe("ERROR");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(log.querySelector("mark[data-current]")?.textContent).toBe("error");
    fireEvent.click(screen.getByRole("button", { name: "Previous Occurrence" }));
    expect(screen.getByText("1/2")).toBeInTheDocument();

    // Live output updates the count; toggling Timestamps restarts the source but keeps the query.
    s.push("third error");
    runFrames();
    expect(screen.getByText("1/3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Timestamps" }));
    expect(screen.getByLabelText("Find")).toHaveValue("error");
    s.push("after error");
    runFrames();
    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Log" }).querySelector("mark[data-current]")?.textContent).toBe("error");

    // Clear empties the log and the match list, keeping the search field.
    fireEvent.click(screen.getAllByRole("button", { name: "Clear" })[0]!);
    expect(screen.getByLabelText("Find")).toHaveValue("error");
    expect(screen.getByText("0 results")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByLabelText("Find"), { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.getByRole("log", { name: "Log" })).toHaveFocus();
  });

  it("stays on the match gone to while new lines push old ones out of the log", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live searchable ariaLabel="Log" />);
    for (let i = 0; i < 5000; i++) s.push(i === 10 || i === 4000 ? `error ${i}` : `line ${i}`);
    runFrames();
    fireEvent.click(screen.getByRole("button", { name: "Find in Log" }));
    const input = screen.getByLabelText("Find");
    fireEvent.change(input, { target: { value: "error" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    for (let i = 0; i < 100; i++) s.push(`later ${i}`);
    s.push("error later");
    runFrames();
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });

  it("supports Match Case, Words and Regex in the log find bar", () => {
    usePlatform.setState({ os: "macos" });
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live searchable ariaLabel="Log" />);
    s.push("error ERROR err");
    runFrames();
    fireEvent.keyDown(screen.getByRole("log", { name: "Log" }), { key: "f", code: "KeyF", metaKey: true });
    const input = screen.getByLabelText("Find") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ERROR" } });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
    expect(screen.getByText("1/1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Match Case" }));

    fireEvent.change(input, { target: { value: "err" } });
    expect(screen.getByText("1/3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Words" }));
    expect(screen.getByText("1/1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Words" }));

    fireEvent.click(screen.getByRole("button", { name: "Regex" }));
    fireEvent.change(input, { target: { value: "err(or)?" } });
    expect(screen.getByText("1/3")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "(" } });
    expect(screen.getByText("Bad regex")).toBeInTheDocument();
  });

  it("stops following when scrolled up and follows again from Scroll to End", () => {
    const s = source();
    render(<LogPane start={s.start} sourceKey="a" live ariaLabel="Log" />);
    const end = screen.getByRole("button", { name: "Scroll to End" });
    expect(end).toHaveAttribute("aria-pressed", "true");
    const log = screen.getByRole("log", { name: "Log" });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 100 });
    log.scrollTop = 200;
    fireEvent.scroll(log);
    expect(end).toHaveAttribute("aria-pressed", "false");
    s.push("more");
    runFrames();
    expect(log.scrollTop).toBe(200);
    fireEvent.click(end);
    expect(end).toHaveAttribute("aria-pressed", "true");
    expect(log.scrollTop).toBe(1000);
  });
});
