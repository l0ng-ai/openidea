/**
 * Client state and per-tab message routing for plugin web editor tabs
 * (`[[contributes.webTabs]]`, API 1.23).
 *
 * Each declared web tab template (`(pluginId, tabId)`) can back any number of
 * keyed editor tabs (`key`, e.g. `"ch:C123"`, `"th:C123:1700.001"`, `"dm:D456"`).
 * Metadata (`title`, `icon`, `params`, `badge`, `badgeTooltip`) and message
 * queues are isolated by `(pluginId, tabId, key)` so background updates and
 * replies target the exact tab instance.
 */
import { create } from "zustand";
import type { TabBadge, WebTab, WebTabPatch } from "@/bindings";
import { ICON_NAMES, registerExternalIcons } from "@/ui";
import { notifyTabTitlesChanged } from "@/workbench/contributions";
import { normalizeViewBadge } from "./viewStore";

export const PLUGIN_WEB_TAB_EDITOR_KIND = "pluginWebTab";

const BUILTIN_ICONS = new Set<string>(ICON_NAMES);
const MAX_WEB_TAB_ICON_DATA_URI = 48 * 1024;
const RASTER_DATA_URI_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;

const registeredSvgIcons = new Map<string, () => void>();

function svgHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

export function webTabSvgIconName(pluginId: string, svg: string): string {
  return `ext:${pluginId}/webTabSvg-${svgHash(svg)}`;
}

const TAB_BADGES = new Set<string>(["none", "neutral", "accent", "warning", "danger", "success"]);

function optString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optTabBadge(value: unknown): TabBadge | null {
  return typeof value === "string" && TAB_BADGES.has(value) ? (value as TabBadge) : null;
}

/** Registers sanitized package SVG markup as an external icon and returns its `ext:` name. */
export function registerWebTabSvgIcon(pluginId: string, svg: string | null | undefined): string | null {
  if (typeof svg !== "string" || !svg.trimStart().startsWith("<svg")) return null;
  const name = webTabSvgIconName(pluginId, svg);
  if (!registeredSvgIcons.has(name)) {
    registeredSvgIcons.set(name, registerExternalIcons([[name, svg]]));
  }
  return name;
}

function pruneUnusedWebTabSvgIcons() {
  if (registeredSvgIcons.size === 0) return;
  const liveNames = new Set<string>();
  for (const tab of Object.values(useWebTabs.getState().tabs)) {
    if (tab.iconSvg) liveNames.add(webTabSvgIconName(tab.pluginId, tab.iconSvg));
  }
  for (const [name, dispose] of registeredSvgIcons) {
    if (!liveNames.has(name)) {
      dispose();
      registeredSvgIcons.delete(name);
    }
  }
}

export interface WebTabDecl {
  id: string;
  title: string;
  icon?: string | null;
  iconDark?: string | null;
  web: string;
  frames?: string[];
  keepAlive?: boolean;
  restorable?: boolean;
  review?: boolean;
  reviewGeneration?: string;
}

export interface RegisteredWebTabDecl {
  pluginId: string;
  decl: WebTabDecl;
  /** Built-in icon name or registered external SVG icon (`ext:...`). */
  resolvedIcon: string;
}

/**
 * Plain JSON stored in `EditorInput.data` so restored sessions can hydrate immediately. Runtime
 * icon markup and image data stay in live state only: they are not saved with the session, and a
 * restored tab shows its declared icon until the plugin opens or updates it again.
 */
export interface PluginWebTabInputData {
  pluginId: string;
  tabId: string;
  key: string;
  title: string;
  icon?: string | null;
  params?: string | null;
  badge?: TabBadge | null;
  badgeText?: string | null;
  badgeTooltip?: string | null;
}

export interface WebTabState {
  pluginId: string;
  tabId: string;
  key: string;
  title: string;
  icon: string | null;
  iconSvg: string | null;
  iconData: string | null;
  params: string | null;
  badge: TabBadge | null;
  badgeText: string | null;
  badgeTooltip: string | null;
}

export const webTabDeclKey = (pluginId: string, tabId: string) => `${pluginId}/${tabId}`;

export function webTabInputKey(pluginId: string, tabId: string, key: string): string {
  return `${PLUGIN_WEB_TAB_EDITOR_KIND}:${JSON.stringify([pluginId, tabId, key])}`;
}

/** Built-in icon name if recognized, else `null`. */
export function resolveBuiltinTabIcon(icon: string | null | undefined): string | null {
  if (typeof icon !== "string" || !icon) return null;
  return BUILTIN_ICONS.has(icon) ? icon : null;
}

/** Client-side defence-in-depth guard for a validated leading raster `iconData` URI. */
export function resolveWebTabIconData(iconData: string | null | undefined): string | null {
  if (typeof iconData !== "string" || !iconData || iconData.length > MAX_WEB_TAB_ICON_DATA_URI) return null;
  return RASTER_DATA_URI_RE.test(iconData) ? iconData : null;
}

// --- Declared templates (`[[contributes.webTabs]]`) -------------------------------

export const useWebTabDecls = create<{ decls: Record<string, RegisteredWebTabDecl> }>(() => ({ decls: {} }));

export function registerWebTabDecl(
  pluginId: string,
  decl: WebTabDecl,
  initialIcon: string,
): { setIcon: (icon: string) => void; dispose: () => void } {
  const k = webTabDeclKey(pluginId, decl.id);
  let entry: RegisteredWebTabDecl = { pluginId, decl, resolvedIcon: initialIcon };
  useWebTabDecls.setState((s) => ({ decls: { ...s.decls, [k]: entry } }));
  notifyTabTitlesChanged();
  return {
    setIcon(icon: string) {
      useWebTabDecls.setState((s) => {
        if (s.decls[k] !== entry) return s;
        entry = { ...entry, resolvedIcon: icon };
        return { decls: { ...s.decls, [k]: entry } };
      });
      notifyTabTitlesChanged();
    },
    dispose() {
      useWebTabDecls.setState((s) => {
        if (s.decls[k] !== entry) return s;
        const { [k]: _, ...rest } = s.decls;
        return { decls: rest };
      });
      notifyTabTitlesChanged();
    },
  };
}

export function getWebTabDecl(pluginId: string, tabId: string): RegisteredWebTabDecl | undefined {
  return useWebTabDecls.getState().decls[webTabDeclKey(pluginId, tabId)];
}

// --- Live tab instances -----------------------------------------------------------

export const useWebTabs = create<{ tabs: Record<string, WebTabState> }>(() => ({ tabs: {} }));

export function webTabInputData(pluginId: string, tab: WebTab): PluginWebTabInputData {
  return {
    pluginId,
    tabId: tab.tabId,
    key: tab.key,
    title: tab.title,
    icon: tab.icon ?? null,
    params: tab.params ?? null,
    badge: tab.badge ?? null,
    badgeTooltip: tab.badgeTooltip ?? null,
  };
}

/** Inserts or updates live metadata for a tab being opened. */
export function upsertWebTab(pluginId: string, tab: WebTab, iconSvg: string | null = null): WebTabState {
  const inputKey = webTabInputKey(pluginId, tab.tabId, tab.key);
  const existing = useWebTabs.getState().tabs[inputKey];
  const nextBadge = tab.badge ?? null;
  const keepBadgeText = nextBadge && nextBadge !== "none" ? (existing?.badgeText ?? null) : null;
  const next: WebTabState = {
    pluginId,
    tabId: tab.tabId,
    key: tab.key,
    title: tab.title,
    icon: tab.icon ?? null,
    iconSvg: iconSvg ?? null,
    iconData: tab.iconData ?? null,
    params: tab.params ?? null,
    badge: nextBadge,
    badgeText: keepBadgeText,
    badgeTooltip: tab.badgeTooltip ?? null,
  };
  if (next.iconSvg) registerWebTabSvgIcon(pluginId, next.iconSvg);
  useWebTabs.setState((s) => ({ tabs: { ...s.tabs, [inputKey]: next } }));
  pruneUnusedWebTabSvgIcons();
  notifyTabTitlesChanged();
  return next;
}

/** Hydrates live state from persisted `EditorInput.data` if not already loaded. */
export function ensureWebTabState(inputKey: string, data: PluginWebTabInputData): WebTabState {
  const existing = useWebTabs.getState().tabs[inputKey];
  if (existing) return existing;
  const state: WebTabState = {
    pluginId: data.pluginId,
    tabId: data.tabId,
    key: data.key,
    title: data.title,
    icon: optString(data.icon),
    iconSvg: null,
    iconData: null,
    params: optString(data.params),
    badge: optTabBadge(data.badge),
    badgeText: normalizeViewBadge(optString(data.badgeText)),
    badgeTooltip: optString(data.badgeTooltip),
  };
  useWebTabs.setState((s) => (s.tabs[inputKey] ? s : { tabs: { ...s.tabs, [inputKey]: state } }));
  return state;
}

/** Applies a partial patch from `views.update-web-tab`. */
export function patchWebTab(
  pluginId: string,
  tabId: string,
  key: string,
  patch: WebTabPatch,
  iconSvg: string | null = null,
): boolean {
  const inputKey = webTabInputKey(pluginId, tabId, key);
  let updated = false;
  let titleOrIconChanged = false;
  useWebTabs.setState((s) => {
    const cur = s.tabs[inputKey];
    if (!cur) return s;
    const next: WebTabState = { ...cur };
    if (patch.title != null) {
      if (next.title !== patch.title) titleOrIconChanged = true;
      next.title = patch.title;
    }
    if (patch.icon != null) {
      const icon = patch.icon === "" ? null : patch.icon;
      const nextSvg = patch.icon === "" ? null : (iconSvg ?? null);
      if (next.icon !== icon || next.iconSvg !== nextSvg) titleOrIconChanged = true;
      next.icon = icon;
      next.iconSvg = nextSvg;
      if (nextSvg) registerWebTabSvgIcon(pluginId, nextSvg);
    }
    if (patch.iconData != null) {
      const nextData = patch.iconData === "" ? null : patch.iconData;
      if (next.iconData !== nextData) titleOrIconChanged = true;
      next.iconData = nextData;
    }
    if (patch.params != null) {
      next.params = patch.params === "" ? null : patch.params;
    }
    if (patch.badgeText != null) {
      next.badgeText = patch.badgeText === "" ? null : normalizeViewBadge(patch.badgeText);
    }
    if (patch.badge != null) {
      next.badge = patch.badge;
      if (patch.badge === "none") {
        next.badgeText = null;
      }
    }
    if (patch.badgeTooltip != null) {
      next.badgeTooltip = patch.badgeTooltip === "" ? null : patch.badgeTooltip;
    }
    updated = true;
    return { tabs: { ...s.tabs, [inputKey]: next } };
  });
  if (updated) pruneUnusedWebTabSvgIcons();
  if (titleOrIconChanged) notifyTabTitlesChanged();
  return updated;
}

export function removeWebTab(inputKey: string) {
  useWebTabs.setState((s) => {
    if (!(inputKey in s.tabs)) return s;
    const { [inputKey]: _, ...rest } = s.tabs;
    return { tabs: rest };
  });
  pruneUnusedWebTabSvgIcons();
  pendingTabMessages.delete(inputKey);
}

export function clearWebTabs(pluginId?: string, tabId?: string) {
  if (!pluginId) {
    useWebTabs.setState((s) => (Object.keys(s.tabs).length ? { tabs: {} } : s));
    pruneUnusedWebTabSvgIcons();
    pendingTabMessages.clear();
    return;
  }
  useWebTabs.setState((s) => {
    let changed = false;
    const tabs: Record<string, WebTabState> = {};
    for (const [k, v] of Object.entries(s.tabs)) {
      if (v.pluginId === pluginId && (!tabId || v.tabId === tabId)) {
        changed = true;
        pendingTabMessages.delete(k);
      } else {
        tabs[k] = v;
      }
    }
    return changed ? { tabs } : s;
  });
  pruneUnusedWebTabSvgIcons();
}

// --- Per-tab message bus (`views.post-tab-message`) -------------------------------

type TabMessageListener = (message: string) => void;
interface PendingTabMessage {
  message: string;
  at: number;
}

const MAX_PENDING_TAB_MESSAGES = 32;
const PENDING_TAB_MESSAGE_TTL_MS = 10_000;

const tabMessageListeners = new Map<string, Set<TabMessageListener>>();
const pendingTabMessages = new Map<string, PendingTabMessage[]>();

export function clearPendingWebTabMessages() {
  pendingTabMessages.clear();
}

/** Delivers a message to the frame(s) of `(pluginId, tabId, key)`, buffering briefly until mounted. */
export function deliverWebTabMessage(pluginId: string, tabId: string, key: string, message: string) {
  const inputKey = webTabInputKey(pluginId, tabId, key);
  const subs = tabMessageListeners.get(inputKey);
  if (subs && subs.size > 0) {
    for (const fn of subs) fn(message);
    return;
  }
  const now = Date.now();
  const queue = (pendingTabMessages.get(inputKey) ?? []).filter(
    (entry) => now - entry.at <= PENDING_TAB_MESSAGE_TTL_MS,
  );
  if (queue.length >= MAX_PENDING_TAB_MESSAGES) {
    queue.shift();
    console.debug(`plugin ${pluginId}: dropped oldest buffered message for web tab ${tabId}/${key}`);
  }
  queue.push({ message, at: now });
  pendingTabMessages.set(inputKey, queue);
}

export function onWebTabMessage(
  pluginId: string,
  tabId: string,
  key: string,
  listener: TabMessageListener,
): () => void {
  const inputKey = webTabInputKey(pluginId, tabId, key);
  const set = tabMessageListeners.get(inputKey) ?? new Set();
  set.add(listener);
  tabMessageListeners.set(inputKey, set);
  const queued = pendingTabMessages.get(inputKey);
  if (queued) {
    pendingTabMessages.delete(inputKey);
    const now = Date.now();
    for (const entry of queued) {
      if (now - entry.at <= PENDING_TAB_MESSAGE_TTL_MS) listener(entry.message);
    }
  }
  return () => {
    set.delete(listener);
    if (!set.size) tabMessageListeners.delete(inputKey);
  };
}
