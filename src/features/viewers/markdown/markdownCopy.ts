import type { Text as Source } from "@codemirror/state";
import type { Editor } from "@tiptap/react";
import { noteCopySource, type CopySource } from "@/platform/clipboardSource";
import { isVirtualUri } from "@/platform/virtualDocs";
import { registerRenderedCopySource } from "@/ui/selectableText";
import { collectRuns } from "./highlight";
import type { MarkdownBlockLineRange } from "./richEditor/markdownCodec";

type Rich = { editor: Editor; lines: { current: MarkdownBlockLineRange[] } };

function blockOf(node: Text, rich?: Rich): (MarkdownBlockLineRange & { dom: Element }) | undefined {
  if (!rich) {
    const wrapper = node.parentElement?.closest<HTMLElement>("[data-preview-blocks] > [data-line]");
    const dom = wrapper?.firstElementChild;
    if (wrapper && dom?.contains(node))
      return { dom, line: Number(wrapper.dataset.line), endLine: Number(wrapper.dataset.endLine) };
    return;
  }
  const { view } = rich.editor;
  const pos = view.state.doc.resolve(view.posAtDOM(node, 0));
  if (!pos.depth) return;
  const index = pos.index(0);
  // Live Preview keeps the opening and closing HTML tags in separate raw blocks.
  let details = 0;
  for (let i = 0; i < index; i++) {
    const child = view.state.doc.child(i);
    if (child.type.name !== "markdownRawBlock" || child.attrs.kind !== "html") continue;
    for (const tag of String(child.attrs.raw).match(/<\/?details\b/gi) ?? []) details += tag[1] === "/" ? -1 : 1;
  }
  if (details) return;
  const block = rich.lines.current[index];
  const dom = view.nodeDOM(pos.before(1));
  if (block && dom instanceof HTMLElement && dom.contains(node)) return { ...block, dom };
}

// Triple-click can end at the start of the next paragraph. Ignore separators at both edges.
function edge(range: Range, end: boolean) {
  const root = range.commonAncestorContainer;
  const part = (node: Text) => {
    const start = node === range.startContainer ? range.startOffset : 0;
    const text = node.data.slice(start, node === range.endContainer ? range.endOffset : undefined);
    if (text.trim()) return { node, offset: start + (end ? text.trimEnd().length : text.search(/\S/)) };
  };
  if (root instanceof Text) return part(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
    if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
    return node instanceof Text && part(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
  });
  const node = end ? walker.lastChild() : walker.firstChild();
  if (node instanceof Text) return part(node);
}

function endpoint(range: Range, end: boolean, source: Source, rich?: Rich) {
  const point = edge(range, end);
  if (!point) return;
  const { node, offset } = point;
  const el = node.parentElement!;
  if (el.closest('details,[role="doc-endnotes"],[data-front-matter],[data-md-skip-highlight]')) return;
  const block = blockOf(node, rich);
  if (!block) return;
  const { dom, itemLines } = block;
  let { line, endLine } = block;
  if (!(line >= 0 && line < endLine && endLine <= source.lines)) return;
  const first = source.line(line + 1).text;
  if (/^ {0,3}\[\^[^\]\s]+\]:/.test(first)) return;
  const code = el.closest("pre > code");
  if (code) {
    if (el.closest("li,blockquote,aside")) return;
    if (/^ {0,3}(`{3,}|~{3,})/.test(first)) line++;
    else if (!/^(?: {4}|\t)/.test(first)) return;
    const before = document.createRange();
    before.selectNodeContents(code);
    before.setEnd(node, offset);
    const at = line + before.toString().split("\n").length - 1;
    return at < endLine ? at : undefined;
  }
  const row = el.closest("tr");
  if (row) {
    const table = row.closest("table");
    if (!table || (table !== dom && table.parentElement !== dom) || table.rows.length + 1 !== endLine - line) return;
    if (!rich && !table.hasAttribute("data-markdown-table")) return;
    return line + (row.rowIndex ? row.rowIndex + 1 : 0);
  }
  const item = el.closest("li");
  if (item) {
    if (!dom.matches("ul,ol") || item.querySelector("ul + *,ol + *")) return;
    const items = [...dom.querySelectorAll("li")];
    const starts = itemLines ?? items.map((li) => block.line + Number(li.dataset.markdownLineOffset));
    const i = items.indexOf(item);
    if (starts.length !== items.length || i < 0) return;
    line = starts[i]!;
    endLine = starts[i + 1] ?? endLine;
    if (!(line >= block.line && line < endLine && endLine <= block.endLine)) return;
  } else if (!dom.matches("p,h1,h2,h3,h4,h5,h6,blockquote,[data-mdx-callout]")) return;
  if (line + 1 === endLine) return line;

  // Match soft breaks, hard breaks and paragraph boundaries only when the counts agree.
  const lines: number[] = [];
  for (let i = line; i < endLine; i++) {
    if (!/^[\s>]*$/.test(source.line(i + 1).text)) lines.push(i);
  }
  let index = 0;
  let result: number | undefined;
  for (const run of collectRuns(item ?? dom)) {
    if (!run.text.trim()) continue;
    const piece = run.pieces.find((p) => p.node === node);
    if (piece) result = lines[index + run.text.slice(0, piece.start + offset).split("\n").length - 1];
    index += run.text.split("\n").length;
  }
  if (index === lines.length) return result;
}

// ProseMirror selects a rectangle with one range per cell. The native selection covers just one.
function cellRange({ view, state }: Editor) {
  let { from, to } = state.selection;
  for (const { $from, $to } of state.selection.ranges) {
    from = Math.min(from, $from.pos);
    to = Math.max(to, $to.pos);
  }
  const start = view.domAtPos(from, 1);
  const end = view.domAtPos(to, -1);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** Notes the source lines of text copied from rendered Markdown. Unknown or single lines have no source. */
export function trackMarkdownCopy(root: HTMLElement, path: string, current: () => Source | undefined, rich?: Rich) {
  if (!path || isVirtualUri(path)) return;
  const read = (range: Range): CopySource | null => {
    const source = current();
    if (!source || !root.contains(range.commonAncestorContainer)) return null;
    const from = endpoint(range, false, source, rich);
    const to = endpoint(range, true, source, rich);
    if (from === undefined || to === undefined || to <= from || to >= source.lines) return null;
    return { kind: "file", path, from: from + 1, to: to + 1 };
  };
  const unregister = registerRenderedCopySource(root, read);
  const copied = (event: ClipboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    const selection = root.ownerDocument.getSelection();
    if (!selection?.rangeCount) return;
    const range =
      event.defaultPrevented && rich && rich.editor.state.selection.ranges.length > 1
        ? cellRange(rich.editor)
        : selection.getRangeAt(0);
    // ProseMirror has written its own separators between blocks by now.
    const text = event.clipboardData?.getData("text/plain") || selection.toString();
    noteCopySource(text, read(range), true);
  };
  root.addEventListener("copy", copied);
  return () => {
    unregister();
    root.removeEventListener("copy", copied);
  };
}
