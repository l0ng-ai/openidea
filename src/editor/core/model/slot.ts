/**
 * An editor slot is one tab showing a text document in one pane. It owns the
 * tab's EditorState (selection, folds, undo history, scroll) and, while the
 * tab is visible, an EditorView. The most recently used tabs keep their view,
 * detached, while hidden (`KEPT_VIEWS`): showing one again re-attaches it with
 * its decorations, height map and plugin state; older background tabs keep
 * only their state and get a new view when shown.
 *
 * All slots of a document share its DocModel: local edits flow
 * slot → model → backend and are mirrored into the other slots.
 */
import {
  type Annotation,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  Transaction,
  type ChangeSet,
  type TransactionSpec,
} from "@codemirror/state";
import { historyField } from "@codemirror/commands";
import { EditorView, ViewPlugin, keymap, tooltips, type ViewUpdate } from "@codemirror/view";
import {
  _addEditor,
  _removeEditor,
  documentSynced,
  viewShown,
  isExternalChange,
  restoresVcsText,
  vimJumpOrigin,
  transientChange,
  type EditorDocContext,
  type TextEditorHandle,
} from "@/editor/api";
import { updateFocusedContext, clearFocusedContext, type FocusedEditorContext } from "@/editor/focusedContext";
import { insertionContext } from "../cm/literals";
import { showContextMenu } from "@/ui";
import { fileHighlightingLevel, setFileHighlightingLevel, type HighlightingLevel } from "@/platform/highlightingLevels";
import { isVirtualUri } from "@/platform/virtualDocs";
import { usePlatform } from "@/platform/platformInfo";
import { alignScrollOnWayland } from "../cm/alignScrollOnWayland";
import {
  appearanceEffects,
  baseExtensions,
  compartments,
  contributionExtensions,
  prefsOf,
  type BuiltContributions,
} from "../cm/setup";
import {
  effectiveAppearance,
  fontZoomVersion,
  localAppearanceField,
  setLocalAppearance,
  showSharedFontZoom,
  type LocalAppearanceKey,
} from "../cm/prefs";
import { highlightingLevelOf, setHighlightingLevel } from "../cm/localAppearance";
import { boundedSyntaxHighlighting } from "../cm/boundedHighlighting";
import { markdownImageFolds } from "../cm/folding";
import { keepRevealed, revealAnchor } from "../cm/revealAnchor";
import { gutterMenuItems, inGutterMenuArea } from "../gutterMenu";
import { offerMakeWritable } from "../fileAttributes";
import { isRemote } from "../cm/lineMarks";
import { followLinkedSaveCleanup } from "../cm/saveCleanupHistory";
import type { DocModel } from "./document";
import { TransientDoc } from "./transient";
import type { WorkspaceHistoryTarget } from "./workspaceHistory";
import { isNavigation } from "./navHistory";

export interface SlotHost {
  /** The selected tab changes before React detaches the previous view. */
  readonly activeSlot?: EditorSlot | null;
  locateTab?(tabId: string): { tab: { input: { path?: string } } } | null;
  onFocus(slot: EditorSlot): void;
  onBlur(slot: EditorSlot): void;
  /** `navigatedFrom`: the caret before a navigation transaction (mouse click, find, jump…). */
  onSelection(slot: EditorSlot, navigatedFrom?: { line: number; col: number }, vimOnlyJump?: boolean): void;
  onUserEdit(slot: EditorSlot, tr: Transaction): void;
  onContextMenu(slot: EditorSlot, e: MouseEvent): void;
  /** Escape in the editor (close the find bar…); return true when handled. */
  onEscape?(slot: EditorSlot): boolean;
}

export interface Reveal {
  anchor: number;
  head?: number;
  /**
   * Scroll so the target is centred (IDEA navigation) instead of minimally; `"ifHidden"` leaves
   * a target already on screen where it is and centres one that is not.
   */
  center?: boolean | "ifHidden";
}

/** Whether the line of `pos` (and, `horizontally`, its column too) is fully inside the editor's visible area. */
function visibleOnScreen(view: EditorView, pos: number, horizontally = false): boolean {
  const at = view.coordsAtPos(pos);
  if (!at) return false;
  const area = view.scrollDOM.getBoundingClientRect();
  return (
    at.top >= area.top &&
    at.bottom <= area.bottom &&
    (!horizontally || (at.left >= area.left && at.right <= area.right))
  );
}

/** Reformat Code and Convert Indents rewrite the file's indents, which are then detected again. */
const rewritesIndents = (tr: Transaction) =>
  tr.docChanged && (tr.isUserEvent("format.reformat") || tr.isUserEvent("input.indent.convert"));

/** Hidden views kept for showing again, least recently hidden first. */
const KEPT_VIEWS = 8;
const keptSlots: EditorSlot[] = [];
let trimScheduled = false;

/**
 * Holds the visible tabs' tooltip layers. A layer added to `document.body` itself on every
 * tab switch would change which element is the body's last child, and Chromium then
 * restyles the whole workbench (`:last-child` rules); inside this host it restyles nothing else.
 */
let tooltipHost: HTMLElement | null = null;
function tooltipHostElement(): HTMLElement {
  if (!tooltipHost?.isConnected) {
    tooltipHost = document.createElement("div");
    document.body.appendChild(tooltipHost);
  }
  return tooltipHost;
}

/** Destroys all detached background views, keeping their EditorState. */
export function releaseKeptViews(): number {
  return EditorSlot.releaseKeptViews();
}

export class EditorSlot {
  /** The view owns the state until it is destroyed. Never pin its earlier snapshot too. */
  private stored: EditorState | null;
  private historyTarget: WorkspaceHistoryTarget;
  private detachHistory: () => void;
  /** The view while the tab is visible. */
  view: EditorView | null = null;
  /** The view kept, detached from the document, while the tab is hidden. */
  private kept: EditorView | null = null;
  /**
   * The tab's tooltips (hints, hover, completion…). They live outside the view, under `document.body`,
   * so they leave the page with the view when the tab is hidden instead of floating over the next tab.
   */
  private readonly tooltipLayer = typeof document === "undefined" ? null : document.createElement("div");
  /** The view's scroll offset, tracked so hiding it needn't read layout. */
  private scrollPos = { top: 0, left: 0 };
  handle: TextEditorHandle | null = null;
  private scroll: StateEffect<unknown> | null = null;
  private pendingReveal: Reveal | null = null;
  /** `restoreView` scrolled the view (a reopened tab); a navigation may still reveal its target after. */
  private restoredScroll = false;
  /** `fontZoomVersion` when the view was last shown. */
  private zoomVersion = fontZoomVersion();
  /** First visible line (0-based) when the view was last unmounted. */
  private savedTopLine: number | undefined;
  private contributionsVersion: number;
  private readonly contributions: BuiltContributions = new Map();
  disposed = false;
  /** A new request, or the guard from a cancelled frame when the same tab remounts. */
  private focusIntent: boolean | (() => boolean) = false;
  private pendingFocus: { id: number; canFocus: () => boolean } | null = null;
  /** Temporary changes (an IME composition's preedit) carried by the view but not the model. */
  private readonly transient = new TransientDoc();
  /** View update observers (find bar counter, etc.). */
  readonly listeners = new Set<(u: ViewUpdate) => void>();

  constructor(
    readonly model: DocModel,
    readonly tabId: string,
    private host: SlotHost,
    init?: { from?: EditorSlot; reveal?: Reveal },
  ) {
    this.historyTarget = {
      path: model.path,
      state: () => this.currentState(),
      dispatch: (tr) => {
        if (this.live) this.live.dispatch(tr);
        else this.stored = tr.state;
      },
    };
    const source = init?.from;
    const secondary = !model.slots.size
      ? [...model.attachments]
          .map((attachment) => attachment.historyState?.())
          .find((state) => state?.field(historyField, false))
      : null;
    const history = secondary?.field(historyField, false);
    this.stored = EditorState.create({
      doc: model.sync.localText,
      selection: source ? source.currentState().selection : undefined,
      extensions: [
        history ? historyField.init(() => history) : [],
        baseExtensions({
          ctx: model.ctx(),
          settings: model.settings(),
          info: model.info,
          language: model.language,
          docLength: model.sync.localText.length,
          indent: model.effectiveIndent(),
          formatIndent: model.formatIndent(),
          highlightingLevel: model.primarySlot()?.highlightingLevel() ?? fileHighlightingLevel(model.path),
          wrapOverride: model.softWrapOverride,
          renderedDocsOverride: model.renderedDocsOverride,
          extra: this.slotExtensions(),
          contributions: contributionExtensions(model.ctx(), this.contributions),
        }),
      ],
    });
    if (model.ctx().language === "markdown" || model.ctx().language === "mdx") {
      const effects = markdownImageFolds(this.stored);
      if (effects.length) this.stored = this.stored.update({ effects }).state;
    }
    this.contributionsVersion = model.manager.contributionsVersion;
    if (source?.view) this.scroll = source.view.scrollSnapshot();
    else if (source) this.scroll = source.scroll;
    if (init?.reveal) this.pendingReveal = init.reveal;
    model.addSlot(this);
    this.detachHistory = model.manager.workspaceHistory.attach(this.historyTarget, !history);
  }

  get ctx(): EditorDocContext {
    return this.model.ctx();
  }

  /** Effective state of one IDEA decoration switch on this editor, not its split siblings. */
  appearanceOn(key: LocalAppearanceKey): boolean {
    const settings = this.model.settings();
    return effectiveAppearance(
      prefsOf(settings),
      settings?.showWhitespace,
      this.currentState().field(localAppearanceField, false),
    )[key];
  }

  /** Toggle one decoration on this editor and rebuild all appearance compartments together. */
  toggleLocalAppearance(key: LocalAppearanceKey): void {
    const previous = this.currentState().field(localAppearanceField, false);
    const next = { ...(previous ?? {}), [key]: !this.appearanceOn(key) };
    this.reconfigure([
      setLocalAppearance.of(next),
      ...appearanceEffects({
        settings: this.model.settings(),
        path: this.model.path,
        info: this.model.info,
        readOnly: this.model.getMeta().readOnly,
        docLength: this.model.sync.localText.length,
        appearanceOverride: next,
        renderedDocsOverride: this.model.renderedDocsOverride,
      }),
    ]);
  }

  /** The visible or kept view: the one holding the tab's state. */
  get live(): EditorView | null {
    return this.view ?? this.kept;
  }

  highlightingLevel(): HighlightingLevel {
    return highlightingLevelOf(this.currentState());
  }

  /** Switch the highlighting level and take the lezer highlighter out at None. */
  setHighlightingLevel(level: HighlightingLevel): void {
    if (this.disposed) return;
    if (!this.model.virtual && !isVirtualUri(this.model.path)) setFileHighlightingLevel(this.model.path, level);
    for (const slot of this.model.slots) slot.applyHighlightingLevel(level);
  }

  /** Shows a level without saving it. */
  applyHighlightingLevel(level: HighlightingLevel): void {
    this.reconfigure([
      setHighlightingLevel.of(level),
      compartments.highlighting.reconfigure(level === "none" ? [] : boundedSyntaxHighlighting()),
    ]);
  }

  get state(): EditorState {
    return this.live?.state ?? this.stored!;
  }

  currentState(): EditorState {
    return this.state;
  }

  private refuseReadOnlyEdit(e: Event): boolean {
    if (!offerMakeWritable(this.model)) return false;
    e.preventDefault();
    return true;
  }

  private readonly readContext = (): FocusedEditorContext | null | undefined => {
    const view = this.view;
    if (!view?.hasFocus || this.disposed || this.model.closed || this.model.virtual || isVirtualUri(this.model.path))
      return null;
    if (this.transient.active) return undefined;
    return {
      view,
      doc: this.model.doc,
      path: this.model.path,
      language: this.model.getMeta().language,
      context: insertionContext(view.state, view.state.selection.main.head),
      documentVersion: this.model.changeCounter,
    };
  };

  private slotExtensions() {
    return [
      usePlatform.getState().os === "linux" ? alignScrollOnWayland : [],
      this.model.manager.workspaceHistory.extension(this.historyTarget),
      documentSynced.of(() => this.model.sync.whenIdle()),
      EditorView.updateListener.of((u) => {
        for (const l of this.listeners) l(u);
        if (u.focusChanged) {
          if (u.view.hasFocus) {
            this.host.onFocus(this);
            // Document updates publish after the model accepts this transaction below.
            if (!u.docChanged) updateFocusedContext(this.readContext);
          } else {
            clearFocusedContext(this.readContext);
            this.host.onBlur(this);
          }
        }
      }),
      Prec.highest(keymap.of([{ key: "Escape", run: () => this.host.onEscape?.(this) ?? false }])),
      revealAnchor,
      // Ahead of the shared `document.body` parent (the tooltip space still comes from it).
      this.tooltipLayer ? Prec.highest(tooltips({ parent: this.tooltipLayer })) : [],
      EditorView.domEventObservers({
        blur: () => clearFocusedContext(this.readContext),
        scroll: (_e, view) => {
          if (view === this.view) this.scrollPos = { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft };
        },
      }),
      EditorView.domEventHandlers({
        contextmenu: (e) => {
          this.host.onContextMenu(this, e);
          return true;
        },
        // Typing, pasting or dropping into a read-only file offers to make it writable.
        beforeinput: (e) => this.refuseReadOnlyEdit(e),
        paste: (e) => this.refuseReadOnlyEdit(e),
        drop: (e) => this.refuseReadOnlyEdit(e),
      }),
      ViewPlugin.define((view) => {
        // Gutters sit outside the content DOM. Gutter extensions with their own menu (breakpoints,
        // annotations) handle the event first and prevent its default.
        const onContextMenu = (e: MouseEvent) => {
          if (e.defaultPrevented) return;
          if (inGutterMenuArea(e.target)) {
            e.preventDefault();
            const block = view.lineBlockAtHeight(e.clientY - view.documentTop);
            showContextMenu(e, gutterMenuItems(this, view.state.doc.lineAt(block.from).number - 1));
            return;
          }
          // The content DOM's own handler opens the menu over text. Widgets that ignore events
          // (Code Vision rows, inlay hints) and blank space beside or below the text leave it
          // unhandled; they still belong to the editor menu, not the generic text-field menu.
          const target = e.target instanceof Element ? e.target : null;
          if (!target || !view.scrollDOM.contains(target) || target.closest("input, textarea")) return;
          this.host.onContextMenu(this, e);
        };
        view.dom.addEventListener("contextmenu", onContextMenu);
        return { destroy: () => view.dom.removeEventListener("contextmenu", onContextMenu) };
      }),
    ];
  }

  // --- view lifecycle -------------------------------------------------------

  mount(parent: HTMLElement): EditorView {
    if (this.view) return this.view;
    if (this.tooltipLayer && !this.tooltipLayer.isConnected) tooltipHostElement().appendChild(this.tooltipLayer);
    const kept = this.kept;
    let view: EditorView;
    if (kept) {
      keptSlots.splice(keptSlots.indexOf(this), 1);
      parent.appendChild(kept.dom);
      // Detached, it lost its scroll offset. A zero offset needs no restore: writing scrollTop
      // forces a layout of the reattached editor even when it stays at the top.
      if (this.scrollPos.top) kept.scrollDOM.scrollTop = this.scrollPos.top;
      if (this.scrollPos.left) kept.scrollDOM.scrollLeft = this.scrollPos.left;
      view = this.view = kept;
      this.kept = null;
      this.syncContributions();
      // Plugins that skipped work while it was hidden catch up.
      view.dispatch({ effects: this.scroll ? [this.scroll, viewShown.of(null)] : viewShown.of(null) });
    } else {
      this.syncContributions();
      view = this.view = new EditorView({
        state: this.state,
        parent,
        dispatchTransactions: (trs, v) => this.onTransactions(trs, v),
      });
      this.stored = null;
      if (this.scroll) view.dispatch({ effects: this.scroll });
    }
    this.scroll = null;
    showSharedFontZoom(view, this.zoomVersion);
    const path = this.host.locateTab?.(this.tabId)?.tab.input.path;
    this.handle = {
      view,
      ctx: this.model.ctx(),
      tabId: this.tabId,
      tabPath: path && path !== this.model.path && this.model.paths.has(path) ? path : undefined,
    };
    _addEditor(this.handle);
    if (this.pendingReveal) {
      const r = this.pendingReveal;
      this.pendingReveal = null;
      this.reveal(r);
    }
    return view;
  }

  get wantsFocus() {
    return this.focusIntent !== false;
  }

  set wantsFocus(wanted: boolean) {
    this.focusIntent = wanted;
  }

  /** A hidden window can suspend animation frames indefinitely. Only the current mount owns this request. */
  focusAfterMount(canFocus: () => boolean) {
    const intent = this.focusIntent;
    this.focusIntent = false;
    if (this.disposed || !intent || (typeof intent === "function" && !intent())) return;
    if (this.pendingFocus) {
      this.pendingFocus.canFocus = canFocus;
      return;
    }
    const pending = { id: 0, canFocus };
    this.pendingFocus = pending;
    pending.id = requestAnimationFrame(() => {
      if (this.pendingFocus !== pending) return;
      this.pendingFocus = null;
      if (!this.disposed && this.view && pending.canFocus()) this.focus();
    });
  }

  /** Hides the view: keeps it detached for the most recent tabs, else (or `keep: false`) destroys it. */
  unmount(keep = true) {
    const pending = this.pendingFocus;
    if (pending) {
      this.pendingFocus = null;
      cancelAnimationFrame(pending.id);
      // Preserve the intent if React immediately remounts the same active tab.
      if (keep && !this.wantsFocus && pending.canFocus()) this.focusIntent = pending.canFocus;
    }
    const view = this.view;
    if (!view) return;
    clearFocusedContext(this.readContext);
    this.restoreTransient(view);
    if (this.handle) _removeEditor(this.handle);
    this.handle = null;
    this.kept = view;
    this.view = null;
    this.zoomVersion = fontZoomVersion();
    if (!keep) return this.release();
    view.dom.remove();
    this.tooltipLayer?.remove();
    keptSlots.push(this);
    if (keptSlots.length <= KEPT_VIEWS) return;
    // React detaches the outgoing editor before mounting the selected one in the same commit.
    // It can also remount the same editor. Allow one transient slot until that mount finishes.
    if (keptSlots.length === KEPT_VIEWS + 1 && this.host.activeSlot?.kept) {
      if (!trimScheduled) {
        trimScheduled = true;
        queueMicrotask(() => {
          trimScheduled = false;
          EditorSlot.trimKeptViews();
        });
      }
    } else EditorSlot.trimKeptViews();
  }

  private static trimKeptViews() {
    while (keptSlots.length > KEPT_VIEWS) keptSlots.shift()!.release();
  }

  /** Destroys every hidden tab's detached view while preserving its EditorState. */
  static releaseKeptViews(): number {
    const count = keptSlots.length;
    while (keptSlots.length) keptSlots[0]!.release();
    return count;
  }

  /** Destroys the kept view, keeping its state. */
  private release() {
    const view = this.kept;
    if (!view) return;
    this.restoreTransient(view);
    this.stored = view.state;
    this.kept = null;
    const i = keptSlots.indexOf(this);
    if (i >= 0) keptSlots.splice(i, 1);
    this.savedTopLine = topLineAt(view, this.scrollPos.top);
    this.scroll = scrollSnapshotAt(view, this.scrollPos);
    view.destroy();
    this.tooltipLayer?.remove();
  }

  dispose() {
    if (this.disposed) return;
    this.detachHistory();
    this.unmount(false);
    this.wantsFocus = false;
    this.release();
    this.disposed = true;
    this.model.removeSlot(this);
  }

  focus() {
    this.view?.focus();
    if (this.view && !this.view.hasFocus && this.view.dom.offsetParent === null) {
      this.view.dom
        .closest("[data-pane-id]")
        ?.querySelector<HTMLElement>('[role="document"]')
        ?.focus({ preventScroll: true });
    }
  }

  // --- transactions ---------------------------------------------------------

  private onTransactions(trs: readonly Transaction[], view: EditorView) {
    if (view === this.kept) updateDetached(view, trs);
    else view.update(trs);
    let selection = false;
    let reindented = false;
    let navigatedFrom: { line: number; col: number } | undefined;
    let vimOnlyJump = false;
    for (const tr of trs) {
      if (!navigatedFrom && tr.selection) {
        navigatedFrom = tr.annotation(vimJumpOrigin);
        vimOnlyJump = navigatedFrom !== undefined;
        if (!navigatedFrom && isNavigation(tr)) {
          const head = tr.startState.selection.main.head;
          const line = tr.startState.doc.lineAt(head);
          navigatedFrom = { line: line.number - 1, col: head - line.from };
        }
      }
      if (tr.docChanged && !isExternalChange(tr)) {
        const changes = this.transient.local(tr, this.model.sync.localText);
        if (changes && !changes.empty) {
          this.model.onLocal(changes, this, restoresVcsText(tr), isRemote(tr));
          if (
            tr.isUserEvent("input") ||
            tr.isUserEvent("delete") ||
            tr.isUserEvent("move") ||
            tr.isUserEvent("undo") ||
            tr.isUserEvent("redo")
          )
            this.host.onUserEdit(this, tr);
        }
      }
      if (rewritesIndents(tr)) reindented = true;
      if (tr.selection || tr.docChanged) selection = true;
    }
    if (reindented) this.model.redetectIndent();
    // After model.onLocal (so a changed buffer has its actual revision), not
    // the animation-frame status notification. Async parser/reconfiguration
    // transactions can resolve unknown or change language without moving.
    if (view === this.view && view.hasFocus && !trs.some((tr) => tr.annotation(transientChange))) {
      updateFocusedContext(this.readContext);
    }
    if (selection) this.host.onSelection(this, navigatedFrom, vimOnlyJump);
    followLinkedSaveCleanup(trs, view);
  }

  /** Applies a transaction as if the user made it (synced, undoable). */
  dispatchLocal(spec: TransactionSpec | Transaction) {
    if (this.live) {
      this.live.dispatch(spec);
      return;
    }
    const tr = "startState" in spec ? spec : this.state.update(spec);
    this.stored = tr.state;
    if (tr.docChanged) this.model.onLocal(tr.changes, this, restoresVcsText(tr), isRemote(tr));
    if (rewritesIndents(tr)) this.model.redetectIndent();
    followLinkedSaveCleanup([tr], { state: this.state, dispatch: (next) => this.dispatchLocal(next) });
  }

  /** Removes a composition's temporary preedit before the view is detached or discarded. */
  private restoreTransient(view: EditorView) {
    if (!this.transient.active) return;
    const changes = this.transient.restore(this.model.sync.localText);
    if (!changes || changes.empty) {
      this.transient.reset();
      return;
    }
    view.dispatch({
      changes,
      userEvent: "input.type.compose",
      annotations: [Transaction.addToHistory.of(false), transientChange.of(true)],
    });
  }

  /** Applies changes that are already in the model (other slot / backend). */
  applyExternal(changes: ChangeSet, annotations: Annotation<unknown>[]) {
    const viewChanges = this.transient.external(changes);
    const spec: TransactionSpec = { changes: viewChanges, annotations };
    if (this.live) this.live.dispatch(spec);
    else this.stored = this.state.update(spec).state;
  }

  /** Applies effects (reconfiguration) to the view or the stored state. */
  reconfigure(effects: StateEffect<unknown>[]) {
    if (!effects.length) return;
    if (this.live) this.live.dispatch({ effects });
    else this.stored = this.state.update({ effects }).state;
    if (this.handle) this.handle.ctx = this.model.ctx();
  }

  /** Applies what was registered and removed since; `force` rebuilds all, for a changed document context. */
  syncContributions(force = false) {
    const version = this.model.manager.contributionsVersion;
    if (!force && version === this.contributionsVersion) return;
    this.contributionsVersion = version;
    if (force) this.contributions.clear();
    this.reconfigure([
      compartments.contributions.reconfigure(contributionExtensions(this.model.ctx(), this.contributions)),
    ]);
  }

  // --- selection --------------------------------------------------------------

  reveal(r: Reveal) {
    const len = this.currentState().doc.length;
    const anchor = Math.min(Math.max(0, r.anchor), len);
    const head = Math.min(Math.max(0, r.head ?? anchor), len);
    if (!this.view) {
      this.dispatchState({ selection: EditorSelection.single(anchor, head) });
      this.pendingReveal = r;
      return;
    }
    const onScreen = r.center === "ifHidden" && visibleOnScreen(this.view, anchor);
    const y = r.center === false ? "nearest" : "center";
    this.view.dispatch({
      selection: EditorSelection.single(anchor, head),
      // The line stays there while inlays, code vision and rendered docs arrive (`revealAnchor`).
      effects: onScreen
        ? []
        : [EditorView.scrollIntoView(EditorSelection.range(anchor, head), { y }), keepRevealed.of({ pos: head, y })],
      userEvent: "select.reveal",
    });
  }

  /** Caret and first visible line, for the persisted editor session. */
  viewState(): { anchor: number; head: number; topLine?: number } {
    const main = this.currentState().selection.main;
    const topLine = this.view
      ? topLineOf(this.view)
      : this.kept
        ? topLineAt(this.kept, this.scrollPos.top)
        : this.savedTopLine;
    return { anchor: main.anchor, head: main.head, ...(topLine !== undefined ? { topLine } : {}) };
  }

  /** Restores a saved caret / scroll position (session restore). */
  restoreView(v: { anchor: number; head: number; topLine?: number }) {
    const doc = this.currentState().doc;
    const selection = EditorSelection.single(
      Math.min(Math.max(0, v.anchor), doc.length),
      Math.min(Math.max(0, v.head), doc.length),
    );
    const scroll =
      v.topLine !== undefined
        ? EditorView.scrollIntoView(doc.line(Math.min(v.topLine + 1, doc.lines)).from, { y: "start" })
        : null;
    this.restoredScroll = !!scroll;
    if (this.view) {
      this.view.dispatch({ selection, effects: scroll ? [scroll] : [] });
      return;
    }
    this.dispatchState({ selection });
    if (scroll) {
      this.scroll = scroll;
      this.savedTopLine = v.topLine;
    }
  }

  /**
   * Keeps a restored scroll position through a layout change above it, while the caret is on screen
   * (reading the caret's coordinates first applies any scroll CodeMirror hasn't measured yet).
   */
  keepRestoredScroll(head: number): StateEffect<unknown> | null {
    const view = this.view;
    return this.restoredScroll && view && visibleOnScreen(view, head, true) ? view.scrollSnapshot() : null;
  }

  /** Updates the state of a hidden tab (its kept view, if any). */
  private dispatchState(spec: TransactionSpec) {
    if (this.kept) this.kept.dispatch(spec);
    else this.stored = this.state.update(spec).state;
  }

  caret(): { line: number; col: number; offset: number } {
    const s = this.currentState();
    const head = s.selection.main.head;
    const line = s.doc.lineAt(head);
    return { line: line.number - 1, col: head - line.from, offset: head };
  }
}

/** Lines a kept view may draw for changes before it is fitted to its (empty) visible range instead. */
const DETACHED_LINES = 1000;

/**
 * Updates a kept view. Measured while detached, it is out of view, and CodeMirror then maps
 * its viewport through changes instead of fitting it: a reload that replaces most of the text
 * (a checkout) would draw every new line. When the mapped viewport would be that large, the
 * update runs as if in view so CodeMirror fits the viewport; showing the view re-measures it.
 */
function updateDetached(view: EditorView, trs: readonly Transaction[]) {
  // Private CodeMirror state, checked against @codemirror/view 6.43.14: no public API sets it.
  // If an upgrade renames it, this falls back to a plain update (keptView.test.ts flags it).
  const viewState = (view as unknown as { viewState?: { inView?: unknown } }).viewState;
  const doc = trs[trs.length - 1]?.state.doc;
  if (view.inView || !doc || typeof viewState?.inView !== "boolean") return view.update(trs);
  // Compose first: CodeMirror maps the viewport through all changes of a batch at once.
  const changes = trs.map((tr) => tr.changes).reduce((a, b) => a.compose(b));
  const from = changes.mapPos(view.viewport.from, -1);
  const to = changes.mapPos(view.viewport.to, 1);
  if (doc.lineAt(to).number - doc.lineAt(from).number <= DETACHED_LINES) return view.update(trs);
  const was = viewState.inView;
  viewState.inView = true;
  try {
    view.update(trs);
  } finally {
    viewState.inView = was;
  }
}

function topLineOf(view: EditorView): number {
  return topLineAt(view, view.scrollDOM.scrollTop);
}

/** `view.scrollSnapshot()` at a tracked offset: a detached view's scrollDOM reports 0. */
function scrollSnapshotAt(view: EditorView, pos: { top: number; left: number }): StateEffect<unknown> {
  const atPos = Object.create(view) as EditorView;
  Object.defineProperty(atPos, "scrollDOM", { value: { scrollTop: pos.top, scrollLeft: pos.left } });
  return atPos.scrollSnapshot();
}

function topLineAt(view: EditorView, scrollTop: number): number {
  const block = view.lineBlockAtHeight(Math.max(0, scrollTop));
  return view.state.doc.lineAt(block.from).number - 1;
}
