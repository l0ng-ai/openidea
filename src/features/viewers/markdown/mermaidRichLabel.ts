/**
 * Safe WYSIWYG rich-text codec and DOM selection helpers for Mermaid flowchart node labels.
 *
 * Supports only Mermaid's strict-mode allowlisted inline formatting tags (`<b>`, `<i>`, `<u>`, `<s>`, `<br/>`).
 * Never passes untrusted raw HTML directly into the DOM — every HTML render flows through a strict
 * character-run parser that escapes all other `<`, `>`, `&`, and `"` characters.
 * No regex lookbehind assertions (Safari 15.4 WebKit compatibility).
 */

export type RichLabelTag = "b" | "i" | "u" | "s";

export interface RichLabelChar {
  ch: string;
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
}

export interface RichLabelFlags {
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
}

export interface PlainTextSelection {
  start: number;
  end: number;
  total: number;
}

const TAG_ORDER: readonly RichLabelTag[] = ["b", "i", "u", "s"];

function escapeHtmlChar(ch: string): string {
  switch (ch) {
    case "&":
      return "&amp;";
    case "<":
      return "&lt;";
    case ">":
      return "&gt;";
    case '"':
      return "&quot;";
    default:
      return ch;
  }
}

function matchAllowlistedTag(
  input: string,
  pos: number,
): { end: number; kind: "br" } | { end: number; kind: "tag"; tag: RichLabelTag; closing: boolean } | null {
  if (input[pos] !== "<") return null;
  const closeIdx = input.indexOf(">", pos + 1);
  if (closeIdx === -1 || closeIdx - pos > 16) return null;
  const inner = input
    .slice(pos + 1, closeIdx)
    .trim()
    .toLowerCase();
  if (inner === "br" || inner === "br/" || inner === "br /") {
    return { end: closeIdx + 1, kind: "br" };
  }
  const closing = inner.startsWith("/");
  const name = (closing ? inner.slice(1) : inner).trim();
  if (name === "b" || name === "strong") return { end: closeIdx + 1, kind: "tag", tag: "b", closing };
  if (name === "i" || name === "em") return { end: closeIdx + 1, kind: "tag", tag: "i", closing };
  if (name === "u") return { end: closeIdx + 1, kind: "tag", tag: "u", closing };
  if (name === "s" || name === "del" || name === "strike") {
    return { end: closeIdx + 1, kind: "tag", tag: "s", closing };
  }
  return null;
}

/** Parses a Mermaid label (or editable rich draft) into styled characters, treating non-allowlisted markup as literal text. */
export function parseMermaidRichRuns(label: string): RichLabelChar[] {
  const normalized = label.replace(/\r\n?/g, "\n").replace(/\\n/g, "\n");
  const runs: RichLabelChar[] = [];
  const depth: Record<RichLabelTag, number> = { b: 0, i: 0, u: 0, s: 0 };

  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "<") {
      const tag = matchAllowlistedTag(normalized, i);
      if (tag) {
        if (tag.kind === "br") {
          runs.push({ ch: "\n", b: false, i: false, u: false, s: false });
        } else {
          depth[tag.tag] = tag.closing ? Math.max(0, depth[tag.tag] - 1) : depth[tag.tag] + 1;
        }
        i = tag.end;
        continue;
      }
    }
    if (ch === "\n") {
      runs.push({ ch: "\n", b: false, i: false, u: false, s: false });
    } else {
      runs.push({
        ch,
        b: depth.b > 0,
        i: depth.i > 0,
        u: depth.u > 0,
        s: depth.s > 0,
      });
    }
    i++;
  }
  return runs;
}

function flagsEqual(a: RichLabelFlags, b: RichLabelFlags): boolean {
  return a.b === b.b && a.i === b.i && a.u === b.u && a.s === b.s;
}

function wrapTextWithTags(text: string, flags: RichLabelFlags): string {
  if (!text) return "";
  let out = text;
  for (let idx = TAG_ORDER.length - 1; idx >= 0; idx--) {
    const tag = TAG_ORDER[idx]!;
    if (flags[tag]) out = `<${tag}>${out}</${tag}>`;
  }
  return out;
}

/** Serializes styled runs into canonical editable text with `\n` line breaks and minimal inline `<b>`/`<i>`/`<u>`/`<s>` tags. */
export function serializeMermaidRichRuns(runs: readonly RichLabelChar[], opts?: { html?: boolean }): string {
  const asHtml = opts?.html === true;
  const lineBreak = asHtml ? "<br>" : "\n";
  const parts: string[] = [];

  let i = 0;
  while (i < runs.length) {
    const cur = runs[i]!;
    if (cur.ch === "\n") {
      parts.push(lineBreak);
      i++;
      continue;
    }
    const flags: RichLabelFlags = { b: cur.b, i: cur.i, u: cur.u, s: cur.s };
    let segment = "";
    while (i < runs.length && runs[i]!.ch !== "\n" && flagsEqual(runs[i]!, flags)) {
      const ch = runs[i]!.ch;
      segment += asHtml ? escapeHtmlChar(ch) : ch;
      i++;
    }
    parts.push(wrapTextWithTags(segment, flags));
  }

  return parts.join("");
}

/** Converts a Mermaid label into strictly sanitized WYSIWYG HTML (`<b>`, `<i>`, `<u>`, `<s>`, `<br>` only). */
export function sanitizeMermaidInlineHtml(label: string): string {
  return serializeMermaidRichRuns(parseMermaidRichRuns(label), { html: true });
}

/** Toggles an inline formatting tag across plain-text indices `[start, end)` in a Mermaid label. */
export function toggleRichLabelRuns(
  label: string,
  start: number,
  end: number,
  tag: RichLabelTag,
): { label: string; applied: boolean } {
  const runs = parseMermaidRichRuns(label);
  const s = Math.max(0, Math.min(start, runs.length));
  const e = Math.max(s, Math.min(end, runs.length));
  if (s === e) return { label: serializeMermaidRichRuns(runs), applied: false };

  let hasTargetChar = false;
  let allAlreadyTagged = true;
  for (let i = s; i < e; i++) {
    if (runs[i]!.ch === "\n") continue;
    hasTargetChar = true;
    if (!runs[i]![tag]) {
      allAlreadyTagged = false;
      break;
    }
  }
  if (!hasTargetChar) return { label: serializeMermaidRichRuns(runs), applied: false };

  const nextVal = !allAlreadyTagged;
  for (let i = s; i < e; i++) {
    if (runs[i]!.ch === "\n") continue;
    runs[i]![tag] = nextVal;
  }
  return { label: serializeMermaidRichRuns(runs), applied: nextVal };
}

/** Removes all occurrences of one inline formatting tag from a Mermaid label while preserving other tags and text. */
export function stripRichLabelTag(label: string, tag: RichLabelTag): string {
  const runs = parseMermaidRichRuns(label);
  for (const run of runs) run[tag] = false;
  return serializeMermaidRichRuns(runs);
}

/** Reports which inline formatting tags are active across plain-text selection `[start, end)` (or at collapsed caret). */
export function inspectRichLabelSelection(label: string, start: number, end: number): RichLabelFlags {
  const runs = parseMermaidRichRuns(label);
  if (runs.length === 0) return { b: false, i: false, u: false, s: false };
  const s = Math.max(0, Math.min(start, runs.length));
  const e = Math.max(s, Math.min(end, runs.length));

  if (s === e) {
    // Collapsed caret: inherit from preceding non-newline char, or following char if at start of line.
    const probe = s > 0 && runs[s - 1]!.ch !== "\n" ? runs[s - 1] : runs[s];
    if (!probe || probe.ch === "\n") return { b: false, i: false, u: false, s: false };
    return { b: probe.b, i: probe.i, u: probe.u, s: probe.s };
  }

  let hasChar = false;
  const active: RichLabelFlags = { b: true, i: true, u: true, s: true };
  for (let i = s; i < e; i++) {
    const r = runs[i]!;
    if (r.ch === "\n") continue;
    hasChar = true;
    if (!r.b) active.b = false;
    if (!r.i) active.i = false;
    if (!r.u) active.u = false;
    if (!r.s) active.s = false;
  }
  return hasChar ? active : { b: false, i: false, u: false, s: false };
}

/** Toggles `"underline"` or `"line-through"` cleanly within a CSS `text-decoration` value (allowing both simultaneously). */
export function toggleTextDecorationValue(
  current: string | undefined,
  token: "underline" | "line-through",
): string | undefined {
  const tokens = new Set(
    (current ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t === "underline" || t === "line-through"),
  );
  if (tokens.has(token)) tokens.delete(token);
  else tokens.add(token);
  const ordered: string[] = [];
  if (tokens.has("underline")) ordered.push("underline");
  if (tokens.has("line-through")) ordered.push("line-through");
  return ordered.length > 0 ? ordered.join(" ") : undefined;
}

export function hasTextDecorationToken(current: string | undefined, token: "underline" | "line-through"): boolean {
  if (!current) return false;
  return current.toLowerCase().split(/\s+/).includes(token);
}

// ---------------------------------------------------------------------------
// DOM <-> RichLabel helpers for the in-place `contentEditable` node editor
// ---------------------------------------------------------------------------

function isBlockElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return tag === "div" || tag === "p";
}

function isTrailingSentinelBr(br: Element, parent: Element, root: HTMLElement): boolean {
  // Inside a block (`<div>`/`<p>`) or at the very end of `root`, a final `<br>` with no following sibling is a browser sentinel.
  if (br.nextSibling !== null) return false;
  return parent === root || isBlockElement(parent);
}

function elementFlags(el: Element, inherited: RichLabelFlags): RichLabelFlags {
  const tag = el.tagName.toLowerCase();
  let b = inherited.b || tag === "b" || tag === "strong";
  let i = inherited.i || tag === "i" || tag === "em";
  let u = inherited.u || tag === "u";
  let s = inherited.s || tag === "s" || tag === "del" || tag === "strike";

  const styleAttr = el.getAttribute("style");
  if (styleAttr) {
    const lower = styleAttr.toLowerCase();
    if (/font-weight\s*:\s*(bold|[6-9]00)/.test(lower)) b = true;
    if (/font-style\s*:\s*italic/.test(lower)) i = true;
    if (/text-decoration[^;]*underline/.test(lower)) u = true;
    if (/text-decoration[^;]*line-through/.test(lower)) s = true;
  }
  return { b, i, u, s };
}

/** Serializes a `contentEditable` DOM subtree into a canonical editable Mermaid label (`\n` + `<b>`/`<i>`/`<u>`/`<s>`). */
export function serializeRichLabelDom(root: HTMLElement): string {
  const runs: RichLabelChar[] = [];
  let hasEmittedLineContent = false;

  const walk = (node: Node, flags: RichLabelFlags) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = (node.textContent ?? "").replace(/\u200B/g, "").replace(/\u00A0/g, " ");
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!;
        if (ch === "\n") {
          runs.push({ ch: "\n", b: false, i: false, u: false, s: false });
        } else {
          runs.push({ ch, b: flags.b, i: flags.i, u: flags.u, s: flags.s });
        }
        hasEmittedLineContent = true;
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "br") {
      const parent = el.parentElement;
      if (parent && isTrailingSentinelBr(el, parent, root)) return;
      runs.push({ ch: "\n", b: false, i: false, u: false, s: false });
      hasEmittedLineContent = true;
      return;
    }

    const isBlock = el !== root && isBlockElement(el);
    if (isBlock && hasEmittedLineContent) {
      runs.push({ ch: "\n", b: false, i: false, u: false, s: false });
    }
    const nextFlags = el === root ? flags : elementFlags(el, flags);
    for (let idx = 0; idx < el.childNodes.length; idx++) {
      walk(el.childNodes[idx]!, nextFlags);
    }
    if (isBlock) hasEmittedLineContent = true;
  };

  walk(root, { b: false, i: false, u: false, s: false });
  return serializeMermaidRichRuns(runs);
}

/** Reads the current DOM selection inside `root` as plain-text character offsets matching `parseMermaidRichRuns`. */
export function getPlainTextSelection(root: HTMLElement): PlainTextSelection | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

  let offset = 0;
  let hasEmittedLineContent = false;
  let start: number | null = null;
  let end: number | null = null;

  const checkBoundary = (container: Node, childIdx: number) => {
    if (start === null && range.startContainer === container && range.startOffset === childIdx) start = offset;
    if (end === null && range.endContainer === container && range.endOffset === childIdx) end = offset;
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent ?? "";
      const visibleLenBefore = (limit: number) => {
        let count = 0;
        const clamped = Math.max(0, Math.min(limit, raw.length));
        for (let i = 0; i < clamped; i++) {
          if (raw[i] !== "\u200B") count++;
        }
        return count;
      };
      if (start === null && range.startContainer === node) start = offset + visibleLenBefore(range.startOffset);
      if (end === null && range.endContainer === node) end = offset + visibleLenBefore(range.endOffset);
      const len = visibleLenBefore(raw.length);
      offset += len;
      if (len > 0) hasEmittedLineContent = true;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "br") {
      const parent = el.parentElement;
      if (parent && isTrailingSentinelBr(el, parent, root)) return;
      offset += 1;
      hasEmittedLineContent = true;
      return;
    }

    const isBlock = el !== root && isBlockElement(el);
    if (isBlock && hasEmittedLineContent) {
      offset += 1;
    }
    for (let idx = 0; idx < el.childNodes.length; idx++) {
      checkBoundary(el, idx);
      walk(el.childNodes[idx]!);
    }
    checkBoundary(el, el.childNodes.length);
    if (isBlock) hasEmittedLineContent = true;
  };

  walk(root);
  const s = start ?? 0;
  const e = end ?? s;
  return { start: Math.min(s, e), end: Math.max(s, e), total: offset };
}

/** Restores a DOM selection inside `root` from plain-text character offsets `[start, end]`. */
export function setPlainTextSelection(root: HTMLElement, start: number, end: number): void {
  const sel = window.getSelection();
  if (!sel) return;

  const targetStart = Math.max(0, start);
  const targetEnd = Math.max(targetStart, end);

  let offset = 0;
  let hasEmittedLineContent = false;
  let startPos: { node: Node; offset: number } | null = null;
  let endPos: { node: Node; offset: number } | null = null;

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      const nextOffset = offset + text.length;
      if (!startPos && targetStart >= offset && targetStart <= nextOffset) {
        startPos = { node, offset: targetStart - offset };
      }
      if (!endPos && targetEnd >= offset && targetEnd <= nextOffset) {
        endPos = { node, offset: targetEnd - offset };
      }
      offset = nextOffset;
      if (text.length > 0) hasEmittedLineContent = true;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === "br") {
      const parent = el.parentElement;
      if (parent && isTrailingSentinelBr(el, parent, root)) return;
      const childIdx = parent ? Array.prototype.indexOf.call(parent.childNodes, el) : 0;
      if (!startPos && targetStart === offset && parent) startPos = { node: parent, offset: childIdx };
      if (!endPos && targetEnd === offset && parent) endPos = { node: parent, offset: childIdx };
      offset += 1;
      hasEmittedLineContent = true;
      if (!startPos && targetStart === offset && parent) startPos = { node: parent, offset: childIdx + 1 };
      if (!endPos && targetEnd === offset && parent) endPos = { node: parent, offset: childIdx + 1 };
      return;
    }

    const isBlock = el !== root && isBlockElement(el);
    if (isBlock && hasEmittedLineContent) offset += 1;
    for (let idx = 0; idx < el.childNodes.length; idx++) {
      walk(el.childNodes[idx]!);
      if (startPos && endPos) return;
    }
    if (isBlock) hasEmittedLineContent = true;
  };

  walk(root);

  const range = document.createRange();
  if (startPos && endPos) {
    range.setStart(
      (startPos as { node: Node; offset: number }).node,
      (startPos as { node: Node; offset: number }).offset,
    );
    range.setEnd((endPos as { node: Node; offset: number }).node, (endPos as { node: Node; offset: number }).offset);
  } else {
    range.selectNodeContents(root);
    if (targetStart === targetEnd) range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}
