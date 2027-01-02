/**
 * Tool window layout state, IDEA semantics: each side (left / right / bottom)
 * has a primary and a split area, each showing at most one window; showing
 * another window in the same area replaces it. Layout (visible windows,
 * sizes, split ratios, placements) is persisted per project root in localStorage.
 */
import { create } from "zustand";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { parseRemoteLocation } from "@/platform/remote";
import { featuresReady, featuresReadyNow } from "@/platform/startupReadiness";
import {
  useContributions,
  type ToolWindowAnchor,
  type ToolWindowContribution,
  type ToolWindowService,
} from "../contributions";
import { focusEditor } from "../focus";

export const ANCHORS: readonly ToolWindowAnchor[] = ["left", "bottom", "right"];

/** Where a window docks: a side's primary area, or its split area (IDEA's `isSplit`). */
export type ToolWindowSlot = ToolWindowAnchor | `${ToolWindowAnchor}-split`;
export const SLOTS: readonly ToolWindowSlot[] = [
  "left",
  "left-split",
  "bottom",
  "bottom-split",
  "right",
  "right-split",
];
export type SlotRecord = Record<ToolWindowSlot, string | null>;

export const DEFAULT_SIZES: Record<ToolWindowAnchor, number> = { left: 240, right: 300, bottom: 280 };
/** Share of a side taken by its primary area when both areas show (IDEA's sideWeight). */
export const DEFAULT_SPLIT = 0.5;
const DEFAULT_SPLITS: Record<ToolWindowAnchor, number> = {
  left: DEFAULT_SPLIT,
  right: DEFAULT_SPLIT,
  bottom: DEFAULT_SPLIT,
};
const NONE: SlotRecord = {
  left: null,
  "left-split": null,
  bottom: null,
  "bottom-split": null,
  right: null,
  "right-split": null,
};
const DEFAULT_VISIBLE: SlotRecord = { ...NONE, left: "project" };
const STORAGE_PREFIX = "openidea.layout.v1:";
/** Stored layout format: 1 = one area per side (no `v` field), 2 = primary + split areas. */
const LAYOUT_VERSION = 2;

/**
 * Options › View Mode: `dockUnpinned` docks like
 * `dockPinned` but hides once focus moves to the editor or another tool window;
 * `undock` shows over the editor without resizing it and hides the same way.
 */
export type ToolWindowViewMode = "dockPinned" | "dockUnpinned" | "undock" | "float" | "window";

export function isDetachedMode(mode: ToolWindowViewMode): mode is "float" | "window" {
  return mode === "float" || mode === "window";
}

/** User placement of a tool window (dragged on the stripes / "Move To"), overriding the contribution. */
export interface ToolWindowPlacement {
  anchor: ToolWindowAnchor;
  /** Split area; unset: the contribution's `secondary` when on its own side, else primary. */
  split?: boolean;
  order?: number;
  /** "Open In": the area the panel opens in, apart from the stripe button; used while the setting is on. */
  openIn?: ToolWindowSlot;
}

export function slotOf(tw: Pick<ToolWindowContribution, "anchor" | "secondary">): ToolWindowSlot {
  return tw.secondary ? `${tw.anchor}-split` : tw.anchor;
}

export function slotAnchor(slot: ToolWindowSlot): ToolWindowAnchor {
  return slot.replace("-split", "") as ToolWindowAnchor;
}

export function isSplitSlot(slot: ToolWindowSlot): boolean {
  return slot.endsWith("-split");
}

export interface ToolWindowLayoutState {
  scope: string;
  detached: readonly string[];
  stashedDetached: readonly string[];
  distractionFreeDetached: readonly string[];
  visible: SlotRecord;
  sizes: Record<ToolWindowAnchor, number>;
  /** Remember size for each tool window: the last size of each window along its side (persisted). */
  windowSizes: Readonly<Record<string, number>>;
  /** Per side: the primary area's share when both areas show. */
  splits: Record<ToolWindowAnchor, number>;
  maximized: ToolWindowAnchor | null;
  /** Per-window maximized preference: remembered across hide/show and reloads until restored (persisted). */
  maximizedWindows: Readonly<Record<string, boolean>>;
  /** Tool window containing DOM focus. */
  focused: string | null;
  /** Most recently activated window (target of Shift+Escape). */
  lastActive: string | null;
  /** Windows shown at least once; kept mounted while hidden in their area. */
  mounted: ReadonlySet<string>;
  /** Bumped to ask a panel to take focus. */
  focusRequest: { id: string; seq: number } | null;
  /** Visible set stashed by "Hide All" so pressing it again restores. */
  stashed: SlotRecord | null;
  stashedMaximized: ToolWindowAnchor | null;
  /** Per-window placement overrides (persisted). */
  placements: Readonly<Record<string, ToolWindowPlacement>>;
  /** User choice of stripe buttons (opened → added, "Hide" → removed); persisted. */
  stripeButtons: Readonly<Record<string, boolean>>;
  /** Per-window View Mode other than Dock Pinned (persisted). */
  viewModes: Readonly<Record<string, ToolWindowViewMode>>;
  /** Layout before Distraction Free Mode; restored on exit and persisted in place of `visible` meanwhile. */
  distractionFreeStash: SlotRecord | null;
  /** Per-anchor stash for "Toggle Left/Right/Bottom Tool Windows": the windows that were on that side before hiding. */
  anchorStash: Partial<Record<ToolWindowAnchor, { primary: string | null; split: string | null }>>;
  /** Side windows a narrow window hides; reopened from the stripe, put back when it widens, never saved. */
  narrowStash: Partial<SlotRecord> | null;
  /** Bumped each time a project's layout loads, even for the project that was already loaded. */
  layoutLoads: number;
}

const initial = (): ToolWindowLayoutState => ({
  scope: "",
  detached: [],
  stashedDetached: [],
  distractionFreeDetached: [],
  visible: { ...DEFAULT_VISIBLE },
  sizes: { ...DEFAULT_SIZES },
  windowSizes: {},
  splits: { ...DEFAULT_SPLITS },
  maximized: null,
  maximizedWindows: {},
  focused: null,
  lastActive: null,
  mounted: new Set(Object.values(DEFAULT_VISIBLE).filter((v): v is string => !!v)),
  focusRequest: null,
  stashed: null,
  stashedMaximized: null,
  placements: {},
  stripeButtons: {},
  viewModes: {},
  distractionFreeStash: null,
  anchorStash: {},
  narrowStash: null,
  layoutLoads: 0,
});

export const useToolWindowLayout = create<ToolWindowLayoutState>(initial);

let focusSeq = 0;

/** The contribution with the user's placement applied. */
export function placed(
  tw: ToolWindowContribution,
  placements: Readonly<Record<string, ToolWindowPlacement>>,
): ToolWindowContribution {
  const p = placements[tw.id];
  if (!p) return tw;
  const secondary = p.split ?? (p.anchor === tw.anchor && !!tw.secondary);
  return { ...tw, anchor: p.anchor, secondary, order: p.order ?? tw.order };
}

/** Settings › Appearance › Choose where tool windows open (off by default: a window opens where its button is, as in IDEA). */
export function openInEnabled(): boolean {
  return useProject.getState().settings?.appearance?.toolWindowOpenIn === true;
}

/** The area `tw` (placements applied) opens in: its "Open In" choice while enabled, else its stripe button's area. */
export function panelSlotOf(
  tw: ToolWindowContribution,
  placements: Readonly<Record<string, ToolWindowPlacement>>,
  enabled = openInEnabled(),
): ToolWindowSlot {
  return (enabled && placements[tw.id]?.openIn) || slotOf(tw);
}

/** The area a registered window docks in, with the user's placement applied. */
export function slotOfId(id: string): ToolWindowSlot | undefined {
  const tw = useContributions.getState().toolWindows.get(id);
  const { placements } = useToolWindowLayout.getState();
  return tw && panelSlotOf(placed(tw, placements), placements);
}

/** The side `id`'s panel docks on, for views laid out by side; `fallback`: its contribution's anchor. */
export function useToolWindowPanelAnchor(id: string, fallback: ToolWindowAnchor): ToolWindowAnchor {
  const p = useToolWindowLayout((s) => s.placements[id]);
  const enabled = useProject((s) => s.settings?.appearance?.toolWindowOpenIn === true);
  return enabled && p?.openIn ? slotAnchor(p.openIn) : (p?.anchor ?? fallback);
}

/** Stripe button "Open In": the area the window opens in, or (null) where its button is. */
export function setToolWindowOpenIn(id: string, slot: ToolWindowSlot | null) {
  const tw = useContributions.getState().toolWindows.get(id);
  if (!tw) return;
  const s = useToolWindowLayout.getState();
  const oldSlot = slotOfId(id)!;
  const { openIn: _, ...rest } = s.placements[id] ?? { anchor: tw.anchor };
  const placements = { ...s.placements, [id]: slot ? { ...rest, openIn: slot } : rest };
  const newSlot = panelSlotOf(placed(tw, placements), placements);
  const visible = { ...s.visible };
  const moved = s.visible[oldSlot] === id && oldSlot !== newSlot;
  if (moved) {
    visible[oldSlot] = null;
    visible[newSlot] = id;
  }
  const droppedMaximized = moved && s.maximized === slotAnchor(oldSlot) && slotAnchor(oldSlot) !== slotAnchor(newSlot);
  let maximizedWindows = s.maximizedWindows;
  if (droppedMaximized && maximizedWindows[id]) {
    const next = { ...maximizedWindows };
    delete next[id];
    maximizedWindows = next;
  }
  update({ placements, visible, maximized: droppedMaximized ? null : s.maximized, maximizedWindows });
}

const OPEN_IN_KEYS: Record<ToolWindowSlot, string> = {
  left: "leftTop",
  "left-split": "leftBottom",
  bottom: "bottomLeft",
  "bottom-split": "bottomRight",
  right: "rightTop",
  "right-split": "rightBottom",
};

/** The `toolwindow.openIn.*` action for an area, or (null) for "Where Its Button Is". */
export function openInActionId(slot: ToolWindowSlot | null): string {
  return `toolwindow.openIn.${slot ? OPEN_IN_KEYS[slot] : "button"}`;
}

export function anchorOf(id: string): ToolWindowAnchor | undefined {
  const slot = slotOfId(id);
  return slot && slotAnchor(slot);
}

/** The other area of the same side. */
function partnerSlot(slot: ToolWindowSlot): ToolWindowSlot {
  return isSplitSlot(slot) ? slotAnchor(slot) : `${slot as ToolWindowAnchor}-split`;
}

const byOrder = (a: ToolWindowContribution, b: ToolWindowContribution) =>
  (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title);

/**
 * Moves a tool window to an area (stripe group / "Move To"), before `before`
 * (or last). Orders of the target area are renumbered so the drop position
 * sticks. A visible window stays visible in its new area (replacing what was
 * shown there).
 */
export function moveToolWindow(id: string, slot: ToolWindowSlot, before: string | null = null) {
  const contributions = useContributions.getState().toolWindows;
  if (!contributions.has(id)) return;
  const s = useToolWindowLayout.getState();
  const oldSlot = slotOfId(id)!;
  const wasVisible = s.visible[oldSlot] === id;
  const members = [...contributions.values()]
    .map((w) => placed(w, s.placements))
    .filter((w) => w.id !== id && slotOf(w) === slot)
    .sort(byOrder);
  const at = before ? members.findIndex((w) => w.id === before) : -1;
  const ids = members.map((w) => w.id);
  ids.splice(at >= 0 ? at : ids.length, 0, id);
  const placements: Record<string, ToolWindowPlacement> = { ...s.placements };
  const openIn = s.placements[id]?.openIn;
  ids.forEach((wid, i) => {
    const order = (i + 1) * 10;
    placements[wid] =
      wid === id
        ? { anchor: slotAnchor(slot), split: isSplitSlot(slot), order, ...(openIn ? { openIn } : {}) }
        : { ...(s.placements[wid] ?? { anchor: contributions.get(wid)!.anchor }), order };
  });
  // With an "Open In" area the panel stays where it is; only the button moves.
  const newSlot = panelSlotOf(placed(contributions.get(id)!, placements), placements);
  const visible = { ...s.visible };
  if (wasVisible && oldSlot !== newSlot) {
    visible[oldSlot] = null;
    visible[newSlot] = id;
  }
  const oldAnchor = slotAnchor(oldSlot);
  const droppedMaximized = wasVisible && s.maximized === oldAnchor && oldAnchor !== slotAnchor(newSlot);
  let maximizedWindows = s.maximizedWindows;
  if (droppedMaximized && maximizedWindows[id]) {
    const next = { ...maximizedWindows };
    delete next[id];
    maximizedWindows = next;
  }
  update({
    placements,
    visible,
    maximized: droppedMaximized ? null : s.maximized,
    maximizedWindows,
  });
}

/** Forgets every placement override, stripe button choice and View Mode ("Restore Default Layout"). */
export function resetToolWindowPlacements() {
  const s = useToolWindowLayout.getState();
  const visible = { ...s.visible };
  // Windows shown in an area they no longer belong to are hidden.
  for (const slot of SLOTS) {
    const tw = visible[slot] ? useContributions.getState().toolWindows.get(visible[slot]!) : undefined;
    if (tw && slotOf(tw) !== slot) visible[slot] = null;
  }
  for (const id of s.detached) {
    const tw = useContributions.getState().toolWindows.get(id);
    if (tw) visible[slotOf(tw)] = id;
  }
  update({
    placements: {},
    stripeButtons: {},
    detached: [],
    viewModes: {},
    maximizedWindows: {},
    maximized: null,
    visible,
  });
}

export function viewModeOf(
  id: string,
  viewModes: Readonly<Record<string, ToolWindowViewMode>> = useToolWindowLayout.getState().viewModes,
): ToolWindowViewMode {
  return viewModes[id] ?? "dockPinned";
}

/** Detached windows can share a home slot with a visible docked window. */
export function setToolWindowViewMode(id: string, mode: ToolWindowViewMode) {
  const s = useToolWindowLayout.getState();
  if (viewModeOf(id, s.viewModes) === mode) return;
  const viewModes = { ...s.viewModes };
  if (mode === "dockPinned") delete viewModes[id];
  else viewModes[id] = mode;
  if (!isDetachedMode(mode) && !isDetachedMode(viewModeOf(id))) return update({ viewModes });
  const slot = slotOfId(id);
  if (!slot || !(s.visible[slot] === id || s.detached.includes(id))) return update({ viewModes });
  const detached = s.detached.filter((wid) => wid !== id);
  const visible = { ...s.visible };
  if (isDetachedMode(mode)) {
    detached.push(id);
    if (visible[slot] === id) visible[slot] = null;
  } else visible[slot] = id;
  update({ viewModes, detached, visible, maximized: s.visible[slot] === id ? null : s.maximized });
}

function storageKey(scope: string) {
  return STORAGE_PREFIX + scope;
}

function readStorage(scope: string): Record<string, unknown> | null {
  try {
    const legacy = parseRemoteLocation(scope)?.path;
    const raw = localStorage.getItem(storageKey(scope)) ?? (legacy ? localStorage.getItem(storageKey(legacy)) : null);
    const v: unknown = raw ? JSON.parse(raw) : null;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function withoutDetachedSessions(ids: readonly string[]) {
  const windows = useContributions.getState().toolWindows;
  return ids.filter((id) => !windows.get(id)?.sessionContent);
}

function persist() {
  // Tool windows register with their features; saving before all are in could drop them.
  if (!featuresReadyNow()) return;
  const {
    scope,
    visible: current,
    detached,
    distractionFreeDetached,
    sizes,
    windowSizes,
    splits,
    placements,
    stripeButtons,
    viewModes,
    maximizedWindows,
    distractionFreeStash,
    narrowStash,
  } = useToolWindowLayout.getState();
  // Distraction Free Mode and a narrow window's collapsed sides are not saved: the layout to restore is.
  const visible = withoutSessionWindows({ ...(distractionFreeStash ?? current), ...narrowStash });
  try {
    localStorage.setItem(
      storageKey(scope),
      JSON.stringify({
        v: LAYOUT_VERSION,
        detached: withoutDetachedSessions(distractionFreeStash ? distractionFreeDetached : detached),
        visible,
        sizes,
        windowSizes,
        splits,
        placements,
        stripeButtons,
        viewModes,
        maximizedWindows,
      }),
    );
  } catch {
    /* storage unavailable */
  }
}

function sanitizeWindowSizes(sizes: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (sizes && typeof sizes === "object")
    for (const [id, v] of Object.entries(sizes as Record<string, unknown>))
      if (typeof v === "number" && isFinite(v) && v >= 80 && v <= 4000) out[id] = Math.round(v);
  return out;
}

function sanitizeSizes(sizes: unknown): Record<ToolWindowAnchor, number> {
  const out = { ...DEFAULT_SIZES };
  if (sizes && typeof sizes === "object") {
    for (const a of ANCHORS) {
      const v = (sizes as Record<string, unknown>)[a];
      if (typeof v === "number" && isFinite(v) && v >= 80 && v <= 4000) out[a] = Math.round(v);
    }
  }
  return out;
}

export const MIN_SPLIT = 0.1;
export const MAX_SPLIT = 0.9;

function sanitizeSplits(splits: unknown): Record<ToolWindowAnchor, number> {
  const out = { ...DEFAULT_SPLITS };
  if (splits && typeof splits === "object") {
    for (const a of ANCHORS) {
      const v = (splits as Record<string, unknown>)[a];
      if (typeof v === "number" && v >= MIN_SPLIT && v <= MAX_SPLIT) out[a] = v;
    }
  }
  return out;
}

/**
 * Stored placements. Format 1 had no split areas: `secondary` only picked the
 * lower group of the right stripe, which is now the Right Bottom area; on the
 * left and bottom it meant nothing, so the contribution's default applies.
 */
export function sanitizePlacements(raw: unknown, version = LAYOUT_VERSION): Record<string, ToolWindowPlacement> {
  const out: Record<string, ToolWindowPlacement> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = v as { anchor?: unknown; split?: unknown; secondary?: unknown; order?: unknown; openIn?: unknown } | null;
    if (!p || !ANCHORS.includes(p.anchor as ToolWindowAnchor)) continue;
    const anchor = p.anchor as ToolWindowAnchor;
    const split =
      version >= 2
        ? typeof p.split === "boolean"
          ? p.split
          : undefined
        : anchor === "right" && p.secondary
          ? true
          : undefined;
    out[id] = {
      anchor,
      ...(split !== undefined ? { split } : {}),
      ...(typeof p.order === "number" && isFinite(p.order) ? { order: p.order } : {}),
      ...(SLOTS.includes(p.openIn as ToolWindowSlot) ? { openIn: p.openIn as ToolWindowSlot } : {}),
    };
  }
  return out;
}

function sanitizeStripeButtons(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object")
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "boolean") out[id] = v;
  return out;
}

function sanitizeViewModes(raw: unknown): Record<string, ToolWindowViewMode> {
  const out: Record<string, ToolWindowViewMode> = {};
  if (raw && typeof raw === "object")
    for (const [id, v] of Object.entries(raw as Record<string, unknown>))
      if (v === "dockUnpinned" || v === "undock" || v === "float" || v === "window") out[id] = v;
  return out;
}

function sanitizeMaximizedWindows(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object")
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) if (v === true) out[id] = true;
  return out;
}

function sanitizeVisible(raw: unknown): SlotRecord {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_VISIBLE };
  const out = { ...NONE };
  for (const slot of SLOTS) {
    const v = (raw as Record<string, unknown>)[slot];
    out[slot] = typeof v === "string" ? v : null;
  }
  return out;
}

/** `visible` without the windows whose content doesn't outlive the project window (Run, Debug). */
function withoutSessionWindows(visible: SlotRecord): SlotRecord {
  const windows = useContributions.getState().toolWindows;
  const out = { ...visible };
  for (const slot of SLOTS) {
    const id = out[slot];
    if (id && windows.get(id)?.sessionContent) out[slot] = null;
  }
  return out;
}

/**
 * Moves visible windows recorded in an area they don't dock in (a layout
 * saved before a window became split, or before split areas existed, or an
 * "Open In" change) to their area, unless a window that stays shows there.
 * All moving windows leave their areas first, so two windows can swap.
 * Null: no change.
 */
function reconcile(visible: SlotRecord, placements: Readonly<Record<string, ToolWindowPlacement>>): SlotRecord | null {
  const windows = useContributions.getState().toolWindows;
  const moves: Array<{ from: ToolWindowSlot; to: ToolWindowSlot; id: string }> = [];
  for (const slot of SLOTS) {
    const id = visible[slot];
    const tw = id ? windows.get(id) : undefined;
    if (!tw) continue;
    const home = panelSlotOf(placed(tw, placements), placements);
    if (home !== slot) moves.push({ from: slot, to: home, id: tw.id });
  }
  if (!moves.length) return null;
  const out = { ...visible };
  for (const { from } of moves) out[from] = null;
  for (const { to, id } of moves) out[to] ??= id;
  return out;
}

/** Loads the layout saved for `scope`, or seeds it from a fallback layout. */
export function loadToolWindowLayout(scope: string, fallback?: ToolWindowLayoutSnapshot) {
  const saved = readStorage(scope);
  const version = typeof saved?.v === "number" ? saved.v : 1;
  const { visible: storedVisible, ...layout } = saved
    ? sanitizeLayoutSnapshot(saved, version)
    : sanitizeLayoutSnapshot(fallback);
  const persistentVisible = withoutSessionWindows(storedVisible);
  const visible = reconcile(persistentVisible, layout.placements) ?? persistentVisible;
  useToolWindowLayout.setState({
    ...initial(),
    ...layout,
    detached: withoutDetachedSessions(layout.detached ?? []),
    layoutLoads: useToolWindowLayout.getState().layoutLoads + 1,
    scope,
    visible,
    mounted: new Set(Object.values(visible).filter((v): v is string => !!v)),
  });
  publishVisibility();
}

function hasRegisteredVisibleOn(
  anchor: ToolWindowAnchor,
  visible: SlotRecord,
  placements: Readonly<Record<string, ToolWindowPlacement>>,
): boolean {
  const windows = useContributions.getState().toolWindows;
  for (const slot of [anchor, `${anchor}-split`] as const) {
    const id = visible[slot];
    const tw = id ? windows.get(id) : undefined;
    if (tw && panelSlotOf(placed(tw, placements), placements) === slot) return true;
  }
  return false;
}

/**
 * Keeps the layout in step with tool window registrations: windows that
 * register after the layout loaded get their visibility context, and a
 * visible window recorded in the wrong area moves to its own.
 */
export function installToolWindowLayoutSync(): () => void {
  const offContributions = useContributions.subscribe((c, prev) => {
    if (c.toolWindows !== prev.toolWindows) syncLayout();
  });
  // Turning "Choose where tool windows open" on or off moves windows with an "Open In" area.
  let openIn = openInEnabled();
  const offSettings = useProject.subscribe(() => {
    if (openIn === openInEnabled()) return;
    openIn = !openIn;
    syncLayout();
  });
  return () => {
    offContributions();
    offSettings();
  };
}

let syncWhenReadyScheduled = false;

/** Moves visible windows to their areas and drops stale state after registrations or Open In change. */
function syncLayout() {
  // A window not registered yet is not stale; wait for the features that register the rest.
  if (!featuresReadyNow()) {
    if (!syncWhenReadyScheduled) {
      syncWhenReadyScheduled = true;
      void featuresReady().then(() => {
        syncWhenReadyScheduled = false;
        syncLayout();
      });
    }
    return;
  }
  const c = useContributions.getState();
  const s = useToolWindowLayout.getState();
  const reconciled = reconcile(s.visible, s.placements);
  const nextVisible = reconciled ?? s.visible;
  const maximizedWindows = reconcileMaximizedWindows(s.maximized, s.visible, nextVisible, s.maximizedWindows);
  const clearMaximized =
    !!s.maximized &&
    (maximizedWindows !== s.maximizedWindows || !hasRegisteredVisibleOn(s.maximized, nextVisible, s.placements));
  const staleFocused = !!s.focused && !c.toolWindows.has(s.focused);
  const staleLastActive = !!s.lastActive && !c.toolWindows.has(s.lastActive);
  if (staleFocused) setFocusedToolWindow(null);
  if (reconciled || clearMaximized || staleLastActive) {
    const patch: Partial<ToolWindowLayoutState> = {};
    if (reconciled) {
      const mounted = new Set(s.mounted);
      for (const id of Object.values(reconciled)) if (id) mounted.add(id);
      patch.visible = reconciled;
      patch.mounted = mounted;
    }
    if (clearMaximized) {
      patch.maximized = null;
      patch.maximizedWindows = maximizedWindows;
    }
    if (staleLastActive) patch.lastActive = null;
    update(patch, !!reconciled && !!s.scope && !s.distractionFreeStash);
  } else publishVisibility();
  if (staleFocused) focusEditor();
}

function publishVisibility() {
  const { visible, placements, maximized, detached } = useToolWindowLayout.getState();
  const effectiveMax = maximized && hasRegisteredVisibleOn(maximized, visible, placements) ? maximized : null;
  for (const tw of useContributions.getState().toolWindows.values()) {
    const slot = panelSlotOf(placed(tw, placements), placements);
    setContext(
      `toolWindow.${tw.id}.visible`,
      detached.includes(tw.id) || ((!effectiveMax || effectiveMax === slotAnchor(slot)) && visible[slot] === tw.id),
    );
  }
}

/** Settings › Appearance › Remember size for each tool window (off by default, as in IDEA's new UI). */
function rememberEachSize(): boolean {
  return useProject.getState().settings?.appearance?.rememberToolWindowSizes === true;
}

/** Settings › Appearance › Hide open tool windows on shortcut (off by default, as in IDEA). */
function toggleOnShortcut(): boolean {
  return useProject.getState().settings?.appearance?.toggleToolWindowsOnShortcut === true;
}

/** The windows docked on `anchor`'s areas in `visible`. */
function windowsOn(anchor: ToolWindowAnchor, visible: SlotRecord): string[] {
  return [visible[anchor], visible[`${anchor}-split` as ToolWindowSlot]].filter((id): id is string => !!id);
}

/** Forget maximization owned by a window that no longer occupies that side. */
function reconcileMaximizedWindows(
  anchor: ToolWindowAnchor | null,
  before: SlotRecord,
  after: SlotRecord,
  preferences: ToolWindowLayoutState["maximizedWindows"],
) {
  if (!anchor || before === after) return preferences;
  const remaining = windowsOn(anchor, after);
  const moved = windowsOn(anchor, before).filter((id) => preferences[id] && !remaining.includes(id));
  if (!moved.length) return preferences;
  const next = { ...preferences };
  for (const id of moved) delete next[id];
  return next;
}

/** A window shown on a side brings back its remembered size. */
function withRememberedSizes(patch: Partial<ToolWindowLayoutState>): Partial<ToolWindowLayoutState> {
  const s = useToolWindowLayout.getState();
  if (!patch.visible || patch.sizes || !rememberEachSize()) return patch;
  let sizes: Record<ToolWindowAnchor, number> | null = null;
  for (const anchor of ANCHORS) {
    const before = windowsOn(anchor, s.visible);
    const shown = windowsOn(anchor, patch.visible).find((id) => !before.includes(id) && s.windowSizes[id]);
    if (shown && s.windowSizes[shown] !== s.sizes[anchor]) {
      sizes ??= { ...s.sizes };
      sizes[anchor] = s.windowSizes[shown]!;
    }
  }
  return sizes ? { ...patch, sizes } : patch;
}

function update(patch: Partial<ToolWindowLayoutState>, save = true) {
  useToolWindowLayout.setState(withRememberedSizes(patch));
  keepNarrowStashToHiddenSides();
  publishVisibility();
  if (save) persist();
}

export function isToolWindowVisible(id: string): boolean {
  const slot = slotOfId(id);
  const { visible, placements, maximized, detached } = useToolWindowLayout.getState();
  const effectiveMax = maximized && hasRegisteredVisibleOn(maximized, visible, placements) ? maximized : null;
  if (slot && detached.includes(id)) return true;
  return !!slot && (!effectiveMax || effectiveMax === slotAnchor(slot)) && visible[slot] === id;
}

/** Last shown or focused tool window, kept after it is hidden (Jump to Last Tool Window). */
let lastUsed: string | null = null;

/**
 * `seq` of the last focus request that reached its window or was dropped with it. A window with a
 * newer request does not hide as unpinned: a menu that ran the action returns focus to the editor
 * before the window takes it.
 */
let servedFocusSeq = 0;

export function lastUsedToolWindow(): string | null {
  return lastUsed && anchorOf(lastUsed) ? lastUsed : null;
}

/** F12: focus the last used tool window, reopening it if it was hidden. */
export function jumpToLastToolWindow() {
  const id = lastUsedToolWindow() ?? (anchorOf("project") ? "project" : null);
  if (id) focusToolWindow(id);
}

export function showToolWindow(id: string, focus = false) {
  const slot = slotOfId(id);
  if (!slot) return;
  const a = slotAnchor(slot);
  lastUsed = id;
  const s = useToolWindowLayout.getState();
  const wasVisible = isToolWindowVisible(id);
  const detached = isDetachedMode(viewModeOf(id));
  const nextVisible = detached ? s.visible : { ...s.visible, [slot]: id };
  const mounted = s.mounted.has(id) ? s.mounted : new Set(s.mounted).add(id);
  const nextMaximized =
    !wasVisible && s.maximizedWindows[id]
      ? a
      : s.maximized === a && (wasVisible || windowsOn(a, nextVisible).some((wid) => s.maximizedWindows[wid]))
        ? a
        : null;
  update({
    visible: nextVisible,
    detached: detached && !s.detached.includes(id) ? [...s.detached, id] : s.detached,
    // Opening a window puts its button on the stripe (IDEA).
    stripeButtons: s.stripeButtons[id] ? s.stripeButtons : { ...s.stripeButtons, [id]: true },
    mounted,
    lastActive: id,
    stashed: null,
    maximized: detached ? s.maximized : nextMaximized,
    focusRequest: focus ? { id, seq: ++focusSeq } : s.focusRequest,
  });
}

export function hideToolWindow(id: string) {
  const slot = slotOfId(id);
  const s = useToolWindowLayout.getState();
  if (s.detached.includes(id)) {
    update({
      detached: s.detached.filter((wid) => wid !== id),
      lastActive: s.lastActive === id ? null : s.lastActive,
    });
    if (s.focused === id) {
      setFocusedToolWindow(null);
      focusEditor();
    }
    return;
  }
  if (!slot || s.visible[slot] !== id) return;
  if (s.focusRequest?.id === id) servedFocusSeq = s.focusRequest.seq;
  const hadFocus = s.focused === id || isFocusWithinToolWindow(id);
  const nextVisible = { ...s.visible, [slot]: null };
  // The side stays maximized while its other area still shows a registered window.
  const sideEmpty = !hasRegisteredVisibleOn(slotAnchor(slot), nextVisible, s.placements);
  update({
    visible: nextVisible,
    maximized: s.maximized === slotAnchor(slot) && sideEmpty ? null : s.maximized,
    lastActive: s.lastActive === id ? null : s.lastActive,
  });
  if (hadFocus) {
    const partner = s.visible[partnerSlot(slot)];
    if (s.maximized === slotAnchor(slot) && !sideEmpty && partner) focusToolWindow(partner);
    else focusEditor();
  }
}

/** Whether `tw` has a stripe button: the user's choice, else its default. */
export function hasStripeButton(tw: ToolWindowContribution, stripeButtons: Readonly<Record<string, boolean>>): boolean {
  return stripeButtons[tw.id] ?? tw.stripe !== "onUse";
}

/** Stripe button context menu "Hide": closes the window and removes its button (back under "…"). */
export function removeFromStripe(id: string) {
  hideToolWindow(id);
  const s = useToolWindowLayout.getState();
  update({ stripeButtons: { ...s.stripeButtons, [id]: false } });
}

export function toggleToolWindow(id: string) {
  if (isToolWindowVisible(id)) hideToolWindow(id);
  else showToolWindow(id, true);
}

/** Argument of the `toolwindow.<id>` action that makes it {@link toggleToolWindow}. */
export const TOGGLE_TOOL_WINDOW = "toggle";

/**
 * The `toolwindow.<id>` action without an argument: hidden → show + focus; visible → hide immediately when
 * `toggleToolWindowsOnShortcut` is on, otherwise focus first and hide once focused (IDEA).
 */
export function activateToolWindow(id: string) {
  if (!isToolWindowVisible(id)) showToolWindow(id, true);
  else if (!toggleOnShortcut() && useToolWindowLayout.getState().focused !== id && !isFocusWithinToolWindow(id))
    focusToolWindow(id);
  else hideToolWindow(id);
}

export function focusToolWindow(id: string) {
  if (!isToolWindowVisible(id)) return showToolWindow(id, true);
  update({ focusRequest: { id, seq: ++focusSeq }, lastActive: id }, false);
}

/** Whether Hide All Tool Windows would now restore the windows it hid (nothing visible, a stash kept). */
export function toolWindowsRestorable(
  s: Pick<ToolWindowLayoutState, "visible" | "stashed" | "detached"> = useToolWindowLayout.getState(),
) {
  return !!s.stashed && !s.detached.length && !SLOTS.some((slot) => s.visible[slot]);
}

/** Hides every visible window; called again with nothing visible, restores them. */
export function hideAllToolWindows() {
  const s = useToolWindowLayout.getState();
  const anyVisible = s.detached.length > 0 || SLOTS.some((slot) => s.visible[slot]);
  if (anyVisible) {
    const hadFocus = !!s.focused;
    update({
      stashedDetached: s.detached,
      detached: [],
      stashed: { ...s.visible },
      stashedMaximized: s.maximized,
      visible: { ...NONE },
      maximized: null,
      // Restoring the layout must not replay the last activation and steal focus from the editor.
      focusRequest: null,
    });
    if (hadFocus) focusEditor();
  } else if (s.stashed) {
    const visible = reconcile(s.stashed, s.placements) ?? { ...s.stashed };
    const max = s.stashedMaximized;
    const maximizedWindows = reconcileMaximizedWindows(max, s.stashed, visible, s.maximizedWindows);
    update({
      detached: s.stashedDetached,
      stashedDetached: [],
      visible,
      maximized: maximizedWindows === s.maximizedWindows ? max : null,
      maximizedWindows,
      stashed: null,
      stashedMaximized: null,
    });
  }
}

/**
 * Entering Distraction Free Mode: remembers the visible windows and hides
 * them. Windows can still be opened meanwhile (by shortcut); exiting
 * restores the remembered layout, also when a second mode is entered meanwhile.
 * No-op without a project layout loaded.
 */
export function enterDistractionFreeLayout() {
  const s = useToolWindowLayout.getState();
  if (!s.scope) return;
  const hadFocus = !!s.focused;
  update({
    ...(!s.distractionFreeStash && { distractionFreeDetached: s.detached, distractionFreeStash: { ...s.visible } }),
    detached: [],
    visible: { ...NONE },
    maximized: null,
    stashed: null,
  });
  if (hadFocus) focusEditor();
}

export function exitDistractionFreeLayout() {
  const s = useToolWindowLayout.getState();
  if (!s.distractionFreeStash) return;
  const visible = reconcile(s.distractionFreeStash, s.placements) ?? { ...s.distractionFreeStash };
  const mounted = new Set(s.mounted);
  for (const id of Object.values(visible)) if (id) mounted.add(id);
  update({
    visible,
    mounted,
    detached: s.distractionFreeDetached,
    distractionFreeDetached: [],
    distractionFreeStash: null,
    maximized: null,
    stashed: null,
  });
  if (s.focused && !Object.values(visible).includes(s.focused)) focusEditor();
}

const SIDE_SLOTS: readonly ToolWindowSlot[] = ["left", "left-split", "right", "right-split"];

/** A side area the user fills while the window is narrow is their choice now, so it leaves the stash. */
function keepNarrowStashToHiddenSides() {
  const { narrowStash, visible } = useToolWindowLayout.getState();
  if (!narrowStash) return;
  const kept: Partial<SlotRecord> = {};
  for (const slot of SIDE_SLOTS) if (narrowStash[slot] && !visible[slot]) kept[slot] = narrowStash[slot];
  if (Object.keys(kept).length === Object.keys(narrowStash).length) return;
  useToolWindowLayout.setState({ narrowStash: Object.keys(kept).length ? kept : null });
}

/**
 * A window too narrow for the side areas to leave the editor any room hides them; their stripe
 * buttons stay, so one click reopens a window. The layout on disk is untouched.
 */
export function collapseSidesForNarrowWindow() {
  const s = useToolWindowLayout.getState();
  if (!s.scope || s.narrowStash || s.distractionFreeStash) return;
  const shown = SIDE_SLOTS.filter((slot) => s.visible[slot]);
  if (!shown.length) return;
  const stash: Partial<SlotRecord> = {};
  const visible = { ...s.visible };
  for (const slot of shown) {
    stash[slot] = s.visible[slot];
    visible[slot] = null;
  }
  const hadFocus = !!s.focused && shown.some((slot) => s.visible[slot] === s.focused);
  update({
    narrowStash: stash,
    visible,
    maximized: s.maximized === "bottom" ? s.maximized : null,
    lastActive: shown.some((slot) => s.visible[slot] === s.lastActive) ? null : s.lastActive,
  });
  if (hadFocus) focusEditor();
}

/** Puts back the side windows a narrow window hid, except in areas the user has since filled. */
export function restoreSidesAfterNarrowWindow() {
  const s = useToolWindowLayout.getState();
  if (!s.narrowStash) return;
  // Distraction Free and Presentation Mode keep them hidden until the mode ends.
  const visible = { ...(s.distractionFreeStash ?? s.visible) };
  const mounted = new Set(s.mounted);
  for (const slot of SIDE_SLOTS) {
    const id = s.narrowStash[slot];
    if (!id || visible[slot]) continue;
    visible[slot] = id;
    mounted.add(id);
  }
  if (s.distractionFreeStash) update({ distractionFreeStash: visible, narrowStash: null });
  else update({ visible: reconcile(visible, s.placements) ?? visible, mounted, narrowStash: null });
}

export function hideActiveToolWindow() {
  const s = useToolWindowLayout.getState();
  if (s.maximized && !hasRegisteredVisibleOn(s.maximized, s.visible, s.placements)) {
    update({ maximized: null }, false);
    return;
  }
  const id = s.focused ?? s.lastActive;
  if (id) hideToolWindow(id);
}

/**
 * Hide Side Tool Windows (IDEA's HideSideWindows): hides both areas of the side the active
 * (else last active) window is docked on. Nothing when that window isn't shown.
 */
export function hideSideToolWindows() {
  const s = useToolWindowLayout.getState();
  const id = s.focused ?? s.lastActive;
  const anchor = id && isToolWindowVisible(id) ? anchorOf(id) : undefined;
  if (!anchor) return;
  const side = windowsOn(anchor, s.visible);
  const hadFocus = side.some((w) => s.focused === w || isFocusWithinToolWindow(w));
  update({
    visible: { ...s.visible, [anchor]: null, [`${anchor}-split`]: null },
    maximized: s.maximized === anchor ? null : s.maximized,
    lastActive: s.lastActive && side.includes(s.lastActive) ? null : s.lastActive,
  });
  if (hadFocus) focusEditor();
}

/**
 * Toggle all tool windows on a specific side: hides both areas if any window is visible,
 * or restores the last visible windows on that side when all are hidden.
 */
export function toggleAnchorToolWindows(anchor: ToolWindowAnchor) {
  const s = useToolWindowLayout.getState();
  const split: ToolWindowSlot = `${anchor}-split`;
  const side = windowsOn(anchor, s.visible);
  if (side.length > 0) {
    const hadFocus = side.some((w) => s.focused === w || isFocusWithinToolWindow(w));
    update({
      anchorStash: { ...s.anchorStash, [anchor]: { primary: s.visible[anchor], split: s.visible[split] } },
      visible: { ...s.visible, [anchor]: null, [split]: null },
      maximized: s.maximized === anchor ? null : s.maximized,
      lastActive: s.lastActive && side.includes(s.lastActive) ? null : s.lastActive,
    });
    if (hadFocus) focusEditor();
  } else {
    const stash = s.anchorStash[anchor];
    if (stash) update({ anchorStash: { ...s.anchorStash, [anchor]: undefined } });
    // Windows moved to another side since they were hidden stay there.
    const onSide = (id: string | null | undefined): id is string => {
      const slot = id ? slotOfId(id) : undefined;
      return !!slot && slotAnchor(slot) === anchor;
    };
    const restore = [stash?.primary, stash?.split].filter(onSide);
    const first = restore.length ? null : firstStripeWindowOn(anchor);
    for (const id of first ? [first] : restore) showToolWindow(id);
  }
}

/** The side's first docked window with a stripe button: what Toggle opens when nothing was hidden there. */
function firstStripeWindowOn(anchor: ToolWindowAnchor): string | null {
  const { placements, stripeButtons, viewModes } = useToolWindowLayout.getState();
  const docked = [...useContributions.getState().toolWindows.values()]
    .map((tw) => placed(tw, placements))
    .filter(
      (tw) =>
        slotOf(tw) === anchor && hasStripeButton(tw, stripeButtons) && !isDetachedMode(viewModeOf(tw.id, viewModes)),
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return docked[0]?.id ?? null;
}

export function setToolWindowSize(anchor: ToolWindowAnchor, px: number) {
  const s = useToolWindowLayout.getState();
  const v = Math.round(px);
  if (s.maximized === anchor || v < 80 || s.sizes[anchor] === v) return;
  const shown = windowsOn(anchor, s.visible);
  const windowSizes = rememberEachSize()
    ? { ...s.windowSizes, ...Object.fromEntries(shown.map((id) => [id, v])) }
    : s.windowSizes;
  let maximizedWindows = s.maximizedWindows;
  if (shown.some((id) => maximizedWindows[id])) {
    const next = { ...maximizedWindows };
    for (const id of shown) delete next[id];
    maximizedWindows = next;
  }
  update({ sizes: { ...s.sizes, [anchor]: v }, windowSizes, maximizedWindows });
}

export type ResizeDirection = "left" | "right" | "up" | "down";

/** Pixels per Resize Tool Window step. */
export const RESIZE_STEP = 24;

/** Size change of a window docked at `anchor` for an arrow: moving its inner edge outwards grows it. */
export function resizeDelta(anchor: ToolWindowAnchor, dir: ResizeDirection): number {
  const grow = { left: "right", right: "left", bottom: "up" } as const;
  const shrink = { left: "left", right: "right", bottom: "down" } as const;
  return dir === grow[anchor] ? RESIZE_STEP : dir === shrink[anchor] ? -RESIZE_STEP : 0;
}

/** Window › Resize Tool Window: moves the inner edge of the active tool window by one step. */
export function resizeActiveToolWindow(dir: ResizeDirection) {
  const s = useToolWindowLayout.getState();
  const id = s.focused ?? s.lastActive;
  const anchor = id && isToolWindowVisible(id) ? anchorOf(id) : undefined;
  if (!anchor) return;
  const delta = resizeDelta(anchor, dir);
  if (!delta) return;
  const room = (anchor === "bottom" ? window.innerHeight : window.innerWidth) - 160;
  setToolWindowSize(anchor, Math.min(room, s.sizes[anchor] + delta));
}

/** Share of `anchor`'s side given to its primary area when both areas show. */
export function setToolWindowSplit(anchor: ToolWindowAnchor, ratio: number) {
  const s = useToolWindowLayout.getState();
  const v = Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, Math.round(ratio * 1000) / 1000));
  if (!isFinite(v) || s.splits[anchor] === v) return;
  update({ splits: { ...s.splits, [anchor]: v } });
}

export function toggleMaximizeToolWindow(id: string) {
  if (isDetachedMode(viewModeOf(id))) return;
  const a = anchorOf(id);
  if (!a) return;
  const wasVisible = isToolWindowVisible(id);
  if (!wasVisible) showToolWindow(id, true);
  const s = useToolWindowLayout.getState();
  const maximizing = wasVisible ? s.maximized !== a : true;
  const maximizedWindows = { ...s.maximizedWindows };
  if (maximizing) {
    maximizedWindows[id] = true;
  } else {
    for (const wid of windowsOn(a, s.visible)) delete maximizedWindows[wid];
    delete maximizedWindows[id];
  }
  update({ maximized: maximizing ? a : null, maximizedWindows, focusRequest: { id, seq: ++focusSeq } });
}

/** Reveals the editor when navigation opens or focuses an editor tab. */
export function restoreMaximizedToolWindow() {
  const maximized = !!useToolWindowLayout.getState().maximized;
  if (maximized) update({ maximized: null }, false);
  return maximized;
}

/**
 * Focus moved to tool window `id`, or (`id` null) out of the tool windows; `editor`:
 * into the editor area. Unpinned and undocked windows hide when focus lands in the
 * editor or another tool window, not when it goes to a popup, menu or dialog.
 */
export function setFocusedToolWindow(id: string | null, editor = false) {
  const s = useToolWindowLayout.getState();
  const request = s.focusRequest;
  if (id && request?.id === id) servedFocusSeq = request.seq;
  if (s.focused !== id) {
    if (id) lastUsed = id;
    useToolWindowLayout.setState({ focused: id, lastActive: id ?? s.lastActive });
    setContext("toolWindowFocus", !!id);
    setContext("activeToolWindow", id ?? "");
  }
  if (!id && !editor) return;
  for (const slot of SLOTS) {
    const shown = useToolWindowLayout.getState().visible[slot];
    const pending = request?.id === shown && request.seq !== servedFocusSeq;
    const mode = shown && viewModeOf(shown);
    if (shown && shown !== id && !pending && (mode === "dockUnpinned" || mode === "undock")) hideToolWindow(shown);
  }
}

function isFocusWithinToolWindow(id: string): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement?.closest?.("[data-toolwindow]");
  return el?.getAttribute("data-toolwindow") === id;
}

export const toolWindowServiceImpl: ToolWindowService = {
  show: (id, focus) => showToolWindow(id, focus),
  hide: (id, options) => (options?.removeFromStripe ? removeFromStripe(id) : hideToolWindow(id)),
  toggle: toggleToolWindow,
  isVisible: isToolWindowVisible,
};

/** What Window › Tool Window Layouts saves and restores. */
export interface ToolWindowLayoutSnapshot {
  detached?: string[];
  visible: SlotRecord;
  sizes: Record<ToolWindowAnchor, number>;
  windowSizes: Record<string, number>;
  splits: Record<ToolWindowAnchor, number>;
  placements: Record<string, ToolWindowPlacement>;
  stripeButtons: Record<string, boolean>;
  viewModes: Record<string, ToolWindowViewMode>;
  maximizedWindows?: Record<string, boolean>;
}

export function toolWindowLayoutSnapshot(): ToolWindowLayoutSnapshot {
  const s = useToolWindowLayout.getState();
  return {
    detached: [...(s.distractionFreeStash ? s.distractionFreeDetached : s.detached)],
    visible: { ...(s.distractionFreeStash ?? s.visible), ...s.narrowStash },
    sizes: { ...s.sizes },
    windowSizes: { ...s.windowSizes },
    splits: { ...s.splits },
    placements: { ...s.placements },
    stripeButtons: { ...s.stripeButtons },
    viewModes: { ...s.viewModes },
    maximizedWindows: { ...s.maximizedWindows },
  };
}

/** Validates a stored snapshot (unknown shape: from storage). */
export function sanitizeLayoutSnapshot(raw: unknown, version = LAYOUT_VERSION): ToolWindowLayoutSnapshot {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const modes = sanitizeViewModes(r.viewModes);
  return {
    detached: Array.isArray(r.detached)
      ? [
          ...new Set(
            r.detached.filter((id): id is string => typeof id === "string" && isDetachedMode(viewModeOf(id, modes))),
          ),
        ]
      : [],
    visible: sanitizeVisible(r.visible),
    sizes: sanitizeSizes(r.sizes),
    windowSizes: sanitizeWindowSizes(r.windowSizes),
    splits: sanitizeSplits(r.splits),
    placements: sanitizePlacements(r.placements, version),
    stripeButtons: sanitizeStripeButtons(r.stripeButtons),
    viewModes: modes,
    maximizedWindows: sanitizeMaximizedWindows(r.maximizedWindows),
  };
}

/** The built-in layout (Restore Default Layout). */
export function defaultLayoutSnapshot(): ToolWindowLayoutSnapshot {
  return sanitizeLayoutSnapshot(null);
}

/** Applies a saved layout to this project (and persists it as the project's layout). */
export function applyToolWindowLayout(snapshot: ToolWindowLayoutSnapshot) {
  const s = useToolWindowLayout.getState();
  const placements = { ...snapshot.placements };
  // Windows registered later keep their saved area; unknown ones simply never show.
  const visible = reconcile(snapshot.visible, placements) ?? { ...snapshot.visible };
  const mounted = new Set(s.mounted);
  for (const id of Object.values(visible)) if (id) mounted.add(id);
  const hadFocus = !!s.focused && !Object.values(visible).includes(s.focused);
  update({
    visible,
    sizes: { ...snapshot.sizes },
    windowSizes: { ...snapshot.windowSizes },
    splits: { ...snapshot.splits },
    placements,
    stripeButtons: { ...snapshot.stripeButtons },
    viewModes: { ...snapshot.viewModes },
    detached: snapshot.detached ?? [],
    maximizedWindows: sanitizeMaximizedWindows(snapshot.maximizedWindows),
    mounted,
    maximized: null,
    stashed: null,
    distractionFreeStash: null,
    narrowStash: null,
  });
  if (hadFocus) focusEditor();
}

/** Test helper. */
export function resetToolWindowLayout() {
  lastUsed = null;
  useToolWindowLayout.setState(initial());
}
