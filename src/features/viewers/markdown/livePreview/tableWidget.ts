/**
 * Phase 3: Interactive in-place GFM table widget for Markdown Live Preview.
 *
 * Non-active cells render sanitized inline Markdown (bold, italic, code, links,
 * strikethrough, inline TeX math). Clicking any cell switches only that cell into
 * an inline auto-growing editor while keeping the rendered table intact and showing
 * a floating table toolbar above the table for alignment and row/column mutations.
 * Every edit dispatches exact CodeMirror `ChangeSet` transactions with full undo/redo.
 */
import { EditorView, WidgetType } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { mathExtension } from "@/editor/lsp/markdownMath";
import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import { tx } from "@/platform/i18n";
import { iconMarkup } from "@/ui/icons";
import {
  formatCellChange,
  formatColumnAlignment,
  formatDeleteColumn,
  formatDeleteRow,
  formatDeleteTable,
  formatInsertColumn,
  formatInsertRow,
  parseMarkdownTable,
  type ColumnAlign,
  type ParsedTable,
} from "./tableModel";
import { livePreviewConfig, setActiveTableCell, setRawTable, tableWidgetEdit } from "./state";

const inlineMarked = new Marked({ gfm: true, breaks: false }).use(mathExtension());
let inlinePurifier: ReturnType<typeof DOMPurify> | null = null;
const cellHtmlCache = new Map<string, string>();
const CELL_CACHE_LIMIT = 512;

function getInlinePurifier() {
  if (inlinePurifier) return inlinePurifier;
  const p = DOMPurify(window);
  p.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
  inlinePurifier = p;
  return p;
}

/** Renders a single table cell's inline Markdown into sanitized HTML (with `[data-math]` placeholders). */
export function renderTableCellHtml(markdown: string): string {
  if (!markdown.trim()) return "";
  const cached = cellHtmlCache.get(markdown);
  if (cached !== undefined) return cached;
  // Unescape GFM `\|` inside cells before rendering inline markdown.
  const unescaped = markdown.replace(/\\\|/g, "|");
  const raw = inlineMarked.parseInline(unescaped, { async: false });
  const clean = getInlinePurifier().sanitize(raw, {
    ALLOWED_TAGS: ["a", "b", "br", "code", "del", "em", "i", "kbd", "mark", "s", "span", "strong", "sub", "sup"],
    ALLOWED_ATTR: ["href", "title", "rel", "data-math"],
  });
  if (cellHtmlCache.size >= CELL_CACHE_LIMIT) cellHtmlCache.delete(cellHtmlCache.keys().next().value!);
  cellHtmlCache.set(markdown, clean);
  return clean;
}

function autoResize(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  if (textarea.scrollHeight > 0) textarea.style.height = `${textarea.scrollHeight}px`;
}

function createIconButton(icon: "align-left" | "align-center" | "align-right" | "edit", label: string) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "cm-md-table-tool-btn cm-md-table-tool-btn-icon";
  btn.setAttribute("aria-label", label);
  btn.title = label;
  const markup = iconMarkup(icon, 14);
  if (markup) btn.innerHTML = markup;
  return btn;
}

function createTextButton(label: string, danger = false) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = danger ? "cm-md-table-tool-btn cm-md-table-tool-btn-danger" : "cm-md-table-tool-btn";
  btn.textContent = label;
  return btn;
}

function createSep() {
  const sep = document.createElement("span");
  sep.className = "cm-md-table-tool-sep";
  sep.setAttribute("aria-hidden", "true");
  return sep;
}

interface TableController {
  view: EditorView;
  table: ParsedTable;
  activeRow: number;
  activeCol: number;
  readOnly: boolean;
  toolbar: HTMLDivElement;
  tableEl: HTMLTableElement;
  alignLeftBtn: HTMLButtonElement;
  alignCenterBtn: HTMLButtonElement;
  alignRightBtn: HTMLButtonElement;
  deleteRowBtn: HTMLButtonElement;
  deleteColBtn: HTMLButtonElement;
  activeInput: HTMLTextAreaElement | null;
  composing: boolean;
  rendering: boolean;
  sync(widget: TableWidget, view: EditorView): void;
}

const controllers = new WeakMap<HTMLElement, TableController>();

export class TableWidget extends WidgetType {
  constructor(
    readonly tableFrom: number,
    readonly tableTo: number,
    readonly source: string,
    readonly activeRow: number,
    readonly activeCol: number,
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    return (
      this.tableFrom === other.tableFrom &&
      this.tableTo === other.tableTo &&
      this.source === other.source &&
      this.activeRow === other.activeRow &&
      this.activeCol === other.activeCol &&
      this.readOnly === other.readOnly
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const parsed = parseMarkdownTable(this.source, this.tableFrom);
    const root = document.createElement("div");
    root.className = "cm-md-table-widget";
    root.dataset.mdTableFrom = String(this.tableFrom);

    if (!parsed) {
      const pre = document.createElement("pre");
      pre.textContent = this.source;
      root.append(pre);
      return root;
    }

    const toolbar = document.createElement("div");
    toolbar.className = "cm-md-table-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", tx("Table actions"));

    const alignLeftBtn = createIconButton("align-left", tx("Align left"));
    const alignCenterBtn = createIconButton("align-center", tx("Align center"));
    const alignRightBtn = createIconButton("align-right", tx("Align right"));
    const insertRowBtn = createTextButton(tx("Insert Row"));
    const insertColBtn = createTextButton(tx("Insert Column"));
    const deleteRowBtn = createTextButton(tx("Delete Row"));
    const deleteColBtn = createTextButton(tx("Delete Column"));
    const deleteTableBtn = createTextButton(tx("Delete Table"), true);
    const sourceBtn = createIconButton("edit", tx("Edit table source"));

    toolbar.append(
      alignLeftBtn,
      alignCenterBtn,
      alignRightBtn,
      createSep(),
      insertRowBtn,
      insertColBtn,
      createSep(),
      deleteRowBtn,
      deleteColBtn,
      createSep(),
      deleteTableBtn,
      createSep(),
      sourceBtn,
    );

    const scroll = document.createElement("div");
    scroll.className = "cm-md-table-scroll";
    const tableEl = document.createElement("table");
    tableEl.className = "cm-md-table";
    scroll.append(tableEl);

    root.append(toolbar, scroll);

    const controller: TableController = {
      view,
      table: parsed,
      activeRow: this.activeRow,
      activeCol: this.activeCol,
      readOnly: this.readOnly,
      toolbar,
      tableEl,
      alignLeftBtn,
      alignCenterBtn,
      alignRightBtn,
      deleteRowBtn,
      deleteColBtn,
      activeInput: null,
      composing: false,
      rendering: false,
      sync: () => {},
    };

    const currentTable = () => {
      const doc = controller.view.state.doc;
      const from = Math.max(0, Math.min(controller.table.from, doc.length));
      const to = Math.max(from, Math.min(controller.table.to, doc.length));
      return parseMarkdownTable(doc.sliceString(from, to), from) ?? controller.table;
    };

    const selectCell = (row: number, col: number) => {
      const t = currentTable();
      const clampedRow = Math.max(0, Math.min(row, t.rows.length - 1));
      const clampedCol = Math.max(0, Math.min(col, t.alignments.length - 1));
      controller.view.dispatch({
        effects: setActiveTableCell.of({ tableFrom: t.from, row: clampedRow, col: clampedCol }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const exitTable = (edge: "before" | "after") => {
      const t = currentTable();
      const doc = controller.view.state.doc;
      let targetPos: number;
      if (edge === "before") {
        const line = doc.lineAt(t.from);
        targetPos = line.number > 1 ? doc.line(line.number - 1).to : 0;
      } else {
        const line = doc.lineAt(t.to);
        targetPos = line.number < doc.lines ? doc.line(line.number + 1).from : doc.length;
      }
      controller.view.dispatch({
        selection: { anchor: targetPos },
        effects: setActiveTableCell.of(null),
      });
      controller.view.focus();
    };

    const commitCell = (row: number, col: number, value: string) => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const change = formatCellChange(t, row, col, value);
      if (!change) return;
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runAlign = (align: ColumnAlign) => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const col = controller.activeCol >= 0 ? controller.activeCol : 0;
      const row = controller.activeRow >= 0 ? controller.activeRow : 0;
      const t = currentTable();
      const change = formatColumnAlignment(t, col, align);
      if (!change) return;
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        effects: setActiveTableCell.of({ tableFrom: t.from, row, col }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runInsertRow = () => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const afterRow = controller.activeRow >= 0 ? controller.activeRow : t.rows.length - 1;
      const change = formatInsertRow(t, afterRow);
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        effects: setActiveTableCell.of({
          tableFrom: t.from,
          row: change.focusRow ?? afterRow + 1,
          col: controller.activeCol >= 0 ? controller.activeCol : 0,
        }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runInsertCol = () => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const afterCol = controller.activeCol >= 0 ? controller.activeCol : t.alignments.length - 1;
      const row = controller.activeRow >= 0 ? controller.activeRow : 0;
      const change = formatInsertColumn(t, afterCol);
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        effects: setActiveTableCell.of({
          tableFrom: t.from,
          row,
          col: change.focusCol ?? afterCol + 1,
        }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runDeleteRow = () => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const row = controller.activeRow;
      if (row <= 0) return;
      const change = formatDeleteRow(t, row);
      if (!change) return;
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        effects: setActiveTableCell.of({
          tableFrom: t.from,
          row: change.focusRow ?? 0,
          col: Math.max(0, controller.activeCol),
        }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runDeleteCol = () => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const col = controller.activeCol >= 0 ? controller.activeCol : 0;
      const row = controller.activeRow >= 0 ? controller.activeRow : 0;
      const change = formatDeleteColumn(t, col);
      if (!change) return;
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        effects: setActiveTableCell.of({
          tableFrom: t.from,
          row,
          col: change.focusCol ?? 0,
        }),
        annotations: tableWidgetEdit.of(true),
      });
    };

    const runDeleteTable = () => {
      if (controller.readOnly || controller.view.state.readOnly) return;
      const t = currentTable();
      const change = formatDeleteTable(controller.view.state.doc, t.from, t.to);
      controller.view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        selection: { anchor: change.from },
        effects: setActiveTableCell.of(null),
      });
      controller.view.focus();
    };

    const runEditSource = () => {
      const t = currentTable();
      controller.view.dispatch({
        selection: { anchor: t.from },
        effects: [setActiveTableCell.of(null), setRawTable.of(t.from)],
      });
      controller.view.focus();
    };

    const bindToolbarClick = (btn: HTMLButtonElement, fn: () => void) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
      });
    };

    bindToolbarClick(alignLeftBtn, () => runAlign("left"));
    bindToolbarClick(alignCenterBtn, () => runAlign("center"));
    bindToolbarClick(alignRightBtn, () => runAlign("right"));
    bindToolbarClick(insertRowBtn, runInsertRow);
    bindToolbarClick(insertColBtn, runInsertCol);
    bindToolbarClick(deleteRowBtn, runDeleteRow);
    bindToolbarClick(deleteColBtn, runDeleteCol);
    bindToolbarClick(deleteTableBtn, runDeleteTable);
    bindToolbarClick(sourceBtn, runEditSource);

    const updateToolbar = () => {
      const isActive = controller.activeRow >= 0 && controller.activeCol >= 0;
      toolbar.hidden = !isActive;
      const activeAlign =
        isActive && controller.activeCol < controller.table.alignments.length
          ? controller.table.alignments[controller.activeCol]
          : "none";
      alignLeftBtn.setAttribute("aria-pressed", String(activeAlign === "left"));
      alignCenterBtn.setAttribute("aria-pressed", String(activeAlign === "center"));
      alignRightBtn.setAttribute("aria-pressed", String(activeAlign === "right"));
      const ro = controller.readOnly || controller.view.state.readOnly;
      alignLeftBtn.disabled = ro;
      alignCenterBtn.disabled = ro;
      alignRightBtn.disabled = ro;
      insertRowBtn.disabled = ro;
      insertColBtn.disabled = ro;
      deleteRowBtn.disabled = ro || controller.activeRow <= 0;
      deleteColBtn.disabled = ro || controller.table.alignments.length <= 1;
      deleteTableBtn.disabled = ro;
    };

    const stepCell = (delta: "next" | "prev" | "down") => {
      const t = currentTable();
      const rows = t.rows.length;
      const cols = t.alignments.length;
      const r = controller.activeRow;
      const c = controller.activeCol;
      if (delta === "next") {
        if (c + 1 < cols) {
          selectCell(r, c + 1);
        } else if (r + 1 < rows) {
          selectCell(r + 1, 0);
        } else if (!controller.readOnly && !controller.view.state.readOnly) {
          const change = formatInsertRow(t, rows - 1);
          controller.view.dispatch({
            changes: { from: change.from, to: change.to, insert: change.insert },
            effects: setActiveTableCell.of({ tableFrom: t.from, row: rows, col: 0 }),
            annotations: tableWidgetEdit.of(true),
          });
        }
      } else if (delta === "prev") {
        if (c > 0) selectCell(r, c - 1);
        else if (r > 0) selectCell(r - 1, cols - 1);
      } else {
        if (r + 1 < rows) {
          selectCell(r + 1, c);
        } else if (!controller.readOnly && !controller.view.state.readOnly) {
          const change = formatInsertRow(t, rows - 1);
          controller.view.dispatch({
            changes: { from: change.from, to: change.to, insert: change.insert },
            effects: setActiveTableCell.of({ tableFrom: t.from, row: rows, col: c }),
            annotations: tableWidgetEdit.of(true),
          });
        }
      }
    };

    const renderFullTable = (focusActive: boolean) => {
      updateToolbar();
      controller.activeInput = null;
      const t = controller.table;
      const thead = document.createElement("thead");
      const tbody = document.createElement("tbody");

      t.rows.forEach((rowCells, r) => {
        const tr = document.createElement("tr");
        rowCells.forEach((cell, c) => {
          const cellEl = document.createElement(r === 0 ? "th" : "td");
          const align = t.alignments[c] ?? "none";
          if (align !== "none") cellEl.style.textAlign = align;
          cellEl.dataset.row = String(r);
          cellEl.dataset.col = String(c);

          const isActive = r === controller.activeRow && c === controller.activeCol;
          if (isActive) {
            cellEl.dataset.active = "true";
            const textarea = document.createElement("textarea");
            textarea.className = "cm-md-table-input";
            textarea.rows = 1;
            textarea.value = cell.trimmed;
            textarea.readOnly = controller.readOnly || controller.view.state.readOnly;
            textarea.setAttribute("aria-label", tx("Table cell"));

            textarea.addEventListener("compositionstart", () => {
              controller.composing = true;
            });
            textarea.addEventListener("compositionend", () => {
              controller.composing = false;
              autoResize(textarea);
              commitCell(r, c, textarea.value);
            });
            textarea.addEventListener("input", () => {
              autoResize(textarea);
              if (!controller.composing) commitCell(r, c, textarea.value);
            });
            textarea.addEventListener("keydown", (e) => {
              const mod = e.metaKey || e.ctrlKey;
              if (mod && e.key.toLowerCase() === "z") {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) redo(controller.view);
                else undo(controller.view);
                return;
              }
              if (mod && !e.shiftKey && e.key.toLowerCase() === "y") {
                e.preventDefault();
                e.stopPropagation();
                redo(controller.view);
                return;
              }
              if (e.key === "Tab") {
                e.preventDefault();
                e.stopPropagation();
                commitCell(r, c, textarea.value);
                stepCell(e.shiftKey ? "prev" : "next");
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !controller.composing) {
                e.preventDefault();
                e.stopPropagation();
                commitCell(r, c, textarea.value);
                stepCell("down");
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                commitCell(r, c, textarea.value);
                exitTable("after");
                return;
              }
              if (e.key === "ArrowUp" && textarea.selectionStart === 0 && textarea.selectionEnd === 0) {
                e.preventDefault();
                e.stopPropagation();
                commitCell(r, c, textarea.value);
                if (r > 0) selectCell(r - 1, c);
                else exitTable("before");
                return;
              }
              if (
                e.key === "ArrowDown" &&
                textarea.selectionStart === textarea.value.length &&
                textarea.selectionEnd === textarea.value.length
              ) {
                e.preventDefault();
                e.stopPropagation();
                commitCell(r, c, textarea.value);
                if (r + 1 < currentTable().rows.length) selectCell(r + 1, c);
                else exitTable("after");
              }
            });
            textarea.addEventListener("blur", (e) => {
              if (controller.rendering || !textarea.isConnected) return;
              const nextTarget = e.relatedTarget as Node | null;
              if (nextTarget && root.contains(nextTarget)) return;
              commitCell(r, c, textarea.value);
              const cur = controller.view.state.doc;
              if (cur) {
                controller.view.dispatch({
                  effects: setActiveTableCell.of(null),
                  annotations: tableWidgetEdit.of(true),
                });
              }
            });

            cellEl.append(textarea);
            controller.activeInput = textarea;
          } else {
            const rendered = document.createElement("div");
            rendered.className = "cm-md-table-cell-render";
            rendered.dataset.mdCellRaw = cell.trimmed;
            rendered.innerHTML = renderTableCellHtml(cell.trimmed);
            renderMath(rendered);
            rendered.addEventListener("click", (e) => {
              const link = (e.target as HTMLElement | null)?.closest("a");
              if (link && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                e.stopPropagation();
                const href = link.getAttribute("href");
                if (href) controller.view.state.facet(livePreviewConfig).onOpenLink?.(href);
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              selectCell(r, c);
            });
            cellEl.addEventListener("mousedown", (e) => {
              const link = (e.target as HTMLElement | null)?.closest("a");
              if (link && (e.metaKey || e.ctrlKey)) return;
              e.preventDefault();
              e.stopPropagation();
              selectCell(r, c);
            });
            cellEl.append(rendered);
          }
          tr.append(cellEl);
        });
        if (r === 0) thead.append(tr);
        else tbody.append(tr);
      });

      controller.rendering = true;
      try {
        tableEl.replaceChildren(thead, tbody);
      } finally {
        controller.rendering = false;
      }
      if (controller.activeInput) {
        autoResize(controller.activeInput);
        if (focusActive) {
          queueMicrotask(() => {
            const input = controller.activeInput;
            if (!input || !input.isConnected) return;
            input.focus();
            const len = input.value.length;
            input.setSelectionRange(len, len);
            autoResize(input);
          });
        }
      }
    };

    controller.sync = (nextWidget: TableWidget, nextView: EditorView) => {
      const nextParsed = parseMarkdownTable(nextWidget.source, nextWidget.tableFrom);
      if (!nextParsed) return;
      const prevRow = controller.activeRow;
      const prevCol = controller.activeCol;
      const sameGrid =
        nextParsed.rows.length === controller.table.rows.length &&
        nextParsed.alignments.length === controller.table.alignments.length;
      const sameActiveCell =
        sameGrid &&
        prevRow === nextWidget.activeRow &&
        prevCol === nextWidget.activeCol &&
        prevRow >= 0 &&
        prevCol >= 0 &&
        controller.activeInput !== null &&
        document.activeElement === controller.activeInput;

      controller.view = nextView;
      controller.table = nextParsed;
      controller.activeRow = nextWidget.activeRow;
      controller.activeCol = nextWidget.activeCol;
      controller.readOnly = nextWidget.readOnly;
      root.dataset.mdTableFrom = String(nextWidget.tableFrom);

      if (sameActiveCell && controller.activeInput) {
        updateToolbar();
        // Sync alignments & non-active cells in place while preserving active textarea focus & caret.
        const nextCell = nextParsed.rows[prevRow]?.[prevCol];
        if (nextCell && !controller.composing) {
          const curVal = controller.activeInput.value;
          if (curVal.trim() !== nextCell.trimmed) {
            controller.activeInput.value = nextCell.trimmed;
            autoResize(controller.activeInput);
          }
        }
        const cellNodes = tableEl.querySelectorAll<HTMLTableCellElement>("th, td");
        cellNodes.forEach((cellEl) => {
          const r = Number(cellEl.dataset.row);
          const c = Number(cellEl.dataset.col);
          const align = nextParsed.alignments[c] ?? "none";
          cellEl.style.textAlign = align === "none" ? "" : align;
          if (r === prevRow && c === prevCol) return;
          const cell = nextParsed.rows[r]?.[c];
          const renderBox = cellEl.querySelector<HTMLElement>(".cm-md-table-cell-render");
          if (cell && renderBox && renderBox.dataset.mdCellRaw !== cell.trimmed) {
            renderBox.dataset.mdCellRaw = cell.trimmed;
            renderBox.innerHTML = renderTableCellHtml(cell.trimmed);
            renderMath(renderBox);
          }
        });
        return;
      }

      const shouldFocus =
        nextWidget.activeRow >= 0 &&
        nextWidget.activeCol >= 0 &&
        (prevRow !== nextWidget.activeRow || prevCol !== nextWidget.activeCol || !controller.activeInput);
      renderFullTable(shouldFocus);
    };

    controllers.set(root, controller);
    renderFullTable(this.activeRow >= 0 && this.activeCol >= 0);
    return root;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const controller = controllers.get(dom);
    if (!controller) return false;
    if (!parseMarkdownTable(this.source, this.tableFrom)) return false;
    controller.sync(this, view);
    return true;
  }

  destroy(dom: HTMLElement): void {
    controllers.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}
