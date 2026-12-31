import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from "@xterm/xterm";
import { createFontProbeCanvas } from "@/platform/fonts";
import { reducedMotion } from "@/platform/motion";
import { usePlatform } from "@/platform/platformInfo";

/** Milliseconds; the duration VS Code uses for its terminal. */
const WHEEL_SCROLL_MS = 125;
/** Milliseconds without output before the wheel is animated. */
const QUIET_MS = 1000;

export function createXterm(options: ITerminalOptions & ITerminalInitOnlyOptions): Terminal {
  const term = new Terminal({ ...options, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  measureOnConnectedCanvases(term);
  animateWheel(term);
  return term;
}

/**
 * Animates mouse wheel scrolling on Windows, where other panes scroll that way; xterm itself leaves
 * trackpads out. The option also covers keys and search results, so it is only set for the wheel event.
 * New output stops xterm's animation where it is, so while output arrives the wheel scrolls at once.
 */
function animateWheel(term: Terminal) {
  let lastOutput = -Infinity;
  const open = term.open.bind(term);
  term.open = (parent) => {
    open(parent);
    term.onWriteParsed(() => (lastOutput = performance.now()));
    term.element?.addEventListener(
      "wheel",
      () => {
        if (usePlatform.getState().os !== "windows" || reducedMotion()) return;
        if (performance.now() - lastOutput < QUIET_MS) return;
        term.options.smoothScrollDuration = WHEEL_SCROLL_MS;
        setTimeout(() => (term.options.smoothScrollDuration = 0));
      },
      { capture: true, passive: true },
    );
  };
}

/**
 * xterm 6.1 measures the cell and every glyph on `OffscreenCanvas`es it creates in `open()`.
 * WKWebView finds no user-installed font there and measures the fallback instead, so text drawn in
 * the chosen font drifts off the grid. Canvases connected to the document do find it.
 */
function measureOnConnectedCanvases(term: Terminal) {
  const open = term.open.bind(term);
  const canvases: HTMLCanvasElement[] = [];
  term.open = (parent) => {
    const Offscreen = globalThis.OffscreenCanvas;
    // Without it xterm measures in the document already.
    if (!Offscreen) return open(parent);
    globalThis.OffscreenCanvas = function (width: number, height: number) {
      const canvas = createFontProbeCanvas();
      canvas.width = width;
      canvas.height = height;
      canvases.push(canvas);
      return canvas;
    } as unknown as typeof OffscreenCanvas;
    try {
      open(parent);
    } finally {
      globalThis.OffscreenCanvas = Offscreen;
    }
  };
  term.loadAddon({
    activate: () => {},
    dispose: () => {
      for (const canvas of canvases.splice(0)) canvas.remove();
    },
  });
}
