/**
 * Strictly CommonMark + GFM TipTap v3 schema for OpenIDEA Markdown in-place editing.
 *
 * Explicitly disables non-Markdown formatting (underline, highlight, text color,
 * superscript/subscript, paragraph text alignment, merged table cells, multi-block
 * table cells) so every edit round-trips cleanly to a standard `.md` file.
 */
import {
  Extension,
  Mark,
  Node,
  ReactNodeViewRenderer,
  mergeAttributes,
  textblockTypeInputRule,
  type Editor,
  type Extensions,
} from "@tiptap/react";
import type { Mark as ProseMirrorMark, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { classifyTableToken } from "../render";
import { CodeBlockNodeView, ImageNodeView, MathNodeView, RawBlockNodeView } from "./NodeViews";
import type { TableAlign } from "./markdownCodec";

const ALIGN_ATTR = {
  align: {
    default: null as TableAlign,
    parseHTML: (el: HTMLElement): TableAlign => {
      const value = el.getAttribute("data-align") || el.style.textAlign || "";
      return value === "left" || value === "center" || value === "right" ? value : null;
    },
    renderHTML: (attrs: Record<string, unknown>) => {
      const align = attrs.align;
      if (align !== "left" && align !== "center" && align !== "right") return {};
      return { "data-align": align, style: `text-align: ${align}` };
    },
  },
};

/** Strictly GFM table header cell: single paragraph (inline content only), GFM column alignment. */
const GfmTableHeader = TableHeader.extend({
  content: "paragraph",
  addAttributes() {
    return {
      ...this.parent?.(),
      ...ALIGN_ATTR,
    };
  },
});

/** Strictly GFM table body cell: single paragraph (inline content only), GFM column alignment. */
const GfmTableCell = TableCell.extend({
  content: "paragraph",
  addAttributes() {
    return {
      ...this.parent?.(),
      ...ALIGN_ATTR,
    };
  },
});

/** Strictly GFM table (no column-resize handles or merged cells). */
const GfmTable = Table.configure({
  resizable: false,
  allowTableNodeSelection: false,
});

const BACKTICK_CODE_INPUT_RE = /^```([a-z0-9_+-]+)?[\s\n]$/i;
const TILDE_CODE_INPUT_RE = /^~~~([a-z0-9_+-]+)?[\s\n]$/i;

/** Fenced Markdown code block with language tag + live Mermaid/Math preview NodeView. */
const MarkdownCodeBlock = Node.create({
  name: "codeBlock",
  group: "block",
  content: "text*",
  marks: "",
  code: true,
  defining: true,

  addAttributes() {
    return {
      language: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const code = el.querySelector("code");
          const cls = code?.className ?? el.className ?? "";
          const match = /language-([^\s]+)/.exec(cls);
          return match?.[1] ?? null;
        },
        renderHTML: (attrs: Record<string, unknown>) =>
          attrs.language ? { "data-language": String(attrs.language) } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "pre", preserveWhitespace: "full" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["pre", mergeAttributes(HTMLAttributes), ["code", {}, 0]];
  },

  addCommands() {
    return {
      setCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.setNode(this.name, attributes),
      toggleCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.toggleNode(this.name, "paragraph", attributes),
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Alt-c": () => this.editor.commands.toggleCodeBlock(),
      Tab: () => {
        if (!this.editor.isActive(this.name)) return false;
        return this.editor.commands.insertContent("  ");
      },
      Backspace: () => {
        const { empty, $anchor } = this.editor.state.selection;
        if (!empty || $anchor.parent.type.name !== this.name) return false;
        if ($anchor.parentOffset === 0 && $anchor.parent.textContent.length === 0) {
          return this.editor.commands.clearNodes();
        }
        return false;
      },
    };
  },

  addInputRules() {
    return [
      textblockTypeInputRule({
        find: BACKTICK_CODE_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] || null }),
      }),
      textblockTypeInputRule({
        find: TILDE_CODE_INPUT_RE,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] || null }),
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView);
  },
});

/** Markdown images and their resized HTML form share OpenIDEA's CSP-safe image loader. */
const MarkdownImage = Node.create({
  name: "markdownImage",
  group: "inline",
  inline: true,
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      src: { default: "" },
      alt: { default: "" },
      title: { default: null },
      width: {
        default: null,
        parseHTML: (el: HTMLElement) => {
          const width = Number(el.getAttribute("width"));
          return Number.isSafeInteger(width) && width > 0 ? width : null;
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: "img[src]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["img", mergeAttributes(HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(ImageNodeView);
  },
});

/** Inline TeX math (`$...$`) rendered via KaTeX. */
const InlineMath = Node.create({
  name: "inlineMath",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return {
      tex: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-md-math="inline"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-md-math": "inline" })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathNodeView);
  },
});

/** Display TeX math (`$$...$$`) rendered via KaTeX. */
const BlockMath = Node.create({
  name: "blockMath",
  group: "block",
  atom: true,

  addAttributes() {
    return {
      tex: { default: "" },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-md-math="display"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-md-math": "display" })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathNodeView);
  },
});

/** Preserves YAML front matter, reference link definitions, and raw HTML blocks verbatim. */
const MarkdownRawBlock = Node.create({
  name: "markdownRawBlock",
  group: "block",
  atom: true,

  addAttributes() {
    return {
      raw: { default: "" },
      kind: { default: "raw" },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-md-raw-block]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-md-raw-block": "true" })];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawBlockNodeView);
  },
});

/** Text written without escapes: a footnote label, the first line of a GitHub alert, HTML, or an escaped `<`. */
const MarkdownLiteral = Mark.create({
  name: "literal",
  inclusive: false,

  addAttributes() {
    return {
      /** Whether the source has a backslash in front. */
      escaped: {
        default: false,
        parseHTML: (el: HTMLElement) => el.dataset.mdLiteral === "escaped",
        renderHTML: (attrs: Record<string, unknown>) => ({ "data-md-literal": attrs.escaped ? "escaped" : "" }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-md-literal]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes, 0];
  },
});

/** Details of the source that the editor does not show but writes back. */
const MarkdownSourceAttributes = Extension.create({
  name: "markdownSourceAttributes",
  addGlobalAttributes() {
    return [
      {
        types: ["listItem", "taskItem"],
        attributes: {
          spaced: {
            default: false,
            parseHTML: (el: HTMLElement) => el.hasAttribute("data-spaced"),
            renderHTML: (attrs: Record<string, unknown>) => (attrs.spaced ? { "data-spaced": "" } : {}),
          },
        },
      },
      {
        types: ["tableRow"],
        attributes: {
          extraCells: {
            default: null,
            parseHTML: (el: HTMLElement) => el.getAttribute("data-extra-cells"),
            renderHTML: (attrs: Record<string, unknown>) =>
              attrs.extraCells ? { "data-extra-cells": String(attrs.extraCells) } : {},
          },
        },
      },
      {
        types: ["hardBreak"],
        attributes: {
          /** `<br>` as it was written; null for a line break made of spaces or a backslash. */
          html: { default: null, rendered: false },
        },
      },
    ];
  },
});

const tableTokenWrappingKey = new PluginKey<DecorationSet>("markdownTableTokenWrapping");

function pushTokenDecoration(out: Decoration[], from: number, to: number, text: string, onlyBreakable = false): void {
  const kind = classifyTableToken(text);
  if (kind === "breakable") out.push(Decoration.inline(from, to, { "data-md-breakable": "" }));
  else if (!onlyBreakable && kind === "nowrap") out.push(Decoration.inline(from, to, { "data-md-nowrap": "" }));
}

function collectCellParagraphDecorations(para: ProseMirrorNode, contentStart: number, out: Decoration[]): void {
  let codeRun: { from: number; to: number; text: string } | null = null;
  let linkRun: {
    mark: ProseMirrorMark;
    from: number;
    to: number;
    hasCode: boolean;
    fullText: string;
    nonCode: Array<{ from: number; to: number; text: string }>;
  } | null = null;

  const flushCode = () => {
    if (!codeRun) return;
    pushTokenDecoration(out, codeRun.from, codeRun.to, codeRun.text);
    codeRun = null;
  };
  const flushLink = () => {
    if (!linkRun) return;
    if (!linkRun.hasCode) {
      pushTokenDecoration(out, linkRun.from, linkRun.to, linkRun.fullText);
    } else {
      for (const seg of linkRun.nonCode) {
        pushTokenDecoration(out, seg.from, seg.to, seg.text, true);
      }
    }
    linkRun = null;
  };

  para.forEach((child, offset) => {
    const from = contentStart + offset;
    const to = from + child.nodeSize;
    const hasCodeMark = child.marks.some((m) => m.type.name === "code");
    const linkMark = child.marks.find((m) => m.type.name === "link") ?? null;

    if (hasCodeMark && child.isText && child.text) {
      if (codeRun && codeRun.to === from) {
        codeRun.to = to;
        codeRun.text += child.text;
      } else {
        flushCode();
        codeRun = { from, to, text: child.text };
      }
    } else {
      flushCode();
    }

    if (linkMark) {
      const piece = child.isText ? (child.text ?? "") : " ";
      if (linkRun && linkRun.mark.eq(linkMark) && linkRun.to === from) {
        linkRun.to = to;
        linkRun.hasCode ||= hasCodeMark;
        linkRun.fullText += piece;
      } else {
        flushLink();
        linkRun = { mark: linkMark, from, to, hasCode: hasCodeMark, fullText: piece, nonCode: [] };
      }
      if (!hasCodeMark && child.isText && child.text) {
        const last = linkRun.nonCode.at(-1);
        if (last && last.to === from) {
          last.to = to;
          last.text += child.text;
        } else {
          linkRun.nonCode.push({ from, to, text: child.text });
        }
      }
    } else {
      flushLink();
    }
  });

  flushCode();
  flushLink();
}

function buildTableTokenDecorations(doc: ProseMirrorNode): DecorationSet {
  const out: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
      node.forEach((child, offset) => {
        if (child.isTextblock) collectCellParagraphDecorations(child, pos + 1 + offset + 1, out);
      });
      return false;
    }
    return !node.isTextblock && !node.isLeaf;
  });
  return out.length ? DecorationSet.create(doc, out) : DecorationSet.empty;
}

/** Applies the same short-nowrap / long-breakable wrapping hints to Live Preview table cells as Preview Only. */
const MarkdownTableTokenWrapping = Extension.create({
  name: "markdownTableTokenWrapping",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: tableTokenWrappingKey,
        state: {
          init: (_, state) => buildTableTokenDecorations(state.doc),
          apply: (tr, value, _oldState, newState) => (tr.docChanged ? buildTableTokenDecorations(newState.doc) : value),
        },
        props: {
          decorations(state) {
            return tableTokenWrappingKey.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

function stripControlAndSpace(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || (code >= 0x7f && code <= 0xa0) || /\s/.test(ch)) continue;
    out += ch;
  }
  return out;
}

/**
 * Matches `resolveLink()` in `../render.ts`: allows `http:`, `https:`, `mailto:`,
 * `file://`, `#anchor`, and schemeless relative/absolute file paths; rejects
 * `javascript:`, `data:`, `vbscript:`, `ftp:`, protocol-relative `//`, and all other schemes.
 */
export function isAllowedMarkdownLinkUri(rawUrl: string): boolean {
  const normalized = stripControlAndSpace(rawUrl);
  if (!normalized) return false;
  if (/^(?:https?|mailto):/i.test(normalized)) return true;
  if (normalized.startsWith("#")) return true;
  if (/^file:\/\//i.test(normalized)) return true;
  if (normalized.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(normalized)) return false;
  return true;
}

/** Autolink / paste-link guard: permits only `http(s):`, `mailto:`, and bare domain/email links. */
function isAllowedAutoLinkUri(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || !isAllowedMarkdownLinkUri(trimmed)) return false;
  if (/^(?:https?|mailto):/i.test(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false;
  const hostname = (trimmed.includes("@") ? (trimmed.split("@").pop() ?? "") : trimmed).split(/[/?#:]/)[0] ?? "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return false;
  return hostname.includes(".");
}

/** StarterKit variant allowing inline `code` to coexist with `link` and other CommonMark marks. */
const MarkdownStarterKit = StarterKit.extend({
  addExtensions() {
    const parent = this.parent?.() ?? [];
    return parent.map((ext) =>
      ext.type === "mark" && ext.name === "code" ? (ext as Mark).extend({ excludes: "code" }) : ext,
    );
  },
});

/** Builds the strictly CommonMark + GFM TipTap extension array. */
export function createMarkdownTipTapExtensions(): Extensions {
  return [
    MarkdownStarterKit.configure({
      // Explicitly disable Underline — Markdown has no native underline syntax.
      underline: false,
      codeBlock: false,
      // Disable trailingNode so opening a Markdown file ending in a list/table/code block
      // never auto-inserts phantom trailing blank lines or dirties the document on mount.
      trailingNode: false,
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: {
        openOnClick: false,
        autolink: true,
        markdownLinks: true,
        defaultProtocol: "https",
        HTMLAttributes: { rel: "noopener noreferrer" },
        isAllowedUri: (url) => isAllowedMarkdownLinkUri(url),
        validate: (url) => isAllowedAutoLinkUri(url),
        shouldAutoLink: (url) => isAllowedAutoLinkUri(url),
      },
      dropcursor: { color: "var(--accent)", width: 2 },
    }),
    MarkdownCodeBlock,
    TaskList,
    TaskItem.configure({ nested: true }),
    GfmTable,
    TableRow,
    GfmTableHeader,
    GfmTableCell,
    MarkdownImage,
    InlineMath,
    BlockMath,
    MarkdownRawBlock,
    MarkdownLiteral,
    MarkdownSourceAttributes,
    MarkdownTableTokenWrapping,
  ];
}

/** Finds the active column index and alignment inside a GFM table, or `null` when caret is outside a table. */
export function activeTableColumnInfo(
  editor: Editor,
): { colIndex: number; align: TableAlign; inHeader: boolean; colCount: number } | null {
  const { $from } = editor.state.selection;
  let tableDepth = -1;
  let rowDepth = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) cellDepth = d;
    if (rowDepth < 0 && name === "tableRow") rowDepth = d;
    if (tableDepth < 0 && name === "table") {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth < 0 || rowDepth < 0 || cellDepth < 0) return null;
  const colIndex = $from.index(rowDepth);
  const cell = $from.node(cellDepth);
  const align =
    cell.attrs.align === "left" || cell.attrs.align === "center" || cell.attrs.align === "right"
      ? cell.attrs.align
      : null;
  const rowNode = $from.node(rowDepth);
  return {
    colIndex,
    align,
    inHeader: cell.type.name === "tableHeader",
    colCount: rowNode.childCount,
  };
}

/** Applies GFM column alignment (`:---`, `:---:`, `---:`, or `---`) to every cell in the active table column. */
export function setGfmColumnAlignment(editor: Editor, align: "left" | "center" | "right"): boolean {
  const { state, view } = editor;
  const { $from } = state.selection;
  let tableDepth = -1;
  let rowDepth = -1;
  let cellDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (cellDepth < 0 && (name === "tableCell" || name === "tableHeader")) cellDepth = d;
    if (rowDepth < 0 && name === "tableRow") rowDepth = d;
    if (tableDepth < 0 && name === "table") {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth < 0 || rowDepth < 0 || cellDepth < 0) return false;

  const colIndex = $from.index(rowDepth);
  const currentAlign = $from.node(cellDepth).attrs.align;
  const nextAlign: TableAlign = currentAlign === align ? null : align;

  const tableNode = $from.node(tableDepth);
  const tableStart = $from.start(tableDepth);
  const tr = state.tr;

  let rowOffset = tableStart;
  for (let r = 0; r < tableNode.childCount; r++) {
    const row = tableNode.child(r);
    let cellOffset = rowOffset + 1;
    for (let c = 0; c < row.childCount; c++) {
      const cell = row.child(c);
      if (c === colIndex) {
        tr.setNodeMarkup(cellOffset, undefined, { ...cell.attrs, align: nextAlign });
      }
      cellOffset += cell.nodeSize;
    }
    rowOffset += row.nodeSize;
  }

  view.dispatch(tr);
  view.focus();
  return true;
}
