/**
 * Phase 1 & inline Phase 2 CodeMirror 6 `ViewPlugin` for Markdown Live Preview:
 * - Headings (ATX & Setext), bold, italic, strikethrough, inline code, links, blockquotes,
 *   lists, and fenced code blocks with automatic syntax reveal on cursor overlap
 * - Interactive task checkboxes, horizontal rules, inline images, and inline TeX math
 * - Preserves `fencedCodeScopes` per-language highlighting inside fenced code blocks
 */
import type { Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { HEAVY_LIMIT } from "@/editor/api";
import { inlineMathSpans } from "@/editor/lsp/markdownMath";
import { blockDecorationsField } from "./blockDecorations";
import { livePreviewConfig, markdownLivePreviewField, selectionOverlaps, selectionOverlapsLines } from "./state";
import {
  BulletWidget,
  FenceHeaderWidget,
  HorizontalRuleWidget,
  ImageWidget,
  MathWidget,
  TaskCheckboxWidget,
} from "./widgets";

const hideDeco = Decoration.replace({});
const syntaxMark = Decoration.mark({ class: "cm-md-syntax" });
const strongMark = Decoration.mark({ class: "cm-md-strong" });
const emMark = Decoration.mark({ class: "cm-md-em" });
const strikeMark = Decoration.mark({ class: "cm-md-strike" });
const codeMark = Decoration.mark({ class: "cm-md-code" });
const listNumberMark = Decoration.mark({ class: "cm-md-list-number" });
const taskDoneMark = Decoration.mark({ class: "cm-md-task-done" });
const blockquoteLine = Decoration.line({ class: "cm-md-blockquote" });
const setextUnderlineLine = Decoration.line({ class: "cm-md-setext-underline" });
const fenceCollapsedLine = Decoration.line({ class: "cm-md-fence-collapsed" });

const headingLineDecos = [1, 2, 3, 4, 5, 6].map((level) => Decoration.line({ class: `cm-md-heading cm-md-h${level}` }));

const codeBlockLineBase = Decoration.line({ class: "cm-md-codeblock-line" });
const codeBlockLineStart = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-start" });
const codeBlockLineEnd = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-end" });
const codeBlockLineBoth = Decoration.line({
  class: "cm-md-codeblock-line cm-md-codeblock-start cm-md-codeblock-end",
});

function overlapsAny(ranges: readonly { from: number; to: number }[], from: number, to: number): boolean {
  for (const r of ranges) {
    if (from < r.to && to > r.from) return true;
  }
  return false;
}

function containedInAny(ranges: readonly { from: number; to: number }[], from: number, to: number): boolean {
  for (const r of ranges) {
    if (from >= r.from && to <= r.to) return true;
  }
  return false;
}

function childNodes(node: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === name) out.push(child);
  }
  return out;
}

export function buildInlineDecorations(view: EditorView): DecorationSet {
  const state = view.state;
  if (!state.field(markdownLivePreviewField, false) || state.doc.length > HEAVY_LIMIT) {
    return Decoration.none;
  }

  const config = state.facet(livePreviewConfig);
  const readOnly = Boolean(config.readOnly || state.readOnly);
  const replacedBlocks = state.field(blockDecorationsField, false)?.replaced ?? [];

  const decos: Range<Decoration>[] = [];
  const replacedSpans: Array<{ from: number; to: number }> = [];
  const mathSkipSpans: Array<{ from: number; to: number }> = [...replacedBlocks];
  const decoratedLines = new Set<string>();

  const addLine = (lineFrom: number, key: string, deco: Decoration) => {
    const id = `${lineFrom}:${key}`;
    if (decoratedLines.has(id)) return;
    decoratedLines.add(id);
    decos.push(deco.range(lineFrom));
  };

  const doc = state.doc;
  const sameLine = (from: number, to: number) => doc.lineAt(from).number === doc.lineAt(to).number;

  const addReplace = (from: number, to: number, deco: Decoration): boolean => {
    if (to <= from) return false;
    // ViewPlugin replacements must never span a line break in CodeMirror 6.
    if (!sameLine(from, to)) return false;
    if (overlapsAny(replacedSpans, from, to)) return false;
    replacedSpans.push({ from, to });
    decos.push(deco.range(from, to));
    return true;
  };

  const tree = syntaxTree(state);

  for (const { from: rangeFrom, to: rangeTo } of view.visibleRanges) {
    tree.iterate({
      from: rangeFrom,
      to: rangeTo,
      enter(cursor) {
        const node = cursor.node;
        const { from, to, name } = node;
        if (containedInAny(replacedBlocks, from, to)) return false;

        // ATX Headings (# Heading)
        if (name.startsWith("ATXHeading")) {
          const level = Number(name.slice("ATXHeading".length));
          if (level >= 1 && level <= 6) {
            const line = doc.lineAt(from);
            addLine(line.from, `h${level}`, headingLineDecos[level - 1]!);
            const marks = childNodes(node, "HeaderMark");
            const focused = selectionOverlapsLines(state, from, to);
            if (!focused) {
              const open = marks[0];
              if (open) {
                const after =
                  doc.sliceString(open.to, Math.min(doc.length, open.to + 1)) === " " ? open.to + 1 : open.to;
                addReplace(open.from, after, hideDeco);
              }
              const close = marks.length > 1 ? marks.at(-1) : null;
              if (close) {
                const before =
                  close.from > from && doc.sliceString(close.from - 1, close.from) === " "
                    ? close.from - 1
                    : close.from;
                addReplace(before, close.to, hideDeco);
              }
            } else {
              for (const m of marks) decos.push(syntaxMark.range(m.from, m.to));
            }
          }
          return;
        }

        // Setext Headings (Heading\n===)
        if (name === "SetextHeading1" || name === "SetextHeading2") {
          const level = name === "SetextHeading1" ? 1 : 2;
          const mark = node.getChild("HeaderMark");
          const focused = selectionOverlapsLines(state, from, to);
          const startLine = doc.lineAt(from);
          const endLine = mark ? doc.lineAt(mark.from) : doc.lineAt(to);
          for (let ln = startLine.number; ln < endLine.number; ln++) {
            addLine(doc.line(ln).from, `h${level}`, headingLineDecos[level - 1]!);
          }
          if (mark) {
            if (!focused) {
              addLine(endLine.from, "setext-ul", setextUnderlineLine);
              addReplace(mark.from, mark.to, hideDeco);
            } else {
              decos.push(syntaxMark.range(mark.from, mark.to));
            }
          }
          return;
        }

        // Strong (**bold** / __bold__)
        if (name === "StrongEmphasis") {
          const marks = childNodes(node, "EmphasisMark");
          if (marks.length >= 2) {
            const open = marks[0]!;
            const close = marks.at(-1)!;
            if (open.to < close.from) decos.push(strongMark.range(open.to, close.from));
            if (!selectionOverlaps(state, from, to)) {
              addReplace(open.from, open.to, hideDeco);
              addReplace(close.from, close.to, hideDeco);
            } else {
              decos.push(syntaxMark.range(open.from, open.to));
              decos.push(syntaxMark.range(close.from, close.to));
            }
          }
          return;
        }

        // Emphasis (*italic* / _italic_)
        if (name === "Emphasis") {
          const marks = childNodes(node, "EmphasisMark");
          if (marks.length >= 2) {
            const open = marks[0]!;
            const close = marks.at(-1)!;
            if (open.to < close.from) decos.push(emMark.range(open.to, close.from));
            if (!selectionOverlaps(state, from, to)) {
              addReplace(open.from, open.to, hideDeco);
              addReplace(close.from, close.to, hideDeco);
            } else {
              decos.push(syntaxMark.range(open.from, open.to));
              decos.push(syntaxMark.range(close.from, close.to));
            }
          }
          return;
        }

        // Strikethrough (~~text~~)
        if (name === "Strikethrough") {
          const marks = childNodes(node, "StrikethroughMark");
          if (marks.length >= 2) {
            const open = marks[0]!;
            const close = marks.at(-1)!;
            if (open.to < close.from) decos.push(strikeMark.range(open.to, close.from));
            if (!selectionOverlaps(state, from, to)) {
              addReplace(open.from, open.to, hideDeco);
              addReplace(close.from, close.to, hideDeco);
            } else {
              decos.push(syntaxMark.range(open.from, open.to));
              decos.push(syntaxMark.range(close.from, close.to));
            }
          }
          return;
        }

        // InlineCode (`code`)
        if (name === "InlineCode") {
          mathSkipSpans.push({ from, to });
          const marks = childNodes(node, "CodeMark");
          if (marks.length >= 2) {
            const open = marks[0]!;
            const close = marks.at(-1)!;
            if (!selectionOverlaps(state, from, to)) {
              if (open.to < close.from) decos.push(codeMark.range(open.to, close.from));
              addReplace(open.from, open.to, hideDeco);
              addReplace(close.from, close.to, hideDeco);
            } else {
              decos.push(codeMark.range(from, to));
              decos.push(syntaxMark.range(open.from, open.to));
              decos.push(syntaxMark.range(close.from, close.to));
            }
          }
          return false;
        }

        // Link ([label](url "title") or [label][ref])
        if (name === "Link") {
          mathSkipSpans.push({ from, to });
          const marks = childNodes(node, "LinkMark");
          const urlNode = node.getChild("URL");
          const href = urlNode ? state.sliceDoc(urlNode.from, urlNode.to).replace(/^<|>$/g, "") : "";
          const openBracket = marks.find((m) => state.sliceDoc(m.from, m.to) === "[");
          const closeBracket = marks.find((m) => state.sliceDoc(m.from, m.to) === "]");
          if (openBracket && closeBracket && closeBracket.from > openBracket.to) {
            const linkDeco = Decoration.mark({
              class: "cm-md-link",
              attributes: href ? { "data-md-href": href, title: href } : {},
            });
            decos.push(linkDeco.range(openBracket.to, closeBracket.from));
            const suffixOnOneLine = closeBracket.from >= to || sameLine(closeBracket.from, to);
            if (!selectionOverlaps(state, from, to) && suffixOnOneLine) {
              addReplace(openBracket.from, openBracket.to, hideDeco);
              if (closeBracket.from < to) addReplace(closeBracket.from, to, hideDeco);
            } else {
              for (const m of marks) decos.push(syntaxMark.range(m.from, m.to));
              if (urlNode) decos.push(syntaxMark.range(urlNode.from, urlNode.to));
              const titleNode = node.getChild("LinkTitle");
              if (titleNode) decos.push(syntaxMark.range(titleNode.from, titleNode.to));
            }
          }
          return;
        }

        // Autolink (<https://...>)
        if (name === "Autolink") {
          mathSkipSpans.push({ from, to });
          const raw = state.sliceDoc(from, to);
          if (raw.startsWith("<") && raw.endsWith(">") && raw.length > 2) {
            const href = raw.slice(1, -1);
            const linkDeco = Decoration.mark({
              class: "cm-md-link",
              attributes: { "data-md-href": href, title: href },
            });
            decos.push(linkDeco.range(from + 1, to - 1));
            if (!selectionOverlaps(state, from, to)) {
              addReplace(from, from + 1, hideDeco);
              addReplace(to - 1, to, hideDeco);
            } else {
              decos.push(syntaxMark.range(from, from + 1));
              decos.push(syntaxMark.range(to - 1, to));
            }
          }
          return false;
        }

        // Image (![alt](src "title"))
        if (name === "Image") {
          mathSkipSpans.push({ from, to });
          const marks = childNodes(node, "LinkMark");
          const urlNode = node.getChild("URL");
          const src = urlNode ? state.sliceDoc(urlNode.from, urlNode.to).replace(/^<|>$/g, "") : "";
          const openMark = marks.find((m) => state.sliceDoc(m.from, m.to) === "![");
          const closeBracket = marks.find((m) => state.sliceDoc(m.from, m.to) === "]");
          const alt = openMark && closeBracket ? state.sliceDoc(openMark.to, closeBracket.from) : "";

          if (!selectionOverlaps(state, from, to) && sameLine(from, to)) {
            addReplace(
              from,
              to,
              Decoration.replace({
                widget: new ImageWidget(src, alt, config.filePath, from, false),
              }),
            );
            return false;
          }

          for (const m of marks) decos.push(syntaxMark.range(m.from, m.to));
          if (urlNode) decos.push(syntaxMark.range(urlNode.from, urlNode.to));
          if (src) {
            decos.push(
              Decoration.widget({
                widget: new ImageWidget(src, alt, config.filePath, from, true),
                side: 1,
              }).range(to),
            );
          }
          return false;
        }

        // Blockquote (> ...)
        if (name === "Blockquote") {
          const startLine = doc.lineAt(from);
          const endLine = doc.lineAt(to);
          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            addLine(doc.line(ln).from, "blockquote", blockquoteLine);
          }
          return;
        }

        if (name === "QuoteMark") {
          if (!selectionOverlapsLines(state, from, to)) {
            const after = doc.sliceString(to, Math.min(doc.length, to + 1)) === " " ? to + 1 : to;
            addReplace(from, after, hideDeco);
          } else {
            decos.push(syntaxMark.range(from, to));
          }
          return false;
        }

        // List items & Task lists
        if (name === "ListItem") {
          const listMark = node.getChild("ListMark");
          const task = node.getChild("Task");
          const taskMarker = task?.getChild("TaskMarker") ?? null;
          if (listMark && taskMarker) {
            const markerText = state.sliceDoc(taskMarker.from, taskMarker.to);
            const checked = /^\[[xX]\]$/.test(markerText);
            if (!selectionOverlaps(state, listMark.from, taskMarker.to)) {
              addReplace(
                listMark.from,
                taskMarker.to,
                Decoration.replace({
                  widget: new TaskCheckboxWidget(checked, taskMarker.from, taskMarker.to, readOnly),
                }),
              );
              if (checked) {
                const line = doc.lineAt(taskMarker.to);
                const textFrom = Math.min(
                  line.to,
                  taskMarker.to + (doc.sliceString(taskMarker.to, taskMarker.to + 1) === " " ? 1 : 0),
                );
                if (textFrom < line.to) decos.push(taskDoneMark.range(textFrom, line.to));
              }
            } else {
              decos.push(syntaxMark.range(listMark.from, listMark.to));
              decos.push(syntaxMark.range(taskMarker.from, taskMarker.to));
            }
          } else if (listMark) {
            const parentName = node.parent?.name;
            if (parentName === "BulletList") {
              if (!selectionOverlaps(state, listMark.from, listMark.to)) {
                addReplace(listMark.from, listMark.to, Decoration.replace({ widget: new BulletWidget() }));
              } else {
                decos.push(syntaxMark.range(listMark.from, listMark.to));
              }
            } else if (parentName === "OrderedList") {
              decos.push(listNumberMark.range(listMark.from, listMark.to));
            }
          }
          return;
        }

        // Horizontal rule (--- / *** / ___)
        if (name === "HorizontalRule") {
          mathSkipSpans.push({ from, to });
          if (!selectionOverlapsLines(state, from, to)) {
            addReplace(from, to, Decoration.replace({ widget: new HorizontalRuleWidget(from) }));
          } else {
            decos.push(syntaxMark.range(from, to));
          }
          return false;
        }

        // Fenced code blocks (non-mermaid, non-math; preserves fencedCodeScopes highlighting)
        if (name === "FencedCode") {
          mathSkipSpans.push({ from, to });
          const startLine = doc.lineAt(from);
          const endLine = doc.lineAt(to);
          const focused = selectionOverlapsLines(state, from, to);
          const infoNode = node.getChild("CodeInfo");
          const lang = infoNode ? (state.sliceDoc(infoNode.from, infoNode.to).trim().split(/\s+/)[0] ?? "") : "";

          for (let ln = startLine.number; ln <= endLine.number; ln++) {
            const line = doc.line(ln);
            const isStart = ln === startLine.number;
            const isEnd = ln === endLine.number;
            const deco =
              isStart && isEnd
                ? codeBlockLineBoth
                : isStart
                  ? codeBlockLineStart
                  : isEnd
                    ? codeBlockLineEnd
                    : codeBlockLineBase;
            addLine(line.from, "codeblock", deco);
          }

          if (!focused && lang.toLowerCase() !== "mermaid" && lang.toLowerCase() !== "math") {
            if (startLine.to > startLine.from) {
              addReplace(
                startLine.from,
                startLine.to,
                Decoration.replace({ widget: new FenceHeaderWidget(lang, from) }),
              );
            }
            if (endLine.number > startLine.number && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(endLine.text)) {
              addLine(endLine.from, "fence-collapsed", fenceCollapsedLine);
              addReplace(endLine.from, endLine.to, hideDeco);
            }
          } else {
            for (const m of childNodes(node, "CodeMark")) decos.push(syntaxMark.range(m.from, m.to));
            if (infoNode) decos.push(syntaxMark.range(infoNode.from, infoNode.to));
          }
          return false;
        }
      },
    });

    // Inline TeX math (`$...$`, `\(...\)`) on visible lines outside code/replaced ranges
    const firstLine = doc.lineAt(rangeFrom).number;
    const lastLine = doc.lineAt(rangeTo).number;
    for (let ln = firstLine; ln <= lastLine; ln++) {
      const line = doc.line(ln);
      if (!/[$\\]/.test(line.text)) continue;
      if (overlapsAny(replacedBlocks, line.from, line.to)) continue;
      // Skip single-line display math (`$$...$$`) owned by `blockDecorationsField`.
      if (/^ {0,3}\$\$/.test(line.text)) continue;
      for (const match of inlineMathSpans(line.text)) {
        const absFrom = line.from + match.index;
        const absTo = absFrom + match.raw.length;
        if (overlapsAny(mathSkipSpans, absFrom, absTo) || overlapsAny(replacedSpans, absFrom, absTo)) continue;
        if (!selectionOverlaps(state, absFrom, absTo)) {
          addReplace(
            absFrom,
            absTo,
            Decoration.replace({
              widget: new MathWidget(match.text, match.display, absFrom, false),
            }),
          );
        } else {
          const delimLen =
            match.raw.startsWith("$$") || match.raw.startsWith("\\(") || match.raw.startsWith("\\[") ? 2 : 1;
          decos.push(syntaxMark.range(absFrom, absFrom + delimLen));
          decos.push(syntaxMark.range(absTo - delimLen, absTo));
        }
      }
    }
  }

  return Decoration.set(decos, true);
}

export const inlineDecorationsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }
    update(update: ViewUpdate) {
      const wasEnabled = update.startState.field(markdownLivePreviewField, false);
      const isEnabled = update.state.field(markdownLivePreviewField, false);
      if (!isEnabled) {
        if (wasEnabled) this.decorations = Decoration.none;
        return;
      }
      if (
        !wasEnabled ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState) ||
        update.startState.field(blockDecorationsField, false) !== update.state.field(blockDecorationsField, false)
      ) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    eventHandlers: {
      click(event, view) {
        if (!view.state.field(markdownLivePreviewField, false)) return false;
        if (!(event.metaKey || event.ctrlKey)) return false;
        const target = event.target as HTMLElement | null;
        const link = target?.closest<HTMLElement>("[data-md-href]");
        const href = link?.getAttribute("data-md-href");
        if (!href) return false;
        event.preventDefault();
        event.stopPropagation();
        view.state.facet(livePreviewConfig).onOpenLink?.(href);
        return true;
      },
    },
  },
);
