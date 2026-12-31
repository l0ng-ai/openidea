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

/** A fenced block as a view shows it: `language` may be a full info string. */
export interface RenderedCodeBlock {
  language: string;
  text: string;
}

export interface ResolvedCodeBlockRange {
  info: string;
  startLine: number;
  endLine: number;
  /** Null for an unclosed fence without a body line: there is no line to write to. */
  contentRange: MarkdownCodeBlockRange | null;
  /** What each body line starts with in the document: quote markers and indentation. */
  linePrefix: string;
}

interface ScannedFence extends ResolvedCodeBlockRange {
  language: string;
  text: string;
}

// Quote and list markers in any nesting, then the fence.
const OPEN_FENCE_RE = /^((?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*)(`{3,}|~{3,})(.*)$/;

export function primaryLanguage(info: string): string {
  return info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

export function normalizeBody(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

/** The prefix body lines need: list markers become spaces, and a quote marker keeps its optional space. */
function bodyPrefix(openPrefix: string): string {
  const prefix = openPrefix.replace(/[^>\t]/g, " ");
  return prefix.endsWith(">") ? `${prefix} ` : prefix;
}

/** `line` without its container's quote markers and indentation, or null when it is outside the quote. */
function stripLinePrefix(line: string, prefix: string): string | null {
  let rest = line;
  const quotes = prefix.split(">");
  let indent = quotes.pop()!;
  for (let i = 0; i < quotes.length; i++) {
    const marker = /^[ \t]*>/.exec(rest);
    if (!marker) return null;
    rest = rest.slice(marker[0].length);
  }
  if (quotes.length > 0) {
    rest = rest.replace(/^ /, "");
    indent = indent.replace(/^ /, "");
  }
  const width = columns(indent);
  let end = 0;
  while (end < rest.length && (rest[end] === " " || rest[end] === "\t") && columns(rest.slice(0, end + 1)) <= width)
    end++;
  return rest.slice(end);
}

function columns(whitespace: string): number {
  let width = 0;
  for (const c of whitespace) width += c === "\t" ? 4 - (width % 4) : 1;
  return width;
}

function isClosingFence(line: string, marker: string): boolean {
  const run = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
  return run !== undefined && run[0] === marker[0] && run.length >= marker.length;
}

/** Scans the fenced code blocks of `doc`, including those in lists and block quotes. */
export function scanFencedCodeBlocks(doc: MarkdownTextLines): ScannedFence[] {
  const blocks: ScannedFence[] = [];
  let open = 0;
  while (open < doc.lines) {
    const match = OPEN_FENCE_RE.exec(doc.line(open + 1).text);
    // CommonMark §4.5: backtick fence info strings cannot contain backticks.
    if (!match || (match[2]!.startsWith("`") && match[3]!.includes("`"))) {
      open++;
      continue;
    }
    const linePrefix = bodyPrefix(match[1]!);
    const info = match[3]!.trim();
    const body: string[] = [];
    let closed = false;
    let cursor = open + 1;
    for (; cursor < doc.lines; cursor++) {
      const line = stripLinePrefix(doc.line(cursor + 1).text, linePrefix);
      if (line === null) break;
      if (isClosingFence(line, match[2]!)) {
        closed = true;
        break;
      }
      body.push(line);
    }
    const endLine = closed ? cursor : cursor - 1;
    blocks.push({
      info,
      language: primaryLanguage(info),
      text: normalizeBody(body.join("\n")),
      startLine: open,
      endLine,
      contentRange:
        closed || body.length > 0
          ? {
              start: { line: open + 1, character: 0 },
              end: { line: endLine, character: closed ? 0 : doc.line(endLine + 1).text.length },
            }
          : null,
      linePrefix,
    });
    open = endLine + 1;
  }
  return blocks;
}

/**
 * Finds the source of `rendered[index]`, where `rendered` lists every fenced block a view shows, in document
 * order. A plugin writes to this range, so anything short of a certain match is null: the document must have
 * as many blocks with this language and text as the view does.
 */
export function resolveCodeBlockRange(
  doc: MarkdownTextLines | null | undefined,
  rendered: readonly RenderedCodeBlock[],
  index: number,
): ResolvedCodeBlockRange | null {
  const target = rendered[index];
  if (!doc || !target) return null;
  const language = primaryLanguage(target.language);
  const text = normalizeBody(target.text);
  const same = (block: RenderedCodeBlock) =>
    primaryLanguage(block.language) === language && normalizeBody(block.text) === text;
  const sources = scanFencedCodeBlocks(doc).filter(same);
  if (sources.length !== rendered.filter(same).length) return null;
  const source = sources[rendered.slice(0, index).filter(same).length];
  if (!source) return null;
  const { info, startLine, endLine, contentRange, linePrefix } = source;
  return { info, startLine, endLine, contentRange, linePrefix };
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
