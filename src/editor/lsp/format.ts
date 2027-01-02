/**
 * Reformat Code (⌥⌘L): `lsp_format` for the selection (or the whole file),
 * applied locally as one CodeMirror transaction and one undo step; editor/core
 * syncs it to the backend like any user edit. As in IDEA an explicit reformat
 * reports "Formatted N lines" with a link to the Reformat File dialog
 * (⌥⇧⌘L: scope and Optimize Imports).
 */
import { createElement } from "react";
import styles from "./format.module.css";
import { getIndentation, indentUnit } from "@codemirror/language";
import { diff } from "@codemirror/merge";
import { isolateHistory } from "@codemirror/commands";
import { Facet, Transaction, type EditorState, type Text, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ExternalFormatter, FormatOptions } from "@/bindings";
import { call, commands, IpcError } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { shortcutLabel } from "@/platform/keymap";
import { executeAction } from "@/platform/actions";
import {
  formatExcluded,
  formatGuardOptions,
  guardFormatChanges,
  type FormatGuardOptions,
} from "@/platform/formatGuard";
import { useProject } from "@/platform/project";
import {
  CONTRIBUTED_FORMAT,
  contributedAt,
  reformatOnBraceAnnotation,
  whenSynced,
  type BlockFormatContext,
  type ContributedFormatter,
  type DocumentAttachment,
} from "@/editor/api";
import { docOf, isUnavailable, lspRequest, reportLspError } from "./lsp";
import { formatIndentFacet } from "../core/cm/setup";
import { offsetToPos, textEditsToChanges } from "./positions";
import { tx, txTemplate } from "@/platform/i18n";
import { showHint } from "./hint";
import { openPopup, type ReformatOptions } from "./popupStore";
import { reformatChangedTextOnly, setReformatChangedTextOnly } from "./reformatScope";

export interface FormatResult {
  applied: boolean;
  /** Number of changed regions. */
  changes: number;
  /** Lines of the result that the changes touched. */
  lines: number;
  /** No formatter handles the file (no language server, or one that cannot format). */
  noFormatter?: boolean;
}

const NOTHING: FormatResult = { applied: false, changes: 0, lines: 0 };

/**
 * The file an editable view without a document of its own shows (a merge result): Reformat
 * Code formats the view's text as that file's, with its language, settings and formatter.
 */
export const formatAsFile = Facet.define<string, string | null>({ combine: (paths) => paths[0] ?? null });

/** How Optimize Imports treats a `formatAsFile` text beyond the server's edits. */
export interface SnapshotImports {
  /** While it returns a reason, the text is incomplete: the server is not asked, and the reason is shown. */
  incomplete?: (state: EditorState) => string | null;
  /** Local clean-up of what the server organized. */
  cleanUp?: (state: EditorState) => TransactionSpec | null;
  /** Local organizing in place of the server, when it is not asked or cannot do it. */
  organize?: (state: EditorState) => TransactionSpec | null;
}
export const snapshotImports = Facet.define<SnapshotImports>();

/** Lines of the new document touched by `changes` (given against `doc`), as IDEA counts "Formatted N lines". */
export function formattedLines(doc: Text, changes: readonly { from: number; to: number; insert: string }[]): number {
  const touched = new Set<number>();
  // Line shift of the changes so far, to number lines as in the new text.
  let shift = 0;
  for (const c of [...changes].sort((a, b) => a.from - b.from)) {
    const startLine = doc.lineAt(c.from).number + shift;
    const insertedLines = c.insert.split("\n").length - 1;
    for (let n = startLine; n <= startLine + insertedLines; n++) touched.add(n);
    shift += insertedLines - (doc.lineAt(c.to).number - doc.lineAt(c.from).number);
  }
  return touched.size;
}

function formattedHint(view: EditorView, lines: number) {
  const keys = shortcutLabel("code.reformatDialog");
  showHint(view, () => {
    const box = document.createElement("div");
    box.textContent = txTemplate(`Formatted ${lines} ${lines === 1 ? "line" : "lines"}`);
    const more = document.createElement("div");
    const link = document.createElement("button");
    link.type = "button";
    link.className = "cm-lsp-link-button";
    link.textContent = tx("Show");
    link.addEventListener("mousedown", (e) => e.preventDefault());
    link.addEventListener("click", () => void executeAction("code.reformatDialog"));
    more.append(link, `${tx(" the Reformat dialog")}${keys ? `: ${keys}` : ""}`);
    box.appendChild(more);
    return box;
  });
}

/**
 * LSP `FormattingOptions`: with spaces the indent width is the indent unit, not the tab size.
 * An explicit Code Style override replaces the editor's indent; the server's formatter
 * profile carries the same override, so both agree. An indent chosen in the status bar
 * says so, to win over that profile.
 */
export function formatOptionsOf(state: EditorState): Pick<FormatOptions, "tabSize" | "insertSpaces" | "indentChosen"> {
  const style = state.facet(formatIndentFacet)[0];
  if (style)
    return {
      tabSize: style.insertSpaces ? (style.indentSize ?? style.tabSize) : style.tabSize,
      insertSpaces: style.insertSpaces,
      ...(style.chosen && { indentChosen: true }),
    };
  const unit = state.facet(indentUnit);
  return unit.includes("\t")
    ? { tabSize: state.tabSize, insertSpaces: false }
    : { tabSize: unit.length || state.tabSize, insertSpaces: true };
}

interface FormatDocumentOptions {
  explicit: boolean;
  selectionOnly?: boolean;
  onSave?: boolean;
  /** Runs this external formatter whatever the settings select (Reformat with Prettier/oxfmt/Biome/dprint). */
  tool?: ExternalFormatter;
  /** Formats only these ranges, e.g. the text changed since the last commit; an empty list formats nothing. */
  ranges?: readonly OffsetRange[];
  /** Runs Ruff's safe lint fixes on the whole document instead of any formatting provider. */
  safeFix?: boolean;
  /** Stops before requesting or applying formatting when aborted (batch cleanup / reformat). */
  signal?: AbortSignal;
}

interface OffsetRange {
  from: number;
  to: number;
}

type Change = { from: number; to: number; insert: string };

/** `changes` inside `range` (some servers answer a range request with whole-file edits). */
const within = (changes: readonly Change[], range: OffsetRange | null) =>
  range ? changes.filter((c) => c.from >= range.from && c.to <= range.to) : changes;

/** Sorted, without changes overlapping an earlier one. */
function disjoint(changes: readonly Change[]): Change[] {
  const out: Change[] = [];
  for (const c of [...changes].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const last = out[out.length - 1];
    if (!last || c.from >= last.to) out.push(c);
  }
  return out;
}

/** The ranges to format: the given ones, else the selection (when asked for), else the whole file. */
function targetRanges(state: EditorState, opts: FormatDocumentOptions): readonly (OffsetRange | null)[] {
  if (opts.safeFix) return [null];
  if (opts.ranges) return opts.ranges;
  const sel = state.selection.main;
  return (opts.selectionOnly ?? true) && !sel.empty ? [{ from: sel.from, to: sel.to }] : [null];
}

export async function formatDocument(
  view: EditorView,
  opts: FormatDocumentOptions = { explicit: true },
): Promise<FormatResult> {
  const result = await format(view, opts);
  if (opts.explicit && result.applied) formattedHint(view, result.lines);
  return result;
}

/** Reformat through the shared document, including the history of any open tab. */
export function formatAttachedDocument(
  doc: DocumentAttachment,
  ranges?: readonly OffsetRange[],
  signal?: AbortSignal,
): Promise<FormatResult> {
  return format(doc, { explicit: false, selectionOnly: false, ranges, signal });
}

/** Ruff's safe lint fixes on save, before the file is written and independently of formatting. */
export async function fixRuffDocument(view: EditorView): Promise<FormatResult> {
  return format(view, { explicit: false, selectionOnly: false, onSave: true, safeFix: true });
}

async function format(target: EditorView | DocumentAttachment, opts: FormatDocumentOptions): Promise<FormatResult> {
  if (opts.signal?.aborted) return NOTHING;
  const { project, settings } = useProject.getState();
  const guard = formatGuardOptions(settings);
  const view = "context" in target ? null : target;
  const doc = "context" in target ? target.context() : docOf(target);
  const snapshot = view && !doc && !view.state.readOnly && !opts.safeFix ? view.state.facet(formatAsFile) : null;
  const path = doc?.path ?? snapshot;
  if (!opts.safeFix && path && formatExcluded(path, project?.root ?? null, guard.doNotFormat)) {
    if (view && opts.explicit)
      showHint(view, "Formatting is turned off for this file (Code Style › Formatter › Do not format)");
    return NOTHING;
  }
  if ("context" in target) {
    if (target.readOnly) return NOTHING;
    await target.synced();
    if (opts.signal?.aborted) return NOTHING;
  }
  const stateBeforeSync = "context" in target ? target.formattingState() : target.state;
  const own = contributedAt<ContributedFormatter>(stateBeforeSync, CONTRIBUTED_FORMAT, 0);
  if (own && !opts.tool && !opts.safeFix) {
    if (stateBeforeSync.readOnly || (opts.onSave && !settings?.editor?.formatOnSave)) return NOTHING;
    const changes = contributedFormatChanges(stateBeforeSync, own, opts, guard);
    return applyFormatChanges(target, stateBeforeSync.doc, changes, opts);
  }
  if (snapshot === null && (!doc || doc.readOnly)) return NOTHING;
  // The server formats the backend's copy: let pending keystrokes reach it first.
  if (view && doc) await whenSynced(view);
  if (opts.signal?.aborted) return NOTHING;
  const state = view?.state ?? stateBeforeSync;
  const targets = targetRanges(state, opts);
  if (!targets.length) return NOTHING;
  const options = formatOptionsOf(state);
  const formatted: Change[] = [];
  try {
    // Each range is formatted independently; requests run together and edits are collected in range order.
    const editsPerTarget = await Promise.all(
      targets.map((target) => {
        const range = target && { start: offsetToPos(state.doc, target.from), end: offsetToPos(state.doc, target.to) };
        return lspRequest(() =>
          !doc
            ? // The whole text, as the file it will be: only the edits in the selection are kept.
              commands.lspFormatText(snapshot!, state.doc.toString(), { ...options, tool: opts.tool })
            : opts.safeFix
              ? commands.ruffFix(doc.doc)
              : commands.lspFormat(doc.doc, range, { ...options, onSave: opts.onSave, tool: opts.tool }),
        );
      }),
    );
    for (const [i, target] of targets.entries())
      formatted.push(...within(textEditsToChanges(state.doc, editsPerTarget[i]!), opts.ranges || !doc ? target : null));
  } catch (e) {
    const formatter =
      e instanceof IpcError && e.data?.type === "tool"
        ? {
            prettier: { failed: "Prettier formatting failed", timedOut: "Prettier formatting timed out" },
            oxfmt: { failed: "oxfmt formatting failed", timedOut: "oxfmt formatting timed out" },
            biome: { failed: "Biome formatting failed", timedOut: "Biome formatting timed out" },
            dprint: { failed: "dprint formatting failed", timedOut: "dprint formatting timed out" },
            ruff: {
              failed: opts.safeFix ? "Ruff safe fixes failed" : "Ruff formatting failed",
              timedOut: opts.safeFix ? "Ruff safe fixes timed out" : "Ruff formatting timed out",
            },
            black: { failed: "Black formatting failed", timedOut: "Black formatting timed out" },
            csharpier: { failed: "CSharpier formatting failed", timedOut: "CSharpier formatting timed out" },
          }[e.data.tool]
        : undefined;
    if (e instanceof IpcError && e.data?.type === "tool" && (formatter || e.data.tool === "node-runtime")) {
      const tool = e.data.tool;
      if (e.kind === "notFound" && e.data.missing) {
        await executeAction("tools.promptInstall", {
          name: tool,
          sticky: !opts.onSave,
          formatter: !opts.safeFix,
        });
        // The formatter is not installed: a batch counts the file as having none.
        return { ...NOTHING, noFormatter: true };
      } else if (formatter && e.kind !== "cancelled") {
        notifications().notify({
          group: "tools",
          level: "error",
          title: tx(formatter.failed),
          body:
            e.kind === "timedOut"
              ? tx(formatter.timedOut)
              : createElement("span", { className: styles.diagnostics }, e.message),
          key: `${tool}-format-error:${path}`,
          sticky: false,
        });
      }
    } else reportLspError(view, e, opts.explicit);
    return isUnavailable(e) ? { ...NOTHING, noFormatter: true } : NOTHING;
  }
  if (opts.signal?.aborted) return NOTHING;
  const unchanged = "context" in target ? target.contents().eq(state.doc) : target.state.doc === state.doc;
  if (!unchanged) {
    if (view && opts.explicit) showHint(view, "The file changed while formatting; try again");
    return NOTHING;
  }
  const changes = opts.safeFix
    ? disjoint(formatted)
    : guardFormatChanges(state.doc.toString(), disjoint(formatted), guard);
  return applyFormatChanges(target, state.doc, changes, opts);
}

/**
 * Applying tens of thousands of edits to a single long line (e.g. a minified JSON file) triggers
 * O(E * L) line slicing inside CodeMirror's `ChangeSet.apply`. Above this many changes on one
 * line, merge that line's changes in a single linear pass before dispatching.
 */
const COALESCE_LINE_EDITS_THRESHOLD = 64;

function coalesceLongLineChanges(doc: Text, changes: readonly Change[]): Change[] {
  if (changes.length <= COALESCE_LINE_EDITS_THRESHOLD) return [...changes];
  const out: Change[] = [];
  let i = 0;
  while (i < changes.length) {
    const first = changes[i]!;
    const line = doc.lineAt(first.from);
    if (first.to > line.to) {
      out.push(first);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < changes.length && changes[j]!.to <= line.to) j++;
    const count = j - i;
    if (count <= COALESCE_LINE_EDITS_THRESHOLD) {
      for (let k = i; k < j; k++) out.push(changes[k]!);
    } else {
      const from = first.from;
      const to = changes[j - 1]!.to;
      const slice = doc.sliceString(from, to);
      const parts: string[] = [];
      let pos = from;
      for (let k = i; k < j; k++) {
        const c = changes[k]!;
        if (c.from > pos) parts.push(slice.slice(pos - from, c.from - from));
        parts.push(c.insert);
        pos = c.to;
      }
      if (to > pos) parts.push(slice.slice(pos - from, to - from));
      out.push({ from, to, insert: parts.join("") });
    }
    i = j;
  }
  return out;
}

function applyFormatChanges(
  target: EditorView | DocumentAttachment,
  doc: Text,
  changes: Change[],
  opts: FormatDocumentOptions,
): FormatResult {
  if (!changes.length) {
    if (!("context" in target) && opts.explicit)
      showHint(
        target,
        opts.safeFix ? "No safe lint fixes to apply" : "No lines changed: content is already properly formatted",
      );
    return NOTHING;
  }
  const appliedChanges = coalesceLongLineChanges(doc, changes);
  const annotations = [isolateHistory.of("full")];
  if ("context" in target) target.edit(appliedChanges, "format.reformat", annotations);
  else
    dispatchKeepingCaretRow(target, {
      changes: appliedChanges,
      userEvent: "format.reformat",
      annotations,
      scrollIntoView: false,
    });
  return { applied: true, changes: appliedChanges.length, lines: formattedLines(doc, appliedChanges) };
}

/**
 * Dispatches an edit so the primary caret stays at the same height in the viewport.
 * Formatting adds and removes lines above the caret, and CodeMirror keeps `scrollTop`,
 * which would move the caret on screen (a caret halfway down must stay halfway down).
 */
function dispatchKeepingCaretRow(view: EditorView, spec: TransactionSpec): void {
  const before = view.state.selection.main;
  const row = view.coordsAtPos(before.head, before.assoc || 1)?.top ?? null;
  // How far below the top of its line block the caret is drawn (a soft-wrapped line has several rows).
  const inBlock = row === null ? 0 : row - view.lineBlockAt(before.head).top + view.scrollDOM.scrollTop;
  view.dispatch(spec);
  if (row === null) return;
  const after = view.state.selection.main;
  const moved = view.coordsAtPos(after.head, after.assoc || 1)?.top ?? null;
  if (moved !== null) view.scrollDOM.scrollTop += moved - row;
  // The caret's row is no longer drawn (formatting moved it out of the viewport): restore its line block.
  else view.scrollDOM.scrollTop = view.lineBlockAt(after.head).top - (row - inBlock);
}

/** Whether `after` has a non-blank line at column 0 where all of `before` was indented. */
export function dedentsToColumnZero(before: string, after: string): boolean {
  const minIndent = (t: string) =>
    Math.min(
      ...t
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => l.length - l.trimStart().length),
    );
  return minIndent(before) > 0 && minIndent(after) === 0;
}

/**
 * Reformats lines `from..to` silently (generated code: quick fixes, Generate),
 * merged into the edit's undo step. False when the server can't format ranges.
 */
export async function formatLines(view: EditorView, from: number, to: number): Promise<boolean> {
  const doc = docOf(view);
  if (!doc || doc.readOnly) return false;
  const { project, settings } = useProject.getState();
  if (formatExcluded(doc.path, project?.root ?? null, formatGuardOptions(settings).doNotFormat)) return false;
  await whenSynced(view);
  const state = view.state;
  const range = { start: offsetToPos(state.doc, from), end: offsetToPos(state.doc, to) };
  const options = formatOptionsOf(state);
  let edits;
  try {
    edits = await lspRequest(() => commands.lspFormat(doc.doc, range, options));
  } catch {
    return false;
  }
  if (view.state.doc !== state.doc) return false;
  // Only inside the range: some servers answer a range request with whole-file edits.
  const changes = textEditsToChanges(state.doc, edits).filter(
    (c) => c.from >= from && c.to <= to && state.sliceDoc(c.from, c.to) !== c.insert,
  );
  if (!changes.length) return true;
  // A server formatting the range out of context (kotlin-language-server) moves
  // indented code to column 0: its answer is ignored then.
  const delta = changes.reduce((d, c) => d + c.insert.length - (c.to - c.from), 0);
  const next = state.update({ changes }).state.doc;
  if (dedentsToColumnZero(state.sliceDoc(from, to), next.sliceString(from, to + delta))) return false;
  view.dispatch({ changes, userEvent: "format", scrollIntoView: false });
  return true;
}

function nthBraceIndex(text: string, n: number): number {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 125 /* } */) {
      if (seen === n) return i;
      seen++;
    }
  }
  return -1;
}

/** Breaks coarse replacements into minimal hunks, keeping the typed `}` anchored at `caret`. */
function minimalChanges(doc: Text, changes: readonly Change[], caret: number): Change[] {
  const pushDiff = (out: Change[], from: number, before: string, after: string) => {
    if (before === after) return;
    for (const d of diff(before, after)) {
      out.push({ from: from + d.fromA, to: from + d.toA, insert: after.slice(d.fromB, d.toB) });
    }
  };
  const out: Change[] = [];
  for (const c of changes) {
    const before = doc.sliceString(c.from, c.to);
    if (before === c.insert) continue;
    if (c.from < caret && caret <= c.to && doc.sliceString(caret - 1, caret) === "}") {
      const leftBefore = before.slice(0, caret - c.from);
      const nth = (leftBefore.match(/\}/g)?.length ?? 0) - 1;
      const braceIdx = nth >= 0 ? nthBraceIndex(c.insert, nth) : -1;
      if (braceIdx >= 0) {
        pushDiff(out, c.from, leftBefore, c.insert.slice(0, braceIdx + 1));
        pushDiff(out, caret, before.slice(caret - c.from), c.insert.slice(braceIdx + 1));
        continue;
      }
    }
    pushDiff(out, c.from, before, c.insert);
  }
  return out;
}

/**
 * Rejects out-of-context range formatting replies (such as `kotlin-language-server`)
 * that dedent an indented block's opening `{` line back to column 0 even though the
 * syntax tree places it inside an outer block. Allows legitimate column-0 directives
 * inside an indented block (e.g. C/C++ `#ifdef`) and top-level block dedents.
 */
function dedentsBlockToColumnZero(state: EditorState, from: number, after: string): boolean {
  const beforeFirst = state.doc.lineAt(from).text;
  const beforeIndent = beforeFirst.length - beforeFirst.trimStart().length;
  if (beforeIndent === 0) return false;
  const afterFirst = after.split("\n").find((l) => l.trim()) ?? "";
  const afterIndent = afterFirst.length - afterFirst.trimStart().length;
  return afterIndent === 0 && (getIndentation(state, from) ?? 0) > 0;
}

/**
 * Smart Keys › Reformat block on typing '}': asks the language server's range
 * formatter (`lspOnly: true`, skipping external/plugin formatters and startup
 * waits) to reformat `ctx.from..ctx.to`, merging the edit into the typing undo
 * step. Returns `true` when handled (including zero edits or stale view/state),
 * and `false` to fall back to syntax-tree re-indentation.
 */
export async function formatBlockRange(view: EditorView, ctx: BlockFormatContext): Promise<boolean> {
  if (!ctx.isCurrent()) return true;
  const doc = docOf(view);
  if (!doc || doc.readOnly || view.state.readOnly) return false;
  const { project, settings } = useProject.getState();
  const guard = formatGuardOptions(settings);
  if (formatExcluded(doc.path, project?.root ?? null, guard.doNotFormat)) return true;
  await whenSynced(view);
  if (!ctx.isCurrent()) return true;
  const currentDoc = docOf(view);
  if (!currentDoc || currentDoc.readOnly || view.state.readOnly) return true;
  const state = view.state;
  const range = { start: offsetToPos(state.doc, ctx.from), end: offsetToPos(state.doc, ctx.to) };
  const options = { ...formatOptionsOf(state), lspOnly: true };
  let edits;
  try {
    edits = await lspRequest(() => commands.lspFormat(currentDoc.doc, range, options));
  } catch {
    return false;
  }
  if (!ctx.isCurrent()) return true;
  const finalDoc = docOf(view);
  if (!finalDoc || finalDoc.readOnly || view.state.readOnly) return true;
  const closeLineEnd = state.doc.lineAt(ctx.to).to;
  // Rust's `within_lines` allows edits ending at `(closeLine + 1, 0)` (the line break right after
  // `closeLine`). Split coarse edits into minimal hunks first so block-indentation hunks survive
  // clipping to `closeLineEnd` while any edit past `closeLineEnd` is dropped.
  const withLineBreak = Math.min(state.doc.length, closeLineEnd + 1);
  const trimmed = disjoint(
    within(
      minimalChanges(
        state.doc,
        within(textEditsToChanges(state.doc, edits), { from: ctx.from, to: withLineBreak }),
        ctx.to,
      ),
      { from: ctx.from, to: closeLineEnd },
    ),
  );
  const changes = guardFormatChanges(state.doc.toString(), trimmed, guard);
  if (!changes.length) return true;
  const changeSet = state.changes(changes);
  const delta = changes.reduce((d, c) => d + c.insert.length - (c.to - c.from), 0);
  const next = changeSet.apply(state.doc);
  if (dedentsBlockToColumnZero(state, ctx.from, next.sliceString(ctx.from, closeLineEnd + delta))) return false;
  dispatchKeepingCaretRow(view, {
    changes: changeSet,
    selection: state.selection.map(changeSet, -1),
    annotations: [
      reformatOnBraceAnnotation.of(true),
      ...(ctx.typedTime !== undefined ? [Transaction.time.of(ctx.typedTime)] : []),
    ],
    scrollIntoView: false,
  });
  return true;
}

function contributedFormatChanges(
  state: EditorState,
  format: ContributedFormatter,
  opts: FormatDocumentOptions,
  guard: FormatGuardOptions,
): Change[] {
  return guardFormatChanges(
    state.doc.toString(),
    disjoint(
      targetRanges(state, opts).flatMap((target) =>
        within(format(state, target), opts.ranges ? target : null).filter(
          (c) => state.sliceDoc(c.from, c.to) !== c.insert,
        ),
      ),
    ),
    guard,
  );
}

/** The lines changed since the last commit, as document ranges; none outside version control. */
export async function vcsChangedRanges(
  target: EditorView | DocumentAttachment,
): Promise<Array<{ from: number; to: number }>> {
  return (await trackedChangedRanges(target)) ?? [];
}

/** {@link vcsChangedRanges}, but null for a file outside version control. */
async function trackedChangedRanges(
  target: EditorView | DocumentAttachment,
): Promise<Array<{ from: number; to: number }> | null> {
  const path = "context" in target ? target.path : docOf(target)?.path;
  if (!path) return null;
  // The hunks are computed against the backend's copy of the text.
  if ("context" in target) await target.synced();
  else await whenSynced(target);
  let hunks;
  try {
    hunks = await call(commands.vcsLineHunks(path));
  } catch {
    return null;
  }
  const doc = "context" in target ? target.contents() : target.state.doc;
  return hunks
    .filter((h) => h.lines > 0 && h.start < doc.lines)
    .map((h) => ({ from: doc.line(h.start + 1).from, to: doc.line(Math.min(h.start + h.lines, doc.lines)).to }));
}

/**
 * Reformat Code (⌥⌘L), as IDEA's: the selection, else the lines changed since the last commit when
 * "Only VCS changed text" was last chosen (a file outside version control in full), else the file.
 */
export async function reformatCode(view: EditorView): Promise<FormatResult> {
  if (view.state.selection.main.empty && reformatChangedTextOnly()) {
    const ranges = await trackedChangedRanges(view);
    if (ranges) return formatDocument(view, { explicit: true, selectionOnly: false, ranges });
  }
  return formatDocument(view, { explicit: true });
}

/** The dialog's last choices, as IDEA remembers them. */
let lastOptions: ReformatOptions = {
  selectionOnly: true,
  changedTextOnly: false,
  optimizeImports: false,
  rearrange: false,
};

/** What Reformat File can do besides reformatting; `rearrange` only for languages that have it. */
export interface ReformatSteps {
  optimizeImports: (view: EditorView) => Promise<unknown>;
  rearrange?: (view: EditorView) => Promise<unknown>;
}

/**
 * Reformat File… (⌥⇧⌘L): asks for the scope and options, then optimizes
 * imports (when chosen) and reformats.
 */
export async function reformatDialog(
  view: EditorView,
  steps: ReformatSteps = { optimizeImports: async () => {} },
): Promise<void> {
  const ctx = docOf(view);
  if (!ctx || ctx.readOnly) {
    if (ctx?.readOnly) showHint(view, "The file is read-only");
    return;
  }
  const sel = view.state.selection.main;
  const name = ctx.path.slice(ctx.path.lastIndexOf("/") + 1);
  const changed = await vcsChangedRanges(view);
  openPopup({
    kind: "reformat",
    title: tx`Reformat File: ${name}`,
    hasSelection: !sel.empty,
    hasVcsChanges: changed.length > 0,
    canOptimizeImports: !contributedAt(view.state, CONTRIBUTED_FORMAT, 0),
    canRearrange: !!steps.rearrange,
    initial: { ...lastOptions, changedTextOnly: reformatChangedTextOnly() },
    onRun: (options) =>
      void (async () => {
        lastOptions = {
          ...lastOptions,
          ...options,
          selectionOnly: sel.empty ? lastOptions.selectionOnly : options.selectionOnly,
          // As IDEA: remembered only when the choice was offered and Selected text wasn't taken.
          changedTextOnly:
            options.selectionOnly || !changed.length ? reformatChangedTextOnly() : options.changedTextOnly,
        };
        setReformatChangedTextOnly(lastOptions.changedTextOnly);
        view.focus();
        if (options.optimizeImports) await steps.optimizeImports(view);
        const wholeFile = !options.selectionOnly && !options.changedTextOnly;
        // Members move as a whole, so only a whole-file run rearranges them.
        if (options.rearrange && wholeFile) await steps.rearrange?.(view);
        // The changed lines again: optimizing imports may have moved them.
        const ranges = options.changedTextOnly && !options.selectionOnly ? await vcsChangedRanges(view) : undefined;
        await formatDocument(view, { explicit: true, selectionOnly: options.selectionOnly, ranges });
      })(),
  });
}
