/**
 * Client state of plugin views: a revision per (plugin, view) that bumps when
 * the plugin asks for a refresh (`viewChanged`), and the messages its code
 * sends to the script of an `html` body (`viewMessage`).
 */
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { projectLocation, useRemote } from "@/platform/remote";

export function currentViewLocation(): string | null {
  return projectLocation(useProject.getState().project?.root);
}

export function useViewLocation(): string | null {
  const root = useProject((s) => s.project?.root);
  useRemote((s) => s.session);
  return projectLocation(root);
}

export const viewKey = (pluginId: string, view: string) => `${pluginId}/${view}`;

/** The tool window a plugin's declared view is shown in. */
export const pluginToolWindowId = (pluginId: string, view: string) => `plugin.${pluginId}.${view}`;

export const useViewRevisions = create<{ revisions: Record<string, number> }>(() => ({ revisions: {} }));

/** The plugin's view content changed: rendered views fetch it again. */
export function bumpView(pluginId: string, view: string) {
  const key = viewKey(pluginId, view);
  useViewRevisions.setState((s) => ({ revisions: { ...s.revisions, [key]: (s.revisions[key] ?? 0) + 1 } }));
}

export function useViewRevision(pluginId: string, view: string): number {
  return useViewRevisions((s) => s.revisions[viewKey(pluginId, view)] ?? 0);
}

export const useViewBadges = create<{ badges: Record<string, string> }>(() => ({ badges: {} }));

/** Normalizes a view badge for display: "", "0", or null clears; digits above 99 render as "99+". */
export function normalizeViewBadge(badge: string | null | undefined): string | null {
  if (badge == null) return null;
  const text = badge.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const count = Number(text);
    if (count === 0) return null;
    return count > 99 ? "99+" : String(count);
  }
  return text;
}

/**
 * Aggregates visible member badges for a plugin tool-window stripe icon:
 * - All active badges numeric (digits or `"99+"`) → sum, capped at `"99+"`.
 * - Any non-numeric text badge → the first active badge in declaration order.
 */
export function aggregateViewBadges(badges: readonly (string | null | undefined)[]): number | string | null {
  const active: string[] = [];
  for (const raw of badges) {
    const normalized = normalizeViewBadge(raw);
    if (normalized !== null) active.push(normalized);
  }
  if (active.length === 0) return null;
  if (active.length === 1) {
    const only = active[0]!;
    return /^\d+$/.test(only) ? Number(only) : only;
  }
  let sum = 0;
  let overflow = false;
  for (const badge of active) {
    if (badge === "99+") {
      overflow = true;
    } else if (/^\d+$/.test(badge)) {
      sum += Number(badge);
    } else {
      return active[0]!;
    }
  }
  if (overflow || sum > 99) return "99+";
  return sum || null;
}

/** Sets (`string`) or clears (`null`, `""`, `"0"`) a plugin view's stripe badge in this window. */
export function setViewBadge(pluginId: string, view: string, badge: string | null) {
  const key = viewKey(pluginId, view);
  const normalized = normalizeViewBadge(badge);
  useViewBadges.setState((s) => {
    if (normalized === null) {
      if (!(key in s.badges)) return s;
      const { [key]: _, ...rest } = s.badges;
      return { badges: rest };
    }
    if (s.badges[key] === normalized) return s;
    return { badges: { ...s.badges, [key]: normalized } };
  });
}

/** Replaces all view badges for this window from a backend snapshot. */
export function replaceViewBadges(items: readonly { pluginId: string; view: string; badge: string }[]) {
  const badges: Record<string, string> = {};
  for (const item of items) {
    const normalized = normalizeViewBadge(item.badge);
    if (normalized !== null) badges[viewKey(item.pluginId, item.view)] = normalized;
  }
  useViewBadges.setState({ badges });
}

/** Clears all view badges in this window (e.g. on project switch). */
export function clearViewBadges() {
  useViewBadges.setState((s) => (Object.keys(s.badges).length ? { badges: {} } : s));
}

type MessageListener = (message: string) => void;
interface MessageSubscription {
  listener: MessageListener;
  frame: boolean;
}
interface PendingMessage {
  message: string;
  at: number;
}

const MAX_PENDING_VIEW_MESSAGES = 16;
const PENDING_VIEW_MESSAGE_TTL_MS = 10_000;

const messageListeners = new Map<string, Set<MessageSubscription>>();
const pendingViewMessages = new Map<string, PendingMessage[]>();

/** Clears any buffered view messages awaiting a mounting frame (e.g. on project switch). */
export function clearPendingViewMessages() {
  pendingViewMessages.clear();
}

/** Delivers a plugin's message to the frames of its view, buffering briefly if no frame is mounted yet. */
export function deliverViewMessage(pluginId: string, view: string, message: string) {
  const key = viewKey(pluginId, view);
  const subs = messageListeners.get(key);
  let deliveredToFrame = false;
  if (subs) {
    for (const sub of subs) {
      if (sub.frame) deliveredToFrame = true;
      sub.listener(message);
    }
  }
  if (!deliveredToFrame) {
    const now = Date.now();
    const queue = (pendingViewMessages.get(key) ?? []).filter((entry) => now - entry.at <= PENDING_VIEW_MESSAGE_TTL_MS);
    if (queue.length >= MAX_PENDING_VIEW_MESSAGES) queue.shift();
    queue.push({ message, at: now });
    pendingViewMessages.set(key, queue);
  }
}

export function onViewMessage(
  pluginId: string,
  view: string,
  listener: MessageListener,
  options?: { frame?: boolean },
): () => void {
  const key = viewKey(pluginId, view);
  const frame = options?.frame === true;
  const sub: MessageSubscription = { listener, frame };
  const set = messageListeners.get(key) ?? new Set();
  set.add(sub);
  messageListeners.set(key, set);
  if (frame) {
    const queued = pendingViewMessages.get(key);
    if (queued) {
      pendingViewMessages.delete(key);
      const now = Date.now();
      for (const entry of queued) {
        if (now - entry.at <= PENDING_VIEW_MESSAGE_TTL_MS) listener(entry.message);
      }
    }
  }
  return () => {
    set.delete(sub);
    if (!set.size) messageListeners.delete(key);
  };
}
