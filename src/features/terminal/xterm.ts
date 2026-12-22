import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITerminalInitOnlyOptions, type ITerminalOptions } from "@xterm/xterm";
import { createFontProbeCanvas } from "@/platform/fonts";

export function createXterm(options: ITerminalOptions & ITerminalInitOnlyOptions): Terminal {
  const term = new Terminal({ ...options, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  measureOnConnectedCanvases(term);
  return term;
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
