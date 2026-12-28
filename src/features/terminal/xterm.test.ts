import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { createXterm } from "./xterm";

it("keeps the cursor, emoji and following text in the expected cells", async () => {
  const term = createXterm({});
  try {
    await new Promise<void>((resolve) => term.write("abc\u{1f424} |", resolve));
    const buffer = term.buffer.active;
    const line = buffer.getLine(buffer.cursorY)!;
    expect(line.getCell(3)?.getWidth()).toBe(2);
    expect(line.getCell(4)?.getWidth()).toBe(0);
    expect(line.getCell(5)?.getChars()).toBe(" ");
    expect(line.getCell(6)?.getChars()).toBe("|");
    expect(buffer.cursorX).toBe(7);
  } finally {
    term.dispose();
  }
});

/** Metrics as WKWebView reports them: a user-installed font only resolves in the document. */
const metrics = (connected: boolean) => ({
  width: connected ? 7.5 : 9,
  fontBoundingBoxAscent: 12,
  fontBoundingBoxDescent: 4,
});

class FakeOffscreenCanvas {
  getContext() {
    return { font: "", measureText: () => metrics(false) };
  }
}

const cellWidth = (term: unknown) =>
  (term as { _core: { _charSizeService: { width: number } } })._core._charSizeService.width;

describe("createXterm", () => {
  let host: HTMLElement;

  beforeEach(() => {
    host = document.body.appendChild(document.createElement("div"));
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      const isConnected = () => this.isConnected;
      return { font: "", measureText: () => metrics(isConnected()) } as unknown as RenderingContext;
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("measures the cell where user-installed fonts resolve, and leaves nothing behind", () => {
    const term = createXterm({ fontFamily: "IosevkaTerm Nerd Font Mono", fontSize: 15 });
    term.open(host);
    expect(cellWidth(term)).toBe(7.5);
    expect(globalThis.OffscreenCanvas).toBe(FakeOffscreenCanvas);

    term.dispose();
    host.remove();
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
  });
});

describe("wheel scrolling", () => {
  const { os } = usePlatform.getState();
  afterEach(() => {
    usePlatform.setState({ os });
    delete document.documentElement.dataset.reduceMotion;
    vi.useRealTimers();
  });

  /** The scroll duration while xterm handles a wheel event, and after it. */
  async function durations(sinceOutput: number) {
    vi.useFakeTimers();
    const term = createXterm({ smoothScrollDuration: 0 });
    const host = document.body.appendChild(document.createElement("div"));
    try {
      term.open(host);
      term.write("output");
      await vi.advanceTimersByTimeAsync(sinceOutput);
      let during: number | undefined;
      const inner = term.element!.firstElementChild!;
      inner.addEventListener("wheel", () => (during = term.options.smoothScrollDuration));
      inner.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
      vi.runAllTimers();
      return [during, term.options.smoothScrollDuration];
    } finally {
      term.dispose();
      host.remove();
    }
  }

  it("animates the wheel on Windows, and nothing else", async () => {
    usePlatform.setState({ os: "windows" });
    expect(await durations(2000)).toEqual([125, 0]);
  });

  it("scrolls at once while output arrives, which would stop the animation", async () => {
    usePlatform.setState({ os: "windows" });
    expect(await durations(100)).toEqual([0, 0]);
  });

  it.each([
    ["other systems", () => usePlatform.setState({ os: "macos" })],
    ["reduced motion", () => (document.documentElement.dataset.reduceMotion = "")],
  ])("scrolls at once with %s", async (_name, prepare) => {
    usePlatform.setState({ os: "windows" });
    prepare();
    expect(await durations(2000)).toEqual([0, 0]);
  });
});
