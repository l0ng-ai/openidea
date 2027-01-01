/**
 * Heading extraction, scroll-spy calculation, and persisted visibility/pin state
 * for the Markdown Table of Contents sidebar (Preview Only and Live Preview).
 */
import { create } from "zustand";
import { isVirtualUri } from "@/platform/virtualDocs";

export const TOC_MIN_HEADINGS = 2;
export const TOC_MIN_PANE_WIDTH = 480;
export const TOC_MIN_PINNED_PANE_WIDTH = 640;
export const TOC_MAX_DEPTH = 4;

const VISIBLE_STORAGE_KEY = "openidea.markdown.toc.visible";
const PINNED_FILES_STORAGE_KEY = "openidea.markdown.toc.pinnedFiles";
const MAX_STORED_PINNED_FILES = 200;

export interface TocHeading {
  /** Unique key within the current snapshot (handles duplicate heading titles). */
  id: string;
  /** Semantic heading level 1..6. */
  level: number;
  /** Normalized depth 0..4 relative to the shallowest heading in the document. */
  depth: number;
  /** Clean display text stripped of invisible assistive MathML duplicates. */
  text: string;
  /** Live heading DOM element inside the document container. */
  element: HTMLElement;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Storage unavailable (private/restricted context).
  }
  return fallback;
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Storage unavailable.
  }
}

function persistablePath(filePath?: string): string | null {
  if (!filePath || isVirtualUri(filePath)) return null;
  return filePath;
}

function readStoredPinnedFiles(): Record<string, true> {
  try {
    const raw = localStorage.getItem(PINNED_FILES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, true> = {};
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) {
        delete out[item];
        out[item] = true;
      }
    }
    const keys = Object.keys(out);
    while (keys.length > MAX_STORED_PINNED_FILES) {
      const oldest = keys.shift()!;
      delete out[oldest];
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredPinnedFiles(files: Record<string, true>): void {
  const keys = Object.keys(files);
  while (keys.length > MAX_STORED_PINNED_FILES) {
    const oldest = keys.shift()!;
    delete files[oldest];
  }
  try {
    if (keys.length === 0) localStorage.removeItem(PINNED_FILES_STORAGE_KEY);
    else localStorage.setItem(PINNED_FILES_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Storage unavailable.
  }
}

interface MarkdownTocState {
  visible: boolean;
  /** Per-tab pin state for currently open tabs (`tabId -> boolean`). */
  pinnedByTab: Record<string, boolean>;
  /** Persisted file paths whose TOC was last left pinned (MRU order, newest last). */
  pinnedFiles: Record<string, true>;
}

export const useMarkdownToc = create<MarkdownTocState>(() => ({
  visible: readStoredBool(VISIBLE_STORAGE_KEY, true),
  pinnedByTab: {},
  pinnedFiles: readStoredPinnedFiles(),
}));

export function isMarkdownTocPinned(state: MarkdownTocState, tabId: string, filePath?: string): boolean {
  if (tabId in state.pinnedByTab) return state.pinnedByTab[tabId]!;
  const key = persistablePath(filePath);
  return Boolean(key && state.pinnedFiles[key]);
}

/** Captures a tab's initial pin state from its file's persisted preference so other open tabs stay independent. */
export function initMarkdownTocTab(tabId: string, filePath?: string): void {
  const state = useMarkdownToc.getState();
  if (tabId in state.pinnedByTab) return;
  const key = persistablePath(filePath);
  const initial = Boolean(key && state.pinnedFiles[key]);
  useMarkdownToc.setState((s) =>
    tabId in s.pinnedByTab ? s : { pinnedByTab: { ...s.pinnedByTab, [tabId]: initial } },
  );
}

/** Clears per-tab in-memory state when a Markdown tab closes (persisted file pin state is kept). */
export function releaseMarkdownTocTab(tabId: string): void {
  if (!(tabId in useMarkdownToc.getState().pinnedByTab)) return;
  useMarkdownToc.setState((s) => {
    if (!(tabId in s.pinnedByTab)) return s;
    const next = { ...s.pinnedByTab };
    delete next[tabId];
    return { pinnedByTab: next };
  });
}

export function toggleMarkdownTocVisible(): void {
  const next = !useMarkdownToc.getState().visible;
  writeStoredBool(VISIBLE_STORAGE_KEY, next);
  useMarkdownToc.setState({ visible: next });
}

export function setMarkdownTocPinned(tabId: string, pinned: boolean, filePath?: string): void {
  const key = persistablePath(filePath);
  useMarkdownToc.setState((s) => {
    const nextByTab = { ...s.pinnedByTab, [tabId]: pinned };
    if (!key) return { pinnedByTab: nextByTab };
    const nextFiles: Record<string, true> = { ...s.pinnedFiles };
    delete nextFiles[key];
    if (pinned) nextFiles[key] = true;
    writeStoredPinnedFiles(nextFiles);
    return { pinnedByTab: nextByTab, pinnedFiles: nextFiles };
  });
}

export function toggleMarkdownTocPinned(tabId: string, filePath?: string): void {
  const current = isMarkdownTocPinned(useMarkdownToc.getState(), tabId, filePath);
  setMarkdownTocPinned(tabId, !current, filePath);
}

/** Syncs the TOC store from `localStorage` (used when storage is reset between tests). */
export function syncMarkdownTocFromStorage(): void {
  useMarkdownToc.setState({
    visible: readStoredBool(VISIBLE_STORAGE_KEY, true),
    pinnedByTab: {},
    pinnedFiles: readStoredPinnedFiles(),
  });
}

function collectVisibleText(node: Node, parts: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.nodeValue) parts.push(node.nodeValue);
    return;
  }
  if (!(node instanceof Element)) return;
  const tag = node.tagName;
  if (tag === "STYLE" || tag === "SCRIPT" || tag === "MJX-ASSISTIVE-MML") return;
  if (node.classList.contains("katex-mathml")) return;
  if (node.classList.contains("katex")) {
    const html = node.querySelector(".katex-html");
    if (html) {
      collectVisibleText(html, parts);
      return;
    }
    const annotation = node.querySelector("annotation");
    if (annotation?.textContent) {
      parts.push(annotation.textContent);
      return;
    }
  }
  if (node.hasAttribute("data-math") && node.querySelector("mjx-container")) {
    const raw = node.getAttribute("data-math");
    if (raw) {
      parts.push(raw);
      return;
    }
  }
  if (tag === "IMG") {
    const alt = node.getAttribute("alt")?.trim();
    if (alt) parts.push(alt);
    return;
  }
  if (node.getAttribute("aria-hidden") === "true" && !node.classList.contains("katex-html")) return;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    collectVisibleText(child, parts);
  }
}

/** Extracts clean single-line text from a rendered heading element. */
export function extractHeadingText(heading: HTMLElement): string {
  const parts: string[] = [];
  collectVisibleText(heading, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function isIgnoredHeading(el: HTMLElement, root: HTMLElement): boolean {
  for (let cur: HTMLElement | null = el; cur && cur !== root; cur = cur.parentElement) {
    if (
      cur.hasAttribute("data-mermaid") ||
      cur.classList.contains("katex") ||
      cur.tagName === "MJX-CONTAINER" ||
      cur.getAttribute("aria-hidden") === "true"
    ) {
      return true;
    }
  }
  return false;
}

/** True when `el` sits inside a collapsed `<details>` element (outside its `<summary>`). */
export function isInsideClosedDetails(el: HTMLElement, root: HTMLElement): boolean {
  for (
    let details = el.closest("details");
    details && root.contains(details);
    details = details.parentElement?.closest("details") ?? null
  ) {
    if (!details.open) {
      const summary = details.querySelector(":scope > summary");
      if (!summary || !summary.contains(el)) return true;
    }
  }
  return false;
}

/** Opens every collapsed ancestor `<details>` containing `el` inside `root`. */
export function openAncestorDetails(el: HTMLElement, root: HTMLElement): HTMLDetailsElement[] {
  const opened: HTMLDetailsElement[] = [];
  for (
    let details = el.closest("details");
    details && root.contains(details);
    details = details.parentElement?.closest("details") ?? null
  ) {
    if (!details.open) {
      details.open = true;
      opened.push(details);
    }
  }
  return opened;
}

/** Collects all document headings inside `root`, normalized to depth `0..TOC_MAX_DEPTH`. */
export function extractHeadings(root: HTMLElement): TocHeading[] {
  const nodes = root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
  const raw: { level: number; text: string; element: HTMLElement }[] = [];
  let minLevel = 6;
  for (const el of nodes) {
    if (isIgnoredHeading(el, root)) continue;
    const text = extractHeadingText(el);
    if (!text) continue;
    const level = Number(el.tagName[1]);
    if (!Number.isInteger(level) || level < 1 || level > 6) continue;
    if (level < minLevel) minLevel = level;
    raw.push({ level, text, element: el });
  }
  if (raw.length === 0) return [];
  return raw.map((item, index) => ({
    id: `${index}:${item.level}:${item.element.id || item.text}`,
    level: item.level,
    depth: Math.min(item.level - minLevel, TOC_MAX_DEPTH),
    text: item.text,
    element: item.element,
  }));
}

export function sameHeadings(a: readonly TocHeading[], b: readonly TocHeading[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.element !== y.element || x.level !== y.level || x.depth !== y.depth || x.text !== y.text) return false;
  }
  return true;
}

/** Computes the scrollTop offset within `scrollEl` that aligns `target` near the top padding. */
export function headingScrollOffset(target: HTMLElement, scrollEl: HTMLElement, topInset = 16): number {
  const scrollRect = scrollEl.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const raw = targetRect.top - scrollRect.top + scrollEl.scrollTop - topInset;
  const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  return Math.max(0, Math.min(max, raw));
}

/**
 * Resolves the active heading index for the current scroll position.
 * Tracks the last visible heading that has crossed the top activation band,
 * snapping to the first heading at the top and the last visible heading at the bottom.
 */
export function activeHeadingIndex(headings: readonly TocHeading[], scrollEl: HTMLElement): number {
  if (headings.length === 0) return -1;
  const firstVisible = headings.findIndex((h) => !isInsideClosedDetails(h.element, scrollEl));
  const fallback = firstVisible >= 0 ? firstVisible : 0;
  if (scrollEl.scrollTop <= 2) return fallback;

  const scrollable = scrollEl.scrollHeight - scrollEl.clientHeight > 2;
  const atBottom = scrollable && scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 4;
  if (atBottom) {
    for (let i = headings.length - 1; i >= 0; i--) {
      if (!isInsideClosedDetails(headings[i]!.element, scrollEl)) return i;
    }
    return fallback;
  }

  const scrollRect = scrollEl.getBoundingClientRect();
  const threshold = scrollRect.top + Math.min(72, Math.max(24, scrollRect.height * 0.2));
  let active = -1;
  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i]!;
    if (isInsideClosedDetails(heading.element, scrollEl)) continue;
    if (heading.element.getBoundingClientRect().top <= threshold) {
      active = i;
    }
  }
  return active >= 0 ? active : fallback;
}
