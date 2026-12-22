import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
