/**
 * Resolves exact 0-based line coordinates and body ranges for fenced Markdown code blocks
 * (used by `markdown.codeBlock` plugin menu contributions in Live Preview and Preview Only),
 * and patches single changed `codeBlock` nodes in TipTap without remounting NodeViews.
 */
import type { Editor } from "@tiptap/react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { MarkdownCodeBlockRange } from "@/workbench/contributions";

export interface MarkdownTextLines {
  readonly lines: number;
  line(n: number): { readonly text: string };
}

export interface ResolvedCodeBlockRange {
  info: string;
  language: string;
  startLine: number;
  endLine: number;
  contentRange: MarkdownCodeBlockRange;
}

interface ScannedFence {
  info: string;
  language: string;
  text: string;
  startLine: number;
  endLine: number;
  contentRange: MarkdownCodeBlockRange;
}

const OPEN_FENCE_RE = /^((?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?)([`~]{3,})(.*)$/;

function stripBlockquotePrefix(line: string, count: number): string {
  let out = line;
  for (let i = 0; i < count; i++) {
    const match = /^[ \t]*>[ \t]?/.exec(out);
    if (!match) break;
    out = out.slice(match[0].length);
  }
  return out;
}

function blockquoteDepth(prefix: string): number {
  let depth = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === ">") depth++;
  }
  return depth;
}

function primaryLanguage(info: string): string {
  return info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number, quoteDepth: number): boolean {
  const stripped = stripBlockquotePrefix(line, quoteDepth).replace(/^[ \t]*/, "");
  if (!stripped.startsWith(fenceChar)) return false;
  let i = 0;
  while (i < stripped.length && stripped[i] === fenceChar) i++;
  if (i < fenceLen) return false;
  return /^[ \t]*$/.test(stripped.slice(i));
}

function normalizeBody(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

/** Scans CommonMark fenced code blocks inside 0-based inclusive `[fromLine, toLine]`. */
export function scanFencedCodeBlocks(doc: MarkdownTextLines, fromLine = 0, toLine = doc.lines - 1): ScannedFence[] {
  if (doc.lines <= 0) return [];
  const start = Math.max(0, Math.min(fromLine, doc.lines - 1));
  const end = Math.max(start, Math.min(toLine, doc.lines - 1));
  const blocks: ScannedFence[] = [];
  let lineIdx = start;

  while (lineIdx <= end) {
    const raw = doc.line(lineIdx + 1).text;
    const match = OPEN_FENCE_RE.exec(raw);
    if (!match) {
      lineIdx++;
      continue;
    }
    const prefix = match[1] ?? "";
    const marker = match[2] ?? "";
    const infoRaw = match[3] ?? "";
    const fenceChar = marker[0]!;
    // CommonMark §4.5: backtick fence info strings cannot contain backticks.
    if (fenceChar === "`" && infoRaw.includes("`")) {
      lineIdx++;
      continue;
    }

    const quoteDepth = blockquoteDepth(prefix);
    const info = infoRaw.trim();
    const language = primaryLanguage(info);
    const bodyLines: string[] = [];
    let closeLine: number | null = null;

    for (let cursor = lineIdx + 1; cursor <= end; cursor++) {
      const candidate = doc.line(cursor + 1).text;
      if (isClosingFence(candidate, fenceChar, marker.length, quoteDepth)) {
        closeLine = cursor;
        break;
      }
      bodyLines.push(quoteDepth > 0 ? stripBlockquotePrefix(candidate, quoteDepth) : candidate);
    }

    if (closeLine !== null) {
      blocks.push({
        info,
        language,
        text: normalizeBody(bodyLines.join("\n")),
        startLine: lineIdx,
        endLine: closeLine,
        contentRange: {
          start: { line: lineIdx + 1, col: 0 },
          end: { line: closeLine, col: 0 },
        },
      });
      lineIdx = closeLine + 1;
    } else {
      const lastLine = end;
      const lastCol = doc.line(lastLine + 1).text.length;
      const bodyStart = Math.min(lineIdx + 1, lastLine);
      blocks.push({
        info,
        language,
        text: normalizeBody(bodyLines.join("\n")),
        startLine: lineIdx,
        endLine: lastLine,
        contentRange: {
          start: { line: bodyStart, col: bodyStart === lineIdx ? lastCol : 0 },
          end: { line: lastLine, col: lastCol },
        },
      });
      break;
    }
  }

  return blocks;
}

function pickBestFence(
  candidates: readonly ScannedFence[],
  language: string,
  normalizedText: string,
  occurrence: number,
): ResolvedCodeBlockRange | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1 && occurrence === 0) {
    const only = candidates[0]!;
    return {
      info: only.info,
      language: only.language,
      startLine: only.startLine,
      endLine: only.endLine,
      contentRange: only.contentRange,
    };
  }
  const exact = candidates.filter((c) => c.language === language && c.text === normalizedText);
  const pool =
    exact.length > 0
      ? exact
      : candidates.filter((c) => c.text === normalizedText).length > 0
        ? candidates.filter((c) => c.text === normalizedText)
        : candidates.filter((c) => c.language === language);
  const picked = pool[occurrence] ?? pool[0] ?? candidates[occurrence] ?? candidates[0];
  if (!picked) return null;
  return {
    info: picked.info,
    language: picked.language,
    startLine: picked.startLine,
    endLine: picked.endLine,
    contentRange: picked.contentRange,
  };
}

/**
 * Resolves the exact 0-based opening/closing fence lines and `contentRange` of a fenced code block
 * in `doc`, preferring the enclosing block hint `[range.line, range.endLine]` when provided.
 */
export function resolveCodeBlockRange(
  doc: MarkdownTextLines | null | undefined,
  options: {
    range?: { line: number; endLine: number } | null;
    language?: string;
    text: string;
    occurrence?: number;
  },
): ResolvedCodeBlockRange | null {
  if (!doc || doc.lines <= 0) return null;
  const language = primaryLanguage(options.language ?? "");
  const normalizedText = normalizeBody(options.text);
  const occurrence = Math.max(0, options.occurrence ?? 0);

  if (options.range && Number.isFinite(options.range.line) && Number.isFinite(options.range.endLine)) {
    const scoped = scanFencedCodeBlocks(doc, options.range.line, options.range.endLine);
    const match = pickBestFence(scoped, language, normalizedText, occurrence);
    if (match) return match;
  }

  const all = scanFencedCodeBlocks(doc, 0, doc.lines - 1);
  // Global fallback requires content/language agreement so we never point at an unrelated fence.
  const exact = all.filter((c) => c.language === language && c.text === normalizedText);
  if (exact.length > 0) {
    const picked = exact[occurrence] ?? exact[0]!;
    return {
      info: picked.info,
      language: picked.language,
      startLine: picked.startLine,
      endLine: picked.endLine,
      contentRange: picked.contentRange,
    };
  }
  const byText = all.filter((c) => c.text === normalizedText);
  if (byText.length > 0) {
    const picked = byText[occurrence] ?? byText[0]!;
    return {
      info: picked.info,
      language: picked.language,
      startLine: picked.startLine,
      endLine: picked.endLine,
      contentRange: picked.contentRange,
    };
  }
  return null;
}

interface SingleCodeBlockChange {
  pos: number;
  oldNode: ProseMirrorNode;
  newNode: ProseMirrorNode;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((k) => sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
    );
  }
  return false;
}

function sameAttrs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return sameValue(a, b);
}

function findSingleCodeBlockDiff(
  oldParent: ProseMirrorNode,
  newParent: ProseMirrorNode,
  contentStartPos: number,
  state: { diff: SingleCodeBlockChange | null },
): boolean {
  if (oldParent.childCount !== newParent.childCount) return false;
  let pos = contentStartPos;
  for (let i = 0; i < oldParent.childCount; i++) {
    const oldChild = oldParent.child(i);
    const newChild = newParent.child(i);
    if (oldChild.type !== newChild.type) return false;
    if (oldChild.type.name === "codeBlock") {
      if (oldChild.attrs.language !== newChild.attrs.language || oldChild.textContent !== newChild.textContent) {
        if (state.diff) return false;
        state.diff = { pos, oldNode: oldChild, newNode: newChild };
      }
      pos += oldChild.nodeSize;
      continue;
    }
    if (!sameAttrs(oldChild.attrs, newChild.attrs)) return false;
    if (oldChild.isText) {
      if (oldChild.text !== newChild.text) return false;
      if (
        oldChild.marks.length !== newChild.marks.length ||
        oldChild.marks.some((mark, idx) => !mark.eq(newChild.marks[idx]!))
      ) {
        return false;
      }
    } else if (!oldChild.isLeaf) {
      if (!findSingleCodeBlockDiff(oldChild, newChild, pos + 1, state)) return false;
    }
    pos += oldChild.nodeSize;
  }
  return true;
}

/**
 * If `nextDocJson` differs from `editor.state.doc` ONLY in the text or language of a single
 * `codeBlock` node, updates that node in place so its React `NodeView` stays mounted (preserving
 * Mermaid preview state, `editingSource` toggle, and scroll position). Returns `true` when patched.
 */
export function patchSingleCodeBlock(editor: Editor, nextDocJson: Record<string, unknown>): boolean {
  let nextDoc: ProseMirrorNode;
  try {
    nextDoc = editor.schema.nodeFromJSON(nextDocJson);
  } catch {
    return false;
  }
  const state: { diff: SingleCodeBlockChange | null } = { diff: null };
  if (!findSingleCodeBlockDiff(editor.state.doc, nextDoc, 0, state) || !state.diff) {
    return false;
  }
  const { pos, oldNode, newNode } = state.diff;
  const tr = editor.state.tr.setMeta("addToHistory", false);
  const contentFrom = pos + 1;
  const contentTo = pos + oldNode.nodeSize - 1;
  if (newNode.content.size === 0) {
    if (contentTo > contentFrom) tr.delete(contentFrom, contentTo);
  } else {
    tr.replaceWith(contentFrom, contentTo, newNode.content);
  }
  if (oldNode.attrs.language !== newNode.attrs.language) {
    tr.setNodeMarkup(pos, undefined, newNode.attrs);
  }
  editor.view.dispatch(tr);
  return true;
}
