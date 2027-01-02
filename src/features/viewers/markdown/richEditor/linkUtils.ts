/**
 * ProseMirror / TipTap helpers for inspecting, anchoring, and editing Markdown
 * hyperlinks in place without stripping nested inline marks (such as inline code
 * or bold inside a link).
 */
import type { VirtualElement } from "@floating-ui/react-dom";
import type { Editor } from "@tiptap/react";
import type { Mark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { resolveLink } from "../render";
import { isAllowedMarkdownLinkUri } from "./schema";

export interface ActiveLinkRange {
  from: number;
  to: number;
  href: string;
  title: string | null;
  text: string;
  isExistingLink: boolean;
}

export type LinkDestinationKind = "external" | "file" | "anchor" | "invalid";

interface LinkRun {
  from: number;
  to: number;
  href: string;
  title: string | null;
}

function linkMarkOf(marks: readonly Mark[]): Mark | null {
  for (const mark of marks) {
    if (mark.type.name === "link") return mark;
  }
  return null;
}

function sameLinkAttrs(a: { href: string; title: string | null }, b: { href: string; title: string | null }): boolean {
  return a.href === b.href && a.title === b.title;
}

function collectLinkRunsInBlock(block: ProseMirrorNode, blockContentStart: number): LinkRun[] {
  const runs: LinkRun[] = [];
  block.forEach((child, offset) => {
    const mark = linkMarkOf(child.marks);
    if (!mark) return;
    const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
    const title = typeof mark.attrs.title === "string" && mark.attrs.title ? mark.attrs.title : null;
    const from = blockContentStart + offset;
    const to = from + child.nodeSize;
    const prev = runs.at(-1);
    if (prev && prev.to === from && sameLinkAttrs(prev, { href, title })) {
      prev.to = to;
    } else {
      runs.push({ from, to, href, title });
    }
  });
  return runs;
}

function toActiveLinkRange(doc: ProseMirrorNode, run: LinkRun): ActiveLinkRange {
  return {
    from: run.from,
    to: run.to,
    href: run.href,
    title: run.title,
    text: doc.textBetween(run.from, run.to, ""),
    isExistingLink: true,
  };
}

/**
 * Finds the contiguous link mark covering `pos`.
 *
 * When `includeEdge` is false (caret browsing), requires `pos` to lie strictly
 * inside the link so typing immediately before or after a link does not keep
 * the preview pill open. When `includeEdge` is true (explicit Edit / click on
 * an anchor element), boundary positions match too.
 */
export function getLinkRangeAtPos(state: EditorState, pos: number, includeEdge: boolean): ActiveLinkRange | null {
  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)));
  const parent = $pos.parent;
  if (!parent.isTextblock) return null;
  const blockContentStart = $pos.start();
  const runs = collectLinkRunsInBlock(parent, blockContentStart);
  for (const run of runs) {
    if (includeEdge ? pos >= run.from && pos <= run.to : pos > run.from && pos < run.to) {
      return toActiveLinkRange(state.doc, run);
    }
  }
  return null;
}

/**
 * Resolves the link range that should display the non-modal Preview Pill for
 * the current selection, or `null` when the caret is outside a link or spans
 * non-link content.
 */
export function findPreviewLinkRange(state: EditorState): ActiveLinkRange | null {
  const { from, to, empty } = state.selection;
  if (empty) {
    return getLinkRangeAtPos(state, from, false);
  }
  const $from = state.doc.resolve(from);
  const $to = state.doc.resolve(to);
  if ($from.parent !== $to.parent || !$from.parent.isTextblock) return null;
  const runs = collectLinkRunsInBlock($from.parent, $from.start());
  for (const run of runs) {
    if (from >= run.from && to <= run.to) {
      return toActiveLinkRange(state.doc, run);
    }
  }
  return null;
}

/**
 * Resolves the exact ProseMirror range of a clicked DOM `<a>` element inside
 * the editor, including single-character links where the caret lands on an edge.
 */
export function getLinkRangeForAnchor(view: EditorView, anchor: HTMLAnchorElement): ActiveLinkRange | null {
  try {
    const startPos = view.posAtDOM(anchor, 0);
    return getLinkRangeAtPos(view.state, startPos, true) ?? getLinkRangeAtPos(view.state, startPos + 1, true);
  } catch {
    return null;
  }
}

/**
 * Resolves the edit target when opening the Dual-Field Link Editor via toolbar
 * click, the Create Link shortcut, or the Preview Pill's Edit button.
 */
export function resolveLinkEditTarget(state: EditorState): ActiveLinkRange {
  const { from, to, empty } = state.selection;
  if (empty) {
    return (
      getLinkRangeAtPos(state, from, true) ?? {
        from,
        to: from,
        href: "",
        title: null,
        text: "",
        isExistingLink: false,
      }
    );
  }
  const preview = findPreviewLinkRange(state);
  if (preview) return preview;
  return {
    from,
    to,
    href: "",
    title: null,
    text: state.doc.textBetween(from, to, " "),
    isExistingLink: false,
  };
}

/** Finds non-link marks present on every text node across `[from, to]`. */
function uniformNonLinkMarksInRange(doc: ProseMirrorNode, from: number, to: number): Mark[] {
  if (from >= to) return [];
  let common: Mark[] | null = null;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    const nonLink = node.marks.filter((m) => m.type.name !== "link");
    if (common === null) {
      common = nonLink;
    } else {
      common = common.filter((m) => nonLink.some((other) => other.eq(m)));
    }
  });
  return common ?? [];
}

/**
 * Applies a link creation or edit as a single atomic ProseMirror transaction.
 *
 * - If the display text did not change over an existing range, updates only the
 *   `link` mark so mixed nested marks (inline code, bold, italic) stay intact.
 * - If the display text changed, preserves any uniform non-link marks across
 *   the original range (e.g. editing an inline-code link keeps it inline code).
 * - Places the caret right after the link with stored marks cleared so typing
 *   after applying does not stay trapped inside the link mark.
 */
export function applyLinkEdit(editor: Editor, target: ActiveLinkRange, next: { text: string; href: string }): boolean {
  const trimmedHref = next.href.trim();
  const { state, view } = editor;
  const linkType = state.schema.marks.link;
  if (!linkType) return false;

  const docSize = state.doc.content.size;
  const from = Math.max(0, Math.min(target.from, docSize));
  const to = Math.max(from, Math.min(target.to, docSize));

  if (!trimmedHref) {
    if (!target.isExistingLink) return false;
    const tr = state.tr.removeMark(from, to, linkType).setMeta("preventAutolink", true);
    tr.setSelection(TextSelection.create(tr.doc, to));
    tr.setStoredMarks([]);
    view.dispatch(tr);
    view.focus();
    return true;
  }

  if (!isAllowedMarkdownLinkUri(trimmedHref)) {
    return false;
  }

  const linkMark = linkType.create({
    href: trimmedHref,
    ...(target.title ? { title: target.title } : {}),
  });

  // Preserve exact inner rich marks when the text itself was not edited.
  if (from < to && next.text === target.text) {
    const tr = state.tr.removeMark(from, to, linkType).addMark(from, to, linkMark).setMeta("preventAutolink", true);
    tr.setSelection(TextSelection.create(tr.doc, to));
    tr.setStoredMarks([]);
    view.dispatch(tr);
    view.focus();
    return true;
  }

  const finalText = next.text || trimmedHref;
  const preservedMarks = from < to ? uniformNonLinkMarksInRange(state.doc, from, to) : [];
  const node = state.schema.text(finalText, [...preservedMarks, linkMark]);
  const tr = state.tr.replaceWith(from, to, node).setMeta("preventAutolink", true);
  const caretPos = from + finalText.length;
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  tr.setStoredMarks([]);
  view.dispatch(tr);
  view.focus();
  return true;
}

/** Removes the link mark across `target` while preserving its text and other marks. */
export function removeLinkAt(editor: Editor, target: ActiveLinkRange): void {
  const { state, view } = editor;
  const linkType = state.schema.marks.link;
  if (!linkType) return;
  const docSize = state.doc.content.size;
  const from = Math.max(0, Math.min(target.from, docSize));
  const to = Math.max(from, Math.min(target.to, docSize));
  if (from >= to) return;
  const tr = state.tr.removeMark(from, to, linkType).setMeta("preventAutolink", true);
  tr.setSelection(TextSelection.create(tr.doc, to));
  tr.setStoredMarks([]);
  view.dispatch(tr);
  view.focus();
}

export function classifyLinkDestination(filePath: string, rawHref: string): LinkDestinationKind {
  const target = resolveLink(filePath, rawHref);
  if (!target) return "invalid";
  if (target.kind === "external") return "external";
  if (target.kind === "anchor" || (target.path === filePath && target.anchor)) return "anchor";
  return "file";
}

/** Finds the rendered `<a>` DOM element corresponding to `pos`, if any. */
export function findAnchorElementAtPos(view: EditorView, pos: number): HTMLAnchorElement | null {
  try {
    const safePos = Math.max(0, Math.min(pos, view.state.doc.content.size));
    const domAt = view.domAtPos(safePos);
    const node = domAt.node;
    const element = node instanceof Element ? node : node.parentElement;
    const direct = element?.closest<HTMLAnchorElement>("a[href]");
    if (direct && view.dom.contains(direct)) return direct;
    if (node instanceof Element) {
      const child = node.childNodes[domAt.offset] ?? node.childNodes[domAt.offset - 1];
      const childEl = child instanceof Element ? child : child?.parentElement;
      const found = childEl?.closest<HTMLAnchorElement>("a[href]");
      if (found && view.dom.contains(found)) return found;
    }
  } catch {
    // Ignore transient DOM/position mismatches during document rebuilds.
  }
  return null;
}

function rectForRange(editor: Editor, from: number, to: number): DOMRect {
  try {
    const size = editor.state.doc.content.size;
    const safeFrom = Math.max(0, Math.min(from, size));
    const safeTo = Math.max(safeFrom, Math.min(to, size));
    const start = editor.view.coordsAtPos(safeFrom);
    const end = safeTo > safeFrom ? editor.view.coordsAtPos(safeTo) : start;
    const left = Math.min(start.left, end.left);
    const top = Math.min(start.top, end.top);
    const right = Math.max(start.right, end.right);
    const bottom = Math.max(start.bottom, end.bottom);
    return new DOMRect(left, top, Math.max(1, right - left), Math.max(1, bottom - top));
  } catch {
    const fallback = editor.view.dom.getBoundingClientRect();
    return new DOMRect(fallback.left, fallback.top, 1, 20);
  }
}

/**
 * Creates a live `@floating-ui` `VirtualElement` anchored to either the DOM `<a>`
 * element or the ProseMirror range coordinates so scrolling keeps popovers aligned.
 */
export function virtualAnchorForRange(
  editor: Editor,
  from: number,
  to: number,
  anchorEl: HTMLAnchorElement | null,
): VirtualElement {
  return {
    getBoundingClientRect: () => {
      if (anchorEl && anchorEl.isConnected) {
        const rect = anchorEl.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) return rect;
      }
      return rectForRange(editor, from, to);
    },
  };
}

/**
 * Returns false once the anchor has scrolled completely outside the scroll
 * viewport. Zero-sized containers (e.g. jsdom) are treated as visible.
 */
export function isAnchorVisibleInContainer(
  anchorRect: Pick<DOMRect, "top" | "bottom">,
  container: HTMLElement | null,
): boolean {
  if (!container) return true;
  const box = container.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) return true;
  return anchorRect.bottom >= box.top && anchorRect.top <= box.bottom;
}
