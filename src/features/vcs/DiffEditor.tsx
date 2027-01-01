/** Diff viewer editor tab (side-by-side / unified) built on @codemirror/merge. */
import { focusedDiffNavigator, setFocusedDiffNavigator, type DiffNavigator } from "./diffNavigator";
import { StagingDiff } from "./StagingDiff";
import { ImageDiffHost } from "./ImageDiffHost";
import { imageDiffKind } from "./imageDiffInput";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import { closeHoverTooltips, EditorView, hasHoverTooltips, keymap } from "@codemirror/view";
import {
  Compartment,
  EditorState,
  Prec,
  Text,
  type ChangeSet,
  type EditorSelection,
  type Extension,
} from "@codemirror/state";
import { history, historyKeymap } from "@codemirror/commands";
import {
  MergeView,
  getChunks,
  getOriginalDoc,
  originalDocChangeEffect,
  unifiedMergeView,
  uncollapseUnchanged,
  Chunk,
} from "@codemirror/merge";
import { useStore } from "zustand";
import {
  attachDocument,
  diffEditSideExtensions,
  diffSideExtensions,
  embeddedEditorExtensions,
  revealDiffPosition,
  revisionSideExtensions,
  type DocumentAttachment,
  type WorkingCopyTarget,
} from "@/editor/api";
import { findChangedRanges } from "@/editor/core/cm/find";
import { openExternalUrl } from "@/platform/openUrl";
import { codeSoftWraps } from "@/editor/core/cm/prefs";
import { useDocMeta } from "@/editor/core/model/document";
import { unifiedChunkRows } from "./chunkRows";
import { smoothScrollIntoView } from "@/editor/core/cm/smoothScroll";
import { FindPanel, searchAgain, seedFind, type FindTarget } from "@/editor/core/view/FindBar";
import { executeAction, getAction } from "@/platform/actions";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { setContext } from "@/platform/context";
import { editorPrefs } from "@/platform/editorSettings";
import { call, commands, isTauri } from "@/platform/ipc";
import { reducedMotion } from "@/platform/motion";
import { bindingsFor, normalizeBinding, registerKeyClaim, shortcutLabel, strokeOf } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { DiffFilesPopup } from "./DiffFilesPopup";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { isClassFile } from "@/platform/classFiles";
import { hasMachineRoute } from "@/platform/tauriCore";
import { isRemoteWindow } from "@/platform/remote";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Icon, IconButton, Select, Spinner, T, isPopupOpen, showContextMenu, type MenuItem } from "@/ui";
import { registerSoftWrapSurface } from "@/workbench/softWrap";
import {
  editorService,
  notifications,
  registerEditorTabViewTitle,
  useEditorTabId,
  usePaneShown,
  type EditorInput,
} from "@/workbench/contributions";
import {
  cachedLanguageFor,
  changedLineGutters,
  chunkKind,
  diffOverview,
  diffAppearance,
  diffBreadcrumbs,
  diffWords,
  documentTooltips,
  firstLineOf,
  languageFor,
  viewerBase,
  type DiffKind,
} from "./cm";
import { collapsedDiffLines } from "./collapsedDiffLines";
import {
  appendChunk,
  applyChunk,
  arrowControls,
  chunkAt,
  diffDocument,
  exposeHunkButtons,
  hoverRevert,
  APPLY_LEFT,
  APPLY_RIGHT,
  hunkButtons,
  revertUnifiedChunk,
  unifiedRevertGutter,
} from "./diffControls";
import {
  HIGHLIGHT_OPTIONS,
  IGNORE_OPTIONS,
  ideaDiffConfig,
  chunkLines,
  loadDiffOptions,
  saveDiffOptions,
  getDiffInsights,
  isAppendable,
  transferChunk,
  type DiffMode,
  type DiffViewOptions,
} from "./diffOptions";
import {
  chainEntry,
  chainNeighbour,
  chainPosition,
  diffTitle,
  detectLineEnding,
  gitRevisionUri,
  hasGitlink,
  liveSideText,
  lineEndingBadge,
  isIndex,
  isWorktree,
  loadSide,
  loadSideMode,
  isReviewDiff,
  oneSided,
  openDiff,
  readDiffSide,
  rememberDiffCaret,
  sideFile,
  sideKey,
  sideLabel,
  type DiffData,
  type DiffSide,
} from "./diffInput";
import { useGitDiffEntries } from "./gitDiffEntries";
import { diffAnnotations } from "./diffAnnotations";
import { setAllInOneDiff } from "./allInOneDiff";
import { diffPlacementMenuItems } from "./diffPlacement";
import { annotationsShown, blameSlot } from "./blame";
import { diffBlamePane, toggleDiffBlame } from "./diffBlame";
import {
  applyDiffFontZoom,
  currentDiffSurfaceFontZoom,
  DiffFontZoomIndicator,
  useDiffFontZoomSurface,
} from "./diffFontZoom";
import { changedChainNeighbour } from "./diffNavigation";
import { movedCodeHighlights } from "./movedCode";
import {
  createDiffViewerContributions,
  type DiffPaneSide,
  type DiffViewerContribution,
  type DiffViewerHost,
  type DiffViewerPane,
} from "./diffViewerProviders";
import { PaddedPanes, UnalignedPanes, type DiffPanes } from "./diffScroll";
import { groupOf } from "./changes";
import {
  commitLineTarget,
  EXCLUDE_COMMIT_LINES,
  INCLUDE_COMMIT_LINES,
  inclusionBaseChanged,
  inclusionGutter,
  inclusionIcon,
  toggleFileInclusion,
  type FileInclusion,
} from "./hunkInclusion";
import { unifiedCommitLines, unifiedCommitSelection } from "./unifiedCommitLines";
import { boundaryLine, unifiedLineNumbers } from "./unifiedLineNumbers";
import { hunksOverlapping } from "./hunks";
import { requireDisplayedText, staleDiff, writeIndexChunk } from "./stagingDiffEdits";
import {
  emptyStagedStatus,
  reloadStagedDocument,
  useEmbeddedStagedSave,
  useStagedDiffDocument,
} from "./stagedDocument";
import { baseName, effectiveKind, stripSlash } from "./model";
import { errorMessage, logConsole, readWorkingText, runOp, saveAll } from "./ops";
import { annotateLabel, refreshNow, repoOf, useVcs } from "./store";
import { hasIndex, useStagingArea } from "./staging";
import styles from "./DiffEditor.module.css";

/** Commands of the focused diff viewer (diff.* actions, vcs.nextChange / prevChange). */
export { focusedDiffNavigator, type DiffNavigator };

interface PaneTitle {
  label: string;
  detail?: string;
  revisionPath?: string;
}

function PaneTitleDetail({ detail, revisionPath }: PaneTitle) {
  if (!revisionPath) return detail ? <span className={styles.labelFile}>{detail}</span> : null;
  const filenameStart = revisionPath.lastIndexOf("/") + 1;
  return (
    <span className={clsx(styles.labelFile, styles.revisionPath)}>
      {filenameStart > 0 && <span className={styles.revisionDirectory}>{revisionPath.slice(0, filenameStart)}</span>}
      <span className={styles.revisionFilename}>{revisionPath.slice(filenameStart)}</span>
    </span>
  );
}

interface Views {
  /** The right / unified editor (chunks live here). */
  b: EditorView;
  a: EditorView | null;
  key: string;
  unifiedOnLeft: boolean;
  merge: MergeView | null;
  /** The panes' scroll machinery: unpadded panes sync through the changes, padded ones copy their scroll. */
  panes: DiffPanes | null;
  setIncludable?(enabled: boolean): void;
  applyIndexChange?(chunk: Chunk, source: Side): boolean;
  destroy(): void;
}

interface Attached {
  key: string;
  a: DocumentAttachment | null;
  b: DocumentAttachment | null;
}

interface StaticSides {
  key: string;
  a: string | null;
  b: string | null;
}

/** The 0-based line of `to` matching `line` of `from`, given the chunks between them. */
export function mapLine(chunks: readonly Chunk[], line: number, from: Text, to: Text): number {
  const span = (start: number, end: number, doc: Text) => {
    const first = boundaryLine(doc, start) - 1;
    return [first, end > start ? doc.lineAt(Math.min(end - 1, doc.length)).number : first] as const;
  };
  let shift = 0;
  for (const c of chunks) {
    const [fromA, toA] = span(c.fromA, c.toA, from);
    if (line < fromA) break;
    const [fromB, toB] = span(c.fromB, c.toB, to);
    if (line < toA) return Math.min(fromB + (line - fromA), Math.max(fromB, toB - 1), to.lines - 1);
    shift = toB - toA;
  }
  return Math.max(0, Math.min(line + shift, to.lines - 1));
}

const WORD = /[\p{L}\p{N}_$]+/gu;
const LINES = ideaDiffConfig("none", "lines");
const WORD_WINDOW = 25;

/**
 * Where `offset` of a pane's text is in the working copy `working`: the same column on the mapped
 * line when that line is unchanged, else the nearest whole-word occurrence of the identifier under
 * `offset` close to it; null when the word is gone.
 */
export function mapToWorkingCopy(pane: Text, working: string, offset: number): { line: number; col: number } | null {
  const to = Text.of(working.split(/\r?\n/));
  const at = pane.lineAt(offset);
  const col = offset - at.from;
  const line = mapLine(Chunk.build(pane, to, LINES), at.number - 1, pane, to);
  if (to.line(line + 1).text === at.text) return { line, col };
  // A Kotlin template `$name` matches `${name}`.
  const bare = (w: string) => w.replace(/^\$+/, "");
  const word = [...at.text.matchAll(WORD)].find((m) => m.index <= col && col <= m.index + m[0].length)?.[0];
  if (!word || !bare(word)) return null;
  let best: { line: number; col: number } | null = null;
  let bestCost = Infinity;
  for (let n = Math.max(0, line - WORD_WINDOW); n <= Math.min(to.lines - 1, line + WORD_WINDOW); n++) {
    for (const m of to.line(n + 1).text.matchAll(WORD)) {
      const cost = Math.abs(n - line) * 1e6 + Math.abs(m.index - col);
      if (bare(m[0]) === bare(word) && cost < bestCost) [best, bestCost] = [{ line: n, col: m.index }, cost];
    }
  }
  return best;
}

/** Reads the pane alignment geometry for one diff editor and returns its CSS write. */
type AlignStep = () => (() => void) | null;
const pendingAligns = new Set<AlignStep>();
let alignQueued = false;
/**
 * Batches the alignment of every diff editor that mounted or resized in one task: all
 * geometry is read first, then all custom properties are written. Interleaving those across
 * editors forces a synchronous layout per editor, which dominates a multi-file diff. A
 * microtask runs after every editor's effect/observer callback and before the next paint.
 */
function scheduleAlign(step: AlignStep) {
  pendingAligns.add(step);
  if (alignQueued) return;
  alignQueued = true;
  queueMicrotask(() => {
    alignQueued = false;
    const steps = [...pendingAligns];
    pendingAligns.clear();
    const writes: Array<() => void> = [];
    for (const run of steps) {
      const write = run();
      if (write) writes.push(write);
    }
    for (const write of writes) write();
  });
}

/** `chunks` seen from the right side (B ↔ A swapped), for `mapLine` from right to left. */
const swapped = (chunks: readonly Chunk[]) =>
  chunks.map((c) => ({ fromA: c.fromB, toA: c.toB, fromB: c.fromA, toB: c.toA }) as unknown as Chunk);

const opposite = (side: Side): Side => (side === "a" ? "b" : "a");
const mainSide = (views: Views): Side => (views.unifiedOnLeft ? "a" : "b");

function displayedDoc(views: Views, side: Side): Text {
  if (views.a) return (side === "a" ? views.a : views.b).state.doc;
  return side === mainSide(views) ? views.b.state.doc : getOriginalDoc(views.b.state);
}

/** Selects `pos` and scrolls it to the middle, first expanding the collapsed unchanged lines holding it. */
function revealPos(v: EditorView, pos: number) {
  const block = v.lineBlockAt(pos);
  const collapsed = v.state.doc.lineAt(block.from).number !== v.state.doc.lineAt(block.to).number;
  v.dispatch({
    selection: { anchor: pos },
    effects: [
      ...(collapsed ? [uncollapseUnchanged.of(block.from)] : []),
      EditorView.scrollIntoView(pos, { y: "center" }),
    ],
  });
}

function keepViewState(state: DiffViewState, side: Side): Extension {
  return EditorView.updateListener.of((u) => {
    const uncollapsed = u.transactions.flatMap((tr) =>
      tr.effects.filter((e) => e.is(uncollapseUnchanged)).map((e) => e.value as number),
    );
    // A pane nobody touched keeps nothing, so its doc isn't held for the tab's lifetime.
    if (!u.docChanged && !u.selectionSet && !uncollapsed.length) return;
    const saved = state[side];
    const expanded = saved?.doc === u.startState.doc ? saved.expanded.map((pos) => u.changes.mapPos(pos)) : [];
    state[side] = { doc: u.state.doc, selection: u.state.selection, expanded: [...expanded, ...uncollapsed] };
  });
}

/** Puts back a pane's selection and expanded lines, if its doc hasn't changed since. */
function restoreViewState(state: DiffViewState, side: Side, view: EditorView) {
  const saved = state[side];
  if (!saved || !saved.doc.eq(view.state.doc)) return;
  view.dispatch({ selection: saved.selection, effects: saved.expanded.map((pos) => uncollapseUnchanged.of(pos)) });
}

/** The panes as diff viewer contributions see them. */
function viewerHost(views: Views, data: DiffData, mode: DiffMode, focused: () => "a" | "b"): DiffViewerHost {
  const chunks = () => getChunks(views.b.state)?.chunks ?? [];
  const panes = (): DiffViewerPane[] =>
    views.a
      ? [
          { side: "left", view: views.a },
          { side: "right", view: views.b },
        ]
      : [{ side: originOf(mainSide(views), false), view: views.b }];
  const mapSide = (from: DiffPaneSide, line: number) => {
    const side = from === "left" ? "a" : "b";
    const changes = side === mainSide(views) ? swapped(chunks()) : chunks();
    return mapLine(changes, line, displayedDoc(views, side), displayedDoc(views, opposite(side)));
  };
  const locate = (side: DiffPaneSide, line: number) => {
    const all = panes();
    const pane = all.find((p) => p.side === side);
    if (!pane) return { pane: all[0]!, line: mapSide(side, line) };
    return line >= 0 && line < pane.view.state.doc.lines ? { pane, line } : null;
  };
  return {
    data,
    mode,
    panes,
    doc: (side) => displayedDoc(views, side === "left" ? "a" : "b"),
    mapLine: mapSide,
    locate,
    reveal(side, line) {
      const at = locate(side, line);
      if (!at) return;
      const v = at.pane.view;
      revealPos(v, v.state.doc.line(at.line + 1).from);
      v.focus();
    },
    focusedPane: () => {
      const all = panes();
      return focused() === "a" && views.a ? all[0]! : all[all.length - 1]!;
    },
  };
}

const NO_CONTRIBUTIONS: DiffViewerContribution[] = [];
/** A file without a language; one value, so finding none again doesn't rebuild the views. */
const NO_LANGUAGE: Extension = [];

/**
 * The read-only revision document a `rev` side shows, so its pane navigates like an editor. The
 * host keeps one of a revision that moves (HEAD, a branch) on what it names now. An index side has
 * none: its staged document is that pane's.
 */
function revisionUri(side: DiffSide, path: string): string | null {
  if (side.type !== "rev" || isIndex(side)) return null;
  const target = side.path ?? path;
  const repo = repoOf(target);
  return repo ? gitRevisionUri(repo, side.rev, target) : null;
}

/** Joins the open document of a side: a file's for the working file / Compare Files, a revision's own for a revision. */
async function attachSide(side: DiffSide, path: string): Promise<DocumentAttachment | null> {
  const working = sideFile(side, path);
  // A class file on disk has no text document of its own: its side is read as decompiled Java.
  if (working && isClassFile(working)) return null;
  const file = working ?? revisionUri(side, path);
  if (!file) return null;
  try {
    return await attachDocument(file);
  } catch {
    return null;
  }
}

function useAttachmentReadOnly(attachment: DocumentAttachment | null | undefined) {
  return useSyncExternalStore(
    useCallback((listener) => attachment?.subscribeReadOnly(listener) ?? (() => {}), [attachment]),
    () => attachment?.readOnly ?? true,
  );
}

const editableExtensions = (): Extension => [history(), keymap.of(historyKeymap)];

/** The request's side a pane shows: `a` is the left one unless the sides are swapped. */
const originOf = (s: Side, swapped: boolean): "left" | "right" => ((s === "a") !== swapped ? "left" : "right");

/** A side the user types into in the diff itself (Open Blank Diff Window). */
const isEditableText = (s: DiffSide) => s.type === "text" && !!s.editable;

/** The changed ranges of a diff pane, for the find bar's Search In Changes. */
const changedRanges = findChangedRanges.of((state) => {
  const got = getChunks(state);
  if (!got) return [];
  const len = state.doc.length;
  return got.chunks.map((c) =>
    got.side === "a"
      ? { from: c.fromA, to: Math.min(Math.max(c.endA, c.fromA), len) }
      : { from: c.fromB, to: Math.min(Math.max(c.endB, c.fromB), len) },
  );
});

type Side = "a" | "b";
type ViewUpdateFn = (u: { docChanged: boolean; selectionSet: boolean }) => void;

/** Esc alone, not while composing text. */
export const plainEscape = (e: KeyboardEvent) =>
  e.key === "Escape" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing;

/** Whether `e` is one of the strokes bound to `actionId`. */
function isStrokeOf(e: KeyboardEvent, actionId: string): boolean {
  const stroke = strokeOf(e.nativeEvent);
  return !!stroke && bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);
}

/**
 * The typed text of editable text sides (by the request's side), per diff request: it outlives
 * rebuilt views and the editor unmounting while its tab is hidden.
 */
type ClipboardRange = NonNullable<NonNullable<DiffData["clipboard"]>["selection"]>;
const clipboardRanges = new WeakMap<ClipboardRange, ClipboardRange>();
function currentClipboardRange(range: ClipboardRange): ClipboardRange {
  let current = clipboardRanges.get(range);
  if (!current) clipboardRanges.set(range, (current = { ...range }));
  return current;
}

function warnStaleClipboard() {
  notifications().notify({
    group: "vcs",
    level: "warning",
    title: tx("The file changed. Reopen the clipboard comparison before applying changes."),
  });
}

const typedSides = new WeakMap<DiffData, { left?: Text; right?: Text }>();

function typedSidesOf(data: DiffData): { left?: Text; right?: Text } {
  let typed = typedSides.get(data);
  if (!typed) typedSides.set(data, (typed = {}));
  return typed;
}

/** A pane's selection and the unchanged lines expanded in it, for its doc. */
interface PaneViewState {
  doc: Text;
  selection: EditorSelection;
  expanded: number[];
}

/** What a diff's panes keep across rebuilds and remounts, filled in by the diff editor. */
export type DiffViewState = Partial<Record<Side, PaneViewState>>;

/** Cached immutable revision-side contents kept by a host (all-in-one diff) while blocks unmount. */
export type DiffSidesCache = Map<
  string,
  { a: string | null; b: string | null; modeA: string | null; modeB: string | null; binary: boolean }
>;

export interface DiffBlockChunk {
  index: number;
  kind: DiffKind;
  /** Vertical bounds [0..1] inside the diff body's document height. */
  fromRatio: number;
  toRatio: number;
  posB: number;
}

export interface DiffBlockHandle {
  /** Steps to the next (+1) or previous (-1) difference inside this block; false if none remain. */
  step(dir: 1 | -1, opts?: { fromViewport?: boolean }): boolean;
  /** Scrolls to a specific chunk index, or the first / last chunk of this block; false when unchanged. */
  jumpToChunk(target: "first" | "last" | number, opts?: { focus?: boolean }): boolean;
  hasFocus(): boolean;
  isReady(): boolean;
  chunkCount(): number;
  /** The text on the right as shown now: `null` when there is none to show, `undefined` while it loads. */
  text(): string | null | undefined;
}

export interface DiffEditorProps {
  input: EditorInput;
  documentOwner?: string;
  toolbarActions?: ReactNode;
  /**
   * Called to show another file of the chain instead of `openDiff` (which opens an
   * editor tab): embedded hosts such as the Commit dialog's diff window swap their
   * own content, as a modal dialog hides the editor area.
   */
  onNeighbour?: (data: DiffData) => void;
  /** A lazy chain loads each neighbour only after navigation. */
  skipUnchangedFiles?: boolean;
  /** Called as Jump to Source opens the file in an editor: a modal host closes, or the editor stays hidden behind it. */
  onJumpToSource?: () => void;
  /** Closes the diff's editor tab (Esc, IDEA's Close Diff Editor); hosts that aren't tabs leave it out. */
  onClose?: () => void;
  /** Original input of the enclosing diff tab, when this viewer owns its title. */
  tabInput?: EditorInput;
  /**
   * A block of the all-in-one diff: as tall as its content (the host scrolls), without the
   * toolbar, side-by-side panes always aligned, and not taking the editor tab's focus.
   */
  fit?: boolean;
  /** Kept by a host that unmounts the diff (an all-in-one diff block scrolled away) to restore it. */
  viewState?: DiffViewState;
  /** Immutable revision sides cached by a host so blocks scrolled back into view render synchronously. */
  sidesCache?: DiffSidesCache;
  /**
   * The all-in-one diff's block it opened at: shows its first difference once loaded, then calls
   * this, so the block comes back where it was left when scrolled away and back.
   */
  onFirstChangeShown?: () => void;
  /** The host scroller when `fit` is true, so chunk navigation scrolls the combined view. */
  fitScroller?: RefObject<HTMLElement | null>;
  /** Registers imperative chunk navigation for a fitted block in `CombinedDiffView`. */
  onBlockHandle?: (handle: DiffBlockHandle | null) => void;
  /** Reports chunk positions, readiness, and whether the file is non-text (binary/image/error) for the shared overview. */
  onChunksChange?: (chunks: readonly DiffBlockChunk[], ready: boolean, opaque?: boolean) => void;
  /** Delegates Next / Previous Difference across blocks in `CombinedDiffView`. */
  onStepDifference?: (dir: 1 | -1) => void;
  /** Delegates Next / Previous File across blocks in `CombinedDiffView`. */
  onStepFile?: (dir: 1 | -1) => void;
}

const VIEWER_OPTIONS = [
  { value: "split", label: "Side-by-side viewer" },
  { value: "unified", label: "Unified viewer" },
] as const;

/** A picker's choice for screen readers: its accessible name replaces the visible text. */
const currentLabel = <T extends string>(options: ReadonlyArray<{ value: T; label: string }>, value: T) =>
  tx(options.find((o) => o.value === value)?.label ?? "");

const filesCounter = (n: number, count: number) => (count === 1 ? tx("1 file") : tx`${n}/${count} files`);

export function DiffEditor(props: DiffEditorProps) {
  const diff = useGitDiffEntries(props.input.data as DiffData);
  return <ResolvedDiffEditor {...props} diff={diff} />;
}

export function ResolvedDiffEditor({
  diff: { data, entries, loading, versions },
  ...props
}: DiffEditorProps & { diff: ReturnType<typeof useGitDiffEntries> }) {
  const input = data === props.input.data ? props.input : { ...props.input, data };
  const [source, setSource] = useState<{ key: string; visible: boolean }>();
  const imageData = useMemo(() => (versions ? { ...data, ...versions } : data), [data, versions]);
  const regularFiles = !entries?.some((entry) => entry && !entry.mode.startsWith("100"));
  const kind = regularFiles && !hasGitlink(data) ? imageDiffKind(imageData) : null;
  const openedSource = kind === "svg" && source?.key === input.key;
  const showSource = openedSource && source.visible;
  if (kind && loading && !openedSource) return <Spinner size={14} />;
  const image = kind && !showSource && (
    <ImageDiffHost
      key={input.key}
      {...props}
      data={imageData}
      onSource={kind === "svg" ? () => setSource({ key: input.key, visible: true }) : undefined}
    />
  );
  if (image && !openedSource) return image;

  const preview = openedSource && (
    <Button size="small" onClick={() => setSource({ key: input.key, visible: false })}>
      <T>Image preview</T>
    </Button>
  );
  const toolbarActions = openedSource ? (
    <>
      {preview}
      {props.toolbarActions}
    </>
  ) : (
    props.toolbarActions
  );
  const activeText = !openedSource || showSource;
  const textProps = activeText ? props : { ...props, onBlockHandle: undefined, onChunksChange: undefined };
  const text = data.middle ? (
    <StagingDiff
      key={input.key}
      {...textProps}
      input={input}
      toolbarActions={toolbarActions}
      metadataLoading={loading}
    />
  ) : (
    <TwoPaneDiff
      {...textProps}
      input={input}
      toolbarActions={toolbarActions}
      metadataLoading={loading}
      gitModes={entries ? [entries[0]?.mode ?? null, entries[2]?.mode ?? null] : undefined}
    />
  );
  if (!openedSource) return text;
  // Unmounting an editable staged diff can save its draft. Switching views must preserve it.
  return (
    <>
      {image}
      <div
        hidden={!showSource}
        inert={!showSource}
        className={showSource ? clsx(styles.root, props.fit && styles.fit) : undefined}
      >
        {props.fit && !data.middle && preview}
        {text}
      </div>
    </>
  );
}

/** The change Next (1) or Previous (-1) Difference goes to from the caret of `v`, the old side with `onA`. */
function chunkFromCaret(v: EditorView, onA: boolean, dir: 1 | -1): Chunk | undefined {
  const { doc, selection } = v.state;
  const chunks = getChunks(v.state)?.chunks ?? [];
  if (dir === 1) return chunks.find((c) => Math.min(onA ? c.fromA : c.fromB, doc.length) > selection.main.head);
  // From inside a change to the one before it. A change with no lines on this side is at the line
  // below it, whatever the caret's column.
  const line = doc.lineAt(selection.main.head).from;
  return chunks.findLast((c) => (onA ? c.endA : c.endB) < line);
}

function TwoPaneDiff({
  input,
  tabInput,
  documentOwner,
  toolbarActions,
  onNeighbour,
  skipUnchangedFiles = true,
  onJumpToSource,
  onClose,
  fit = false,
  viewState,
  sidesCache,
  onFirstChangeShown,
  fitScroller,
  onBlockHandle,
  onChunksChange,
  onStepDifference,
  onStepFile,
  gitModes,
  metadataLoading,
}: DiffEditorProps & { gitModes?: [string | null, string | null]; metadataLoading: boolean }) {
  const input_ = input.data as DiffData;
  // Read by the panes' listeners, which outlive a render.
  const inputKey = useRef(input.key);
  inputKey.current = input.key;
  // Swap Sides shows the request's sides the other way round; another request starts unswapped.
  const [swappedFor, setSwappedFor] = useState<DiffData | null>(null);
  // The one-side viewer puts its only editable document into the unified editor. A deleted
  // file's diff shows the original text as the document itself: the absent side stays on the
  // left as the diff's original, as for a staged deletion.
  const deletedOneSided =
    !(input_.left.type === "text" && input_.left.absent) && input_.right.type === "text" && !!input_.right.absent;
  const swapped = deletedOneSided || swappedFor === input_;
  const data = useMemo(
    () => (swapped ? { ...input_, left: input_.right, right: input_.left } : input_),
    [input_, swapped],
  );
  const { path, left, right } = data;
  const tabId = useEditorTabId();
  const swappedTitle = swappedFor === input_ && !input_.title ? diffTitle(data) : undefined;
  useLayoutEffect(() => {
    if (tabId && tabInput && swappedTitle !== undefined)
      return registerEditorTabViewTitle(tabId, tabInput, swappedTitle);
  }, [tabId, tabInput, swappedTitle]);
  const gitlink = hasGitlink(data);
  const modeLeft = gitModes?.[swapped ? 1 : 0];
  const modeRight = gitModes?.[swapped ? 0 : 1];
  const leftKey = sideKey(left);
  const rightKey = sideKey(right);
  const sidesKey = JSON.stringify([path, leftKey, rightKey]);
  const indexSide = gitlink || metadataLoading ? null : isIndex(left) ? "a" : isIndex(right) ? "b" : null;
  const indexRev = indexSide === "a" ? left : right;
  const stagedPath = isIndex(indexRev) ? (indexRev.path ?? path) : null;
  // Decompiled Java is never written back, neither to the index nor as a part of a commit.
  const indexPath = stagedPath && isClassFile(stagedPath) ? null : stagedPath;
  const transient = !!data.embedded || auxiliaryWindow()?.kind === "diff";
  const documentId = useId();
  const indexDoc = useStagedDiffDocument(
    indexPath,
    transient ? `staging-diff:${documentId}` : (documentOwner ?? input.key),
    transient,
  );
  const indexState = useStore(indexDoc?.status ?? emptyStagedStatus);
  const indexReady = !!indexState.base;
  const edited = typedSidesOf(input_);
  const clipboardTarget = swapped ? "a" : "b";
  const clipboardSelection = input_.clipboard?.selection;
  const selectionEdit = clipboardSelection && currentClipboardRange(clipboardSelection);
  const [selectionAttachment, setSelectionAttachment] = useState<DocumentAttachment | null>(null);
  useEffect(() => {
    if (!selectionEdit || isClassFile(path)) return;
    let alive = true;
    let attachment: DocumentAttachment | undefined;
    void attachDocument(path)
      .then((doc) => {
        if (!alive) doc.release();
        else {
          attachment = doc;
          setSelectionAttachment(doc);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
      attachment?.release();
      setSelectionAttachment(null);
    };
  }, [path, selectionEdit]);
  const selectionReadOnly = useAttachmentReadOnly(selectionAttachment);
  const selectionExtension = useMemo(() => {
    if (!selectionEdit || !selectionAttachment) return [];
    return [
      EditorState.transactionFilter.of((tr) => {
        if (!tr.docChanged) return tr;
        if (selectionAttachment.readOnly) return [];
        if (selectionAttachment.contents().toString() === selectionEdit.document) return tr;
        queueMicrotask(warnStaleClipboard);
        return [];
      }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        const text = update.state.doc.toString();
        const { from, to, document } = selectionEdit;
        selectionAttachment.edit({ from, to, insert: update.state.doc }, "input.clipboardDiff");
        selectionEdit.document = document.slice(0, from) + text + document.slice(to);
        selectionEdit.to = from + text.length;
      }),
    ];
  }, [selectionAttachment, selectionEdit]);
  const needsAttach = !gitlink && (!!sideFile(left, path) || !!sideFile(right, path));
  const emptyAttached = useMemo<Attached>(() => ({ key: sidesKey, a: null, b: null }), [sidesKey]);
  const [attachedFor, setAttached] = useState<Attached | null>(null);
  const attached = metadataLoading
    ? null
    : !needsAttach
      ? emptyAttached
      : attachedFor?.key === sidesKey
        ? attachedFor
        : null;
  const readOnlyA = useAttachmentReadOnly(attached?.a);
  const readOnlyB = useAttachmentReadOnly(attached?.b);
  const version = useVcs((s) => s.version);
  const cacheableRevs =
    !!sidesCache && left.type === "rev" && right.type === "rev" && !isIndex(left) && !isIndex(right);
  const sidesCacheKey = `${version}\0${sidesKey}`;
  const cachedSides = cacheableRevs ? sidesCache.get(sidesCacheKey) : undefined;
  const [binary, setBinary] = useState<boolean | null>(() => (cachedSides ? cachedSides.binary : null));
  /** Text of the sides that are not live documents. */
  const [staticsFor, setStatics] = useState<StaticSides | null>(() =>
    cachedSides ? { key: sidesKey, a: cachedSides.a, b: cachedSides.b } : null,
  );
  const statics = useMemo<StaticSides | null>(
    () =>
      staticsFor?.key === sidesKey
        ? staticsFor
        : cachedSides
          ? { key: sidesKey, a: cachedSides.a, b: cachedSides.b }
          : null,
    [staticsFor, sidesKey, cachedSides],
  );
  const staticA = indexSide === "a" && indexReady ? "" : statics?.a;
  const staticB = indexSide === "b" && indexReady ? "" : statics?.b;
  /** Git modes of the two sides (`100644`…), for the mode-only-change notice. */
  const [modes, setModes] = useState<{ a: string | null; b: string | null } | null>(() =>
    cachedSides ? { a: cachedSides.modeA, b: cachedSides.modeB } : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [opts, setOptsState] = useState<DiffViewOptions>(() => {
    const saved = loadDiffOptions();
    return data.mode ? { ...saved, mode: data.mode } : saved;
  });
  // An added or deleted file shows its one side alone, full width (IDEA's one-side viewer):
  // the unified layout of an empty side is exactly that. The saved mode stays as it is.
  const single = oneSided(data);
  const viewMode: DiffMode = single ? "unified" : opts.mode;
  /** Side-by-side panes padded to line up; a fitted block always is (its host scrolls, not the panes). */
  const aligned = fit || opts.alignChanges;
  // Decompiled classes are shown as Java, not under their `.class` extension.
  const languagePath = isClassFile(path) ? path.replace(/\.class$/i, ".java") : path;
  const [lang, setLang] = useState<Extension | null>(() => {
    if (gitlink) return NO_LANGUAGE;
    const cached = cachedLanguageFor(languagePath);
    return cached === undefined ? null : (cached ?? NO_LANGUAGE);
  });
  const [chunkInfo, setChunkInfo] = useState({ count: 0, current: -1, moves: 0, whitespaceOnly: false });
  const [fileInclusion, setFileInclusion] = useState<FileInclusion | null>(null);
  const [busy, setBusy] = useState(false);
  const editingIndex = useRef(false);
  const reloadTicket = useRef(0);
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const {
    surfaceKey: fontZoomKey,
    fontZoom,
    indicator: zoomIndicator,
  } = useDiffFontZoomSurface(rootRef, {
    enabled: !binary,
  });
  useEmbeddedStagedSave(!!data.embedded, indexDoc, rootRef);
  const viewsRef = useRef<Views | null>(null);
  // The sides' tooltips live under `document.body` (`documentTooltips`): a hidden diff (another
  // tab, a hidden tool window) closes its hover popups, as an editor tab's leave with it.
  const shown = usePaneShown();
  useEffect(() => {
    if (shown) return;
    const views = viewsRef.current;
    for (const view of [views?.a, views?.b])
      if (view && hasHoverTooltips(view.state)) view.dispatch({ effects: closeHoverTooltips });
  }, [shown]);
  const staticsRef = useRef(staticsFor);
  const focusedSide = useRef<Side>("b");
  /** Bumped when the views are rebuilt, so the find bar re-applies its query. */
  const [viewsGen, setViewsGen] = useState(0);
  const heads = useVcs((s) => s.heads);
  const contextKey = JSON.stringify(data.context ?? null);
  const annotationsKey = JSON.stringify(data.annotations ?? null);
  const dataRef = useRef(data);
  dataRef.current = data;
  /** Diff viewer providers' contributions for this diff (`registerDiffViewerProvider`). */
  const [contribs, setContribs] = useState<DiffViewerContribution[]>(NO_CONTRIBUTIONS);
  const viewerRef = useRef<DiffViewerHost | null>(null);
  const [viewer, setViewer] = useState<DiffViewerHost | null>(null);
  useEffect(() => {
    const list = createDiffViewerContributions(dataRef.current);
    setContribs(list.length ? list : NO_CONTRIBUTIONS);
    return () => {
      list.forEach((c) => c.dispose?.());
      setContribs(NO_CONTRIBUTIONS);
    };
  }, [path, leftKey, rightKey, contextKey]);

  // A host that picks the layout (the all-in-one diff's toolbar) switches it in place.
  const asked = input_.mode;
  useEffect(() => {
    if (asked) setOptsState((o) => (o.mode === asked ? o : { ...o, mode: asked }));
  }, [asked]);
  const setOpts = (patch: Partial<DiffViewOptions>) =>
    setOptsState((o) => {
      // Merge into what is stored now: options another viewer saved since this one opened stay.
      saveDiffOptions({ ...loadDiffOptions(), ...patch });
      return { ...o, ...patch };
    });

  // Live documents for file-backed sides (edits sync with editors, undo, save).
  useEffect(() => {
    if (metadataLoading || !needsAttach) return;
    let alive = true;
    let got: Attached | null = null;
    const sides = [attachSide(left, path), attachSide(right, path)] as const;
    void Promise.all(sides).then(([a, b]) => {
      got = { key: sidesKey, a, b };
      if (alive) setAttached(got);
      else {
        a?.release();
        b?.release();
      }
    });
    return () => {
      alive = false;
      got?.a?.release();
      got?.b?.release();
      setAttached(null);
      // The pane's revision session ends with it: a file that stays open keeps
      // its document, so the servers go back to the working copy it shows. A
      // file nobody else has open closes with the pane, and the backend drops
      // the session's bookkeeping with the document.
      queueMicrotask(() => {
        if (isTauri() && useDocMeta.getState()[path]) void commands.lspRestoreRevision(path).catch(() => {});
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sidesKey, needsAttach, metadataLoading]);

  const [sourceIsDir, setSourceIsDir] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!attached) return;
    if (cacheableRevs && sidesCache.has(sidesCacheKey)) {
      const hit = sidesCache.get(sidesCacheKey)!;
      const next = { key: sidesKey, a: hit.a, b: hit.b };
      staticsRef.current = next;
      setStatics((p) => (p?.key === sidesKey && p.a === hit.a && p.b === hit.b ? p : next));
      setModes((p) => (p?.a === hit.modeA && p?.b === hit.modeB ? p : { a: hit.modeA, b: hit.modeB }));
      setBinary((p) => (p === hit.binary ? p : hit.binary));
      setError(null);
      return;
    }
    const ticket = ++reloadTicket.current;
    try {
      // A class file is compared as decompiled Java, so its bytes on disk don't make the diff binary.
      const paths = [sideFile(left, path), sideFile(right, path)].filter((p): p is string => !!p && !isClassFile(p));
      let dir = false;
      const [a, b, modeA, modeB, probes] = await Promise.all([
        attached.a ? null : loadSide(path, left),
        attached.b ? null : loadSide(path, right),
        modeLeft === undefined ? loadSideMode(path, left) : modeLeft,
        modeRight === undefined ? loadSideMode(path, right) : modeRight,
        Promise.all(
          paths.map((p) =>
            call(commands.fsProbe(p)).catch((e) => {
              if (/\bis a directory\b/i.test(errorMessage(e))) dir = true;
              return null;
            }),
          ),
        ),
      ]);
      if (ticket !== reloadTicket.current) return;
      setSourceIsDir(dir ? path : null);
      const isBinary = probes.some((p) => p?.binary);
      if (cacheableRevs) {
        if (sidesCache.size >= 500) {
          const oldest = sidesCache.keys().next().value;
          if (oldest !== undefined) sidesCache.delete(oldest);
        }
        sidesCache.set(sidesCacheKey, { a, b, modeA, modeB, binary: isBinary });
      }
      const prev = staticsRef.current;
      if (prev?.key !== sidesKey || prev.a !== a || prev.b !== b) {
        const next = { key: sidesKey, a, b };
        staticsRef.current = next;
        setStatics(next);
      }
      setModes({ a: modeA, b: modeB });
      setBinary(isBinary);
      setError(null);
    } catch (e) {
      if (ticket === reloadTicket.current) setError(errorMessage(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sidesKey, sidesCacheKey, attached, modeLeft, modeRight, cacheableRevs, sidesCache]);
  // The diff's build effect reloads through this ref: a VCS refresh changes `reload`'s identity
  // (its cache key carries the VCS version), and as a dependency it would rebuild every pane.
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useLayoutEffect(
    () => () => {
      reloadTicket.current++;
    },
    [reload],
  );

  // Refresh: the host reads a revision pane's document again (no repository event may have come),
  // then the other sides reload here, through the ref: the diff may have moved on meanwhile.
  const refresh = async () => {
    if ((left.type === "rev" && attached?.a) || (right.type === "rev" && attached?.b))
      await call(commands.vcsRefreshRevisionDocuments()).catch(() => {});
    await reloadRef.current();
  };

  // Initial load and reload whenever repository state changes (staging, commits…).
  useEffect(() => {
    void reload();
  }, [reload, version]);

  // The file's language as its editor resolves it, from the shown text's first line too
  // (hashbang-only scripts): the right side's, or the left one's when the file is deleted.
  const firstLine = useMemo(() => {
    if (!attached || !statics) return undefined;
    const text = attached.b?.text() ?? statics.b ?? attached.a?.text() ?? statics.a;
    return text == null ? null : firstLineOf(text);
  }, [attached, statics]);
  useEffect(() => {
    if (firstLine === undefined) return;
    if (gitlink) {
      setLang((prev) => (prev === NO_LANGUAGE ? prev : NO_LANGUAGE));
      return;
    }
    let alive = true;
    void languageFor(languagePath, firstLine).then((l) => {
      if (!alive) return;
      const next = l ?? NO_LANGUAGE;
      setLang((prev) => (prev === next ? prev : next));
    });
    return () => {
      alive = false;
    };
  }, [languagePath, firstLine, gitlink]);

  const onChunksChangeRef = useRef(onChunksChange);
  onChunksChangeRef.current = onChunksChange;
  const onStepDifferenceRef = useRef(onStepDifference);
  onStepDifferenceRef.current = onStepDifference;
  const onStepFileRef = useRef(onStepFile);
  onStepFileRef.current = onStepFile;
  const flippedKindsRef = useRef(false);
  const chunkMeasureKey = useRef({});

  const reportChunks = useCallback((v: EditorView) => {
    const notify = onChunksChangeRef.current;
    if (!notify) return;
    const chunks = getChunks(v.state)?.chunks ?? [];
    const flipped = flippedKindsRef.current;
    const kindOfChunk = (c: Chunk): DiffKind => {
      const k = chunkKind(c);
      if (!flipped) return k;
      return k === "inserted" ? "deleted" : k === "deleted" ? "inserted" : k;
    };
    const buildByLines = (): DiffBlockChunk[] => {
      const doc = v.state.doc;
      const viewA = viewsRef.current?.a;
      const lines = Math.max(doc.lines, viewA?.state.doc.lines ?? 0, 1);
      return chunks.map((c, index) => {
        const from = Math.min(Math.max(0, c.fromB), doc.length);
        const to = Math.min(Math.max(from, c.endB), doc.length);
        if (viewA && c.fromB === c.toB && c.fromA !== c.toA) {
          const docA = viewA.state.doc;
          const fromA = Math.min(Math.max(0, c.fromA), docA.length);
          const toA = Math.min(Math.max(fromA, c.endA), docA.length);
          return {
            index,
            kind: kindOfChunk(c),
            fromRatio: (docA.lineAt(fromA).number - 1) / lines,
            toRatio: docA.lineAt(toA).number / lines,
            posB: from,
          };
        }
        const fromLine = doc.lineAt(from).number;
        const toLine = doc.lineAt(to).number;
        return {
          index,
          kind: kindOfChunk(c),
          fromRatio: (fromLine - 1) / lines,
          toRatio: toLine / lines,
          posB: from,
        };
      });
    };
    if (!chunks.length) {
      notify([], true, false);
      return;
    }
    v.requestMeasure({
      key: chunkMeasureKey.current,
      read: (view) => {
        const doc = view.state.doc;
        const len = doc.length;
        const viewA = viewsRef.current?.a;
        const lastB = view.lineBlockAt(len);
        const lastA = viewA ? viewA.lineBlockAt(viewA.state.doc.length) : null;
        if (lastB.bottom <= 1 || view.lineBlockAt(0).height <= 0) return buildByLines();
        if (viewA && (lastA!.bottom <= 1 || viewA.lineBlockAt(0).height <= 0)) return buildByLines();
        const total = Math.max(lastB.bottom, lastA?.bottom ?? 0);
        const latest = getChunks(view.state)?.chunks ?? [];
        return latest.map((c, index) => {
          const from = Math.min(Math.max(0, c.fromB), len);
          const to = Math.min(Math.max(from, c.endB), len);
          // For pure deletions in split mode (especially reaching EOF, where @codemirror/merge adds no
          // trailing spacer to `b`), measure against `a`'s line blocks so the mark covers the deleted span.
          if (viewA && c.fromB === c.toB && c.fromA !== c.toA) {
            const lenA = viewA.state.doc.length;
            const fromA = Math.min(Math.max(0, c.fromA), lenA);
            const toA = Math.min(Math.max(fromA, c.endA), lenA);
            const a0 = viewA.lineBlockAt(fromA);
            const a1 = toA === fromA ? a0 : viewA.lineBlockAt(toA);
            return {
              index,
              kind: kindOfChunk(c),
              fromRatio: Math.max(0, Math.min(1, a0.top / total)),
              toRatio: Math.max(0, Math.min(1, a1.bottom / total)),
              posB: from,
            };
          }
          const a = view.lineBlockAt(from);
          const b = to === from ? a : view.lineBlockAt(to);
          return {
            index,
            kind: kindOfChunk(c),
            fromRatio: Math.max(0, Math.min(1, a.top / total)),
            toRatio: Math.max(0, Math.min(1, b.bottom / total)),
            posB: from,
          };
        });
      },
      write: (measured) => {
        queueMicrotask(() => onChunksChangeRef.current?.(measured, true, false));
      },
    });
  }, []);

  const updateChunkInfo = useCallback(
    (docChanged = false) => {
      const v = viewsRef.current?.b;
      if (!v) return;
      const chunks = getChunks(v.state)?.chunks ?? [];
      const head = v.state.selection.main.head;
      const current = chunks.findIndex((c) => c.fromB <= head && head <= Math.max(c.fromB, c.endB));
      const { moves, whitespaceOnly } = getDiffInsights(chunks);
      setChunkInfo((p) =>
        !docChanged &&
        p.count === chunks.length &&
        p.current === current &&
        p.moves === moves.length &&
        p.whitespaceOnly === whitespaceOnly
          ? p
          : { count: chunks.length, current, moves: moves.length, whitespaceOnly },
      );
      reportChunks(v);
    },
    [reportChunks],
  );

  // A HEAD ↔ working file diff of a tracked change: blocks can be left out of the commit.
  const staging = useStagingArea();
  const includable =
    useVcs((s) => {
      const fs = s.status.find((f) => stripSlash(f.path) === path);
      return hasIndex(path, s) && !!fs && groupOf(fs) === "changes" && effectiveKind(fs) === "modified";
    }) &&
    !staging &&
    !isClassFile(path) &&
    left.type === "rev" &&
    left.rev === "HEAD" &&
    !left.path &&
    isWorktree(right);
  const editableA =
    !binary &&
    (indexSide === "a"
      ? indexReady
      : attached?.a
        ? !readOnlyA
        : isEditableText(left) || (clipboardTarget === "a" && !selectionReadOnly));
  const editableB =
    !binary &&
    (indexSide === "b"
      ? indexReady
      : attached?.b
        ? !readOnlyB
        : isEditableText(right) || (clipboardTarget === "b" && !selectionReadOnly));
  const unifiedOnLeft = viewMode === "unified" && indexSide === "a" && editableA && !editableB;
  flippedKindsRef.current = deletedOneSided || unifiedOnLeft;
  const canStageIndex = indexReady && !binary && indexSide === "a" && !!attached?.b;
  const canUnstage = indexReady && !binary && indexSide === "b" && left.type === "rev" && left.rev === "HEAD";
  const canReplaceA = !indexSide && editableA;
  const canRevert = editableB && (indexSide ? canStageIndex : true);
  const ready = !!attached && !!statics && lang !== null && binary !== null;

  const softWrap = opts.softWrap;
  // Wrapped parts hang at the line's indent, as in the editor ("Use original line's indent for wrapped parts").
  const softWrapIndent = useProject((s) => editorPrefs(s.settings).general.softWrapIndent);
  const wrapSlot = useMemo(() => new Compartment(), []);
  const appearanceSlot = useMemo(() => new Compartment(), []);
  const breadcrumbsSlot = useMemo(() => new Compartment(), []);
  const breadcrumbsRef = useRef(opts.breadcrumbs);
  breadcrumbsRef.current = opts.breadcrumbs;
  const appearance = diffAppearance(opts);
  const appearanceRef = useRef<Extension>(appearance);
  appearanceRef.current = appearance;

  const softWrapRef = useRef(softWrap);
  softWrapRef.current = softWrap;
  const softWrapIndentRef = useRef(softWrapIndent);
  softWrapIndentRef.current = softWrapIndent;
  const toggleSoftWrapRef = useRef(() => {});
  toggleSoftWrapRef.current = () => setOpts({ softWrap: !softWrapRef.current });

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !ready || binary) return;
    return registerSoftWrapSurface(host, {
      enabled: () => softWrapRef.current,
      toggle: () => toggleSoftWrapRef.current(),
    });
  }, [ready, binary]);

  // Read when the views are built; toggling it later goes through `setSync`.
  const syncPanes = aligned || opts.syncScroll;
  const syncScroll = useRef(syncPanes);
  syncScroll.current = syncPanes;

  // (Re)build the CodeMirror views.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !attached || staticA === undefined || staticB === undefined || lang === null) return;
    const builtKey = inputKey.current;
    const typed = (s: Side) => edited[originOf(s, swapped)]?.toString();
    const stage = indexReady ? indexDoc : null;
    const stagedText = stage?.status.getState().text;
    const textA = typed("a") ?? attached.a?.text() ?? (indexSide === "a" ? stagedText : undefined) ?? staticA ?? "";
    const textB = typed("b") ?? attached.b?.text() ?? (indexSide === "b" ? stagedText : undefined) ?? staticB ?? "";
    const prev = viewsRef.current;
    const carry =
      prev?.key === builtKey && prev.unifiedOnLeft !== unifiedOnLeft
        ? (() => {
            const side = prev.a ? focusedSide.current : mainSide(prev);
            const view = side === "a" && prev.a ? prev.a : prev.b;
            const head = view.state.selection.main.head;
            const line = view.state.doc.lineAt(head);
            return {
              side: originOf(side, false),
              line: line.number - 1,
              col: head - line.from,
              focused: view.hasFocus,
            };
          })()
        : null;
    const scrollTop =
      prev && !carry
        ? prev.merge && !prev.panes
          ? (prev.merge.dom as HTMLElement).scrollTop
          : prev.b.scrollDOM.scrollTop
        : null;
    prev?.destroy();
    host.textContent = "";
    const listener = (side: Side, primary = true) =>
      EditorView.updateListener.of((u) => {
        if (primary && (u.selectionSet || u.docChanged)) updateChunkInfo(u.docChanged);
        else if (primary && (u.heightChanged || u.geometryChanged)) reportChunks(u.view);
        else if (side === indexSide && u.docChanged) queueMicrotask(() => updateChunkInfo());
        if (u.selectionSet && u.view.hasFocus) {
          const head = u.state.selection.main.head;
          const line = u.state.doc.lineAt(head);
          rememberDiffCaret(inputKey.current, line.number - 1, head - line.from, originOf(side, swapped));
        }
      });
    const findWatch = (s: Side) => EditorView.updateListener.of((u) => findWatchers.current[s].forEach((fn) => fn(u)));
    /** Keeps what the user typed into an editable text side for the next rebuild (options, Swap Sides). */
    const keepEdits = (s: Side) =>
      isEditableText(s === "a" ? left : right) || (s === clipboardTarget && selectionEdit)
        ? EditorView.updateListener.of((u) => {
            if (u.docChanged) edited[originOf(s, swapped)] = u.state.doc;
          })
        : [];
    const focusTracker = (side: "a" | "b") =>
      EditorView.domEventHandlers({
        focus: () => {
          focusedSide.current = side;
        },
        mousedown: (event, view) => {
          if (
            view.hasFocus ||
            event.button !== 0 ||
            event.detail !== 1 ||
            event.shiftKey ||
            event.altKey ||
            event.metaKey ||
            event.ctrlKey ||
            !view.contentDOM.contains(event.target as Node)
          )
            return false;
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos === null) return false;
          // WebKit may scroll to the old DOM selection on focus. Place the caret first so
          // the default mouse handler measures the same position before and after focusing.
          view.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
          view.focus();
          return false;
        },
      });
    const collapseUnchanged = opts.collapse ? { margin: 4, minSize: 6 } : undefined;
    const diffConfig = ideaDiffConfig(opts.ignore, opts.highlight);
    // One side alone has no words to compare: IDEA tints its lines, without fragments.
    const highlightChanges = opts.highlight !== "lines" && opts.highlight !== "none" && !single;
    const side = (
      att: DocumentAttachment | null,
      editable: boolean,
      notes: "left" | "right",
      key: Side,
    ): Extension[] => [
      viewState ? keepViewState(viewState, key) : [],
      stage && key === indexSide ? stage.extension() : [],
      stage && key === indexSide
        ? EditorView.contentAttributes.of({ "aria-label": tx(sideLabel(key === "a" ? left : right)) })
        : [],
      // The left pane of a side-by-side diff has its line numbers next to the divider, as in IDEA.
      viewerBase({
        readOnly: !editable,
        findBar: true,
        lineNumbers: viewMode === "split" ? (notes === "left" ? "after" : true) : single,
        path: att?.path ?? path,
        fontZoom: currentDiffSurfaceFontZoom(fontZoomKey),
      }),
      revealDiffPosition.of(revealPos),
      collapseUnchanged ? collapsedDiffLines() : [],
      changedRanges,
      wrapSlot.of(codeSoftWraps(softWrapRef.current, softWrapIndentRef.current)),
      appearanceSlot.of(appearanceRef.current),
      breadcrumbsSlot.of(diffBreadcrumbs(att?.path, breadcrumbsRef.current)),
      // Esc closes the find bar before it collapses the selection (a found match); open popups go first.
      Prec.high(keymap.of([{ key: "Escape", run: (view) => findEscape.current(view) }])),
      lang,
      blameSlot(),
      att?.extension ?? [],
      key === clipboardTarget ? selectionExtension : [],
      // The file's open document: quick docs and ⌘/Ctrl-click navigation, as in its editor.
      att ? [diffSideExtensions(att.context()), documentTooltips] : [],
      // Editable panes edit the document as its editor does: completion, live templates…
      att && editable ? diffEditSideExtensions(att.context()) : [],
      !att && (key === "a" ? left : right).type === "rev" ? revisionSideExtensions(toWorkingCopy) : [],
      editable ? [stage && key === indexSide ? [] : editableExtensions(), embeddedEditorExtensions(path)] : [],
      diffAnnotations(
        (data.annotations ?? []).filter((n) => n.side === notes),
        styles,
      ),
      contribs.map((c) => c.extensions?.({ side: notes, unified: viewMode !== "split" }) ?? []),
    ];
    let views: Views;
    // Committing the last hunk removes the file from status. Swap just the gutter so the
    // panes keep their selections, expanded lines and scroll positions.
    const gutterSlot = new Compartment();
    let gutterControls: (enabled: boolean) => Extension;
    const applyIndexChange = (chunk: Chunk, from: Side): boolean => {
      if (!stage || (!canStageIndex && !canUnstage) || (canUnstage && from === "b")) return false;
      const revert = indexSide === "a" && from === "a";
      if (revert && !canRevert) return false;
      if (editingIndex.current || viewsRef.current !== views || inputKey.current !== builtKey) return false;
      if (!getChunks(views.b.state)?.chunks.includes(chunk)) return false;
      const a = displayedDoc(views, "a");
      const b = displayedDoc(views, "b");
      const index = stage.status.getState().base;
      if (!index || stage.status.getState().closing) return false;
      const displayed = indexSide === "a" ? a : b;
      editingIndex.current = true;
      setBusy(true);
      const title = revert ? "Revert Change" : indexSide === "b" ? "Unstage Change" : "Stage Change (git add hunk)";
      void runOp(
        title,
        async () => {
          if (revert) {
            const current = await call(commands.vcsStagedText(stage.path));
            if (current?.version !== index.version || viewsRef.current !== views || views.b.state.doc !== b)
              throw staleDiff();
            requireDisplayedText(stage.status.getState().text, displayed);
            requireDisplayedText(attached.b?.text() ?? null, b);
            views.b.dispatch({ changes: transferChunk(chunk, "a", a, b), userEvent: "revert" });
            return;
          }
          if (from === "a") requireDisplayedText(await readDiffSide(path, left), a);
          else requireDisplayedText(attached.b?.text() ?? null, b);
          const current = stage.status.getState();
          if (current.base?.version !== index.version || current.closing || viewsRef.current !== views)
            throw staleDiff();
          requireDisplayedText(current.text, displayed);
          const source = from === "a" ? a : b;
          const chunkSource = unifiedOnLeft ? opposite(from) : from;
          if (stage.dirty) stage.edit(transferChunk(chunk, chunkSource, source, displayed));
          else await writeIndexChunk(stage.path, index, chunk, chunkSource, source);
        },
        { refresh: !revert },
      ).finally(() => {
        editingIndex.current = false;
        setBusy(false);
        void stage.reload();
        if (viewsRef.current === views && inputKey.current === builtKey) void reloadRef.current();
      });
      return true;
    };
    const indexButton = canStageIndex || canUnstage;
    const indexSource = indexSide === "b" ? "a" : "b";
    const indexControls = (pane: Side) =>
      indexButton && (viewMode === "unified" ? pane === "b" : pane === indexSource)
        ? hunkButtons(pane, (chunk) => ({
            label: indexSide === "b" ? "Unstage Change" : "Stage Change (git add hunk)",
            icon: indexSource === "a" ? "diff-arrow-right" : "diff-arrow-left",
            run: () => void applyIndexChange(chunk, indexSource),
          }))
        : [];
    if (viewMode === "split") {
      let merge: MergeView | null = null;
      const apply = (i: number, source: Side, append = false) => {
        const chunk = merge?.chunks[i];
        if (!merge || !chunk) return;
        if (indexSide) applyIndexChange(chunk, source);
        else if (!append || !appendChunk(merge, i, source)) applyChunk(merge, i, source);
      };
      // Every split diff but a fitted block scrolls its panes themselves: a content-tall
      // pane would render its horizontal scrollbar at the content's end, out of reach
      // until the diff is scrolled there. The padded panes copy their scroll instead.
      const panes: DiffPanes | null = fit
        ? null
        : aligned
          ? new PaddedPanes(syncScroll.current)
          : new UnalignedPanes({ sync: syncScroll.current });
      // The arrows sit in the gutter of the pane they copy from, so the bands between the panes
      // stay clear and the working copy's gutter keeps its inclusion checkboxes.
      const applyControls = (source: Side) =>
        panes && (source === "a" ? canRevert : canReplaceA)
          ? hunkButtons(source, (chunk) => ({
              label: source === "b" ? APPLY_LEFT : canReplaceA ? APPLY_RIGHT : "Revert Change",
              icon: source === "a" ? "diff-arrow-right" : "diff-arrow-left",
              run: (append) => {
                const index = merge?.chunks.indexOf(chunk) ?? -1;
                if (index >= 0) apply(index, source, append);
              },
              appendIcon:
                indexSide || !isAppendable(chunk)
                  ? undefined
                  : source === "a"
                    ? "diff-arrow-right-down"
                    : "diff-arrow-left-down",
            }))
          : [];
      // IDEA's colouring: lines by chunk type, carried into the gutters, and typed word highlights.
      const colours = [
        changedLineGutters,
        highlightChanges ? diffWords : [],
        opts.highlight !== "none" ? movedCodeHighlights(highlightChanges) : [],
      ];
      gutterControls = (enabled) =>
        enabled
          ? inclusionGutter(path, () => merge?.a.state.doc ?? diffDocument(textA), setFileInclusion)
          : canRevert
            ? hoverRevert((_v, i) => apply(i, "a"))
            : [];
      const mv = new MergeView({
        a: {
          doc: textA,
          extensions: [
            side(attached.a, editableA, "left", "a"),
            colours,
            // A fitted block's shared overview lane lives on `CombinedDiffView`'s scroller.
            fit ? [] : diffOverview("split"),
            panes?.extension ?? [],
            focusTracker("a"),
            findWatch("a"),
            listener("a", false),
            keepEdits("a"),
            indexControls("a"),
            applyControls("a"),
            canReplaceA ? hoverRevert((_v, i) => merge && applyChunk(merge, i, "b")) : [],
          ],
        },
        b: {
          doc: textB,
          extensions: [
            indexControls("b"),
            applyControls("b"),
            side(attached.b, editableB, "right", "b"),
            colours,
            fit ? [] : diffOverview("split"),
            panes?.extension ?? [],
            listener("b"),
            focusTracker("b"),
            findWatch("b"),
            keepEdits("b"),
            gutterSlot.of(gutterControls(includable)),
          ],
        },
        parent: host,
        // Panes that scroll themselves have the arrows in their gutters.
        revertControls: panes ? undefined : canRevert ? "a-to-b" : canReplaceA ? "b-to-a" : undefined,
        renderRevertControl:
          !panes && (canReplaceA || canRevert)
            ? arrowControls(() => merge, { toA: canReplaceA, toB: canRevert, appends: !indexSide }, apply)
            : undefined,
        // Words are highlighted by type (`diffWords`), and gutters tinted instead of a change bar.
        highlightChanges: false,
        gutter: false,
        collapseUnchanged,
        diffConfig,
      });
      merge = mv;
      panes?.attach(mv);
      // The left side's document moved on (the host read its revision again): the count and the
      // include-in-commit gutter's base follow it.
      const stop = attached.a?.subscribeExternalChanges(() =>
        queueMicrotask(() => {
          if (merge !== mv) return;
          updateChunkInfo(true);
          mv.b.dispatch({ effects: inclusionBaseChanged.of(null) });
        }),
      );
      views = {
        key: builtKey,
        unifiedOnLeft: false,
        a: mv.a,
        b: mv.b,
        merge: mv,
        panes,
        destroy: () => {
          stop?.();
          merge = null;
          panes?.destroy();
          mv.destroy();
        },
      };
      if (scrollTop != null)
        requestAnimationFrame(() => {
          // A fitted block scrolls on the merge view; the panes scroll themselves.
          if (!panes) (mv.dom as HTMLElement).scrollTop = scrollTop;
          else mv.b.scrollDOM.scrollTop = scrollTop;
        });
    } else {
      const main = unifiedOnLeft ? "a" : "b";
      const revert = canRevert
        ? (chunk: Chunk) => {
            if (indexSide) applyIndexChange(chunk, "a");
            else revertUnifiedChunk(view, chunk);
          }
        : undefined;
      gutterControls = (enabled) =>
        enabled
          ? [inclusionGutter(path, (v) => getOriginalDoc(v.state), setFileInclusion, revert), unifiedCommitSelection]
          : revert
            ? unifiedRevertGutter(revert)
            : [];
      const view: EditorView = new EditorView({
        doc: unifiedOnLeft ? textA : textB,
        parent: host,
        extensions: [
          side(
            unifiedOnLeft ? attached.a : attached.b,
            unifiedOnLeft ? editableA : editableB,
            originOf(main, false),
            main,
          ),
          fit ? [] : diffOverview("unified", unifiedOnLeft),
          listener(main),
          focusTracker(main),
          findWatch(main),
          keepEdits(main),
          single ? [] : unifiedLineNumbers(unifiedOnLeft),
          indexControls("b"),
          gutterSlot.of(gutterControls(includable)),
          highlightChanges ? diffWords : [],
          unifiedChunkRows(unifiedOnLeft, highlightChanges),
          unifiedMergeView({
            original: unifiedOnLeft ? textB : textA,
            highlightChanges,
            // `unifiedChunkRows` draws the other side's rows and the change gutter.
            gutter: false,
            syntaxHighlightDeletions: false,
            mergeControls: false,
            collapseUnchanged,
            diffConfig,
          }),
        ],
      });
      const updateOriginal = (changes: ChangeSet) => {
        view.dispatch({ effects: [originalDocChangeEffect(view.state, changes), inclusionBaseChanged.of(null)] });
        updateChunkInfo(true);
      };
      const stop = unifiedOnLeft
        ? attached.b?.subscribeExternalChanges(updateOriginal)
        : indexSide === "a"
          ? stage?.subscribeChanges(updateOriginal)
          : attached.a?.subscribeExternalChanges(updateOriginal);
      views = {
        key: builtKey,
        unifiedOnLeft,
        a: null,
        b: view,
        merge: null,
        panes: null,
        destroy: () => {
          if (stop) stop();
          view.destroy();
        },
      };
      if (scrollTop != null) requestAnimationFrame(() => (view.scrollDOM.scrollTop = scrollTop));
    }
    let showingInclusion = includable;
    views.setIncludable = (enabled) => {
      if (enabled === showingInclusion) return;
      showingInclusion = enabled;
      views.b.dispatch({ effects: gutterSlot.reconfigure(gutterControls(enabled)) });
      exposeHunkButtons(views.b);
    };
    if (indexSide) views.applyIndexChange = applyIndexChange;
    if (indexButton || includable || (viewMode === "unified" && canRevert)) {
      if (views.a) exposeHunkButtons(views.a);
      exposeHunkButtons(views.b);
    }
    // The labels and the find bar above side-by-side panes start the right side where its pane
    // does, wherever the divider (dragged, see UnalignedPanes) and the window put it.
    const root = rootRef.current;
    if (root && typeof ResizeObserver !== "undefined") {
      const paneB = views.b.dom;
      const align = () => {
        scheduleAlign(() => {
          if (!root.isConnected) return null;
          const icons = paneB.querySelector<HTMLElement>(".cm-include-gutter");
          const rootRect = root.getBoundingClientRect();
          const scale = rootRect.width / root.offsetWidth || 1;
          const paneLeft = paneB.getBoundingClientRect().left;
          const iconLeft = icons?.getBoundingClientRect().left;
          return () => {
            if (!root.isConnected) return;
            if (views.a) root.style.setProperty("--diff-b-start", `${(paneLeft - rootRect.left) / scale}px`);
            if (icons && iconLeft !== undefined)
              root.style.setProperty("--diff-icon-start", `${(iconLeft - paneLeft) / scale}px`);
          };
        });
      };
      const observer = new ResizeObserver(align);
      observer.observe(root);
      observer.observe(paneB);
      const gutters = paneB.querySelector(".cm-gutters");
      if (gutters) observer.observe(gutters);
      align();
      const destroyPanes = views.destroy;
      views.destroy = () => {
        observer.disconnect();
        root.style.removeProperty("--diff-b-start");
        root.style.removeProperty("--diff-icon-start");
        destroyPanes();
      };
    }
    if (viewState && !carry) {
      if (views.a) restoreViewState(viewState, "a", views.a);
      restoreViewState(viewState, views.a ? "b" : mainSide(views), views.b);
    }
    viewsRef.current = views;
    const built = viewerHost(views, dataRef.current, viewMode, () => focusedSide.current);
    const detach = contribs.map((c) => c.attach?.(built));
    const destroyViews = views.destroy;
    views.destroy = () => {
      detach.forEach((d) => d?.());
      destroyViews();
    };
    viewerRef.current = built;
    if (carry) {
      const at = built.locate(carry.side, carry.line);
      if (at) {
        const line = at.pane.view.state.doc.line(at.line + 1);
        revealPos(at.pane.view, line.from + Math.min(line.length, carry.col));
        if (carry.focused) at.pane.view.focus();
      }
    }
    setViewer(built);
    setViewsGen((g) => g + 1);
    requestAnimationFrame(() => updateChunkInfo());
    // The request by content, not identity: a host that rebuilds an equal request on each render
    // (the Commit preview on every status refresh) keeps the views, with their caret and selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    contribs,
    attached,
    staticA,
    staticB,
    lang,
    viewMode,
    single,
    fit,
    aligned,
    opts.collapse,
    opts.ignore,
    opts.highlight,
    wrapSlot,
    appearanceSlot,
    breadcrumbsSlot,
    editableA,
    editableB,
    selectionExtension,
    canRevert,
    canReplaceA,
    canStageIndex,
    canUnstage,
    updateChunkInfo,
    annotationsKey,
    indexSide,
    indexDoc,
    indexReady,
    unifiedOnLeft,
    sidesKey,
    swapped,
    viewState,
    fontZoomKey,
  ]);

  useEffect(() => viewsRef.current?.setIncludable?.(includable), [includable]);

  useEffect(() => {
    const views = viewsRef.current;
    if (!views) return;
    // Padded panes (an aligned split) re-insert MergeView's alignment spacers on their next measure,
    // after the wrap reflow, so a scroll snapshot drifts: anchor each pane to its visible line and
    // re-apply once the spacers land. Unaligned panes have no spacers; a fitted block has no scroller.
    const panes = views.panes instanceof PaddedPanes ? views.panes : null;
    const anchorFor = (view: EditorView) => {
      const top = view.scrollDOM.getBoundingClientRect().top;
      const block = view.lineBlockAtHeight(Math.max(0, top - view.documentTop));
      return EditorView.scrollIntoView(block.from, { y: "start", yMargin: block.top + view.documentTop - top });
    };
    const anchors = panes ? { a: views.a ? anchorFor(views.a) : null, b: anchorFor(views.b) } : null;
    // The re-anchored right pane leads the sync: the left pane's delayed reflow follows it rather than
    // being read as a user scroll that pulls the right pane back to where it was.
    if (anchors) panes?.leadScroll("b");
    for (const view of [views.a, views.b]) {
      if (!view) continue;
      const anchor = anchors ? (view === views.a ? anchors.a : anchors.b) : view.scrollSnapshot();
      view.dispatch({
        effects: [wrapSlot.reconfigure(codeSoftWraps(softWrap, softWrapIndent)), ...(anchor ? [anchor] : [])],
      });
    }
    // MergeView inserts alignment spacers on its next measure, after the panes have reflowed.
    if (anchors) {
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (viewsRef.current !== views) return;
          panes?.leadScroll("b");
          if (views.a && anchors.a) views.a.dispatch({ effects: anchors.a });
          views.b.dispatch({ effects: anchors.b });
        });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [softWrap, softWrapIndent, wrapSlot, fit]);

  useEffect(() => {
    const views = viewsRef.current;
    if (!views) return;
    for (const view of [views.a, views.b]) {
      if (view) view.dispatch({ effects: appearanceSlot.reconfigure(appearanceRef.current) });
    }
  }, [opts.showWhitespaces, opts.showLineNumbers, opts.showIndentGuides, appearanceSlot]);

  useEffect(() => {
    const views = viewsRef.current;
    if (!views) return;
    if (views.a)
      views.a.dispatch({ effects: breadcrumbsSlot.reconfigure(diffBreadcrumbs(attached?.a?.path, opts.breadcrumbs)) });
    const path = (views.unifiedOnLeft ? attached?.a : attached?.b)?.path;
    views.b.dispatch({ effects: breadcrumbsSlot.reconfigure(diffBreadcrumbs(path, opts.breadcrumbs)) });
  }, [opts.breadcrumbs, attached, breadcrumbsSlot]);

  useEffect(() => viewsRef.current?.panes?.setSync(syncPanes), [syncPanes]);

  useEffect(() => {
    const views = viewsRef.current;
    if (views) applyDiffFontZoom([views.a, views.b], fontZoom);
  }, [fontZoom, viewsGen]);

  // The editor area focuses the tab's host (`[data-editor-focus]`), e.g. after F7 opened the next
  // file: hand that focus on to the diff, so its keymap and Jump to Source apply right away.
  useLayoutEffect(() => {
    // The blocks of an all-in-one diff share one tab: none takes its focus.
    const host = fit || !shown ? null : rootRef.current?.closest<HTMLElement>("[data-editor-focus]");
    const views = viewsRef.current;
    if (!host || !views) return;
    const forward = () => (focusedSide.current === "a" && views.a ? views.a : views.b).focus();
    const onFocus = (e: FocusEvent) => {
      if (e.target === host) forward();
    };
    host.addEventListener("focus", onFocus);
    if (document.activeElement === host) forward();
    return () => host.removeEventListener("focus", onFocus);
  }, [viewsGen, fit, shown]);

  useEffect(
    () => () => {
      viewsRef.current?.destroy();
      viewsRef.current = null;
    },
    [],
  );

  // Reveal the requested line (or the first / last difference) once per request. Without either,
  // a diff opens at its first difference, as IDEA's does; of the all-in-one diff's blocks, only the
  // one it opened at.
  const revealed = useRef<string | null>(null);
  const reveal =
    data.reveal ?? (data.line == null && (onFirstChangeShown || (!fit && !viewState)) ? "first" : undefined);
  const revealKey =
    data.line == null && !reveal ? null : `${input.key}:${data.line}:${data.col}:${data.lineSide}:${reveal}`;
  useEffect(() => {
    let v = viewsRef.current?.b;
    if (!v || revealKey === null || revealed.current === revealKey || !ready) return;
    revealed.current = revealKey;
    let at: number | undefined;
    if (data.line != null) {
      let line = data.line;
      const found = viewerRef.current?.locate(data.lineSide === "left" ? "left" : "right", line);
      if (found) [v, line] = [found.pane.view, found.line];
      const target = v.state.doc.line(Math.min(v.state.doc.lines, Math.max(1, line + 1)));
      at = target.from + Math.min(data.col ?? 0, target.length);
    } else {
      const chunks = getChunks(v.state)?.chunks ?? [];
      at = (reveal === "last" ? chunks[chunks.length - 1] : chunks[0])?.fromB;
    }
    if (at === undefined) return;
    if (data.line != null) revealPos(v, at);
    else v.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
    if (!data.reveal && data.line == null) onFirstChangeShown?.();
    // A block of the all-in-one diff is scrolled by its host: the lines below the ones drawn have
    // estimated heights, so the first scroll falls short. Scroll again until the change is drawn in view.
    if (fit && data.line == null) {
      const view = v;
      const settle = (tries: number) =>
        requestAnimationFrame(() => {
          if (!view.dom.isConnected || tries === 0) return;
          const at_ = Math.min(at!, view.state.doc.length);
          const c = view.coordsAtPos(at_);
          if (c && c.top >= 0 && c.bottom <= window.innerHeight) return;
          view.dispatch({ effects: EditorView.scrollIntoView(at_, { y: "center" }) });
          settle(tries - 1);
        });
      settle(5);
    }
    // Keep keyboard navigation in the revealed pane after moving to another file.
    if (data.reveal || v === viewsRef.current?.a) v.focus();
    updateChunkInfo();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- shown once per request, whoever asks
  }, [ready, statics, revealKey, data.line, data.col, data.lineSide, data.reveal, reveal, updateChunkInfo]);

  // IDEA: past the last (first) difference F7 (Shift+F7) first hints, then moves along the chain.
  const [navHint, setNavHint] = useState<string | null>(null);
  const pendingFile = useRef<0 | 1 | -1>(0);
  /** Stops a Next / Previous Difference scroll of a single scroller that is still under way. */
  const stopJump = useRef(() => {});
  const readyRef = useRef(false);
  readyRef.current = (ready && !binary && !error && !!viewsRef.current) || !!binary || !!error;
  const shownTextRef = useRef<DiffBlockHandle["text"]>(() => undefined);
  shownTextRef.current = () => (binary || error ? null : ready ? viewsRef.current?.b.state.doc.toString() : undefined);

  useEffect(() => {
    if (binary || error) onChunksChangeRef.current?.([], true, true);
  }, [binary, error]);

  const scrollFittedPos = useCallback(
    (view: EditorView, pos: number) => {
      const scroller = fitScroller?.current;
      stopJump.current();
      stopJump.current = () => {};
      if (!scroller) {
        view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
        return;
      }
      const aim = () => {
        const scrollerRect = scroller.getBoundingClientRect();
        if (scrollerRect.height <= 0) {
          view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
          return;
        }
        const blockEl = view.dom.closest<HTMLElement>("[data-combined-block]");
        const slotEl = view.dom.closest<HTMLElement>("[data-index]");
        const headerH =
          blockEl?.querySelector<HTMLElement>("[data-combined-header]")?.getBoundingClientRect().height ?? 0;
        const clamped = Math.min(Math.max(0, pos), view.state.doc.length);
        const coords = view.coordsAtPos(clamped);
        const top = coords
          ? coords.top - scrollerRect.top + scroller.scrollTop
          : view.documentTop - scrollerRect.top + scroller.scrollTop + view.lineBlockAt(clamped).top;
        const lineH = coords ? Math.max(coords.bottom - coords.top, view.defaultLineHeight) : view.defaultLineHeight;
        const visibleH = Math.max(lineH, scroller.clientHeight - headerH);
        const blockTop = slotEl ? Number.parseFloat(slotEl.style.top) || 0 : 0;
        const centered = Math.round(top - headerH - visibleH / 2 + lineH / 2);
        const targetTop = Math.max(blockTop, centered, 0);
        scroller.scrollTo({ top: targetTop, behavior: "instant" });
        scroller.dispatchEvent(new Event("scroll"));
      };
      aim();
      let stopped = false;
      let frame = 0;
      const stopOnInput = () => {
        stopped = true;
        cancelAnimationFrame(frame);
        for (const type of ["wheel", "pointerdown", "touchstart"] as const)
          scroller.removeEventListener(type, stopOnInput);
      };
      for (const type of ["wheel", "pointerdown", "touchstart"] as const)
        scroller.addEventListener(type, stopOnInput, { passive: true });
      const settle = (tries: number) => {
        frame = requestAnimationFrame(() => {
          if (stopped || !view.dom.isConnected || tries <= 0) {
            stopOnInput();
            return;
          }
          const scrollerRect = scroller.getBoundingClientRect();
          if (scrollerRect.height <= 0) {
            stopOnInput();
            return;
          }
          const blockEl = view.dom.closest<HTMLElement>("[data-combined-block]");
          const headerH =
            blockEl?.querySelector<HTMLElement>("[data-combined-header]")?.getBoundingClientRect().height ?? 0;
          const clamped = Math.min(Math.max(0, pos), view.state.doc.length);
          const coords = view.coordsAtPos(clamped);
          if (coords && coords.top >= scrollerRect.top + headerH + 2 && coords.bottom <= scrollerRect.bottom - 2) {
            stopOnInput();
            return;
          }
          aim();
          settle(tries - 1);
        });
      };
      settle(6);
      stopJump.current = stopOnInput;
    },
    [fitScroller],
  );

  const jumpToChunk = useCallback(
    (target: "first" | "last" | number, opts?: { focus?: boolean }): boolean => {
      const views = viewsRef.current;
      if (!views) return false;
      const v = views.b;
      const chunks = getChunks(v.state)?.chunks ?? [];
      if (!chunks.length) return false;
      const index =
        target === "first"
          ? 0
          : target === "last"
            ? chunks.length - 1
            : Math.min(chunks.length - 1, Math.max(0, target));
      const chunk = chunks[index];
      if (!chunk) return false;
      const pos = Math.min(chunk.fromB, v.state.doc.length);
      focusedSide.current = "b";
      v.dispatch({ selection: { anchor: pos }, userEvent: "select.byChunk" });
      if (views.a) {
        views.a.dispatch({ selection: { anchor: Math.min(chunk.fromA, views.a.state.doc.length) } });
      }
      if (opts?.focus) v.contentDOM.focus({ preventScroll: true });
      scrollFittedPos(v, pos);
      updateChunkInfo();
      return true;
    },
    [scrollFittedPos, updateChunkInfo],
  );

  const stepBlock = useCallback(
    (dir: 1 | -1, opts?: { fromViewport?: boolean }): boolean => {
      const views = viewsRef.current;
      if (!views) return false;
      const v = focusedSide.current === "a" && views.a ? views.a : views.b;
      const onA = v !== views.b;
      const chunks = getChunks(v.state)?.chunks ?? [];
      if (!chunks.length) return false;
      const start = (c: Chunk) => Math.min(onA ? c.fromA : c.fromB, v.state.doc.length);
      let targetChunk: Chunk | undefined;
      const scroller = fitScroller?.current;
      if (opts?.fromViewport && scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        if (scrollerRect.height > 0) {
          const blockEl = v.dom.closest<HTMLElement>("[data-combined-block]");
          const headerH =
            blockEl?.querySelector<HTMLElement>("[data-combined-header]")?.getBoundingClientRect().height ?? 0;
          const chunkY = (c: Chunk) => {
            const pos = start(c);
            const coords = v.coordsAtPos(pos);
            return coords ? coords.top : v.documentTop + v.lineBlockAt(pos).top;
          };
          if (dir === 1) {
            targetChunk = chunks.find((c) => chunkY(c) >= scrollerRect.top + headerH + 4);
          } else {
            for (let i = chunks.length - 1; i >= 0; i--) {
              if (chunkY(chunks[i]!) <= scrollerRect.bottom - 4) {
                targetChunk = chunks[i]!;
                break;
              }
            }
          }
        } else {
          targetChunk = dir === 1 ? chunks[0] : chunks[chunks.length - 1];
        }
      } else {
        targetChunk = chunkFromCaret(v, onA, dir);
      }
      if (!targetChunk) return false;
      const pos = start(targetChunk);
      v.dispatch({ selection: { anchor: pos }, userEvent: "select.byChunk" });
      if (v !== views.b) {
        views.b.dispatch({ selection: { anchor: Math.min(targetChunk.fromB, views.b.state.doc.length) } });
      }
      v.contentDOM.focus({ preventScroll: true });
      scrollFittedPos(v, pos);
      updateChunkInfo();
      return true;
    },
    [fitScroller, scrollFittedPos, updateChunkInfo],
  );

  const blockHandleRef = useRef<DiffBlockHandle>({
    step: (dir, opts) => stepBlock(dir, opts),
    jumpToChunk: (target, opts) => jumpToChunk(target, opts),
    hasFocus: () => !!viewsRef.current && (viewsRef.current.b.hasFocus || !!viewsRef.current.a?.hasFocus),
    isReady: () => readyRef.current,
    chunkCount: () => (viewsRef.current ? (getChunks(viewsRef.current.b.state)?.chunks.length ?? 0) : 0),
    text: () => shownTextRef.current(),
  });
  blockHandleRef.current.step = stepBlock;
  blockHandleRef.current.jumpToChunk = jumpToChunk;

  useLayoutEffect(() => {
    if (!onBlockHandle) return;
    onBlockHandle(blockHandleRef.current);
    return () => onBlockHandle(null);
  }, [onBlockHandle]);

  useEffect(() => () => stopJump.current(), []);
  const navigation = useRef<object | null>(null);
  useEffect(
    () => () => {
      navigation.current = null;
    },
    [data],
  );
  const openNeighbour = useCallback(
    async (dir: 1 | -1) => {
      if (navigation.current) return;
      const request = {};
      navigation.current = request;
      try {
        // The chain contains the original requests, even when the viewer reverses the sides.
        const neighbour = skipUnchangedFiles
          ? await changedChainNeighbour(input_, dir, opts.ignore)
          : chainNeighbour(input_, dir);
        if (navigation.current !== request || !neighbour) return;
        try {
          await indexDoc?.save();
        } catch {
          return; // A failed save keeps the staged draft in this diff.
        }
        if (navigation.current !== request) return;
        if (onNeighbour) onNeighbour(neighbour);
        else await openDiff(neighbour, { preview: true });
      } finally {
        if (navigation.current === request) navigation.current = null;
      }
    },
    [input_, opts.ignore, onNeighbour, indexDoc, skipUnchangedFiles],
  );
  useEffect(() => {
    if (!navHint) return;
    const t = setTimeout(() => setNavHint(null), 2500);
    return () => clearTimeout(t);
  }, [navHint]);

  const step = useCallback(
    (dir: 1 | -1) => {
      const views = viewsRef.current;
      if (!views) return;
      // Navigate in the focused pane of a side-by-side diff.
      const v = focusedSide.current === "a" && views.a ? views.a : views.b;
      const onA = v !== views.b;
      const target = chunkFromCaret(v, onA, dir);
      if (!target) {
        const neighbour = chainNeighbour(input_, dir);
        if (!neighbour) return;
        if (pendingFile.current === dir) {
          pendingFile.current = 0;
          setNavHint(null);
          void openNeighbour(dir);
        } else {
          pendingFile.current = dir;
          setNavHint(dir === 1 ? "Press again to go to the next file" : "Press again to go to the previous file");
        }
        return;
      }
      pendingFile.current = 0;
      setNavHint(null);
      const pos = Math.min(onA ? target.fromA : target.fromB, v.state.doc.length);
      // No scrollIntoView effect: it would cut off the smooth scroll below, which centres the caret.
      v.dispatch({ selection: { anchor: pos }, userEvent: "select.byChunk" });
      // CodeMirror draws the caret only in a focused editor, so a difference reached from
      // the toolbar, a menu or F7 pressed after those would move an invisible caret.
      v.focus();
      const scroll = (follow?: () => void) =>
        smoothScrollIntoView(v, pos, {
          scroller: views.merge && !views.panes ? views.merge.dom : v.scrollDOM,
          step: follow,
          smooth: !reducedMotion(),
        });
      stopJump.current();
      stopJump.current = () => {};
      if (views.panes) views.panes.lead(onA ? "a" : "b", scroll);
      else stopJump.current = scroll();
      if (v !== views.b) {
        // Mirror the caret into the right pane so the counter follows.
        views.b.dispatch({ selection: { anchor: Math.min(target.fromB, views.b.state.doc.length) } });
      }
      updateChunkInfo();
    },
    [updateChunkInfo, input_, openNeighbour],
  );

  // A file-backed side is the source; for a diff of revisions (Git Log, Compare) the
  // working copy of the path is, while it exists. Probed once per diff.
  const fileSource = sideFile(left, path) ?? sideFile(right, path);
  const [onDisk, setOnDisk] = useState<string | null>(null);
  useEffect(() => {
    // A virtual path (a plugin's text diff) names no file on disk.
    if (metadataLoading || gitlink || fileSource || isVirtualUri(path)) return;
    let alive = true;
    void call(commands.fsProbe(path)).then(
      () => alive && setOnDisk(path),
      () => alive && setOnDisk(null),
    );
    return () => {
      alive = false;
    };
  }, [path, fileSource, gitlink, metadataLoading]);
  const worktreeSource = onDisk === path ? path : null;
  const statusDir = useVcs((s) => s.status.some((f) => stripSlash(f.path) === stripSlash(path) && f.dir));
  const isDir = !gitlink && (statusDir || sourceIsDir === path);
  const source = gitlink || metadataLoading || isDir ? null : (fileSource ?? worktreeSource);

  const toWorkingCopy = useCallback(
    async (view: EditorView, offset: number): Promise<WorkingCopyTarget> => {
      const text = await readWorkingText(path);
      const target = text === null ? null : mapToWorkingCopy(view.state.doc, text, offset);
      return target ? { path, ...target } : { hint: "Cannot find this position in the current file" };
    },
    [path],
  );

  const jumpToSource = useCallback(() => {
    if (gitlink || metadataLoading || isDir) return;
    const views = viewsRef.current;
    const fileA = sideFile(left, path);
    const fileB = sideFile(right, path);
    const side = views?.a ? focusedSide.current : views?.unifiedOnLeft ? "a" : "b";
    const v = (side === "a" && views?.a) || views?.b;
    const own = side === "a" ? fileA : fileB;
    const file = own ?? fileB ?? fileA ?? worktreeSource;
    if (!file) return;
    const open = (line: number, col: number) => {
      void Promise.resolve(indexDoc?.save())
        .then(() => {
          onJumpToSource?.();
          return editorService().openFile(file, { selection: { line, col }, focus: true });
        })
        .catch(() => {}); // Keep the diff visible if its staged draft could not be saved.
    };
    if (!v) return open(0, 0);
    const head = v.state.selection.main.head;
    const at = v.state.doc.lineAt(head);
    if (own) return open(at.number - 1, head - at.from);
    // The pane shows another version of the file: follow the diff to the line there.
    const from = v.state.doc;
    const known =
      views && (file === fileB ? displayedDoc(views, "b") : file === fileA ? displayedDoc(views, "a") : undefined);
    void (known ? Promise.resolve(known.toString()) : readWorkingText(file)).then((text) => {
      if (text === null) return open(at.number - 1, head - at.from);
      const to = Text.of(text.split(/\r?\n/));
      const line = mapLine(Chunk.build(from, to, LINES), at.number - 1, from, to);
      open(line, to.line(line + 1).text === at.text ? head - at.from : 0);
    });
  }, [left, right, path, worktreeSource, onJumpToSource, indexDoc, gitlink, metadataLoading, isDir]);

  const currentChunk = (useFocusedPane = false, fallback = true): { chunk: Chunk; index: number } | undefined => {
    const views = viewsRef.current;
    const side = useFocusedPane && views?.a && focusedSide.current === "a" ? "a" : "b";
    const v = side === "a" ? views?.a : views?.b;
    if (!v) return undefined;
    const chunks = getChunks(v.state)?.chunks ?? [];
    const head = v.state.selection.main.head;
    const at = useFocusedPane
      ? chunkAt(chunks, side, head, v.state.doc.length)
      : chunks.findIndex((c) => c.fromB <= head && head <= Math.max(c.fromB, c.endB));
    const index = fallback ? Math.max(0, at) : at;
    const chunk = chunks[index];
    return chunk ? { chunk, index } : undefined;
  };

  const stageChunk = async () => {
    const views = viewsRef.current;
    const cur = currentChunk(!!indexSide);
    if (!views || !cur) return;
    if (views.applyIndexChange) {
      views.applyIndexChange(cur.chunk, "b");
      return;
    }
    setBusy(true);
    try {
      const aDoc = views.a?.state.doc ?? Text.of((attached?.a?.text() ?? statics?.a ?? "").split("\n"));
      const lines = chunkLines(cur.chunk, aDoc, views.b.state.doc);
      await saveAll();
      const [indexText, disk] = await Promise.all([call(commands.vcsFileAt(path, ":0")), readWorkingText(path)]);
      const hunks = await commands.vcsDiffHunks(indexText ?? "", disk ?? "");
      const leftIsIndex = isIndex(left);
      const indices = hunksOverlapping(hunks, {
        fromA: leftIsIndex ? lines.fromA : -1,
        toA: leftIsIndex ? lines.toA : -1,
        fromB: lines.fromB,
        toB: lines.toB,
      });
      if (!indices.length) {
        logConsole("info", "Nothing to stage for this change");
        return;
      }
      await runOp(tx`Stage hunk of ${path}`, () => call(commands.vcsStageHunks(path, indices)));
      await refreshNow();
    } finally {
      setBusy(false);
    }
  };

  // Find (⌘F / ⌘R / ⌘G): each side has the editor's find bar, with its own query and options, as in IDEA.
  const [find, setFind] = useState<Partial<Record<Side, { replace: boolean; seq: number }>>>({});
  const findWatchers = useRef<Record<Side, Set<ViewUpdateFn>>>({ a: new Set(), b: new Set() });
  const findEscape = useRef<(view: EditorView) => boolean>(() => false);
  const findOpen = useRef<Record<Side, boolean>>({ a: false, b: false });
  /** The bars' Search In Changes, kept while this diff is open. */
  const searchInChanges = useRef<Record<Side, boolean>>({ a: false, b: false });
  const findId = useId();
  const viewOf = (s: Side) => (s === "a" && viewsRef.current?.a) || viewsRef.current?.b || null;
  const findTargets = useMemo<Record<Side, FindTarget>>(() => {
    const target = (s: Side): FindTarget => ({
      id: `diff:${findId}:${s}`,
      view: () => (s === "a" && viewsRef.current?.a) || viewsRef.current?.b || null,
      watch(fn) {
        // The unified viewer's one editor reports as its main side.
        const views = viewsRef.current;
        const set = findWatchers.current[!views || views.a ? s : mainSide(views)];
        set.add(fn);
        return () => void set.delete(fn);
      },
      isOpen: () => findOpen.current[s],
      inChanges: {
        get: () => searchInChanges.current[s],
        set: (on) => void (searchInChanges.current[s] = on),
      },
    });
    return { a: target("a"), b: target("b") };
  }, [findId]);
  const editableSide = (s: Side) => (s === "a" ? editableA : editableB);

  /** The side whose bar the keys use: in the unified viewer the bar shown, whichever side opened it. */
  const activeFindSide = (views: Views): Side => {
    if (views.a) return focusedSide.current;
    const main = mainSide(views);
    const other = main === "a" ? "b" : "a";
    return !findOpen.current[main] && findOpen.current[other] ? other : main;
  };
  const openFind = (replace: boolean) => {
    const views = viewsRef.current;
    if (!views) return;
    const s = activeFindSide(views);
    findOpen.current[s] = true;
    const withReplace = replace && editableSide(views.a ? s : mainSide(views));
    seedFind(findTargets[s], withReplace);
    setFind((f) => ({ ...f, [s]: { replace: withReplace, seq: (f[s]?.seq ?? 0) + 1 } }));
  };
  /** The sides whose bars show: the unified viewer has room and an editor for one. */
  const findBars: Side[] = (unifiedOnLeft ? (["a", "b"] as const) : (["b", "a"] as const)).filter((s) => find[s]);
  if (viewMode === "split") findBars.sort();
  else findBars.splice(1);
  const closeFind = (s: Side) => {
    // The unified viewer shows one bar; the other side's, open since it was side by side, goes with it.
    const closed: Side[] = viewsRef.current?.a ? [s] : ["a", "b"];
    for (const side of closed) findOpen.current[side] = false;
    setFind((f) => ({ ...f, ...Object.fromEntries(closed.map((side) => [side, undefined])) }));
    viewOf(s)?.focus();
  };
  findEscape.current = (view) => {
    const views = viewsRef.current;
    if (!views) return false;
    const s = views.a ? (view === views.a ? "a" : "b") : activeFindSide(views);
    if (!findOpen.current[s]) return false;
    closeFind(s);
    return true;
  };
  /** Select Opposite Diff Pane (⌃⇧⇥): the other side keeps its own caret, as in IDEA. */
  const focusOpposite = () => {
    const views = viewsRef.current;
    if (!views?.a) return false;
    (focusedSide.current === "a" ? views.b : views.a).focus();
    return true;
  };
  const close = () => {
    if (!onClose) return false;
    onClose();
    return true;
  };
  /** Show Diff in External Tool: the panes' text, or a saved file where a side is one. */
  const externalDiff = useWorkflowSettings((s) => s.externalDiff);
  const canExternal = externalDiff.enabled && !!externalDiff.path && !binary && !metadataLoading && !hasMachineRoute();
  const showInExternalTool = () => {
    const views = viewsRef.current;
    if (!views || !canExternal) return false;
    const remote = isRemoteWindow();
    const sideOf = async (s: Side) => {
      const side = s === "a" ? left : right;
      const att = s === "a" ? attached?.a : attached?.b;
      const file = sideFile(side, path);
      const name = baseName((side.type === "rev" && side.path) || file || path) || "content";
      if (file && att && !remote) {
        await att.save();
        return { path: file, text: null, name };
      }
      const doc = displayedDoc(views, s);
      return { path: null, text: doc.toString(), name };
    };
    void Promise.all([sideOf("a"), sideOf("b")])
      .then(([a, b]) => call(commands.diffExternalTool(a, b, diffTitle(data))))
      .catch((e) =>
        notifications().notify({
          group: "vcs",
          level: "error",
          title: "Cannot show diff in external tool",
          body: errorMessage(e),
        }),
      );
    return true;
  };
  /** Swap Sides: for diffs whose two sides the user picked (Compare Files, Clipboard, blank diff). */
  const canSwap = !!input_.swappable && !single;
  const swapSides = () => {
    if (!canSwap) return false;
    setSwappedFor(swapped ? null : input_);
    return true;
  };
  const clipboardFile = clipboardTarget === "a" ? attached?.a : attached?.b;
  const canApplyClipboard =
    !!input_.clipboard &&
    ready &&
    !binary &&
    (selectionEdit ? !selectionReadOnly : !!clipboardFile && !(clipboardTarget === "a" ? readOnlyA : readOnlyB));
  const applyClipboard = () => {
    const views = viewsRef.current;
    if (!views || !canApplyClipboard) return;
    const source = displayedDoc(views, opposite(clipboardTarget));
    const dest = displayedDoc(views, clipboardTarget);
    if (source.eq(dest)) return;
    if (!selectionEdit && clipboardFile && !clipboardFile.readOnly && clipboardFile.contents().eq(dest)) {
      clipboardFile.edit({ from: 0, to: dest.length, insert: source }, "input.clipboardDiff");
    } else if (selectionEdit) {
      const pane = views.a
        ? clipboardTarget === "a"
          ? views.a
          : views.b
        : clipboardTarget === mainSide(views)
          ? views.b
          : null;
      if (pane)
        pane.dispatch({ changes: { from: 0, to: dest.length, insert: source }, userEvent: "input.clipboardDiff" });
      else if (
        selectionAttachment &&
        !selectionAttachment.readOnly &&
        selectionAttachment.contents().toString() === selectionEdit.document
      ) {
        selectionAttachment.edit(
          { from: selectionEdit.from, to: selectionEdit.to, insert: source },
          "input.clipboardDiff",
        );
        // Rebuild the views: the original side of a unified view has no editable pane.
        edited.right = source;
        selectionEdit.document = selectionAttachment.contents().toString();
        selectionEdit.to = selectionEdit.from + source.length;
        setSwappedFor(null);
      } else warnStaleClipboard();
    } else warnStaleClipboard();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (isStrokeOf(e, "find.inFile")) openFind(false);
    else if (isStrokeOf(e, "find.replaceInFile")) openFind(true);
    else if (isStrokeOf(e, "find.next") || isStrokeOf(e, "find.previous")) {
      const views = viewsRef.current;
      if (!views || !searchAgain(findTargets[activeFindSide(views)], isStrokeOf(e, "find.next"))) openFind(false);
    } else if (e.key === "Escape" && (findOpen.current.a || findOpen.current.b))
      closeFind(findOpen.current[focusedSide.current] ? focusedSide.current : findOpen.current.a ? "a" : "b");
    // Esc that nothing in the diff took (find bar, selection, completion) closes its tab, as in IDEA.
    else if (!plainEscape(e) || isPopupOpen() || !close()) return;
    e.preventDefault();
    e.stopPropagation();
  };

  // Keep Find in the diff: the dialog would search the tab behind it, and Git Log would open Go to Ref.
  useEffect(() => {
    if (!data.embedded && !rootRef.current?.closest("[data-git-log]")) return;
    return registerKeyClaim((e, stroke) => {
      if (!(e.target instanceof Node) || !rootRef.current?.contains(e.target)) return false;
      return ["find.inFile", "find.replaceInFile", "find.next", "find.previous"].some((id) =>
        bindingsFor(id).some((b) => normalizeBinding(b) === stroke),
      );
    });
  }, [data.embedded]);

  /** ⌃⌘→ / ⌃⌘←: the change at the caret applied toward the other, editable side. */
  const applyChange = (source: "a" | "b") => {
    const views = viewsRef.current;
    if (views?.applyIndexChange) {
      const cur = currentChunk(true, false);
      return !!cur && views.applyIndexChange(cur.chunk, source);
    }
    const merge = views?.merge;
    if (!merge || !views.a || !(source === "a" ? editableB : editableA)) return false;
    const side = focusedSide.current;
    const view = side === "a" ? views.a : views.b;
    const index = chunkAt(merge.chunks, side, view.state.selection.main.head, view.state.doc.length);
    if (index < 0) return false;
    applyChunk(merge, index, source);
    return true;
  };
  const file = (dir: 1 | -1) => {
    void openNeighbour(dir);
  };
  const position = chainPosition(input_);
  const [filesAnchor, setFilesAnchor] = useState<HTMLElement | null>(null);
  const showChainFile = async (entry: DiffData) => {
    try {
      await indexDoc?.save();
    } catch {
      return; // A failed save keeps the staged draft in this diff.
    }
    const target = chainEntry(input_, entry);
    if (onNeighbour) onNeighbour(target);
    else await openDiff(target, { preview: true });
  };
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const showSync = viewMode === "split" && !aligned;
  const toggleSync = () => setOpts({ syncScroll: !opts.syncScroll });
  const toggleCollapse = () => setOpts({ collapse: !opts.collapse });
  const openHelp = () => void openExternalUrl("https://openidea.sh/en/guide/vcs#diff-viewer");
  /** The viewer settings menu, under the gear (`from`) or the start of the toolbar. */
  const showSettings = (from?: HTMLElement) => {
    const r = (from ?? toolbarRef.current)?.getBoundingClientRect();
    const placementItems = diffPlacementMenuItems({
      data: deletedOneSided ? input_ : data,
      beforeOpenWindow: async () => {
        await indexDoc?.save();
        const synced = await Promise.all([attached?.a?.flushDraft() ?? true, attached?.b?.flushDraft() ?? true]);
        return synced.every(Boolean);
      },
      onClose,
    });
    const actions: MenuItem[] = [];
    if (viewer && ready && !binary) {
      const focused = viewer.focusedPane();
      actions.push(...blameItems(viewer, focused));
      if (!actions.length) {
        const other = viewer.panes().find((p) => p.side !== focused.side);
        if (other) actions.push(...blameItems(viewer, other));
      }
    }
    actions.push(...placementItems);
    if (
      !placementItems.length &&
      !isReviewDiff(data) &&
      getAction("vcs.showDiffInNewWindow") &&
      auxiliaryWindow()?.kind !== "diff"
    ) {
      actions.push({
        id: "openDiffWindow",
        label: "Show Diff in Separate Window",
        icon: "move-to-window",
        run: () => {
          void Promise.resolve(indexDoc?.save())
            .then(() => executeAction("vcs.showDiffInNewWindow", deletedOneSided ? input_ : data))
            .catch(() => {});
        },
      });
    }

    // Follow the container queries, including when a fitted block has no toolbar of its own.
    const hidden = (selector: string) => {
      const control = toolbarRef.current?.querySelector(selector);
      return !control || getComputedStyle(control).display === "none";
    };
    const overflow: MenuItem[] = [];
    if (!single && hidden(`.${styles.viewerPicker}`)) {
      overflow.push({
        id: "viewer",
        label: "Viewer",
        submenu: VIEWER_OPTIONS.map(({ value, label }) => ({
          id: value,
          label,
          checked: viewMode === value,
          run: () => setOpts({ mode: value }),
        })),
      });
    }
    if (hidden(`.${styles.policyPicker}`)) {
      overflow.push(
        {
          id: "ignore",
          label: "Ignore",
          submenu: IGNORE_OPTIONS.map(({ value, label }) => ({
            id: value,
            label,
            checked: opts.ignore === value,
            run: () => setOpts({ ignore: value }),
          })),
        },
        {
          id: "highlight",
          label: "Highlight",
          submenu: HIGHLIGHT_OPTIONS.map(({ value, label }) => ({
            id: value,
            label,
            checked: opts.highlight === value,
            run: () => setOpts({ highlight: value }),
          })),
        },
      );
    }
    if (hidden(`.${styles.viewToggle}`)) {
      overflow.push({
        id: "collapse",
        label: "Collapse Unchanged Fragments",
        checked: opts.collapse,
        run: toggleCollapse,
      });
      if (showSync)
        overflow.push({ id: "sync", label: "Synchronize Scrolling", checked: opts.syncScroll, run: toggleSync });
    }
    showContextMenu({ x: r ? r.left + (from ? 0 : 8) : 120, y: r ? r.bottom : 120 }, [
      ...actions,
      ...(actions.length ? [{ kind: "separator" } as const] : []),
      {
        id: "whitespaces",
        label: "Show Whitespaces",
        checked: opts.showWhitespaces,
        run: () => setOpts({ showWhitespaces: !opts.showWhitespaces }),
      },
      {
        id: "lineNumbers",
        label: "Show Line Numbers",
        checked: opts.showLineNumbers,
        run: () => setOpts({ showLineNumbers: !opts.showLineNumbers }),
      },
      {
        id: "indentGuides",
        label: "Show Indent Guides",
        checked: opts.showIndentGuides,
        run: () => setOpts({ showIndentGuides: !opts.showIndentGuides }),
      },
      { id: "softWrap", label: "Soft-Wrap", checked: softWrap, run: () => setOpts({ softWrap: !softWrap }) },
      {
        id: "breadcrumbs",
        label: "Breadcrumbs",
        submenu: (
          [
            ["top", "Top"],
            ["bottom", "Bottom"],
            ["hidden", "Don't Show"],
          ] as const
        ).map(([breadcrumbs, label]) => ({
          id: `breadcrumbs-${breadcrumbs}`,
          label,
          checked: opts.breadcrumbs === breadcrumbs,
          run: () => setOpts({ breadcrumbs }),
        })),
      },
      {
        id: "align",
        label: "Align Changes In Side-by-Side Diff",
        checked: aligned,
        disabled: viewMode !== "split" || fit,
        run: () => setOpts({ alignChanges: !opts.alignChanges }),
      },
      ...(overflow.length ? [{ kind: "separator" } as const, ...overflow] : []),
      ...contribs.flatMap((c) => {
        const items = c.settingsItems?.() ?? [];
        return items.length ? [{ kind: "separator" } as const, ...items] : [];
      }),
      ...(fit ? [{ kind: "separator" } as const, { id: "help", label: "Help", run: openHelp }] : []),
    ]);
  };
  /** Annotate with Git Blame for a pane, by that side's own revision. */
  const blameItems = (viewer: DiffViewerHost, pane: DiffViewerPane) => {
    const target = diffBlamePane(viewer, pane);
    if (!target) return [];
    return [
      {
        label: annotationsShown(target.view) ? "Close Annotations" : annotateLabel(target.path),
        run: () => void toggleDiffBlame(target),
      },
    ];
  };
  /**
   * Find Usages for the symbol at `pos` of a pane, in that pane's own attached document:
   * the working copy's live document, or a revision's read-only `git-revision:` one (the
   * host searches it in the revision's text).
   */
  const findUsagesItems = (pane: DiffViewerPane | undefined, pos: number | null): MenuItem[] => {
    if (!pane || pos === null) return [];
    const attachment =
      viewMode === "split"
        ? pane.side === "left"
          ? attached?.a
          : attached?.b
        : unifiedOnLeft
          ? attached?.a
          : attached?.b;
    if (!attachment) return [];
    const line = pane.view.state.doc.lineAt(pos);
    const word = pane.view.state.wordAt(pos);
    return [
      {
        label: "Find Usages",
        shortcut: shortcutLabel("find.usages"),
        run: () => {
          // Closing the menu moves focus off the pane; the action's `when`
          // would then refuse to run. Focus first — the context keys follow
          // the focusin synchronously.
          pane.view.focus();
          void executeAction("find.usages", {
            doc: attachment.doc,
            path: attachment.path,
            line: line.number - 1,
            col: pos - line.from,
            word: word ? pane.view.state.sliceDoc(word.from, word.to) : null,
            view: pane.view,
          });
        },
      },
    ];
  };
  /**
   * The panes' right-click menu: the contributions' items for the clicked line and Git annotations
   * (none: the default menu). The divider between the panes acts on the pane focused last.
   */
  const onContextMenu = (e: MouseEvent) => {
    const viewer = viewerRef.current;
    if (!viewer || e.defaultPrevented) return;
    const hit = viewer.panes().find((p) => p.view.dom.contains(e.target as Node | null));
    const pane = hit ?? viewer.focusedPane();
    const pos = hit ? hit.view.posAtCoords({ x: e.clientX, y: e.clientY }, false) : null;
    const line = hit && pos !== null ? hit.view.state.doc.lineAt(pos).number - 1 : -1;
    const local = viewsRef.current?.b;
    const inclusion: MenuItem[] = [];
    if (includable && local && hit && line >= 0) {
      const target = e.target instanceof Element ? e.target : null;
      const unified = viewMode === "unified" && target ? unifiedCommitLines(hit.view, target) : null;
      const { doc, selection } = hit.view.state;
      const selected = selection.ranges.map(({ from, to }) => ({
        first: doc.lineAt(from).number - 1,
        last: doc.lineAt(Math.max(from, to - 1)).number - 1,
      }));
      const ranges = selected.some(({ first, last }) => first <= line && line <= last)
        ? selected
        : [{ first: line, last: line }];
      const lines =
        unified ??
        (target?.closest(".cm-diffChunkRows-deleted") ? null : { [hit.side === "left" ? "old" : "current"]: ranges });
      const arg = lines && commitLineTarget({ path, view: local, selection: lines });
      if (arg) {
        inclusion.push(
          { kind: "action", action: INCLUDE_COMMIT_LINES, arg },
          { kind: "action", action: EXCLUDE_COMMIT_LINES, arg },
        );
      }
    }
    // A deleted row's original-text widget sits outside the main document: the
    // position beside it is the replacement, not what was clicked. The same
    // guard the commit-lines inclusion above uses.
    const originalRow = e.target instanceof Element && !!e.target.closest(".cm-diffChunkRows-deleted");
    const groups = [
      ...(hit ? contribs.map((c) => c.contextMenuItems?.({ side: hit.side, line }) ?? []) : []),
      originalRow ? [] : findUsagesItems(hit, pos),
      inclusion,
      blameItems(viewer, pane),
      [
        ...(canStage
          ? [
              {
                label: "Stage Change (git add hunk)",
                icon: "plus",
                disabled: !chunkInfo.count || busy,
                run: () => void stageChunk(),
              },
            ]
          : []),
        ...(canUnstage
          ? [
              {
                label: "Unstage Change",
                icon: "minus",
                disabled: !chunkInfo.count || busy,
                run: () => {
                  const cur = currentChunk(true);
                  if (cur) viewsRef.current?.applyIndexChange?.(cur.chunk, "a");
                },
              },
            ]
          : []),
      ],
      [
        { label: "Refresh", icon: "refresh", run: () => void (gitlink ? refreshNow() : refresh()) },
        ...(input_.chain && input_.chain.length > 1 && !input_.embedded && onClose
          ? [
              {
                label: "Show All Files in One Diff View",
                run: () => {
                  setAllInOneDiff(true);
                  void openDiff(input_).then(() => onClose());
                },
              },
            ]
          : []),
      ],
    ].filter((g) => g.length);
    if (!groups.length) return;
    e.preventDefault();
    showContextMenu(
      e,
      groups.flatMap((g, i) => (i ? [{ kind: "separator" } as const, ...g] : g)),
    );
  };
  const viewerOf = () => viewerRef.current;
  const nav = useRef<DiffNavigator>({
    next: () => (onStepDifferenceRef.current ? onStepDifferenceRef.current(1) : step(1)),
    prev: () => (onStepDifferenceRef.current ? onStepDifferenceRef.current(-1) : step(-1)),
    jumpToSource,
    applyChange,
    file: (dir) => (onStepFileRef.current ? onStepFileRef.current(dir) : file(dir)),
    showSettings,
    focusOpposite,
    close,
    swapSides,
    showInExternalTool,
    viewer: viewerOf,
  });
  useLayoutEffect(() => {
    // Keep the registered navigator's identity while refreshing its handlers. Before paint, so a
    // shortcut pressed as the toolbar updates (Jump to Source once the working copy is found) runs
    // the handlers that toolbar shows.
    Object.assign(nav.current, {
      next: () => (onStepDifferenceRef.current ? onStepDifferenceRef.current(1) : step(1)),
      prev: () => (onStepDifferenceRef.current ? onStepDifferenceRef.current(-1) : step(-1)),
      jumpToSource,
      applyChange,
      file: (dir: 1 | -1) => (onStepFileRef.current ? onStepFileRef.current(dir) : file(dir)),
      showSettings,
      focusOpposite,
      close,
      swapSides,
      showInExternalTool,
      viewer: viewerOf,
    });
  });

  useEffect(
    () => () => {
      if (focusedDiffNavigator() === nav.current) {
        setFocusedDiffNavigator(null);
        setContext("diffEditorFocus", false);
      }
    },
    [],
  );

  const stagedA = indexReady && indexSide === "a";
  const stagedB = indexReady && indexSide === "b";
  // Each keystroke and selection used to re-derive both whole texts. A live document's Text
  // snapshot changes identity with each edit, so it versions these memos: an unchanged side is
  // not rebuilt, rescanned or compared again.
  const editedA = edited[originOf("a", swapped)];
  const editedB = edited[originOf("b", swapped)];
  const contentsA = attached?.a?.contents();
  const contentsB = attached?.b?.contents();
  // Through the documents' store: a side's line separator can change without its text (the host
  // read a moved revision again), and the badges and notices follow it.
  const attachedEolA = useDocMeta((s) => attached?.a && (s[attached.a.path]?.lineEnding ?? attached.a.lineEnding()));
  const attachedEolB = useDocMeta((s) => attached?.b && (s[attached.b.path]?.lineEnding ?? attached.b.lineEnding()));
  const liveA = !!attached?.a || stagedA;
  const liveB = !!attached?.b || stagedB;
  const indexText = indexState.text;
  const staticTextA = statics?.a;
  const staticTextB = statics?.b;
  const sideA = useMemo(() => {
    const text = editedA?.toString() ?? contentsA?.toString() ?? (stagedA ? indexText : staticTextA) ?? "";
    const eol = attachedEolA ?? detectLineEnding(stagedA ? (staticTextA ?? "") : text);
    const raw = liveA ? liveSideText(text, eol) : text;
    return { eol, raw, badge: lineEndingBadge(raw) };
  }, [editedA, contentsA, stagedA, indexText, staticTextA, attachedEolA, liveA]);
  const sideB = useMemo(() => {
    const text = editedB?.toString() ?? contentsB?.toString() ?? (stagedB ? indexText : staticTextB) ?? "";
    const eol = attachedEolB ?? detectLineEnding(stagedB ? (staticTextB ?? "") : text);
    const raw = liveB ? liveSideText(text, eol) : text;
    return { eol, raw, badge: lineEndingBadge(raw) };
  }, [editedB, contentsB, stagedB, indexText, staticTextB, attachedEolB, liveB]);
  const { eol: eolA, raw: rawA, badge: badgeA } = sideA;
  const { eol: eolB, raw: rawB, badge: badgeB } = sideB;
  const { equal, sameText } = useMemo(() => {
    const equal = rawA === rawB;
    return {
      equal,
      sameText:
        equal ||
        ((rawA.includes("\r") || rawB.includes("\r")) && rawA.replace(/\r\n?/g, "\n") === rawB.replace(/\r\n?/g, "\n")),
    };
  }, [rawA, rawB]);
  const eolOnly = ready && !binary && !equal && sameText;
  const eolDiffers = ready && !binary && (badgeA !== badgeB || eolOnly);
  // Texts typed into a blank diff aren't files: no "identical" notice for them.
  const identical = ready && chunkInfo.count === 0 && equal && !isEditableText(left) && !isEditableText(right);
  // Equal texts with different git modes: the change git records (chmod).
  const modeChange =
    identical && modes !== null && modes.a !== null && modes.b !== null && modes.a !== modes.b
      ? { from: modes.a, to: modes.b }
      : null;
  const canStage = indexSide
    ? canStageIndex
    : // Git's index: a working copy of another system has none.
      editableB && isWorktree(right) && left.type === "rev" && !!useVcs.getState().root && hasIndex(path);
  const hasSource = !!source;

  const paneTitle = (s: DiffSide): PaneTitle => {
    if (s.type === "worktree" || s.type === "text") return { label: sideLabel(s), detail: s.labelDetail };
    if (s.type !== "rev") return { label: sideLabel(s) };
    const file = s.path ?? path;
    const root = repoOf(file);
    const commit = !s.label && s.rev === "HEAD" && root ? heads[root]?.headCommit : null;
    return {
      label: commit ? commit.slice(0, 8) : sideLabel(s),
      revisionPath: root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file,
    };
  };
  const titleA = paneTitle(left);
  const titleB = paneTitle(right);
  const captionA = [titleA.label, titleA.revisionPath ?? titleA.detail].filter(Boolean).join(" ");
  const inclusion =
    includable && fileInclusion?.path === path && ready && !binary && chunkInfo.count > 0 ? fileInclusion : null;
  const currentTitle = inclusion && right.type === "worktree" && !right.label ? tx("Current version") : titleB.label;
  const statusCount = inclusion?.total ?? chunkInfo.count;
  const fileCheckbox = inclusion && (
    <label className={styles.fileInclusion} title={tx("Include file in commit")}>
      <Icon name={inclusionIcon(inclusion.checked, inclusion.partial)} size={14} />
      <input
        type="checkbox"
        aria-label={tx("Include file in commit")}
        checked={inclusion.checked}
        ref={(el) => {
          if (el) el.indeterminate = inclusion.partial;
        }}
        onChange={() => toggleFileInclusion(path)}
      />
    </label>
  );
  const captionB = [currentTitle, titleB.revisionPath ?? titleB.detail].filter(Boolean).join(" ");
  const sourceLabels = "labelDetail" in left || "labelDetail" in right;
  const lock = <Icon name="lock" size={12} label={tx("Read-only")} className={styles.lock} />;
  const lockA = !editableA && !(left.type === "text" && left.absent) && lock;
  const lockB = !editableB && !(right.type === "text" && right.absent) && lock;

  return (
    <div
      ref={rootRef}
      className={clsx(styles.root, fit && styles.fit, deletedOneSided && styles.indexDeletion)}
      onKeyDown={onKeyDown}
      onFocusCapture={() => {
        setFocusedDiffNavigator(nav.current);
        setContext("diffEditorFocus", true);
      }}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && focusedDiffNavigator() === nav.current) {
          setFocusedDiffNavigator(null);
          setContext("diffEditorFocus", false);
        }
      }}
    >
      {!fit && (
        <div
          ref={toolbarRef}
          className={clsx(styles.toolbar, styles.diffToolbar)}
          role="toolbar"
          aria-label={tx("Diff")}
        >
          <IconButton
            icon="arrow-up"
            title="Previous Difference"
            shortcut={shortcutLabel("diff.prevDifference")}
            onClick={() => step(-1)}
          />
          <IconButton
            icon="arrow-down"
            title="Next Difference"
            shortcut={shortcutLabel("diff.nextDifference")}
            onClick={() => step(1)}
          />
          {hasSource && (
            <IconButton
              icon="edit"
              title="Jump to Source"
              shortcut={shortcutLabel("diff.jumpToSource")}
              onClick={jumpToSource}
            />
          )}
          <div className={clsx(styles.group, !input_.chain && styles.viewerOnly)}>
            {input_.chain && (
              <>
                <IconButton
                  icon="arrow-left"
                  title="Compare Previous File"
                  shortcut={shortcutLabel("diff.prevFile")}
                  disabled={!chainNeighbour(input_, -1)}
                  onClick={() => file(-1)}
                />
                <IconButton
                  icon="arrow-right"
                  title="Compare Next File"
                  shortcut={shortcutLabel("diff.nextFile")}
                  disabled={!chainNeighbour(input_, 1)}
                  onClick={() => file(1)}
                />
                {position && (
                  <IconButton
                    icon="list"
                    className={styles.changedFiles}
                    aria-haspopup="dialog"
                    aria-expanded={!!filesAnchor}
                    aria-label="Go to Changed File"
                    aria-description={filesCounter(position.index + 1, position.count)}
                    disabled={position.count <= 1}
                    title={`${tx("Go to Changed File")} (${filesCounter(position.index + 1, position.count)})`}
                    onClick={(e) => setFilesAnchor(e.currentTarget)}
                  />
                )}
                {position && filesAnchor && (
                  <DiffFilesPopup
                    chain={input_.chain}
                    current={position.index}
                    anchor={filesAnchor}
                    onPick={(entry) => void showChainFile(entry)}
                    onClose={() => setFilesAnchor(null)}
                  />
                )}
              </>
            )}
            {!single && (
              <Select<DiffMode>
                className={clsx(styles.select, styles.viewerPicker)}
                value={viewMode}
                options={VIEWER_OPTIONS}
                onChange={(mode) => setOpts({ mode })}
                aria-label="Viewer"
                aria-description={currentLabel(VIEWER_OPTIONS, viewMode)}
              />
            )}
          </div>
          <div className={styles.group}>
            <Select
              className={clsx(styles.select, styles.policyPicker)}
              value={opts.ignore}
              options={IGNORE_OPTIONS}
              onChange={(ignore) => setOpts({ ignore })}
              aria-label="Ignore whitespace"
              aria-description={currentLabel(IGNORE_OPTIONS, opts.ignore)}
            />
            <Select
              className={clsx(styles.select, styles.policyPicker)}
              value={opts.highlight}
              options={HIGHLIGHT_OPTIONS}
              onChange={(highlight) => setOpts({ highlight })}
              aria-label="Highlighting"
              aria-description={currentLabel(HIGHLIGHT_OPTIONS, opts.highlight)}
            />
            <IconButton
              icon="collapse-all"
              className={styles.viewToggle}
              title="Collapse Unchanged Fragments"
              pressed={opts.collapse}
              onClick={toggleCollapse}
            />
            {showSync && (
              <IconButton
                icon="synchronize-scrolling"
                className={styles.viewToggle}
                title="Synchronize Scrolling"
                pressed={opts.syncScroll}
                onClick={toggleSync}
              />
            )}
            <IconButton
              icon="settings"
              title="Settings"
              shortcut={shortcutLabel("diff.showSettings")}
              aria-haspopup="menu"
              onClick={(e) => showSettings(e.currentTarget)}
            />
          </div>
          <div className={styles.group}>
            {canSwap && <IconButton icon="swap-panels" title="Swap Sides" onClick={() => void swapSides()} />}
            {input_.clipboard && (
              <Button size="small" disabled={!canApplyClipboard} onClick={applyClipboard}>
                <T>Apply All from Clipboard</T>
              </Button>
            )}
            {toolbarActions}
          </div>
          {contribs.map((c, i) => {
            if (!c.Toolbar) return null;
            return (
              // oxlint-disable-next-line react/no-array-index-key -- contributions have no stable id; position is the identity
              <c.Toolbar key={i} host={viewer} />
            );
          })}
          {canExternal && (
            <div className={styles.group}>
              <IconButton
                icon="external-tools"
                title="Show Diff in External Tool"
                onClick={() => void showInExternalTool()}
              />
            </div>
          )}
          <div className={styles.group}>
            <IconButton icon="help" title="Help" onClick={openHelp} />
          </div>
          <span className={styles.count}>
            {gitlink && (
              <>
                {tx("Submodule")} {"· "}
              </>
            )}
            {binary && tx("Binary content")}
            {!ready || binary
              ? ""
              : chunkInfo.count === 0
                ? identical
                  ? modeChange
                    ? tx`File mode changed: ${modeChange.from} → ${modeChange.to}`
                    : tx("Contents are identical")
                  : eolOnly
                    ? tx("Contents differ only in line separators")
                    : chunkInfo.whitespaceOnly
                      ? tx("Whitespace-only changes")
                      : tx("No differences")
                : chunkInfo.current >= 0 && !inclusion
                  ? tx`${chunkInfo.current + 1} of ${chunkInfo.count} differences`
                  : statusCount === 1
                    ? tx`${statusCount} difference`
                    : tx`${statusCount} differences`}
            {inclusion &&
              inclusion.included !== null &&
              inclusion.included < statusCount &&
              tx`, ${inclusion.included} included`}
            {ready && !binary && chunkInfo.count > 0 && chunkInfo.whitespaceOnly && tx(" · Whitespace-only changes")}
            {ready &&
              !binary &&
              chunkInfo.moves > 0 &&
              (chunkInfo.moves === 1 ? tx(" · 1 moved block") : tx` · ${chunkInfo.moves} moved blocks`)}
          </span>
        </div>
      )}
      {viewMode === "split" || inclusion ? (
        <div className={clsx(styles.labels, viewMode === "unified" && styles.unifiedTitles)}>
          <span className={clsx(styles.label, viewMode === "unified" && styles.inclusionLabel)} title={captionA}>
            {lockA}
            <span className={styles.labelText}>{titleA.label}</span>
            <PaneTitleDetail {...titleA} />
            {eolDiffers && eolA && <span className={styles.badge}>{badgeA}</span>}
          </span>
          <span className={clsx(styles.label, inclusion && styles.inclusionLabel)} title={captionB}>
            {fileCheckbox}
            {lockB}
            <span className={styles.labelText}>{currentTitle}</span>
            <PaneTitleDetail {...titleB} />
            {eolDiffers && eolB && <span className={styles.badge}>{badgeB}</span>}
          </span>
        </div>
      ) : single && indexSide === "b" ? (
        <div className={styles.labels}>
          <span className={styles.label} title={captionB}>
            {lockB}
            <span className={styles.labelText}>{titleB.label}</span>
            {titleB.detail && <span className={styles.labelFile}>{titleB.detail}</span>}
          </span>
        </div>
      ) : (
        // A deleted file's swapped viewer still reads in the request's order: revision → (deleted).
        <div className={styles.labels}>
          <span
            className={styles.label}
            title={
              sourceLabels ? (deletedOneSided ? `${captionB} → ${captionA}` : `${captionA} → ${captionB}`) : undefined
            }
          >
            {deletedOneSided ? lockB : lockA}
            <span className={styles.labelText}>{sideLabel(deletedOneSided ? right : left)}</span>
            {sourceLabels && <PaneTitleDetail {...(deletedOneSided ? titleB : titleA)} />}
            {eolDiffers && (deletedOneSided ? eolB : eolA) && (
              <span className={styles.badge}>{deletedOneSided ? badgeB : badgeA}</span>
            )}{" "}
            →{deletedOneSided ? lockA : lockB}
            <span className={styles.labelText}>{sideLabel(deletedOneSided ? left : right)}</span>
            {sourceLabels && <PaneTitleDetail {...(deletedOneSided ? titleA : titleB)} />}
            {eolDiffers && (deletedOneSided ? eolA : eolB) && (
              <span className={styles.badge}>{deletedOneSided ? badgeA : badgeB}</span>
            )}
          </span>
        </div>
      )}
      {indexDoc && indexReady && indexState.error && (
        <div className={styles.stagedNotice} role="alert">
          <span>{indexState.error}</span>
          <Button size="small" onClick={() => void reloadStagedDocument(indexDoc)}>
            Reload Staged Version
          </Button>
        </div>
      )}
      {ready && findBars.length > 0 && (
        <div className={clsx(styles.findRow, viewMode === "split" && styles.findRowSplit)}>
          {findBars.map((s) => (
            <div key={s} data-side={s}>
              <FindPanel
                target={findTargets[s]}
                version={viewsGen}
                replace={find[s]!.replace}
                seq={find[s]!.seq}
                onFocus={() => {
                  focusedSide.current = s;
                }}
                onReplaceShown={
                  editableSide(viewMode === "split" ? s : unifiedOnLeft ? "a" : "b")
                    ? (replace) => setFind((f) => (f[s] ? { ...f, [s]: { ...f[s], replace } } : f))
                    : undefined
                }
                onClose={() => closeFind(s)}
              />
            </div>
          ))}
        </div>
      )}
      {binary ? (
        <div className={styles.message}>
          <T>Binary files cannot be shown as text</T>
        </div>
      ) : error ? (
        <div className={styles.message}>{error}</div>
      ) : !ready ? (
        <div className={styles.message}>
          <Spinner size={14} />
        </div>
      ) : null}
      <div
        ref={hostRef}
        className={clsx(
          styles.host,
          opts.highlight === "none" && styles.noHighlight,
          viewMode === "split" && !fit && styles.paneScroll,
        )}
        hidden={!!binary || !!error || !ready}
        aria-label={diffTitle(data)}
        role="region"
        onContextMenu={onContextMenu}
      />
      {navHint && (
        <div className={styles.navHint} role="status">
          {tx(navHint)}
        </div>
      )}
      <DiffFontZoomIndicator indicator={zoomIndicator} />
    </div>
  );
}
