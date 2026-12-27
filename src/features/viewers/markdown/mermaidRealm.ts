/**
 * A hidden same-origin frame with its own copy of Mermaid.
 *
 * While drawing, Mermaid measures a temporary copy of the diagram under `<body>`,
 * stylesheet included, and removes it afterwards. When WebKit adds or removes a
 * stylesheet in a document, it restyles every element in that document. That
 * takes about a second in a large Markdown preview, and the whole window stalls.
 * In the frame's own document, the same work restyles only a few elements.
 * If the frame cannot start, the same script runs in this document instead.
 */
import type { Mermaid } from "mermaid";
import frameScript from "./mermaidFrame.ts?worker&url";

export interface MermaidRealm {
  mermaid: Mermaid;
  /** The document Mermaid's temporary nodes live in. */
  document: Document;
}

const LOAD_TIMEOUT_MS = 15_000;

/**
 * CSP applied inside the Mermaid measurement iframe before Mermaid loads: blocks all
 * render-time network requests (e.g. `A@{ img: "https://..." }`, HTML `<img>` labels,
 * or CSS `url(https://...)`) that would otherwise fire before `localSvg()` sanitizes the SVG.
 */
const MERMAID_FRAME_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src data: blob:;";

let realm: Promise<MermaidRealm> | null = null;

export function loadMermaidRealm(): Promise<MermaidRealm> {
  realm ??= openFrame();
  realm.catch(() => (realm = null));
  return realm;
}

/** Runs the Mermaid entry script in `doc` and returns the Mermaid it exposes on `win`. */
async function runEntry(doc: Document, win: Window & { openideaMermaid?: Mermaid }): Promise<Mermaid> {
  if (win.openideaMermaid) return win.openideaMermaid;
  const script = doc.createElement("script");
  script.type = "module";
  script.src = new URL(frameScript, document.baseURI).href;
  await new Promise<void>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error("The Mermaid script did not load"));
    };
    const timer = setTimeout(fail, LOAD_TIMEOUT_MS);
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = fail;
    doc.head.append(script);
  });
  if (!win.openideaMermaid) throw new Error("The Mermaid script did not start");
  return win.openideaMermaid;
}

async function openFrame(): Promise<MermaidRealm> {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  // Laid out (Mermaid measures text) but never seen or hit.
  Object.assign(frame.style, {
    position: "fixed",
    left: "0",
    top: "0",
    width: "1600px",
    height: "1200px",
    border: "0",
    opacity: "0",
    pointerEvents: "none",
    zIndex: "-1",
    contain: "strict",
  });
  document.body.append(frame);
  try {
    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    if (!win || !doc) throw new Error("The Mermaid frame has no document");
    const csp = doc.createElement("meta");
    csp.httpEquiv = "Content-Security-Policy";
    csp.content = MERMAID_FRAME_CSP;
    doc.head.append(csp);
    // WebKit settles the frame's zoom when a sheet with an at-rule arrives. Mermaid's own sheet
    // has one: without this, it could change the scale after `calibrateFrame` measured it.
    const settle = doc.createElement("style");
    settle.textContent = "@keyframes openidea-settle{to{opacity:1}}";
    doc.head.append(settle);
    copyFontFaces(doc);
    return { mermaid: await runEntry(doc, win), document: doc };
  } catch (e) {
    frame.remove();
    throw e;
  }
}

/**
 * Makes `doc` measure in unzoomed CSS pixels. While the IDE is zoomed, WebKit can report the
 * sizes in a frame multiplied by the page zoom. Mermaid writes them into the drawing, so
 * node boxes come out too large and their labels sit left of the middle.
 */
export function calibrateFrame(doc: Document) {
  const root = doc.documentElement;
  root.style.removeProperty("zoom");
  const probe = doc.createElement("div");
  Object.assign(probe.style, { position: "absolute", width: "100px", height: "1px" });
  doc.body.append(probe);
  const scale = probe.getBoundingClientRect().width / 100;
  probe.remove();
  if (scale > 0 && Math.abs(scale - 1) > 0.001) root.style.setProperty("zoom", String(1 / scale));
}

/** The frame measures text in the same faces as the page: bundled ones from the stylesheets, user fonts from `document.fonts`. */
function copyFontFaces(target: Document) {
  const rules: string[] = [];
  for (const sheet of document.styleSheets) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    const base = sheet.href ?? document.baseURI;
    for (const rule of list) {
      if (rule instanceof CSSFontFaceRule) rules.push(absoluteUrls(rule.cssText, base));
    }
  }
  if (rules.length) {
    const style = target.createElement("style");
    style.textContent = rules.join("\n");
    target.head.append(style);
  }
  for (const face of document.fonts) {
    try {
      target.fonts.add(face);
    } catch {
      // Faces from @font-face rules belong to their document; the rules above cover them.
    }
  }
}

function absoluteUrls(css: string, base: string): string {
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (whole, quote: string, url: string) => {
    try {
      return `url(${quote}${new URL(url, base).href}${quote})`;
    } catch {
      return whole;
    }
  });
}
