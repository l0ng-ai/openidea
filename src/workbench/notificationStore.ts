/** Notification center: balloons + history, backing `NotificationService`. */
import type { ReactNode } from "react";
import { create } from "zustand";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { buildToolRecovery } from "@/platform/buildToolRecovery";
import { tx, txTemplate } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { playTone } from "@/platform/sound";
import type { NotificationService } from "./contributions";

export type NotificationLevel = "info" | "warning" | "error";

export interface IdeNotification {
  id: number;
  key?: string;
  /** What "Don't Show Again" mutes instead of the key or title (see `NotificationService.notify`). */
  muteId?: string;
  level: NotificationLevel;
  icon?: string;
  title: string;
  body?: ReactNode;
  actions?: Array<{ label: string; run: () => void }>;
  time: number;
  read: boolean;
  /** Text shown as written (see `NotificationService.notify`). */
  verbatim?: boolean;
  /** Currently shown as a balloon. */
  balloon: boolean;
  sticky: boolean;
  suppressGroupAction?: boolean;
  /** The answer to a command the user ran. */
  userInitiated?: boolean;
  group: string;
  /** Listed in the Notifications tool window (the group's "Show in tool window"). */
  logged: boolean;
}

/** Notification groups shown in Settings › Appearance & Behavior › Notifications. */
export const NOTIFICATION_GROUPS: ReadonlyArray<{ id: string; title: string }> = [
  { id: "system", title: "System Messages" },
  { id: "lsp", title: "Language Servers" },
  { id: "vcs", title: "Version Control" },
  { id: "run", title: "Run and Debug" },
  { id: "tools", title: "External Tools" },
  { id: "search", title: "Find in Files" },
  { id: "plugins", title: "Plugins" },
  { id: "terminal", title: "Terminal" },
  { id: "updates", title: "IDE Updates" },
  { id: "distractionFree", title: "Distraction Free Mode" },
  { id: "systemHotkeys", title: "Shortcut Conflicts" },
];

export type NotificationDisplay = "balloon" | "sticky" | "none";

interface NotificationPrefs {
  balloons: boolean;
  sound: boolean;
  display: NotificationDisplay;
  log: boolean;
}

/** Settings › Notifications for one group (raw settings: the shell does not depend on the settings feature). */
export function notificationPrefs(group: string): NotificationPrefs {
  const n = useProject.getState().settings?.notifications;
  const g = n?.groups?.[group];
  const display = g?.display === "sticky" || g?.display === "none" ? g.display : "balloon";
  return { balloons: n?.balloons !== false, sound: n?.sound === true, display, log: g?.log !== false };
}

/** Stable identifier used when muting a single notification with "Don't Show Again". */
export function notificationSuppressionId(n: { muteId?: string; key?: string; title?: string }): string {
  return n.muteId ?? n.key ?? n.title ?? "";
}

/** A notification muted with "Don't Show Again": matched by `id`, listed by `title` (a catalog key unless `verbatim`). */
export interface MutedNotification {
  id: string;
  title: string;
  verbatim: boolean;
}

/** Notifications muted via "Don't Show Again" (Settings › Notifications). */
export function mutedNotifications(): MutedNotification[] {
  return (useProject.getState().settings?.notifications?.muted ?? []).flatMap((m) =>
    m.id ? [{ id: m.id, title: m.title || m.id, verbatim: m.verbatim === true }] : [],
  );
}

/** Per project root and never in `.openidea/settings.toml`, which the team shares (IDEA's workspace.xml). */
const PROJECT_MUTED_PREFIX = "openidea.mutedNotifications.v1:";

/** Notifications muted via "Don't Show Again for This Project" in the project at `root`. */
export function projectMutedNotifications(root: string | undefined): MutedNotification[] {
  if (!root) return [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PROJECT_MUTED_PREFIX + root) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return (raw as Array<Partial<MutedNotification> | null>).flatMap((m) =>
      typeof m?.id === "string" && m.id
        ? [{ id: m.id, title: typeof m.title === "string" ? m.title : m.id, verbatim: m.verbatim === true }]
        : [],
    );
  } catch {
    return [];
  }
}

function storeProjectMuted(root: string, muted: MutedNotification[]) {
  try {
    if (muted.length) localStorage.setItem(PROJECT_MUTED_PREFIX + root, JSON.stringify(muted));
    else localStorage.removeItem(PROJECT_MUTED_PREFIX + root);
  } catch {
    /* storage unavailable */
  }
}

/** Shows the notifications `ids` in the project at `root` again; returns the ones still muted there. */
export function restoreInProject(root: string, ids: ReadonlySet<string>): MutedNotification[] {
  const muted = projectMutedNotifications(root).filter((m) => !ids.has(m.id));
  storeProjectMuted(root, muted);
  return muted;
}

/** Muted everywhere or in the open project. */
export function isMuted(n: Parameters<typeof notificationSuppressionId>[0]): boolean {
  const id = notificationSuppressionId(n);
  if (!id) return false;
  const root = useProject.getState().project?.root;
  return [...mutedNotifications(), ...projectMutedNotifications(root)].some((m) => m.id === id);
}

/**
 * Errors and results of the user's own commands always show; other notifications offer Don't Show Again, which
 * mutes this notification only (Settings › Notifications lists muted ones).
 */
export function canSuppress(
  n: Pick<IdeNotification, "level" | "group" | "muteId" | "key" | "suppressGroupAction"> &
    Partial<Pick<IdeNotification, "title" | "userInitiated">>,
): boolean {
  return (
    n.suppressGroupAction !== false &&
    !n.userInitiated &&
    n.level !== "error" &&
    notificationPrefs(n.group).display !== "none" &&
    !isMuted(n)
  );
}

/** `canSuppress`, for the open project only; app-wide notifications (updates) belong to no project. */
export function canSuppressInProject(n: Parameters<typeof canSuppress>[0]): boolean {
  return !!useProject.getState().project && n.group !== "updates" && canSuppress(n);
}

/** `muted` with `n` added, replacing an earlier entry. */
function withMuted(
  muted: MutedNotification[],
  n: { muteId?: string; key?: string; title?: string; verbatim?: boolean },
) {
  const id = notificationSuppressionId(n);
  // The title is kept for Settings: a muted notification never shows again to name itself.
  const entry: MutedNotification = { id, title: n.title || id, verbatim: n.verbatim === true };
  return [...muted.filter((m) => m.id !== id), entry].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * "Don't Show Again": mutes this notification by its mute id (or key, or title when it has
 * neither) without changing its group setting (Settings › Notifications lists muted ones).
 */
export async function suppressKey(n: {
  muteId?: string;
  key?: string;
  title?: string;
  verbatim?: boolean;
}): Promise<void> {
  const id = notificationSuppressionId(n);
  if (!id) return;
  const muted = withMuted(mutedNotifications(), n);
  const settings = await call(commands.settingsSet("global", "notifications.muted", JSON.stringify(muted)));
  useProject.setState({ settings });
  dismissMuted(id);
}

/** "Don't Show Again for This Project": as `suppressKey`, in the open project only. */
export function suppressKeyInProject(n: { muteId?: string; key?: string; title?: string; verbatim?: boolean }): void {
  const id = notificationSuppressionId(n);
  const root = useProject.getState().project?.root;
  if (!id || !root) return;
  storeProjectMuted(root, withMuted(projectMutedNotifications(root), n));
  dismissMuted(id);
}

/** Closes the balloons of a notification just muted; the tool window keeps its entries. */
function dismissMuted(id: string) {
  useNotifications.setState((s) => ({
    items: s.items.flatMap((x) =>
      notificationSuppressionId(x) !== id || !x.balloon ? [x] : x.logged ? [{ ...x, balloon: false }] : [],
    ),
  }));
}

function groupOf(n: { group?: string; key?: string }): string {
  if (n.group) return n.group;
  if (n.key?.startsWith("app.update")) return "updates";
  if (n.key?.startsWith("lsp")) return "lsp";
  return "system";
}

/** Short notification chime ("Play sound"). */
function playSound() {
  playTone({ fadeSec: 0.25 });
}

interface NotificationState {
  items: IdeNotification[];
}

export const useNotifications = create<NotificationState>(() => ({ items: [] }));

/** IDEA fades balloons out after 10 s; errors are sticky balloons (as IDEA's error groups). */
export const BALLOON_TIMEOUT: Record<NotificationLevel, number | null> = { info: 10000, warning: 10000, error: null };
/**
 * Sticky balloons fade too, after 5 minutes of active window time, as in IDEA:
 * the notification stays unread in the Notifications tool window. One that the
 * tool window does not list stays until dismissed.
 */
export const STICKY_BALLOON_TIMEOUT = 5 * 60 * 1000;

/** Fade-out delay of a balloon, or null when it stays until dismissed. */
export function balloonTimeout(n: Pick<IdeNotification, "level" | "sticky" | "logged">): number | null {
  if (n.sticky) return n.logged ? STICKY_BALLOON_TIMEOUT : null;
  return BALLOON_TIMEOUT[n.level] ?? BALLOON_TIMEOUT.info;
}
const MAX_HISTORY = 200;
/** Balloons on screen at once; extras are dropped from the queue. */
const MAX_BALLOONS = 3;
let seq = 0;
/** Logged balloons defer to the Notifications tool window while it is open. */
let balloonListOpen = false;

/** Errors and sticky balloons with an action yield only to another sticky balloon. */
function holdsBalloonSlot(n: Pick<IdeNotification, "level" | "sticky" | "actions">): boolean {
  return n.level === "error" || (n.sticky && (n.actions?.length ?? 0) > 0);
}

function balloonCandidates(items: IdeNotification[], listOpen: boolean): IdeNotification[] {
  return items.filter((n) => n.balloon && (!listOpen || !n.logged));
}

/** Newest balloons that fit on screen; a later info never pushes out a held slot. */
export function visibleBalloons(items: IdeNotification[], listOpen: boolean): IdeNotification[] {
  const candidates = balloonCandidates(items, listOpen);
  if (candidates.length <= MAX_BALLOONS) return candidates;
  const visible = candidates.slice(0, MAX_BALLOONS);
  const visibleIds = new Set(visible.map((n) => n.id));
  for (const n of candidates) {
    if (visibleIds.has(n.id) || !holdsBalloonSlot(n)) continue;
    const victim = [...visible].reverse().find((v) => !v.sticky && v.level !== "error");
    if (!victim) break;
    visibleIds.delete(victim.id);
    visibleIds.add(n.id);
    visible[visible.findIndex((v) => v.id === victim.id)] = n;
  }
  return candidates.filter((n) => visibleIds.has(n.id));
}

function dropBalloon(items: IdeNotification[], id: number): IdeNotification[] {
  return items.flatMap((x) => (x.id !== id ? [x] : x.logged ? [{ ...x, balloon: false }] : []));
}

/** Drops balloons that do not fit among the visible three, as `dismissBalloon` does. */
function dropOverflowBalloons() {
  const { items } = useNotifications.getState();
  const keep = new Set(visibleBalloons(items, balloonListOpen).map((n) => n.id));
  const drop = balloonCandidates(items, balloonListOpen).filter((n) => !keep.has(n.id));
  if (!drop.length) return;
  useNotifications.setState((s) => ({
    items: drop.reduce((next, n) => dropBalloon(next, n.id), s.items),
  }));
}

export function setBalloonListOpen(open: boolean) {
  balloonListOpen = open;
  dropOverflowBalloons();
}

/**
 * OS toasts for a burst of balloons (an external agent editing files while OpenIDEA
 * is in the background, a build) are coalesced: the first shows at once, the ones
 * that follow within a quiet period become one toast naming the last and how many
 * more arrived. Balloons and the Notifications tool window keep every notification.
 */
const SYSTEM_TOAST_QUIET_MS = 3000;
/** A steady stream still raises a summary this often. */
const SYSTEM_TOAST_MAX_WAIT_MS = 30_000;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastBatch: Array<{ title: string; body: string; silent: boolean }> = [];
let toastBatchStart = 0;

function showToast(title: string, body: string, silent: boolean) {
  void call(commands.showSystemNotification(title, body, silent)).catch(() => {});
}

/** Ends a quiet period: the toasts held back during it, as one. */
function flushToasts() {
  const batch = toastBatch;
  toastBatch = [];
  if (!batch.length) {
    toastTimer = undefined;
    return;
  }
  const last = batch[batch.length - 1]!;
  const more = batch.length - 1;
  const count = more === 1 ? tx`${more} more notification` : tx`${more} more notifications`;
  showToast(
    last.title,
    more === 0 ? last.body : [last.body, count].filter(Boolean).join("\n"),
    batch.every((toast) => toast.silent),
  );
  // What arrives right after the summary joins the next one.
  toastTimer = setTimeout(flushToasts, SYSTEM_TOAST_QUIET_MS);
}

function systemToast(title: string, body: string, silent: boolean) {
  if (toastTimer === undefined) {
    showToast(title, body, silent);
    toastTimer = setTimeout(flushToasts, SYSTEM_TOAST_QUIET_MS);
    return;
  }
  if (!toastBatch.length) toastBatchStart = Date.now();
  toastBatch.push({ title, body, silent });
  clearTimeout(toastTimer);
  const waited = Date.now() - toastBatchStart;
  toastTimer = setTimeout(flushToasts, Math.max(0, Math.min(SYSTEM_TOAST_QUIET_MS, SYSTEM_TOAST_MAX_WAIT_MS - waited)));
}

export function notify(n: Parameters<NotificationService["notify"]>[0]): number {
  const id = ++seq;
  const group = groupOf(n);
  const prefs = notificationPrefs(group);
  // Don't Show Again muted this notification; the answer to a command the user ran still pops up.
  if (isMuted(n) && n.userInitiated !== true) return id;
  // The answer to a command the user ran is not a notification they opted out of.
  const balloon = n.userInitiated === true || (prefs.balloons && prefs.display !== "none");
  const sticky = prefs.display === "sticky" || (n.sticky ?? BALLOON_TIMEOUT[n.level] === null);
  // Neither shown nor listed: dropped, as IDEA's "No popup" + no log.
  if (!balloon && !prefs.log) return id;
  const item: IdeNotification = {
    id,
    key: n.key,
    muteId: n.muteId,
    level: n.level,
    icon: n.icon,
    title: n.title,
    body: n.body,
    actions: n.actions,
    verbatim: n.verbatim,
    time: Date.now(),
    read: false,
    balloon,
    sticky,
    suppressGroupAction: n.suppressGroupAction,
    userInitiated: n.userInitiated,
    group,
    logged: prefs.log,
  };
  useNotifications.setState((s) => {
    const rest = n.key ? s.items.filter((x) => x.key !== n.key) : s.items;
    return { items: [item, ...rest].slice(0, MAX_HISTORY) };
  });
  if (balloon) dropOverflowBalloons();
  // OS toast owns the chime when system notifications are on and the app is backgrounded.
  const systemOn = useProject.getState().settings?.notifications?.systemNotifications !== false;
  const backgrounded = typeof document !== "undefined" && !document.hasFocus();
  const system = n.system !== false;
  if (balloon && prefs.sound && !n.silent && !(backgrounded && (systemOn || !system))) playSound();
  if (balloon && system && isTauri()) {
    // In the UI language, as the balloon shows it; a plugin's own text stays as written.
    const shown = (text: string) => (n.verbatim ? text : txTemplate(text));
    const plain = typeof n.body === "string" ? shown(n.body) : "";
    systemToast(shown(n.title), plain, n.silent === true);
  }
  return id;
}

/**
 * Records a notification the user was already shown in another window: the standalone
 * Settings window has no Notifications tool window, so its balloons would otherwise
 * never reach the history. No balloon of its own, and none of the original's buttons —
 * they belong to the window that showed it.
 */
export function recordNotification(n: {
  level: NotificationLevel;
  title: string;
  body?: string;
  group?: string;
  key?: string;
  muteId?: string;
  icon?: string;
  verbatim?: boolean;
  suppressGroupAction?: boolean;
  time?: number;
}): number {
  const id = ++seq;
  const group = groupOf(n);
  if (!notificationPrefs(group).log) return id;
  const item: IdeNotification = {
    id,
    key: n.key,
    muteId: n.muteId,
    level: n.level,
    icon: n.icon,
    title: n.title,
    body: n.body,
    time: n.time ?? Date.now(),
    read: false,
    verbatim: n.verbatim,
    balloon: false,
    sticky: false,
    suppressGroupAction: n.suppressGroupAction,
    group,
    logged: true,
  };
  useNotifications.setState((s) => {
    const rest = n.key ? s.items.filter((x) => x.key !== n.key) : s.items;
    return { items: [item, ...rest].slice(0, MAX_HISTORY) };
  });
  return id;
}

export function dismissBalloon(id: number) {
  useNotifications.setState((s) => ({
    // Unlogged notifications only existed for their balloon.
    items: dropBalloon(s.items, id),
  }));
}

/** Hides the balloon for `key`: the condition it reported no longer holds. */
export function expireNotification(key: string) {
  // Called on every success (a server turning ready): nothing shown, no new state.
  if (!useNotifications.getState().items.some((x) => x.key === key && x.balloon)) return;
  useNotifications.setState((s) => ({
    items: s.items.flatMap((x) => (x.key !== key || !x.balloon ? [x] : x.logged ? [{ ...x, balloon: false }] : [])),
  }));
}

export function removeNotification(id: number) {
  useNotifications.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

export function clearNotifications() {
  useNotifications.setState({ items: [] });
}

/** A project switch drops the previous project's notifications; app-wide ones (updates) stay. */
export function clearProjectNotifications() {
  useNotifications.setState((s) => ({ items: s.items.filter((x) => x.group === "updates") }));
}

/** The list was seen: its entries are read; unlogged balloons were not shown there. */
export function markAllNotificationsRead() {
  useNotifications.setState((s) => ({
    items: s.items.map((x) => (!x.logged || (x.read && !x.balloon) ? x : { ...x, read: true, balloon: false })),
  }));
}

export const notificationServiceImpl: NotificationService = {
  notify: (n) => void notify(n),
  expire: expireNotification,
};

export function installNotifyEvents(): () => void {
  return onIdeEvent(
    "notify",
    // Backend text may carry values (paths, names); `{name}` catalog templates translate it.
    (e) => {
      const recovery = e.body ? buildToolRecovery(e.body) : undefined;
      void notify({
        level: e.level,
        title: txTemplate(e.title),
        ...recovery,
        body: recovery ? txTemplate(recovery.body) : undefined,
      });
    },
  );
}
