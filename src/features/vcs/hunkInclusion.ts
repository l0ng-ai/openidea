/**
 * Commit inclusion for a local-changes diff. The gutter controls whole blocks;
 * the pane's selection can include or exclude individual changed lines.
 */
import {
  RangeSet,
  StateEffect,
  StateField,
  Transaction,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, gutter, type ViewUpdate } from "@codemirror/view";
import { getChunks, type Chunk } from "@codemirror/merge";
import { chunkLines } from "./diffOptions";
import { unifiedRevertGutter } from "./diffControls";
import { iconMarkup } from "@/ui";
import type { LineHunk } from "@/bindings";
import { tx } from "@/platform/i18n";
import { commands } from "@/platform/ipc";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { checkOf, hunkIncluded } from "./changes";
import { inDialogList, useChangelists, withListDefaults } from "./changelists";
import { stagingAreaOn } from "./staging";
import { useCommit, type ExcludedHunkLines } from "./commitStore";
import { hunkKeys, resolveHunkExclusions } from "./hunks";
import { repoOf, statusOf, useVcs, vcsKindOf } from "./store";

interface Block extends LineHunk {
  /** 0-based line of the right side the checkbox sits on. */
  line: number;
  key: string;
}

const setBlocks = StateEffect.define<Block[]>();
/** The recheck after an edit failed: drop the checkboxes kept from before it. */
const dropShown = StateEffect.define<null>();
/** Inclusion changed elsewhere (the commit tree, another diff): redraw. */
const refresh = StateEffect.define<null>();
/** The gutter's base text changed (HEAD moved): its blocks are checked again. */
export const inclusionBaseChanged = StateEffect.define<null>();

const blocksField = StateField.define<Block[]>({
  create: () => [],
  update: (v, tr) => tr.effects.find((e) => e.is(setBlocks))?.value ?? (tr.docChanged ? [] : v),
});

/**
 * For a transaction that shows or hides the column: CodeMirror doesn't redraw the caret for a gutter
 * change, so it is moved to where it is.
 */
const redrawCaret = (state: EditorState) => ({
  selection: state.selection,
  annotations: Transaction.addToHistory.of(false),
});

/**
 * The blocks with a place in the column: the last computed ones, moved with the edits made since.
 * While an edit is rechecked they hold blank places, so the column keeps its width and the text
 * doesn't shift under the caret.
 */
const shownField = StateField.define<Block[]>({
  create: () => [],
  update: (v, tr) => {
    const set = tr.effects.find((e) => e.is(setBlocks));
    if (set) return set.value;
    if (tr.effects.some((e) => e.is(dropShown))) return [];
    if (!tr.docChanged || !v.length) return v;
    const { doc } = tr.state;
    const from = (b: Block) => tr.startState.doc.line(b.line + 1).from;
    return v.map((b) => ({ ...b, line: doc.lineAt(tr.changes.mapPos(from(b))).number - 1 }));
  },
});

/** The effective inclusion of `path` (the defaults of its change list, or of the Commit dialog's, applied). */
function inclusionOf(path: string, keys: readonly string[] = []) {
  const fs = statusOf(path);
  // With the staging area, blocks go into the commit by staging them, not by checkboxes. A
  // working copy of another system commits whole files only.
  if (!fs || stagingAreaOn() || vcsKindOf(repoOf(path)) !== "git") return null;
  const { status, root } = useVcs.getState();
  const { checks, dialogList, excludedHunks, excludedHunkLines } = useCommit.getState();
  const lists = useChangelists.getState().state;
  // Another list's file, still shown after the dialog's list changed, is not in this commit.
  if (dialogList && !inDialogList(fs, root ?? "", lists, dialogList)) return null;
  const effective = dialogList ? checks : withListDefaults(status, root ?? "", lists, checks);
  const check = checkOf(fs, effective, workflowSettings().vcs.commit.includeChangesByDefault);
  return {
    key: fs.path,
    check,
    ...resolveHunkExclusions(keys, excludedHunks.get(fs.path), excludedHunkLines.get(fs.path)),
  };
}

export type FileInclusion = {
  path: string;
  checked: boolean;
  partial: boolean;
  included: number | null;
  total: number;
};

export function toggleFileInclusion(path: string) {
  const cur = inclusionOf(path);
  if (!cur) return;
  useCommit.setState((s) => {
    const excludedHunks = new Map(s.excludedHunks);
    const excludedHunkLines = new Map(s.excludedHunkLines);
    excludedHunks.delete(cur.key);
    excludedHunkLines.delete(cur.key);
    return {
      checks: new Map(s.checks).set(cur.key, cur.check === "all" ? "none" : "all"),
      excludedHunks,
      excludedHunkLines,
    };
  });
}

export function inclusionIcon(checked: boolean, partial: boolean) {
  return partial ? "diff-checkbox-indeterminate" : checked ? "diff-checkbox-selected" : "diff-checkbox";
}

function editInclusion(
  path: string,
  all: readonly string[],
  edit: (excluded: Set<string>, lines: Map<string, ExcludedHunkLines>) => void,
) {
  const cur = inclusionOf(path, all);
  if (!cur) return;
  const excluded = new Set(
    cur.check === "none" ? all : cur.check === "hunks" ? all.filter((key) => cur.excluded?.has(key)) : [],
  );
  const lines = new Map(cur.check === "hunks" && cur.lines ? [...cur.lines].filter(([key]) => all.includes(key)) : []);
  edit(excluded, lines);
  const allExcluded = all.every((key) => excluded.has(key));
  const check = allExcluded ? "none" : excluded.size || lines.size ? "hunks" : "all";
  const state = useCommit.getState();
  const excludedHunks = new Map(state.excludedHunks);
  const excludedHunkLines = new Map(state.excludedHunkLines);
  if (check === "hunks" && excluded.size) excludedHunks.set(cur.key, excluded);
  else excludedHunks.delete(cur.key);
  if (check === "hunks" && lines.size) excludedHunkLines.set(cur.key, lines);
  else excludedHunkLines.delete(cur.key);
  useCommit.setState({ checks: new Map(state.checks).set(cur.key, check), excludedHunks, excludedHunkLines });
}

/** Includes / excludes one changed block of `path`; `all` are the keys of every block. */
export function toggleBlock(path: string, all: readonly string[], key: string) {
  editInclusion(path, all, (excluded, lines) => {
    if (!excluded.delete(key)) excluded.add(key);
    lines.delete(key);
  });
}

type Side = keyof ExcludedHunkLines;
const sides = ["old", "current"] as const;

export type DiffLineSelection = Partial<Record<Side, readonly { first: number; last: number }[]>>;

interface CommitLineTarget {
  path: string;
  view: EditorView;
  selection: DiffLineSelection;
}

export const INCLUDE_COMMIT_LINES = "vcs.includeSelectedLinesInCommit";
export const EXCLUDE_COMMIT_LINES = "vcs.excludeSelectedLinesFromCommit";

export function commitLineTarget(arg: unknown, include?: boolean): CommitLineTarget | null {
  if (!arg || typeof arg !== "object") return null;
  const { path, view, selection } = arg as Partial<CommitLineTarget>;
  if (
    typeof path !== "string" ||
    !(view instanceof EditorView) ||
    !view.dom.isConnected ||
    !selection ||
    !sides.some((side) => Array.isArray(selection[side]))
  )
    return null;
  const current = inclusionOf(
    path,
    view.state.field(blocksField, false)?.map((block) => block.key),
  );
  if (!current) return null;
  const changes = selectedCommitLines(view, selection);
  const canChange = changes.some(({ block, offsets }) => {
    if (include === undefined) return true;
    const hunk = hunkIncluded(current.check, current.excluded, block.key);
    const excluded = current.check === "hunks" ? current.lines?.get(block.key) : undefined;
    return sides.some((side) => offsets[side].some((offset) => (hunk && !excluded?.[side].has(offset)) !== include));
  });
  return canChange ? { path, view, selection } : null;
}

function selectedCommitLines(view: EditorView, selection: DiffLineSelection) {
  return (view.state.field(blocksField, false) ?? []).flatMap((block) => {
    const offsets = { old: [] as number[], current: [] as number[] };
    for (const side of sides) {
      const start = side === "old" ? block.oldStart : block.start;
      const count = side === "old" ? block.oldLines : block.lines;
      for (const range of selection[side] ?? []) {
        for (let line = Math.max(range.first, start); line <= Math.min(range.last, start + count - 1); line++) {
          offsets[side].push(line - start);
        }
      }
    }
    return offsets.old.length || offsets.current.length ? [{ block, offsets }] : [];
  });
}

export function setCommitLineInclusion(path: string, view: EditorView, selection: DiffLineSelection, include: boolean) {
  const blocks = view.state.field(blocksField, false) ?? [];
  const changes = selectedCommitLines(view, selection);
  if (!changes.length) return;
  editInclusion(
    path,
    blocks.map(({ key }) => key),
    (excluded, lines) => {
      for (const { block, offsets } of changes) {
        const { key, oldLines, lines: currentLines } = block;
        const whole = excluded.delete(key);
        const previous = lines.get(key);
        const next = {
          old: new Set(whole ? allOffsets(oldLines) : previous?.old),
          current: new Set(whole ? allOffsets(currentLines) : previous?.current),
        };
        for (const side of sides) {
          for (const offset of offsets[side]) {
            if (include) next[side].delete(offset);
            else next[side].add(offset);
          }
        }
        if (next.old.size === oldLines && next.current.size === currentLines) {
          excluded.add(key);
          lines.delete(key);
        } else if (next.old.size || next.current.size) {
          lines.set(key, next);
        } else lines.delete(key);
      }
    },
  );
}

const allOffsets = (count: number) => Array.from({ length: count }, (_, line) => line);

class CheckboxMarker extends GutterMarker {
  constructor(
    readonly path: string,
    readonly key: string,
    readonly all: readonly string[],
    readonly checked: boolean,
    readonly partial: boolean,
    /** Its block is being rechecked after an edit: hold the place, show no state. */
    readonly stale: boolean,
  ) {
    super();
  }
  eq(o: CheckboxMarker) {
    return (
      o.key === this.key &&
      o.checked === this.checked &&
      o.partial === this.partial &&
      o.all === this.all &&
      o.stale === this.stale
    );
  }
  toDOM() {
    const label = document.createElement("label");
    label.className = "cm-include-control";
    if (this.stale) return label;
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-include-hunk";
    box.checked = this.checked;
    box.indeterminate = this.partial;
    box.setAttribute("aria-label", tx("Include in commit"));
    box.title = tx("Include in commit");
    box.onmousedown = (e) => e.stopPropagation();
    box.onchange = () => toggleBlock(this.path, this.all, this.key);
    label.innerHTML = iconMarkup(inclusionIcon(this.checked, this.partial), 14) ?? "";
    label.append(box);
    return label;
  }
}

class InclusionSpacer extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}

const emptySpacer = new InclusionSpacer("");
const checkboxSpacer = new InclusionSpacer("cm-include-spacer");
export const hasInclusionColumn = (state: EditorState) => !!state.field(shownField, false)?.length;
const spacer = (state: EditorState) => (hasInclusionColumn(state) ? checkboxSpacer : emptySpacer);

const theme = EditorView.baseTheme({
  ".cm-include-spacer": { minWidth: "var(--h-control-small)" },
  ".cm-include-control": {
    position: "relative",
    display: "inline-grid",
    placeItems: "center",
    verticalAlign: "top",
    width: "var(--h-control-small)",
    height: "var(--openidea-editor-line-height, var(--lh-code))",
    color: "var(--fg-icon)",
  },
  ".cm-include-control:has(:focus-visible)": { outline: "1px solid var(--focus-ring)", outlineOffset: "-1px" },
  ".cm-include-hunk": { position: "absolute", inset: 0, margin: 0, width: "100%", height: "100%", opacity: 0 },
});

/**
 * Inclusion checkboxes for the changed blocks of `path` (right side of a HEAD ↔ working
 * file diff, `base` giving the HEAD text the view is compared with now; dispatch
 * `inclusionBaseChanged` when it changes). Blocks follow the backend's hunks, which are
 * what a partial commit applies.
 */
export function inclusionGutter(
  path: string,
  base: (view: EditorView) => Text,
  report: (state: FileInclusion | null) => void,
  revert?: (chunk: Chunk) => void,
): Extension {
  let keys: string[] = [];
  function reportInclusion(view: EditorView) {
    const cur = inclusionOf(path, keys);
    const blocks = view.state.field(blocksField);
    if (!cur || !blocks.length) return report(null);
    const original = base(view);
    const chunks = getChunks(view.state)?.chunks ?? [];
    let total = chunks.length;
    let included: number | null = null;
    if (cur.check === "none") included = 0;
    if (cur.check === "hunks") {
      // Match displayed differences to commit blocks. Ignore policies can hide or split a block.
      let index = 0;
      included = 0;
      for (const chunk of chunks) {
        const { fromA, toA, fromB, toB } = chunkLines(chunk, original, view.state.doc);
        while (index + 1 < blocks.length && blocks[index + 1]!.start <= fromB && blocks[index + 1]!.oldStart <= fromA)
          index++;
        const block = blocks[index]!;
        if (cur.excluded?.has(block.key)) continue;
        const partial = cur.lines?.get(block.key);
        if (!partial) {
          included++;
          continue;
        }
        // IDEA counts individual lines when a block has a partial line selection.
        const lines = toA - fromA + toB - fromB;
        total += lines - 1;
        for (let i = fromA; i < toA; i++) if (!partial.old.has(i - block.oldStart)) included++;
        for (let i = fromB; i < toB; i++) if (!partial.current.has(i - block.start)) included++;
      }
    }
    report({
      path,
      checked: cur.check === "all",
      partial: cur.check === "hunks" || cur.check === "staged",
      total,
      included,
    });
  }
  const compute = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | null = null;
      seq = 0;
      editRevision = 0;
      live = true;
      unsubscribe: () => void;
      unsubscribeLists: () => void;
      unsubscribeStatus: () => void;
      unsubscribeDefault: () => void;
      constructor(readonly view: EditorView) {
        this.schedule(0);
        const redraw = () => queueMicrotask(() => this.live && this.view.dispatch({ effects: refresh.of(null) }));
        this.unsubscribe = useCommit.subscribe((s, p) => {
          if (
            s.checks !== p.checks ||
            s.dialogList !== p.dialogList ||
            s.excludedHunks !== p.excludedHunks ||
            s.excludedHunkLines !== p.excludedHunkLines
          )
            redraw();
        });
        this.unsubscribeLists = useChangelists.subscribe((s, p) => {
          if (s.state !== p.state) redraw();
        });
        this.unsubscribeStatus = useVcs.subscribe((s, p) => {
          if (s.status !== p.status || s.root !== p.root) redraw();
        });
        this.unsubscribeDefault = onWorkflowSettingsChange((s) => s.vcs.commit.includeChangesByDefault, redraw);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) {
          this.editRevision++;
          this.schedule(250);
        }
        if (u.transactions.some((tr) => tr.effects.some((e) => e.is(inclusionBaseChanged)))) this.schedule(0);
        if (u.transactions.some((tr) => tr.effects.some((e) => e.is(setBlocks) || e.is(refresh)))) {
          reportInclusion(this.view);
        }
      }
      schedule(delay: number) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.run(), delay);
      }
      async run() {
        const seq = ++this.seq;
        const editRevision = this.editRevision;
        const text = this.view.state.doc.toString();
        let hunks: LineHunk[];
        try {
          hunks = await commands.vcsDiffHunks(base(this.view).toString(), text);
        } catch {
          if (seq !== this.seq || editRevision !== this.editRevision || !this.live) return;
          const { state } = this.view;
          const shown = state.field(shownField);
          if (shown.length && shown !== state.field(blocksField))
            this.view.dispatch({ effects: dropShown.of(null), ...redrawCaret(state) });
          return;
        }
        if (seq !== this.seq || !this.live || this.view.state.doc.toString() !== text) return;
        keys = hunkKeys(text, hunks);
        const lines = this.view.state.doc.lines;
        const blocks = hunks.map((h, i) => ({ ...h, line: Math.min(h.start, lines - 1), key: keys[i]! }));
        const { state } = this.view;
        const columnChanges = hasInclusionColumn(state) !== !!blocks.length;
        this.view.dispatch({ effects: setBlocks.of(blocks), ...(columnChanges ? redrawCaret(state) : {}) });
      }
      destroy() {
        if (this.timer) clearTimeout(this.timer);
        this.unsubscribe();
        this.unsubscribeDefault();
        this.unsubscribeLists();
        this.unsubscribeStatus();
        this.live = false;
      }
    },
  );
  const markers = (view: EditorView) => {
    const blocks = view.state.field(shownField);
    const stale = blocks !== view.state.field(blocksField);
    const cur = inclusionOf(path, keys);
    if (!cur || !blocks.length) return RangeSet.empty;
    const doc = view.state.doc;
    const seen = new Set<number>();
    const ranges = [];
    for (const b of blocks) {
      // Two blocks on one line (a deletion right before a change) share the first box.
      if (seen.has(b.line)) continue;
      seen.add(b.line);
      const checked = hunkIncluded(cur.check, cur.excluded, b.key);
      const partial = cur.check === "hunks" && !!cur.lines?.has(b.key);
      ranges.push(new CheckboxMarker(path, b.key, keys, checked, partial, stale).range(doc.line(b.line + 1).from));
    }
    return RangeSet.of(ranges, true);
  };
  return [
    blocksField,
    shownField,
    compute,
    theme,
    revert
      ? unifiedRevertGutter(revert, {
          markers,
          changed: (u) =>
            u.transactions.some((t) => t.effects.some((e) => e.is(setBlocks) || e.is(refresh) || e.is(dropShown))),
        })
      : gutter({
          class: "cm-include-gutter",
          markers,
          initialSpacer: (view) => spacer(view.state),
          updateSpacer: (_, update) => spacer(update.state),
        }),
  ];
}
