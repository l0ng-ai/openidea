import { isBrowserLaunch } from "../browser";
import { inTabOrder, type DebugSession } from "../state";

export interface SessionTab {
  session: DebugSession;
  /** The session the tab's close button ends: the tab's own, or the launch it stands for. */
  owner: number;
  /** Shown as a child of another tab's session. */
  child: boolean;
}

/**
 * One tab per debug session, except that a browser launch is one tab: js-debug runs it as an
 * empty session for the launch and a child for the page, and only the page has anything to show.
 */
export function sessionTabs(sessions: readonly DebugSession[]): SessionTab[] {
  const parents = new Set(sessions.map((s) => s.parent));
  const launches = new Set(
    sessions.filter((s) => s.parent == null && isBrowserLaunch(s.launch) && parents.has(s.id)).map((s) => s.id),
  );
  // Ordered by the root's slot: a browser page takes the place of its hidden launch.
  return inTabOrder(sessions)
    .filter((s) => !launches.has(s.id))
    .map((s) => {
      const page = s.parent != null && launches.has(s.parent);
      return { session: s, owner: page ? s.parent! : s.id, child: s.parent != null && !page };
    });
}

export interface SessionTabGroup {
  tab: SessionTab;
  /** Child sessions of the tab in tab order; descendants (workers of a child) included. */
  children: SessionTab[];
}

/** Root tabs with their child sessions grouped under them. */
export function sessionTabGroups(sessions: readonly DebugSession[]): SessionTabGroup[] {
  const tabs = sessionTabs(sessions);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const groups: SessionTabGroup[] = [];
  const groupByOwner = new Map<number, SessionTabGroup>();
  for (const tab of tabs) {
    if (tab.child) continue;
    const group = { tab, children: [] };
    groups.push(group);
    groupByOwner.set(tab.session.id, group);
    groupByOwner.set(tab.owner, group);
  }
  for (const tab of tabs) {
    if (!tab.child) continue;
    let group: SessionTabGroup | undefined;
    let cur: number | null = tab.session.id;
    for (const seen = new Set<number>(); cur != null && !seen.has(cur); cur = byId.get(cur)?.parent ?? null) {
      seen.add(cur);
      group = groupByOwner.get(cur);
      if (group) break;
    }
    if (group) group.children.push(tab);
    // An orphaned child still gets a row instead of disappearing from the tool window.
    else groups.push({ tab, children: [] });
  }
  return groups;
}

/** The tab owner an action on session `id` belongs to: its root tab, if any. */
export function sessionTabOwner(sessions: readonly DebugSession[], id: number): number | null {
  for (const group of sessionTabGroups(sessions)) {
    if (group.tab.session.id === id || group.tab.owner === id) return group.tab.owner;
    if (group.children.some((child) => child.session.id === id || child.owner === id)) return group.tab.owner;
  }
  return null;
}
