import { useEffect, useState, type FunctionComponent } from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { VerbatimTextContext } from "@/platform/i18n";
import { Tabs } from "@/ui";
import {
  registerToolWindow,
  toolWindowService,
  ToolWindowShownProvider,
  usePaneShown,
  type ToolWindowAnchor,
} from "@/workbench/contributions";
import {
  aggregateViewBadges,
  currentViewLocation,
  pluginToolWindowId,
  useViewBadges,
  useViewLocation,
  viewKey,
} from "./viewStore";
import styles from "./PluginView.module.css";

export interface WindowView {
  id: string;
  title: string;
  location: ToolWindowAnchor;
  secondary?: boolean;
  header?: "default" | "none" | null;
  group?: string | null;
  when?: string | null;
}

interface Member {
  decl: WindowView;
  icon: string;
  order: number;
  component: FunctionComponent;
}

interface WindowState {
  members: Member[];
  selected: string | null;
  fallback: { location: string | null; id: string | undefined } | null;
}

interface WindowGroup {
  pluginId: string;
  members: Map<string, Member>;
  state: UseBoundStore<StoreApi<WindowState>>;
  dispose: () => void;
  unsubscribe: () => void;
  signature: string;
  component: FunctionComponent;
  header: FunctionComponent;
  useBadge: () => number | string | null;
}

const groups = new Map<string, WindowGroup>();
const windowsByView = new Map<string, { window: string; group: WindowGroup }>();

const GROUP_TAB_PREFIX = "openidea.plugins.groupTab.v1:";

function readSelectedView(groupId: string, location: string | null = currentViewLocation()): string | null {
  try {
    return localStorage.getItem(`${GROUP_TAB_PREFIX}${location ?? ""}:${groupId}`);
  } catch {
    return null;
  }
}

function writeSelectedView(groupId: string, viewId: string, location: string | null = currentViewLocation()) {
  try {
    localStorage.setItem(`${GROUP_TAB_PREFIX}${location ?? ""}:${groupId}`, viewId);
  } catch {
    /* storage unavailable */
  }
}

function useGroupBadge(group: WindowGroup): number | string | null {
  const members = group.state((s) => s.members);
  const badges = useViewBadges((s) => s.badges);
  return aggregateViewBadges(members.map((m) => badges[viewKey(group.pluginId, m.decl.id)]));
}

function useGroupSelection(group: WindowGroup, id: string) {
  const { members, selected, fallback } = group.state();
  const location = useViewLocation();
  const saved = readSelectedView(id, location);
  const member = (id: string | null | undefined) => members.find((m) => m.decl.id === id);
  const active =
    member(selected) ?? member(saved) ?? member(fallback?.location === location ? fallback.id : null) ?? members[0];
  const activeId = active?.decl.id;
  useEffect(() => {
    group.state.setState((state) =>
      state.fallback?.location === location && state.fallback.id === activeId
        ? state
        : { fallback: { location, id: activeId } },
    );
  }, [group, activeId, location]);
  return { members, active };
}

function GroupTabs({ group, id }: { group: WindowGroup; id: string }) {
  const { members, active } = useGroupSelection(group, id);
  const badges = useViewBadges((s) => s.badges);
  const location = useViewLocation();
  if (!active) return null;
  return (
    <VerbatimTextContext.Provider value={true}>
      <Tabs
        variant="compact"
        panelIdPrefix={id}
        items={members.map(({ decl }) => {
          const badge = badges[viewKey(group.pluginId, decl.id)];
          return {
            id: decl.id,
            label: decl.title,
            trailing: badge ? <span className={styles.tabCount}>{badge}</span> : undefined,
          };
        })}
        activeId={active.decl.id}
        onSelect={(viewId) => {
          writeSelectedView(id, viewId, location);
          group.state.setState({ selected: viewId });
        }}
      />
    </VerbatimTextContext.Provider>
  );
}

function GroupView({ group, id }: { group: WindowGroup; id: string }) {
  const { members, active } = useGroupSelection(group, id);
  const location = useViewLocation();
  const activeId = active?.decl.id;
  const shown = usePaneShown();
  // Like separate tool windows, opened tabs retain their local state until withdrawn.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setVisited((previous) => {
      const next = new Set(
        members.filter((m) => previous.has(m.decl.id) || m.decl.id === activeId).map((m) => m.decl.id),
      );
      return next.size === previous.size && [...next].every((id) => previous.has(id)) ? previous : next;
    });
  }, [members, activeId, location]);
  if (!active) return null;
  return (
    <VerbatimTextContext.Provider value={true}>
      <div className={styles.view}>
        {members
          .filter((m) => visited.has(m.decl.id) || m.decl.id === activeId)
          .map((member) => {
            const Body = member.component;
            const selected = member.decl.id === activeId;
            return (
              <div
                key={member.decl.id}
                className={styles.body}
                role="tabpanel"
                id={`${id}-panel-${member.decl.id}`}
                aria-labelledby={`${id}-tab-${member.decl.id}`}
                hidden={!selected}
              >
                <ToolWindowShownProvider value={shown && selected}>
                  <Body />
                </ToolWindowShownProvider>
              </div>
            );
          })}
      </div>
    </VerbatimTextContext.Provider>
  );
}

function refresh(id: string, group: WindowGroup) {
  const ordered = [...group.members.values()].sort((a, b) => a.order - b.order);
  const first = ordered[0];
  const members = ordered.filter((m) => evaluateWhen(m.decl.when ?? undefined));
  const selected = group.state.getState().selected;
  group.state.setState({
    members,
    selected: selected && members.some((m) => m.decl.id === selected) ? selected : null,
  });
  const secondary = first?.decl.secondary === true;
  const signature =
    first && members.length ? JSON.stringify([first.decl.title, first.decl.location, secondary, first.icon]) : "";
  if (signature === group.signature) return;
  group.dispose();
  group.signature = signature;
  group.dispose =
    first && members.length
      ? registerToolWindow({
          id,
          title: first.decl.title,
          verbatim: true,
          anchor: first.decl.location,
          secondary,
          icon: first.icon,
          order: 900,
          useBadge: group.useBadge,
          component: first.decl.group ? group.component : first.component,
          headerContent: first.decl.group ? group.header : undefined,
          tabsReplaceTitle: !!first.decl.group,
        })
      : () => {};
}

/** Group names are scoped to their plugin and cannot collide with an ungrouped view id. */
export function registerWindowView(
  pluginId: string,
  decl: WindowView,
  icon: string,
  component: FunctionComponent,
  order = 0,
) {
  const id = decl.group ? `plugin.${pluginId}.group:${decl.group}` : pluginToolWindowId(pluginId, decl.id);
  let group = groups.get(id);
  if (!group) {
    group = {
      pluginId,
      members: new Map(),
      state: create<WindowState>(() => ({ members: [], selected: null, fallback: null })),
      dispose: () => {},
      unsubscribe: () => {},
      signature: "",
      component: () => null,
      header: () => null,
      useBadge: () => null,
    };
    const current = group;
    group.component = () => <GroupView group={current} id={id} />;
    group.header = () => <GroupTabs group={current} id={id} />;
    group.useBadge = () => useGroupBadge(current);
    group.unsubscribe = useContextKeys.subscribe(() => refresh(id, current));
    groups.set(id, group);
  }
  const current = group;
  const member = { decl, icon, component, order };
  current.members.set(decl.id, member);
  windowsByView.set(viewKey(pluginId, decl.id), { window: id, group: current });
  refresh(id, current);
  return {
    setIcon(next: string) {
      member.icon = next;
      refresh(id, current);
    },
    dispose() {
      current.members.delete(decl.id);
      windowsByView.delete(viewKey(pluginId, decl.id));
      if (current.members.size) refresh(id, current);
      else {
        current.dispose();
        current.unsubscribe();
        groups.delete(id);
      }
    },
  };
}

/** A hidden view stays hidden; revealing a grouped view selects its own tab. */
export function revealWindowView(pluginId: string, view: string) {
  const entry = windowsByView.get(viewKey(pluginId, view));
  if (!entry?.group.state.getState().members.some((m) => m.decl.id === view)) return false;
  writeSelectedView(entry.window, view);
  entry.group.state.setState({ selected: view });
  toolWindowService().show(entry.window, true);
  return true;
}
