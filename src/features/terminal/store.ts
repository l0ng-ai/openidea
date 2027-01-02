/**
 * Terminal tabs and the tab groups the tool window splits into. Tab metadata
 * lives in a zustand store for React; the xterm sessions themselves live in a
 * plain map (they own DOM + PTY).
 */
import { create } from "zustand";
import { setContext } from "@/platform/context";
import { t } from "@/platform/i18n";
import { commands, isTauri, type TerminalSessionInfo } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { isRemoteWindow, parseRemoteLocation, projectLocation } from "@/platform/remote";
import { workflowSettings } from "@/platform/workflowSettings";
import { maybeEditorService, toolWindowService } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { APP_TITLE_MAX, CLI_KIND, cliData, defaultTabBase, programTitle, trimMiddle } from "./cli";
import { cliEntryBySessionKey, cliSession, disposeCli, onCliDisposed } from "./cliSessions";
import { completionAlert, completionPrefs, raiseCompletionNotification, type CompletionInfo } from "./completion";
import { readStored, writeStored, type StoredTerminals } from "./persist";
import { TerminalSession, type Dispose, type SessionOptions, type SessionSnapshot } from "./session";

export type SplitOrientation = "horizontal" | "vertical";

/** A tab group id, or a split of nested layouts. `horizontal` = side by side, `vertical` = stacked. */
export type GroupLayout = string | GroupSplit;
export interface GroupSplit {
  id: string;
  orientation: SplitOrientation;
  children: GroupLayout[];
}

export interface TerminalTab {
  id: string;
  /** Default name ("Local", "Local (2)", or the directory name for "Open in Terminal"). */
  name: string;
  generatedName: boolean;
  /** Set by the user via rename; wins over `name`. */
  customName: string | null;
  /** Predefined shell program. Absent for the default shell and for one-shot commands. */
  shell: string | null;
  /** Key of the tab's session. */
  session: string;
  /** The tab group showing it. */
  group: string;
}

interface TerminalState {
  /** Every tab, in tab strip order within its group. */
  tabs: TerminalTab[];
  /**
   * The tab groups the tool window is split into (IDEA's Split Right / Split
   * Down), each with its own tab strip.
   */
  layout: GroupLayout;
  /** The selected tab of each group. */
  selected: Record<string, string>;
  /** The selected tab of the group used last; the one New Tab, Split and Find act on. */
  activeTab: string | null;
  sessions: Record<string, SessionSnapshot>;
}

let groupSeq = 0;
const newGroupId = () => `g${++groupSeq}`;

export const useTerminals = create<TerminalState>(() => ({
  tabs: [],
  layout: newGroupId(),
  selected: {},
  activeTab: null,
  sessions: {},
}));

const sessions = new Map<string, TerminalSession>();
/** Sessions whose tab stays when their program ends (`command.keepOpen`). */
const keptOpen = new Set<string>();
let seq = 0;

export function getSession(key: string): TerminalSession | undefined {
  return sessions.get(key);
}

export function allSessions(): TerminalSession[] {
  return [...sessions.values()];
}

/** Refits every live session. The terminal tool window calls this when it gains a box. */
export function refitSessions() {
  for (const session of sessions.values()) session.refit();
}

export function sessionForTerminalId(id: number, desktop = false): TerminalSession | undefined {
  return allSessions().find((s) => s.terminalId === id && !!s.desktopPty === desktop);
}

/**
 * A shell-integration command finished in a tool-window tab (#3712): per
 * Settings › Notifications › Terminal, a long-running (or failing) command
 * whose tab cannot be seen notifies and marks its tab until it is seen.
 */
function notifyCompletion(key: string, info: CompletionInfo) {
  const state = useTerminals.getState();
  const tab = state.tabs.find((t) => t.session === key);
  if (!tab) return;
  let watched = document.hasFocus();
  if (watched) {
    try {
      watched = toolWindowService().isVisible("terminal") && state.selected[tab.group] === tab.id;
    } catch {
      watched = false;
    }
  }
  const alert = completionAlert(completionPrefs(), info, watched);
  if (!alert) return;
  sessions.get(key)?.markUnseenDone();
  raiseCompletionNotification(key, tabTitle(tab, state.sessions), alert, () => {
    selectTab(tab.id);
    toolWindowService().show("terminal", true);
    // The pane re-mounts once the tool window is shown; then give xterm the caret.
    requestAnimationFrame(() => sessions.get(key)?.focus());
  });
}

function sessionOwner(): Pick<SessionOptions, "onChange" | "onFocus" | "onCompletion" | "onExit"> {
  return {
    onChange: (k, snapshot) => useTerminals.setState((s) => ({ sessions: { ...s.sessions, [k]: snapshot } })),
    onFocus: (k) => {
      const tab = tabOfSession(k);
      if (tab) selectTab(tab.id);
    },
    onCompletion: notifyCompletion,
    onExit: (k) => {
      const tab = tabOfSession(k);
      if (!tab || keptOpen.has(k) || !workflowSettings().terminal.closeOnExit) return;
      // A session ending on its own only takes the caret back when the terminal had it: a
      // background shell exiting must not pull focus out of the editor.
      const focus = document.activeElement;
      const hadFocus = !!focus && [...sessions.values()].some((s) => s.host?.contains(focus));
      closeTab(tab.id);
      if (useTerminals.getState().tabs.length === 0) toolWindowService().hide("terminal");
      // Wait for the surviving pane to re-mount before giving xterm the caret.
      else if (hadFocus) requestAnimationFrame(() => activeSession()?.focus());
    },
  };
}

function createSession(
  cwd: string,
  command?: SessionOptions["command"],
  fallbackRoot?: string,
  attachTerminalId?: number | null,
  attachDesktopPty = false,
): TerminalSession {
  const key = `s${++seq}`;
  const session = new TerminalSession({
    key,
    cwd,
    command,
    fallbackRoot,
    attachTerminalId,
    attachDesktopPty,
    ...sessionOwner(),
  });
  sessions.set(key, session);
  if (command?.keepOpen) keptOpen.add(key);
  return session;
}

function disposeSession(key: string, kill: Dispose = true) {
  const session = sessions.get(key);
  const focus = document.activeElement;
  // Removing the focused pane fires no blur, so `terminalFocus` would stay set (⌘T would keep
  // opening terminal tabs). Another pane taking the caret sets it again.
  if (focus && session?.host?.contains(focus)) publishFocus(false);
  session?.dispose(kill);
  sessions.delete(key);
  keptOpen.delete(key);
}

/** Next free default name: "Local", "Local (2)", … */
export function nextTabName(existing: readonly string[], base = "Local"): string {
  if (!existing.includes(base)) return base;
  for (let i = 2; ; i++) {
    const name = `${base} (${i})`;
    if (!existing.includes(name)) return name;
  }
}

/** Localizes a default tab name; the "(2)" counter is not part of its catalog entry. */
export function localizeTabName(name: string, translate: (text: string) => string): string {
  const numbered = /^(.*) \((\d+)\)$/.exec(name);
  return numbered ? `${translate(numbered[1]!)} (${numbered[2]})` : translate(name);
}

function isLegacyGeneratedName(name: string): boolean {
  return /^Local(?: \(\d+\))?$/.test(name);
}

/**
 * The tab's label: a name the user gave it, else the title the running command
 * set (OSC 0/2, middle-trimmed), else the default name.
 */
export function tabTitle(
  tab: TerminalTab,
  sessions?: Record<string, SessionSnapshot>,
  translate?: (text: string) => string,
): string {
  if (tab.customName) return tab.customName;
  const app = programTitle(sessions?.[tab.session]);
  if (app) return trimMiddle(app, APP_TITLE_MAX);
  return translate && tab.generatedName ? localizeTabName(tab.name, translate) : tab.name;
}

/** Untrimmed title for the tab's tooltip. */
export function tabFullTitle(tab: TerminalTab, sessions?: Record<string, SessionSnapshot>): string {
  return tab.customName ?? programTitle(sessions?.[tab.session]) ?? tab.name;
}

const ROOT_ONLY = /^[\\/]+$/;
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]+$/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const TRAILING_PATH_SEPS = /[\\/]+$/;
const LEADING_DOT_SEP = /^\.[\\/]/;

/** Settings › Terminal › Start directory, resolved against the project root. */
export function startDirectory(root: string): string {
  const raw = workflowSettings().terminal.startDirectory.trim();
  if (!raw) return root;
  if (ROOT_ONLY.test(raw)) return raw[0]!;
  if (WINDOWS_DRIVE_ROOT.test(raw)) return raw.slice(0, 3);
  const dir = raw.replace(TRAILING_PATH_SEPS, "");
  if (dir.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(dir)) return dir;
  if (dir.startsWith("~/")) return dir;
  return `${root.replace(TRAILING_PATH_SEPS, "")}/${dir.replace(LEADING_DOT_SEP, "")}`;
}

/** The tabs of `group`, in strip order. */
export function groupTabs(tabs: readonly TerminalTab[], group: string): TerminalTab[] {
  return tabs.filter((t) => t.group === group);
}

function tabOfSession(key: string): TerminalTab | undefined {
  return useTerminals.getState().tabs.find((t) => t.session === key);
}

function defaultTabName(base?: string, desktop = false): Pick<TerminalTab, "name" | "generatedName"> {
  const name = base ?? defaultTabBase(desktop);
  return {
    name: nextTabName(
      useTerminals.getState().tabs.map((t) => t.name),
      name,
    ),
    // A "Local" the user typed is shown as typed, not translated.
    generatedName: base === undefined && name === "Local" && !workflowSettings().terminal.tabName,
  };
}

/** Opens a tab in the active tab's group. */
export function newTab(cwd: string, name?: string, command?: SessionOptions["command"]): TerminalTab {
  const session = createSession(cwd, command);
  const { tabs, layout, activeTab } = useTerminals.getState();
  const tab: TerminalTab = {
    id: `t${seq}`,
    ...defaultTabName(name, command?.desktopPty),
    customName: null,
    shell: command?.shell ? command.program : null,
    session: session.key,
    group: tabs.find((t) => t.id === activeTab)?.group ?? layoutGroups(layout)[0]!,
  };
  useTerminals.setState((s) => ({
    tabs: [...s.tabs, tab],
    sessions: { ...s.sessions, [session.key]: session.state },
    selected: { ...s.selected, [tab.group]: tab.id },
    activeTab: tab.id,
  }));
  return tab;
}

/** Opens a shell tab at `cwd` and types `lines` into it, each followed by Return. */
export function newTabRunning(cwd: string, name: string | undefined, lines: readonly string[]): TerminalTab {
  const tab = newTab(cwd, name);
  // Sent once the shell's PTY exists (the session buffers input until then).
  getSession(tab.session)?.input(lines.map((line) => `${line}\r`).join(""));
  return tab;
}

export function newTabAt(dir: string): TerminalTab {
  return newTab(dir, basename(dir) || undefined);
}

type Placement = Pick<TerminalState, "tabs" | "layout" | "selected" | "activeTab">;

/**
 * `s` without tab `id`. Its group selects the neighbouring tab or, left empty,
 * leaves the split (the last group stays); an active tab passes to the group's
 * new selection, else to the neighbouring group's.
 */
function withoutTab(s: Placement, id: string): Placement {
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab) return s;
  const siblings = groupTabs(s.tabs, tab.group);
  const rest = siblings.filter((t) => t.id !== id);
  const selected = { ...s.selected };
  let layout = s.layout;
  let heir: string | null = null;
  if (rest.length > 0) {
    if (selected[tab.group] === id) selected[tab.group] = rest[Math.min(siblings.indexOf(tab), rest.length - 1)]!.id;
    heir = tab.group;
  } else {
    delete selected[tab.group];
    if (typeof layout !== "string") {
      heir = neighbourGroup(layout, tab.group);
      layout = removeFromLayout(layout, tab.group)!;
    }
  }
  return {
    tabs: s.tabs.filter((t) => t.id !== id),
    layout,
    selected,
    activeTab: s.activeTab === id ? ((heir && selected[heir]) ?? null) : s.activeTab,
  };
}

export function closeTab(id: string, kill: Dispose = true) {
  const tab = useTerminals.getState().tabs.find((t) => t.id === id);
  if (!tab) return;
  disposeSession(tab.session, kill);
  useTerminals.setState((s) => {
    const next = { ...s.sessions };
    delete next[tab.session];
    return { ...withoutTab(s, id), sessions: next };
  });
}

export interface TerminalDropTarget {
  group?: string;
  index?: number;
  edge?: SplitEdge;
}

export interface AdoptedTabMeta {
  name: string;
  generatedName?: boolean;
  customName?: string | null;
  shell?: string | null;
}

/** Spawns a fresh session for an unstarted restored editor tab being moved to Terminal. */
export function createDetachedSession(cwd: string, shell?: string | null, fallbackRoot?: string): TerminalSession {
  const session = new TerminalSession({
    key: `s${++seq}`,
    cwd,
    command: shell ? { program: shell, args: [], shell: true } : undefined,
    fallbackRoot,
    ...sessionOwner(),
  });
  return session;
}

/**
 * Move to Terminal: adopts `session` (moved from an editor tab) into `target`
 * (a group's strip slot, a group's end, or a new split at `edge`), keeping its PTY and scrollback.
 */
export function adoptTab(session: TerminalSession, meta: AdoptedTabMeta, target?: TerminalDropTarget): TerminalTab {
  sessions.set(session.key, session);
  session.rebind(sessionOwner());
  const s = useTerminals.getState();
  const groups = layoutGroups(s.layout);
  const fallback = s.tabs.find((t) => t.id === s.activeTab)?.group ?? groups[0]!;
  const anchor = target?.group && groups.includes(target.group) ? target.group : fallback;
  const name = { name: meta.name, generatedName: meta.generatedName ?? isLegacyGeneratedName(meta.name) };
  if (target?.edge && groupTabs(s.tabs, anchor).length > 0) {
    const group = newGroupId();
    const orientation: SplitOrientation = target.edge === "left" || target.edge === "right" ? "horizontal" : "vertical";
    const tab: TerminalTab = {
      id: `t${++seq}`,
      ...name,
      customName: meta.customName ?? null,
      shell: meta.shell ?? null,
      session: session.key,
      group,
    };
    useTerminals.setState((st) => ({
      tabs: [...st.tabs, tab],
      sessions: { ...st.sessions, [session.key]: session.state },
      layout: splitLayout(
        st.layout,
        anchor,
        group,
        orientation,
        `split${++splitSeq}`,
        target.edge === "left" || target.edge === "top",
      ),
      selected: { ...st.selected, [group]: tab.id },
      activeTab: tab.id,
    }));
    return tab;
  }
  const tab: TerminalTab = {
    id: `t${++seq}`,
    ...name,
    customName: meta.customName ?? null,
    shell: meta.shell ?? null,
    session: session.key,
    group: anchor,
  };
  useTerminals.setState((st) => {
    const others = st.tabs.filter((t) => t.group !== anchor);
    const strip = groupTabs(st.tabs, anchor);
    const at = target?.index !== undefined ? Math.max(0, Math.min(target.index, strip.length)) : strip.length;
    strip.splice(at, 0, tab);
    return {
      tabs: [...others, ...strip],
      sessions: { ...st.sessions, [session.key]: session.state },
      selected: { ...st.selected, [anchor]: tab.id },
      activeTab: tab.id,
    };
  });
  return tab;
}

/**
 * Takes tab `id` out of the tool window and hands back its session, still running
 * (Move to Editor): the tab goes away, the session is no longer this store's.
 */
export function detachTab(id: string): TerminalSession | undefined {
  const tab = useTerminals.getState().tabs.find((t) => t.id === id);
  const session = tab && sessions.get(tab.session);
  if (!tab || !session) return undefined;
  if (document.activeElement && session.host?.contains(document.activeElement)) publishFocus(false);
  sessions.delete(tab.session);
  useTerminals.setState((s) => {
    const next = { ...s.sessions };
    delete next[tab.session];
    return { ...withoutTab(s, id), sessions: next };
  });
  return session;
}

/**
 * Asks before ending sessions that are running a command, like IDEA
 * (Terminate / Cancel). Resolves true to go ahead.
 */
export async function confirmEndSessions(keys: readonly string[], name: string): Promise<boolean> {
  const busy = await Promise.all(keys.map((k) => sessions.get(k)?.isBusy() ?? false));
  if (!busy.some(Boolean)) return true;
  return confirm({
    title: t("terminal.close.title", { name }),
    message: t("terminal.close.message", { name }),
    ok: t("terminal.close.terminate"),
  });
}

/** User-initiated Close Tab: confirms first when a command is running. Resolves true if closed. */
export async function requestCloseTab(id: string): Promise<boolean> {
  const tab = useTerminals.getState().tabs.find((x) => x.id === id);
  if (!tab || !(await confirmEndSessions([tab.session], tabTitle(tab, useTerminals.getState().sessions)))) return false;
  closeTab(id);
  return true;
}

/**
 * User-initiated Close Tab / Other Tabs / All Tabs: closes the tabs one after another,
 * each confirming as Close Tab does; a running command the user keeps stops
 * the rest. A tab that is gone by its turn (its shell exited) is skipped.
 * Resolves true unless the user kept one open.
 */
export async function requestCloseTabs(ids: readonly string[]): Promise<boolean> {
  const open = (id: string) => useTerminals.getState().tabs.some((t) => t.id === id);
  for (const id of ids) if (open(id) && !(await requestCloseTab(id))) return false;
  return true;
}

/** User-initiated Close Session: closes the session's tab, confirming first when a command is running. */
export function requestCloseSession(key: string): Promise<boolean> {
  const tab = tabOfSession(key);
  return tab ? requestCloseTab(tab.id) : Promise.resolve(false);
}

export function closeAll(kill: Dispose = true) {
  const closed = new Set<string>();
  for (const t of useTerminals.getState().tabs) {
    closed.add(t.session);
    disposeSession(t.session, kill);
  }
  for (const [sessionKey, move] of pendingSessionMoves) {
    closed.add(sessionKey);
    move.session.dispose(kill);
  }
  for (const [op, entry] of pluginSessions) {
    if (closed.has(entry.sessionKey)) pluginSessions.delete(op);
  }
  useTerminals.setState({ tabs: [], layout: newGroupId(), selected: {}, activeTab: null, sessions: {} });
}

/** Selects tab `id` in its group and makes it the active tab. */
export function selectTab(id: string) {
  useTerminals.setState((s) => {
    const tab = s.tabs.find((t) => t.id === id);
    if (!tab || (s.activeTab === id && s.selected[tab.group] === id)) return s;
    return { selected: { ...s.selected, [tab.group]: id }, activeTab: id };
  });
}

/** Makes `group`'s selected tab the active one, for actions run from the group's header. */
export function activateGroup(group: string) {
  const id = useTerminals.getState().selected[group];
  if (id) selectTab(id);
}

/** `tabs` with tab `id` moved to insertion `index`, an index into `tabs` before the move. */
export function reorderTabs<T extends { id: string }>(tabs: readonly T[], id: string, index: number): T[] {
  const from = tabs.findIndex((t) => t.id === id);
  if (from < 0) return [...tabs];
  const rest = tabs.filter((t) => t.id !== id);
  rest.splice(Math.max(0, Math.min(index > from ? index - 1 : index, rest.length)), 0, tabs[from]!);
  return rest;
}

export function renameTab(id: string, name: string) {
  const trimmed = name.trim();
  useTerminals.setState((s) => ({
    tabs: s.tabs.map((t) => (t.id === id ? { ...t, customName: trimmed || null } : t)),
  }));
}

export function layoutGroups(node: GroupLayout): string[] {
  return typeof node === "string" ? [node] : node.children.flatMap(layoutGroups);
}

/** Inserts `key` after `target` (or `before` it), nesting a new split (`id`) when the orientation differs from the parent's. */
export function splitLayout(
  node: GroupLayout,
  target: string,
  key: string,
  orientation: SplitOrientation,
  id: string,
  before = false,
): GroupLayout {
  if (typeof node === "string")
    return node === target ? { id, orientation, children: before ? [key, node] : [node, key] } : node;
  const i = node.children.indexOf(target);
  if (i >= 0 && node.orientation === orientation) {
    const at = before ? i : i + 1;
    return { ...node, children: [...node.children.slice(0, at), key, ...node.children.slice(at)] };
  }
  return { ...node, children: node.children.map((c) => splitLayout(c, target, key, orientation, id, before)) };
}

/** Removes `key`; splits left with one child collapse into it, and same-orientation children merge up. */
export function removeFromLayout(node: GroupLayout, key: string): GroupLayout | null {
  if (typeof node === "string") return node === key ? null : node;
  const children = node.children
    .map((c) => removeFromLayout(c, key))
    .flatMap((c) => (c === null ? [] : typeof c !== "string" && c.orientation === node.orientation ? c.children : [c]));
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  return { ...node, children };
}

/** The group beside `group` in its split (the one before it, else after); null when not split. */
export function neighbourGroup(node: GroupLayout, group: string): string | null {
  if (typeof node === "string") return null;
  const i = node.children.indexOf(group);
  if (i > 0) return layoutGroups(node.children[i - 1]!).at(-1)!;
  if (i === 0) return layoutGroups(node.children[1]!)[0]!;
  for (const child of node.children) {
    const found = neighbourGroup(child, group);
    if (found) return found;
  }
  return null;
}

/** The group in the top right corner, whose header has the tool window's buttons. */
export function topRightGroup(node: GroupLayout): string {
  if (typeof node === "string") return node;
  return topRightGroup((node.orientation === "horizontal" ? node.children.at(-1) : node.children[0])!);
}

let splitSeq = 0;

/**
 * Split Right / Split Down, as IDEA: a new tab group beside tab `id`'s, with a
 * new session in its directory, or with `move` (Split and Move) the tab itself,
 * which needs another tab to stay behind. Returns the new group's tab.
 */
export function splitTab(id: string, orientation: SplitOrientation, move = false): string | null {
  const s = useTerminals.getState();
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab || (move && groupTabs(s.tabs, tab.group).length < 2)) return null;
  const group = newGroupId();
  const layout = splitLayout(s.layout, tab.group, group, orientation, `split${++splitSeq}`);
  if (move) {
    const rest = withoutTab(s, id);
    useTerminals.setState({
      tabs: [...rest.tabs, { ...tab, group }],
      layout,
      selected: { ...rest.selected, [group]: id },
      activeTab: id,
    });
    return id;
  }
  const session = createSession(sessions.get(tab.session)?.state.cwd ?? "/", undefined, boundProject ?? undefined);
  const copy: TerminalTab = {
    id: `t${seq}`,
    ...defaultTabName(),
    customName: null,
    shell: null,
    session: session.key,
    group,
  };
  useTerminals.setState((st) => ({
    tabs: [...st.tabs, copy],
    sessions: { ...st.sessions, [session.key]: session.state },
    layout,
    selected: { ...st.selected, [group]: copy.id },
    activeTab: copy.id,
  }));
  return copy.id;
}

/** Unsplit: merges `group`'s tabs into the group beside it, keeping its selected tab. */
export function unsplit(group: string) {
  useTerminals.setState((s) => {
    const into = neighbourGroup(s.layout, group);
    if (!into) return s;
    const keep = s.selected[group] ?? s.selected[into]!;
    const selected = { ...s.selected, [into]: keep };
    delete selected[group];
    return {
      // In layout order, so the merged strip keeps the tabs left to right / top to bottom.
      tabs: layoutGroups(s.layout)
        .flatMap((g) => groupTabs(s.tabs, g))
        .map((t) => (t.group === group ? { ...t, group: into } : t)),
      layout: removeFromLayout(s.layout, group)!,
      selected,
      activeTab: keep,
    };
  });
}

/**
 * Drag & drop: moves tab `id` to insertion `index` of `group`'s strip. Within
 * its own group that reorders it; into another it also becomes the selected tab.
 */
export type SplitEdge = "left" | "right" | "top" | "bottom";

/**
 * Drag & drop: tab `id` dropped on an edge of `group`'s terminal becomes a new group
 * on that side, like an editor tab dropped on the edge of a pane. A group's only tab
 * dropped on its own edge stays: there is nothing to split off from.
 */
export function moveTabToSplit(id: string, group: string, edge: SplitEdge): boolean {
  const s = useTerminals.getState();
  const tab = s.tabs.find((t) => t.id === id);
  if (!tab || !layoutGroups(s.layout).includes(group)) return false;
  if (tab.group === group && groupTabs(s.tabs, group).length < 2) return false;
  const rest = withoutTab(s, id);
  const target = newGroupId();
  const orientation: SplitOrientation = edge === "left" || edge === "right" ? "horizontal" : "vertical";
  useTerminals.setState({
    tabs: [...rest.tabs, { ...tab, group: target }],
    layout: splitLayout(
      rest.layout,
      group,
      target,
      orientation,
      `split${++splitSeq}`,
      edge === "left" || edge === "top",
    ),
    selected: { ...rest.selected, [target]: id },
    activeTab: id,
  });
  return true;
}

/**
 * Where a tab dropped on the middle of a group (its terminal, or the header's empty
 * part) lands: at the end, like an editor tab dropped on a pane; `null` when it is
 * already in that group, so a sloppy release doesn't reorder it.
 */
export function groupDropIndex(tabs: readonly TerminalTab[], id: string, group: string): number | null {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || tab.group === group) return null;
  return groupTabs(tabs, group).length;
}

export function moveTab(id: string, group: string, index: number) {
  useTerminals.setState((s) => {
    const tab = s.tabs.find((t) => t.id === id);
    if (!tab || !layoutGroups(s.layout).includes(group)) return s;
    const others = (tabs: readonly TerminalTab[]) => tabs.filter((t) => t.group !== group);
    if (tab.group === group) return { tabs: [...others(s.tabs), ...reorderTabs(groupTabs(s.tabs, group), id, index)] };
    const rest = withoutTab(s, id);
    const strip = groupTabs(rest.tabs, group);
    strip.splice(Math.max(0, Math.min(index, strip.length)), 0, { ...tab, group });
    return {
      tabs: [...others(rest.tabs), ...strip],
      layout: rest.layout,
      selected: { ...rest.selected, [group]: id },
      activeTab: id,
    };
  });
}

export function activeSession(): TerminalSession | undefined {
  const { tabs, activeTab } = useTerminals.getState();
  const tab = tabs.find((t) => t.id === activeTab);
  return tab ? sessions.get(tab.session) : undefined;
}

/** Session whose DOM contains `el` (e.g. the focused xterm textarea). */
export function sessionFromElement(el: Element | null): TerminalSession | undefined {
  const host = el?.closest?.<HTMLElement>("[data-terminal-session]");
  const key = host?.dataset.terminalSession;
  return key ? sessions.get(key) : undefined;
}

export function applySettingsToAll() {
  const t = workflowSettings().terminal;
  sessions.forEach((s) => s.applySettings(t));
}

export function applyThemeToAll() {
  sessions.forEach((s) => s.applyTheme());
}

export function publishFocus(focused: boolean) {
  setContext("terminalFocus", focused);
}

/** Project whose tabs `useTerminals` currently holds. Null before the first bind and after unbind. */
/** Project root directory whose tabs `useTerminals` currently holds. */
let boundProject: string | null = null;
/** Storage scope (`projectLocation(root)`) of the bound project. */
let boundScope: string | null = null;
/** Whether the bound project runs on a persistent remote server. */
let boundRemote = false;
/** Set while swapping projects, so closing the old tabs is not saved as the new project's layout. */
let restoring = false;

function sessionCwd(key: string): string {
  return sessions.get(key)?.state.cwd ?? "";
}

function sessionTerminalId(key: string): number | null {
  const s = sessions.get(key);
  return s?.persistedTerminalId ?? s?.state.terminalId ?? null;
}

function capture(): StoredTerminals {
  const s = useTerminals.getState();
  const tabs = s.tabs.flatMap((t) => {
    const cwd = sessionCwd(t.session);
    const terminalId = sessionTerminalId(t.session);
    return cwd
      ? [
          {
            id: t.id,
            name: t.name,
            generatedName: t.generatedName,
            customName: t.customName,
            cwd,
            group: t.group,
            shell: t.shell,
            ...(terminalId !== null ? { terminalId } : {}),
            ...(sessions.get(t.session)?.desktopPty ? { desktopPty: true } : {}),
          },
        ]
      : [];
  });
  return { v: 1, tabs, layout: s.layout, selected: s.selected, activeTab: s.activeTab };
}

export function rememberTerminals() {
  if (restoring || !boundScope) return;
  writeStored(boundScope, capture());
}

function sessionSignature(s: TerminalState): string {
  return s.tabs
    .map((t) => {
      const snap = s.sessions[t.session];
      return `${snap?.cwd ?? ""}\t${snap?.terminalId ?? ""}`;
    })
    .join("\n");
}

useTerminals.subscribe((s, prev) => {
  if (restoring || !boundScope) return;
  if (
    s.tabs === prev.tabs &&
    s.layout === prev.layout &&
    s.selected === prev.selected &&
    s.activeTab === prev.activeTab &&
    sessionSignature(s) === sessionSignature(prev)
  ) {
    return;
  }
  rememberTerminals();
});

function remapLayout(node: GroupLayout, mapGroup: (group: string) => string): GroupLayout {
  if (typeof node === "string") return mapGroup(node);
  return {
    id: `split${++splitSeq}`,
    orientation: node.orientation,
    children: node.children.map((child) => remapLayout(child, mapGroup)),
  };
}

/** Opens the saved tabs in fresh sessions (or reattaches live remote PTYs). Group ids are new. */
function restore(saved: StoredTerminals, root: string, remote: boolean) {
  const groupOf = new Map<string, string>();
  const mapGroup = (group: string) => {
    let mapped = groupOf.get(group);
    if (!mapped) groupOf.set(group, (mapped = newGroupId()));
    return mapped;
  };
  const layout = remapLayout(saved.layout, mapGroup);
  const idOf = new Map<string, string>();
  const tabs: TerminalTab[] = [];
  const toAttach: TerminalSession[] = [];
  const snapshots: Record<string, SessionSnapshot> = {};
  for (const savedTab of saved.tabs) {
    const attachId = remote ? (savedTab.terminalId ?? null) : null;
    const session = createSession(
      savedTab.cwd,
      savedTab.shell ? { program: savedTab.shell, args: [], shell: true } : undefined,
      // A saved directory may have been deleted since the last run: start in the project root then.
      root,
      attachId,
      attachId !== null && savedTab.desktopPty,
    );
    if (attachId !== null) toAttach.push(session);
    const id = `t${seq}`;
    snapshots[session.key] = session.state;
    idOf.set(savedTab.id, id);
    tabs.push({
      id,
      name: savedTab.name,
      generatedName: savedTab.generatedName ?? isLegacyGeneratedName(savedTab.name),
      customName: savedTab.customName,
      shell: savedTab.shell,
      session: session.key,
      group: mapGroup(savedTab.group),
    });
  }
  const selected: Record<string, string> = {};
  for (const group of layoutGroups(layout)) {
    const savedGroup = [...groupOf.entries()].find(([, mapped]) => mapped === group)?.[0];
    const wanted = savedGroup ? idOf.get(saved.selected[savedGroup] ?? "") : undefined;
    const inGroup = tabs.filter((t) => t.group === group);
    const id = (wanted && inGroup.some((t) => t.id === wanted) ? wanted : inGroup[0]?.id) ?? "";
    if (id) selected[group] = id;
  }
  const activeTab = (saved.activeTab && idOf.get(saved.activeTab)) || tabs[0]?.id || null;
  useTerminals.setState({ tabs, layout, selected, activeTab, sessions: snapshots });
  for (const session of toAttach) void session.start();
}

/** Terminal ids this window already shows: in a tab or in a CLI editor tab. */
function claimedTerminals(): Set<number> {
  const claimed = new Set<number>();
  for (const s of sessions.values()) {
    if (boundRemote && s.desktopPty) continue;
    const id = s.persistedTerminalId ?? s.state.terminalId;
    if (id != null) claimed.add(id);
  }
  for (const tab of maybeEditorService()?.openTabs?.() ?? []) {
    if (tab.input.kind === CLI_KIND) {
      const data = cliData(tab.input);
      if (boundRemote && data?.desktopPty) continue;
      const tid = data?.terminalId;
      if (tid != null) claimed.add(tid);
    }
  }
  return claimed;
}

/** Shows live PTY `info` of the project in a new tab, attached to it. */
function adopt(info: { id: number; title: string; cwd?: string }, root: string) {
  const session = createSession(info.cwd || root, undefined, root, info.id);
  const { tabs, layout, activeTab } = useTerminals.getState();
  const tab: TerminalTab = {
    id: `t${seq}`,
    ...defaultTabName(info.title || undefined),
    customName: null,
    shell: null,
    session: session.key,
    group: tabs.find((t) => t.id === activeTab)?.group ?? layoutGroups(layout)[0]!,
  };
  useTerminals.setState((s) => ({
    tabs: [...s.tabs, tab],
    sessions: { ...s.sessions, [session.key]: session.state },
    selected: { ...s.selected, [tab.group]: s.selected[tab.group] ?? tab.id },
    activeTab: s.activeTab ?? tab.id,
  }));
  void session.start();
}

/**
 * Adopts the project's live PTYs no tab here shows: a remote daemon's after a reconnect, and those
 * the project's other windows opened (a desktop's and a paired phone's share the project).
 */
async function reconcileLiveTerminals(scope: string, root: string, remote: boolean) {
  if (!isTauri()) return;
  let live: TerminalSessionInfo[];
  try {
    live = await commands.termList();
  } catch {
    return;
  }
  if (boundScope !== scope || !live.length) return;
  const claimed = claimedTerminals();
  // A local window lists its own PTYs as shown: those it restores itself.
  for (const info of live) if (!claimed.has(info.id) && (remote || !info.shown)) adopt(info, root);
}

/** Another window of the project opened terminal `id`: show it here too. */
export function adoptTerminal(id: number, title: string) {
  if (!boundScope || !boundProject || claimedTerminals().has(id)) return;
  adopt({ id, title }, boundProject);
}

let pendingRestore: Promise<void> | null = null;

export function waitForTerminalRestore(): Promise<void> {
  return pendingRestore ?? Promise.resolve();
}

/**
 * Points the terminal at `root`, remembering the project it was bound to.
 * The same project location again is a no-op, so a tool window re-render doesn't reopen tabs.
 */
export function syncTerminalProject(root: string | null, scope: string | null = projectLocation(root)) {
  if (scope === boundScope) return;
  if (boundScope) writeStored(boundScope, capture());
  const wasRemote = boundRemote;
  const nextRemote = !!scope && (scope.startsWith("phone:") || isRemoteWindow() || parseRemoteLocation(scope) !== null);
  restoring = true;
  boundProject = root;
  boundScope = scope;
  boundRemote = nextRemote;
  pendingRestore = null;
  try {
    closeAll(wasRemote ? false : "release");
    if (!root || !scope) return;
    const saved = readStored(scope);
    if (saved?.tabs.length) restore(saved, root, nextRemote);
  } finally {
    restoring = false;
  }
  if (scope && root) {
    const p = reconcileLiveTerminals(scope, root, nextRemote).finally(() => {
      if (pendingRestore === p) pendingRestore = null;
    });
    pendingRestore = p;
  }
}

/** Drops the in-memory sessions without writing the empty layout over the project that owned them. */
export function unbindTerminals() {
  if (boundScope) writeStored(boundScope, capture());
  const wasRemote = boundRemote;
  restoring = true;
  boundProject = null;
  boundScope = null;
  boundRemote = false;
  try {
    closeAll(wasRemote ? false : "release");
  } finally {
    restoring = false;
  }
}

interface PluginSessionEntry {
  /** Invariant `TerminalSession.key` — survives Move to Editor and Move to Terminal. */
  sessionKey: string;
  starting?: Promise<void>;
  failed?: boolean;
}

const pluginSessions = new Map<string, PluginSessionEntry>();
const pendingSessionMoves = new Map<string, { session: TerminalSession; promise: Promise<void> }>();
let cliDisposeSubscribed = false;

function ensureCliDisposeListener() {
  if (cliDisposeSubscribed) return;
  cliDisposeSubscribed = true;
  onCliDisposed((sessionKey) => {
    for (const [op, entry] of pluginSessions) {
      if (entry.sessionKey === sessionKey) pluginSessions.delete(op);
    }
  });
}

/** Marks `session` as mid-transfer between hosts until the returned callback runs. */
export function beginSessionMove(session: TerminalSession): () => void {
  let done!: () => void;
  const promise = new Promise<void>((resolve) => {
    done = resolve;
  });
  const record = { session, promise };
  pendingSessionMoves.set(session.key, record);
  return () => {
    if (pendingSessionMoves.get(session.key) === record) pendingSessionMoves.delete(session.key);
    if (session.isDisposed) {
      for (const [op, entry] of pluginSessions) {
        if (entry.sessionKey === session.key) pluginSessions.delete(op);
      }
    }
    done();
  };
}

type PluginSessionHost = "terminal" | "editor" | null;

type LivePluginSession =
  | { host: "terminal"; tabId: string }
  | { host: "editor"; cliKey: string; session: TerminalSession };

function findLivePluginSession(sessionKey: string): LivePluginSession | null {
  const tab = tabOfSession(sessionKey);
  const session = tab && getSession(tab.session);
  if (session && (session.state.status === "running" || session.state.status === "starting")) {
    return { host: "terminal", tabId: tab.id };
  }
  const cli = cliEntryBySessionKey(sessionKey);
  if (cli && (cli.session.state.status === "running" || cli.session.state.status === "starting")) {
    return { host: "editor", cliKey: cli.key, session: cli.session };
  }
  return null;
}

async function focusMovedPluginSession(cliKey: string, session: TerminalSession, title?: string): Promise<void> {
  const editor = maybeEditorService();
  if (!editor) return;
  const existing =
    editor.openTabs?.().find((t) => t.input.kind === CLI_KIND && t.input.key === cliKey)?.input ??
    (editor.activeInput?.()?.kind === CLI_KIND && editor.activeInput()?.key === cliKey ? editor.activeInput() : null);
  const input = existing ?? {
    kind: CLI_KIND,
    key: cliKey,
    data: { name: title || session.state.title || "Terminal" },
  };
  try {
    await editor.openInput(input, { focus: true });
    requestAnimationFrame(() => {
      if (cliSession(cliKey) === session && (!editor.activeInput || editor.activeInput()?.key === cliKey)) {
        session.focus();
      }
    });
  } catch {
    // Refusing focus (e.g. while a close-project confirmation is open) must not tear down
    // an already-running plugin operation on the host.
  }
}

/** Host-authorized plugin sessions use the same tabs and PTY controls as user terminals. */
export async function pluginSession(a: {
  kind: "terminal";
  operation: string;
  title?: string;
  program?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  spawn?: NonNullable<SessionOptions["command"]>["spawn"];
  onExit: (code: number | null, closed: boolean) => void;
}): Promise<PluginSessionHost> {
  ensureCliDisposeListener();
  while (true) {
    const tracked = pluginSessions.get(a.operation);
    if (!tracked) break;
    if (tracked.starting) {
      // oxlint-disable-next-line no-await-in-loop -- awaits the in-flight spawn before re-checking host state
      await tracked.starting;
      if (tracked.failed) throw new Error("Terminal did not start");
      if (pluginSessions.get(a.operation) !== tracked) return null;
      continue;
    }
    const moving = pendingSessionMoves.get(tracked.sessionKey)?.promise;
    if (moving) {
      // oxlint-disable-next-line no-await-in-loop -- waits for Move to Terminal/Editor handoff to settle
      await moving;
      if (pluginSessions.get(a.operation) !== tracked) return null;
      continue;
    }
    const live = findLivePluginSession(tracked.sessionKey);
    if (!live) {
      if (pluginSessions.get(a.operation) === tracked) pluginSessions.delete(a.operation);
      continue;
    }
    if (live.host === "terminal") {
      selectTab(live.tabId);
      return "terminal";
    }
    return focusMovedPluginSession(live.cliKey, live.session, a.title).then(() => "editor" as const);
  }

  if (!a.cwd || !a.program) throw new Error("Invalid terminal request");
  let exited = false;
  const entry: PluginSessionEntry = { sessionKey: "" };
  const created = newTab(a.cwd, a.title, {
    program: a.program,
    args: a.args ?? [],
    env: a.env,
    spawn: a.spawn,
    onExit: (code, closed) => {
      exited = true;
      if (pluginSessions.get(a.operation) === entry) pluginSessions.delete(a.operation);
      a.onExit(code, closed);
    },
  });
  const started = getSession(created.session)!;
  entry.sessionKey = created.session;
  if (!exited) pluginSessions.set(a.operation, entry);

  let startFailed = false;
  let resolveStarting!: () => void;
  const startingGate = new Promise<void>((resolve) => {
    resolveStarting = resolve;
  });
  entry.starting = startingGate;
  try {
    await started.start();
  } catch {
    startFailed = true;
  } finally {
    try {
      entry.starting = undefined;
      if (startFailed || started.state.status === "error") {
        entry.failed = true;
        const liveTab = tabOfSession(created.session);
        if (liveTab) closeTab(liveTab.id, false);
        const moved = cliEntryBySessionKey(created.session);
        if (moved) {
          disposeCli(moved.key, false);
          void Promise.resolve(maybeEditorService()?.closeInput?.(moved.key)).catch(() => {});
        }
        if (!liveTab && !moved) started.dispose(false);
        if (pluginSessions.get(a.operation) === entry) pluginSessions.delete(a.operation);
      }
    } finally {
      resolveStarting();
    }
  }
  if (entry.failed) throw new Error("Terminal did not start");

  const moving = pendingSessionMoves.get(created.session)?.promise;
  if (moving) await moving;
  if (cliEntryBySessionKey(created.session)) return "editor";
  if (tabOfSession(created.session)) return "terminal";
  if (pluginSessions.get(a.operation) === entry) pluginSessions.delete(a.operation);
  return null;
}
