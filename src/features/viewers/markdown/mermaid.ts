/**
 * Mermaid diagrams in the Markdown preview. `renderMarkdown` emits a
 * `[data-mermaid]` placeholder holding the source in `pre > code`; this module
 * turns placeholders into SVG. Mermaid is loaded on first use only (`./mermaidRealm`).
 */
import { fontsLoaded } from "@/platform/fonts";
import type { Mermaid } from "mermaid";
import { resolveTokenColor, toRgb } from "@/platform/cssColor";
import { themeKey } from "@/platform/themeWatch";
import { attachPanZoom } from "../panZoom";
import { attachDiagramTools, TOOLS_ATTR } from "./mermaidTools";
import { localSvg } from "./localSvg";
import { reid } from "./svgIds";
import { svgElementSize } from "@/ui/svgSize";
import { hostDrawing, hostedSvg, INLINE_DRAWING_MAX_WIDTH } from "./diagramHost";
import { applyMermaidLayoutToSvg, shouldApplyMermaidLayout, syncMermaidNodeTextAlignment } from "./mermaidLayout";
import { calibrateFrame, loadMermaidRealm, type MermaidRealm } from "./mermaidRealm";
import { clearMermaidLayout } from "./mermaidVisualModel";

export const MERMAID_SELECTOR = "[data-mermaid]";
const OUTPUT_CLASS = "mermaid-output";
const RENDERED_ATTR = "data-mermaid-state";

type Result = { svg: string } | { error: string };

let loading: Promise<MermaidRealm> | null = null;
let configured = "";
let seq = 0;
/** Results by theme + source, so edits elsewhere in the file don't re-render diagrams. */
const cache = new Map<string, Result>();
const CACHE_LIMIT = 64;
/** What each placeholder shows (theme + source): a later pass leaves those it already drew alone. */
const drawn = new WeakMap<HTMLElement, string>();
/** mermaid's render isn't re-entrant across configuration changes: one at a time. */
let queue: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<MermaidRealm> {
  loading ??= loadMermaidRealm();
  loading.catch(() => (loading = null));
  return loading;
}

/**
 * Diagram colours from the IDE tokens. Mermaid parses only hex and `rgb()`, so
 * tokens a theme writes as `hsl()`, `color-mix()` or `var()` are resolved to RGB.
 *
 * Shape fills cannot be the editor surface: on a dark theme that is nearly the
 * preview background, so nodes, actors and slices paint as black. Class-diagram
 * text is `nodeBorder`, so that has to be the foreground, not a chrome border.
 * `darkMode` then darkens every `cScale*` by 75%; series colours are passed
 * explicitly because a later override restores them.
 */
function themeVariables(): Record<string, string | boolean> {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const token = (...names: string[]) => {
    for (const n of names) {
      const v = css.getPropertyValue(n).trim();
      if (/^(#[0-9a-f]{3,8}|rgba?\([^)]*\))$/i.test(v)) return v;
      const resolved = v ? resolveTokenColor(n, root) : null;
      if (resolved) return toRgb(resolved);
    }
    return undefined;
  };
  const dark = root.dataset.theme !== "light";
  const canvas = token("--bg-editor", "--bg-app");
  const surface = dark ? token("--bg-floating-toolbar", "--bg-popup", "--bg-elev") : token("--bg-elev", "--bg-popup");
  const cluster = dark
    ? token("--bg-selected", "--bg-floating-toolbar", "--bg-elev")
    : token("--bg-hover", "--bg-elev");
  const ink = token("--fg-strong", "--fg");
  const line = token("--fg-secondary", "--fg");
  const text = token("--fg");
  const series = [
    "--accent",
    "--chart-series",
    "--success",
    "--warning",
    "--info",
    "--danger",
    "--link",
    "--vcs-modified",
  ]
    .map((name) => token(name))
    .filter((color): color is string => Boolean(color));
  const vars: Record<string, string | undefined> = {
    background: canvas,
    mainBkg: surface,
    secondBkg: surface,
    primaryColor: series[0] ?? surface,
    secondaryColor: series[1] ?? surface,
    tertiaryColor: series[2] ?? surface,
    primaryBorderColor: ink,
    secondaryBorderColor: line,
    tertiaryBorderColor: line,
    nodeBorder: ink,
    primaryTextColor: ink,
    secondaryTextColor: ink,
    tertiaryTextColor: ink,
    nodeTextColor: ink,
    textColor: text,
    titleColor: ink,
    classText: ink,
    lineColor: line,
    defaultLinkColor: line,
    edgeLabelBackground: canvas,
    clusterBkg: cluster,
    clusterBorder: line,
    actorBkg: surface,
    actorBorder: line,
    actorTextColor: ink,
    actorLineColor: line,
    signalColor: text,
    signalTextColor: text,
    labelBoxBkgColor: surface,
    labelBoxBorderColor: line,
    labelTextColor: ink,
    loopTextColor: ink,
    activationBkgColor: cluster,
    activationBorderColor: line,
    sequenceNumberColor: canvas,
    sectionBkgColor: cluster,
    sectionBkgColor2: surface,
    altSectionBkgColor: canvas,
    excludeBkgColor: surface,
    taskBkgColor: surface,
    taskBorderColor: ink,
    activeTaskBkgColor: cluster,
    activeTaskBorderColor: token("--accent"),
    doneTaskBkgColor: surface,
    doneTaskBorderColor: line,
    critBkgColor: surface,
    critBorderColor: token("--danger"),
    taskTextColor: ink,
    taskTextDarkColor: ink,
    taskTextOutsideColor: text,
    taskTextClickableColor: token("--link", "--accent"),
    gridColor: line,
    todayLineColor: token("--danger"),
    vertLineColor: token("--accent"),
    labelBackgroundColor: surface,
    compositeBackground: canvas,
    compositeTitleBackground: surface,
    compositeBorder: line,
    innerEndBackground: canvas,
    altBackground: cluster,
    pieStrokeColor: line,
    pieOuterStrokeColor: line,
    pieTitleTextColor: ink,
    pieSectionTextColor: text,
    pieLegendTextColor: ink,
    branchLabelColor: ink,
    tagLabelColor: ink,
    tagLabelBackground: surface,
    commitLabelColor: ink,
    commitLabelBackground: surface,
    archEdgeColor: line,
    archEdgeArrowColor: line,
    archGroupBorderColor: line,
    errorBkgColor: surface,
    errorTextColor: token("--danger"),
    attributeBackgroundColorOdd: surface,
    attributeBackgroundColorEven: cluster,
  };
  for (let i = 0; i < 12 && series.length; i++) {
    const color = series[i % series.length]!;
    vars[`cScale${i}`] = color;
    vars[`cScaleInv${i}`] = ink;
    vars[`cScaleLabel${i}`] = ink;
    vars[`pie${i + 1}`] = color;
    if (i < 8) {
      vars[`git${i}`] = color;
      vars[`gitBranchLabel${i}`] = ink;
    }
  }
  // `none` drops the built-in light-grey halo, which reads as a grey smudge on dark surfaces.
  const out: Record<string, string | boolean> = { darkMode: dark, useGradient: false, dropShadow: "none" };
  for (const [k, v] of Object.entries(vars)) if (v) out[k] = v;
  const font = css.getPropertyValue("--font-ui").trim();
  if (font) out.fontFamily = font;
  return out;
}

function configure(mermaid: Mermaid, key: string) {
  if (configured === key) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    // These go into the diagram's stylesheet as written: a diagram setting them could fetch from any host.
    secure: ["themeCSS", "fontFamily", "altFontFamily"],
    suppressErrorRendering: true,
    theme: "base",
    // Each diagram type defaults to "neo": the start state is hard-coded
    // black, and strokes become a gradient of the border colour.
    look: "classic",
    themeVariables: themeVariables(),
  });
  configured = key;
}

function removeTemp(doc: Document, id: string) {
  // mermaid measures in detached-from-preview nodes under <body>: `d<id>` (and `i<id>` when sandboxed).
  for (const tmp of [`d${id}`, `i${id}`, id]) doc.getElementById(tmp)?.remove();
}

function yieldForPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (document.hidden) {
      setTimeout(resolve, 0);
      return;
    }
    const frame = requestAnimationFrame(() => {
      clearTimeout(deadline);
      // The task runs after the frame, outside the browser's paint callbacks
      setTimeout(resolve, 0);
    });
    const deadline = setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 100);
  });
}

async function renderOne(source: string, key: string, live: () => boolean): Promise<Result | null> {
  const { mermaid, document: doc } = await loadMermaid();
  const font = getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim();
  await fontsLoaded(font, 16);
  if (doc !== document && font) await doc.fonts.load(`16px ${font}`).catch(() => undefined);
  if (!live()) return null;
  await yieldForPaint();
  if (!live()) return null;
  configure(mermaid, key);
  if (doc !== document) calibrateFrame(doc);
  const id = `openidea-mermaid-${++seq}`;
  try {
    const { svg } = await mermaid.render(id, source);
    return { svg };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { error: msg.trim() || "Invalid diagram" };
  } finally {
    removeTemp(doc, id);
  }
}

/** Resolves `null` when the pass was superseded before its turn came. */
function enqueue(source: string, key: string, live: () => boolean): Promise<Result | null> {
  const baseSource = clearMermaidLayout(source);
  const k = `${key}\n${baseSource}`;
  const p = queue.then(async () => {
    if (!live()) return null;
    const cached = cache.get(k);
    if (cached) return cached;
    const result = await renderOne(baseSource, key, live);
    if (result) remember(k, result);
    return result;
  });
  queue = p.catch(() => undefined);
  return p;
}

function remember(k: string, r: Result) {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(k, r);
}

function show(block: HTMLElement, result: Result | null, stale?: Node, source?: string) {
  block.querySelector(`:scope > .${OUTPUT_CLASS}`)?.remove();
  block.querySelector(`:scope > [${TOOLS_ATTR}]`)?.remove();
  const out = document.createElement("div");
  out.className = OUTPUT_CLASS;
  let svg: SVGSVGElement | null = null;
  if (result && "svg" in result) {
    const drawing = localSvg(reid(result.svg));
    // WebKit paints relatively positioned MathML wrappers at the SVG origin
    for (const label of drawing.querySelectorAll<HTMLElement>("foreignObject .katex:has(> math)")) {
      label.style.position = "static";
    }
    svg = drawing.querySelector("svg");
    if (svg) {
      syncMermaidNodeTextAlignment(svg);
      if (source && shouldApplyMermaidLayout(source)) {
        applyMermaidLayoutToSvg(svg, source);
      }
    }
    out.append(hostDrawing(drawing));
    block.setAttribute(RENDERED_ATTR, "ok");
  } else if (result) {
    out.setAttribute("role", "alert");
    out.textContent = result.error;
    block.setAttribute(RENDERED_ATTR, "error");
  } else if (stale) {
    // The diagram before this edit, until the new one is ready (no flicker while typing).
    const copy = stale.cloneNode(true);
    if (copy instanceof SVGSVGElement) {
      svg = copy;
      out.append(hostDrawing(copy));
    } else {
      out.append(copy);
    }
    block.setAttribute(RENDERED_ATTR, "ok");
  } else {
    block.setAttribute(RENDERED_ATTR, "pending");
    return;
  }
  block.append(out);
  if (block.getAttribute(RENDERED_ATTR) === "ok") {
    if (svg && source && shouldApplyMermaidLayout(source)) {
      applyMermaidLayoutToSvg(svg, source);
    }
    attachPanZoom(out);
    if (svg) {
      const size = svgElementSize(svg);
      if (size) {
        svg.dataset.naturalWidth = "";
        const width = Number(size.w.toFixed(2));
        svg.style.setProperty("--diagram-width", `${width}px`);
        svg.style.setProperty("--diagram-units", String(width));
        svg.style.maxWidth = INLINE_DRAWING_MAX_WIDTH;
      }
      attachDiagramTools(block, svg);
    }
  }
}

export const hasMermaid = (root: ParentNode) => root.querySelector(MERMAID_SELECTOR) !== null;

export type MermaidSvgResult = { svg: string; width?: number } | { error: string };

/**
 * Renders a single Mermaid diagram source to a sanitized SVG string (using the
 * active IDE theme and shared diagram cache) for sandboxed MDX previews.
 */
export async function renderMermaidSvg(
  source: string,
  isLive: () => boolean = () => true,
): Promise<MermaidSvgResult | null> {
  const trimmed = source.replace(/\n+$/, "");
  const result = await enqueue(trimmed, themeKey(), isLive);
  if (!result) return null;
  if ("error" in result) return result;
  const frag = localSvg(reid(result.svg));
  for (const label of frag.querySelectorAll<HTMLElement>("foreignObject .katex:has(> math)")) {
    label.style.position = "static";
  }
  const svgEl = frag.querySelector("svg");
  if (svgEl) {
    syncMermaidNodeTextAlignment(svgEl);
    if (shouldApplyMermaidLayout(trimmed)) {
      applyMermaidLayoutToSvg(svgEl, trimmed);
    }
  }
  const size = svgEl ? svgElementSize(svgEl) : null;
  const box = document.createElement("div");
  box.append(frag);
  return {
    svg: box.innerHTML,
    ...(size ? { width: Number(size.w.toFixed(2)) } : {}),
  };
}

export interface MermaidPass {
  /** Whether some diagram renders asynchronously (it changes the layout when `done`). */
  async: boolean;
  /** Settles when every diagram of the pass is in place (or the pass was cancelled). */
  done: Promise<void>;
  cancel(): void;
}

/**
 * Renders the placeholders under `root`. `previous` holds the last rendered
 * output per block index of the same preview (updated in place) and stands in
 * while a changed diagram renders. Cached results are applied synchronously.
 */
export function renderMermaidIn(
  root: HTMLElement,
  previous: Node[] = [],
  defer?: (hasPrevious: boolean) => boolean,
): MermaidPass {
  const blocks = [...root.querySelectorAll<HTMLElement>(MERMAID_SELECTOR)];
  let live = true;
  if (!blocks.length) return { async: false, done: Promise.resolve(), cancel: () => {} };
  const key = themeKey();
  const pending: Promise<void>[] = [];
  const rendering = new Map<string, Promise<Result | null>>();
  blocks.forEach((block, i) => {
    const source = (block.querySelector("code")?.textContent ?? "").replace(/\n+$/, "");
    const baseSource = clearMermaidLayout(source);
    const fullKey = `${key}\n${source}`;
    const cacheKey = `${key}\n${baseSource}`;
    const keep = () => {
      const out = block.querySelector(`:scope > .${OUTPUT_CLASS}`);
      if (out && block.getAttribute(RENDERED_ATTR) === "ok") previous[i] = hostedSvg(out) ?? out.firstChild ?? out;
    };
    if (drawn.get(block) === fullKey && block.querySelector(`:scope > .${OUTPUT_CLASS}`)) {
      keep();
      return;
    }
    const cached = cache.get(cacheKey);
    if (cached) {
      show(block, cached, undefined, source);
      drawn.set(block, fullKey);
      keep();
      return;
    }
    drawn.delete(block);
    const hasPrevious = Boolean(previous[i] || block.querySelector(`:scope > .${OUTPUT_CLASS}`));
    if (defer?.(hasPrevious)) {
      if (!block.querySelector(`:scope > .${OUTPUT_CLASS}`)) show(block, null, previous[i]);
      return;
    }
    show(block, null, previous[i]);
    let result = rendering.get(cacheKey);
    if (!result) {
      result = enqueue(source, key, () => live && !defer?.(hasPrevious));
      rendering.set(cacheKey, result);
    }
    pending.push(
      result.then((r) => {
        if (!live || !r) return;
        show(block, r, undefined, source);
        drawn.set(block, fullKey);
        keep();
      }),
    );
  });
  previous.length = blocks.length;
  return {
    async: pending.length > 0,
    done: Promise.all(pending).then(() => undefined),
    cancel: () => {
      live = false;
    },
  };
}

/** For tests. */
export function resetMermaidForTests() {
  cache.clear();
  configured = "";
  loading = null;
}
