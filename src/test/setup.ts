import { vi } from "vitest";
import type { EditorState } from "@codemirror/state";

/** Longer documents keep the time limit: tests check that the editor stays responsive with them. */
const MAX_WHOLE_PARSE = 100_000;
const { now } = Date;

// CodeMirror parses for 20 ms when a state is created or changed, and goes on in idle time. A busy machine
// uses that up, and the test reads an unfinished tree. In documents up to MAX_WHOLE_PARSE that parse has no
// time limit here, unless the test replaces `Date.now` to get an unfinished tree.
vi.mock("@codemirror/language", async (importOriginal) => {
  const module = await importOriginal<typeof import("@codemirror/language")>();
  const context = module.ParseContext.prototype as unknown as {
    state: EditorState;
    parse: object | null;
    work(until: number | (() => boolean), upto?: number): boolean;
  };
  const { work } = context;
  const started = new WeakSet<object>();
  context.work = function (until, upto) {
    // That parse is the first call on a new context; later ones are `ensureSyntaxTree` and the idle parse.
    const first = !started.has(this);
    started.add(this);
    if (!first || this.state.doc.length > MAX_WHOLE_PARSE || Date.now !== now) return work.call(this, until, upto);
    // `work` starts a new parse when one ends too early. A parser that always does would never finish.
    let parse: object | null = null;
    return work.call(this, () => (parse ??= this.parse) !== this.parse, upto);
  };
  return module;
});

// jsdom has no layout: give elements a size so virtualized lists render rows.
// Skip DOM/React testing imports for `// @vitest-environment node` files.
if (typeof window !== "undefined") {
  await import("@testing-library/jest-dom/vitest");
  const [{ afterAll, afterEach }, { cleanup }] = await Promise.all([
    import("vitest"),
    import("@testing-library/react"),
  ]);
  afterEach(() => cleanup());
  // React runs work left by the last test in immediates, which find no `window` once jsdom is gone.
  const { setImmediate } = globalThis; // Tests may leave fake timers on.
  afterAll(async () => {
    for (let i = 0; i < 50; i++) {
      // oxlint-disable-next-line no-await-in-loop -- each immediate can schedule the next one
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  // jsdom's user agent names the host OS; tests are written for macOS (⌘ keymaps) and opt into Windows explicitly.
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    get: () => "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) jsdom",
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 400 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 600 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 400 });

  if (!("ResizeObserver" in window)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (window as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  }
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
  Element.prototype.scrollIntoView ??= function () {};
  // xterm 6.1 measures glyph widths on a 2D canvas; jsdom has none, and its renderer
  // throws without a context. Every glyph counts as one 8px cell, which is all the
  // tests read (they assert markup and classes, not pixels).
  const context2d = {
    font: "",
    fillRect() {},
    fillText() {},
    measureText: (text: string) => ({
      width: text.length * 8,
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
    }),
  } as unknown as CanvasRenderingContext2D;
  HTMLCanvasElement.prototype.getContext = ((contextId: string) =>
    contextId === "2d" ? context2d : null) as HTMLCanvasElement["getContext"];
  // No layout either: CodeMirror measures text ranges when it positions the caret,
  // tooltips and line heights, sometimes in an animation frame after a test ends.
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.scrollTo ??= function () {} as Element["scrollTo"];
  if (!("Highlight" in globalThis)) {
    class HighlightStub extends Set<AbstractRange> {
      priority = 0;
    }
    (globalThis as unknown as { Highlight: unknown }).Highlight = HighlightStub;
  }
  const gCss = ((globalThis as unknown as { CSS?: Record<string, unknown> }).CSS ??= {});
  gCss.highlights ??= new Map<string, Set<AbstractRange>>();
}
