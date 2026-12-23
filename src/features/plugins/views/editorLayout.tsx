/**
 * Custom editors that sit beside the text editor (`layout = "split"` or
 * `"preview"`): the file opens in the text editor, wrapped with the plugin's
 * editor and the Editor / Editor and Preview / Preview switch (in the tab
 * strip, or floating when tabs are hidden), as Markdown's preview. The
 * layout is kept per editor tab (split panes of one file each have their own);
 * a new tab starts in the one chosen last for that custom editor, the declared one at first.
 */
import clsx from "clsx";
import { useEffect, useRef, type ReactNode } from "react";
import { create } from "zustand";
import { useTabs } from "@/editor/core/controller";
import { useActions } from "@/platform/actions";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { tx, VerbatimTextContext } from "@/platform/i18n";
import { ipcPath } from "@/platform/paths";
import { FloatingToolbar, IconButton, SplitGroup, SplitHandle, SplitPanel, Tabs } from "@/ui";
import { registerTextEditorWrapper, setTextEditorWrapperOverride, useMenuSlotItems } from "@/workbench/contributions";
import { keepFocusOnPress } from "@/workbench/focus";
import { createLayoutModes, modeOf, type LayoutMode, type LayoutModes } from "@/workbench/layoutModes";
import { CUSTOM_EDITOR_KIND, CustomEditorPreview, type CustomEditorDecl } from "./customEditor";
import styles from "./PluginView.module.css";

/** Menu slot holding `customEditor.toolbar` actions for one plugin's custom editor. */
export const customEditorToolbarSlot = (pluginId: string, editorId: string) =>
  `customEditor.toolbar:${pluginId}/${editorId}`;

/** The remembered editor / preview ratio of one custom editor, as Markdown's preview keeps its own. */
const splitStorageKey = (pluginId: string, editorId: string) =>
  `openidea.plugins.customEditorSplit.${pluginId}/${editorId}`;
const DEFAULT_SPLIT_LAYOUT = { editor: 50, preview: 50 };

const layoutModes = new Map<string, LayoutModes>();

/** The layouts of one custom editor's tabs. */
function modesOf(pluginId: string, decl: CustomEditorDecl): LayoutModes {
  const initial = decl.layout === "preview" ? "preview" : "split";
  const editor = `${pluginId}/${decl.id}`;
  const key = `${editor}:${initial}`;
  let modes = layoutModes.get(key);
  if (!modes) {
    modes = createLayoutModes<LayoutMode>(`openidea.plugins.customEditorLayout.${editor}`, undefined, initial);
    layoutModes.set(key, modes);
  }
  return modes;
}

function LayoutActions({ pluginId, decl, tabId }: { pluginId: string; decl: CustomEditorDecl; tabId: string }) {
  const modes = modesOf(pluginId, decl);
  const layout = modes.useModes((s) => modeOf(s, tabId));
  const button = (value: LayoutMode, icon: string, title: string) => (
    <IconButton
      icon={icon}
      iconSize={16}
      size="small"
      title={title}
      pressed={layout === value}
      onClick={() => modes.set(tabId, value)}
    />
  );
  return (
    <div className={styles.layoutActions} role="toolbar" aria-label={tx`${decl.title} layout`}>
      {button("editor", "editor-only", tx("Editor Only"))}
      {button("split", "editor-preview", tx`Editor and ${decl.title}`)}
      {button("preview", "preview-only", tx`${decl.title} Only`)}
    </div>
  );
}

/** The `tabActions` of a wrapper: the layout switch in the editor's tab strip. */
export function layoutActions(pluginId: string, decl: CustomEditorDecl) {
  return function PluginLayoutActions({ tabId }: { path: string; tabId: string }) {
    return <LayoutActions pluginId={pluginId} decl={decl} tabId={tabId} />;
  };
}

function CustomEditorToolbar({ pluginId, decl }: { pluginId: string; decl: CustomEditorDecl }) {
  const slot = customEditorToolbarSlot(pluginId, decl.id);
  const actions = useActions((s) => s.actions);
  const items = useMenuSlotItems((s) => s.slots[slot]);
  useContextKeys();
  const visible = (items ?? []).filter((i) => evaluateWhen(i.when ?? undefined));
  if (!visible.length) return null;
  return (
    <div className={styles.editorToolbar} role="toolbar" aria-label={tx`${decl.title} actions`}>
      <VerbatimTextContext.Provider value={true}>
        {visible.map((i) => {
          const action = actions.get(i.action);
          return (
            <IconButton
              key={i.action}
              icon={action?.icon ?? i.icon ?? "plugin"}
              action={i.action}
              actionArg={i.arg}
              title={action?.title ?? i.label}
              size="small"
              onMouseDown={keepFocusOnPress}
            />
          );
        })}
      </VerbatimTextContext.Provider>
    </div>
  );
}

/** The text editor wrapper of a custom editor with a side-by-side layout. */
export function layoutWrapper(pluginId: string, decl: CustomEditorDecl) {
  const modes = modesOf(pluginId, decl);
  return function PluginEditorLayout({
    path,
    tabId,
    children,
    actionsInTabs = false,
  }: {
    path: string;
    tabId: string;
    children: ReactNode;
    actionsInTabs?: boolean;
  }) {
    const layout = modes.useModes((s) => modeOf(s, tabId));
    useEffect(() => modes.pin(tabId), [tabId]);
    const ref = useRef<HTMLDivElement>(null);
    const bounds = layout === "split" ? { minSize: "10%", maxSize: "90%" } : {};
    return (
      <div ref={ref} className={clsx(styles.split, styles[`layout-${layout}`])}>
        <SplitGroup
          orientation="horizontal"
          className={styles.splitGroup}
          storageKey={layout === "split" ? splitStorageKey(pluginId, decl.id) : undefined}
          defaultLayout={layout === "split" ? DEFAULT_SPLIT_LAYOUT : undefined}
        >
          {/* Always rendered: the text editor's view stays alive in every layout. Disabled while hidden,
              so the preview is the group's only resizable panel. */}
          <SplitPanel id="editor" style={{ overflow: "hidden" }} disabled={layout === "preview"} {...bounds}>
            <div className={styles.splitEditor}>
              {layout !== "preview" && <CustomEditorToolbar pluginId={pluginId} decl={decl} />}
              {children}
            </div>
          </SplitPanel>
          {layout === "split" && <SplitHandle aria-label={tx`Resize ${decl.title}`} />}
          {layout !== "editor" && (
            <SplitPanel id="preview" style={{ overflow: "hidden" }} {...bounds}>
              <div className={styles.splitPreview}>
                <CustomEditorPreview pluginId={pluginId} decl={decl} path={path} />
              </div>
            </SplitPanel>
          )}
        </SplitGroup>
        {!actionsInTabs && (
          <FloatingToolbar targetRef={ref}>
            <LayoutActions pluginId={pluginId} decl={decl} tabId={tabId} />
          </FloatingToolbar>
        )}
      </div>
    );
  };
}

// --- bottom tab strip (`layout = "tabs"`) ------------------------------------

interface TabsEditorEntry {
  key: string;
  pluginId: string;
  decl: CustomEditorDecl;
  matches: (path: string) => boolean;
}

const useTabsEditors = create<{ entries: TabsEditorEntry[] }>(() => ({ entries: [] }));
const useBottomTabs = create<{ activeByTab: Record<string, string> }>(() => ({ activeByTab: {} }));

export const TABS_WRAPPER_ID = "plugin.customEditorTabs";
let disposeTabsWrapper: (() => void) | null = null;
let unsubscribeTabsPrune: (() => void) | null = null;

function setBottomTab(tabId: string, active: string) {
  useBottomTabs.setState((s) => {
    const current = s.activeByTab[tabId];
    if (active === "text") {
      if (current === undefined) return s;
      const next = { ...s.activeByTab };
      delete next[tabId];
      return { activeByTab: next };
    }
    if (current === active) return s;
    return { activeByTab: { ...s.activeByTab, [tabId]: active } };
  });
}

function pruneClosedBottomTabs(panes: ReturnType<typeof useTabs.getState>["panes"]) {
  const { activeByTab } = useBottomTabs.getState();
  const keys = Object.keys(activeByTab);
  if (keys.length === 0) return;
  const live = new Set<string>();
  for (const pane of Object.values(panes)) {
    for (const tab of pane.tabs) live.add(tab.id);
  }
  let changed = false;
  const next: Record<string, string> = {};
  for (const id of keys) {
    if (live.has(id)) next[id] = activeByTab[id]!;
    else changed = true;
  }
  if (changed) useBottomTabs.setState({ activeByTab: next });
}

function tabsMatchesPath(path: string): boolean {
  return useTabsEditors.getState().entries.some((e) => e.matches(path));
}

/** True while a `layout = "tabs"` wrapper shows a plugin tab instead of the text editor. */
export function usePluginTabsSourceHidden(tabId: string): boolean {
  const active = useBottomTabs((s) => s.activeByTab[tabId]);
  return useTabsEditors((s) => !!active && active !== "text" && s.entries.some((e) => e.key === active));
}

function PluginTabsEditorLayout({ path, tabId, children }: { path: string; tabId: string; children: ReactNode }) {
  const entries = useTabsEditors((s) => s.entries);
  const active = useBottomTabs((s) => s.activeByTab[tabId]);
  const matching = entries.filter((e) => e.matches(path));
  const activeEntry = matching.find((e) => e.key === active) ?? null;
  const activeId = activeEntry?.key ?? "text";
  return (
    <div className={styles.tabsEditor}>
      <div className={clsx(styles.tabsSource, activeEntry && styles.tabsHidden)}>
        {matching.map((e) => (
          <CustomEditorToolbar key={e.key} pluginId={e.pluginId} decl={e.decl} />
        ))}
        {children}
      </div>
      {activeEntry && (
        <div className={styles.tabsView}>
          <CustomEditorPreview pluginId={activeEntry.pluginId} decl={activeEntry.decl} path={path} />
        </div>
      )}
      <Tabs
        variant="compact"
        className={styles.bottomTabs}
        items={[
          { id: "text", label: "Text" },
          ...matching.map((e) => ({ id: e.key, label: e.decl.title, verbatim: true })),
        ]}
        activeId={activeId}
        onSelect={(id) => setBottomTab(tabId, id)}
        aria-label={tx("Editor view")}
      />
    </div>
  );
}

/** Registers a `layout = "tabs"` custom editor under the shared bottom-tab wrapper. */
export function registerTabsCustomEditor(
  pluginId: string,
  decl: CustomEditorDecl,
  matches: (path: string) => boolean,
): () => void {
  const key = `${pluginId}/${decl.id}`;
  let disposed = false;
  useTabsEditors.setState((s) => ({
    entries: [...s.entries.filter((e) => e.key !== key), { key, pluginId, decl, matches }],
  }));
  if (!disposeTabsWrapper) {
    disposeTabsWrapper = registerTextEditorWrapper({
      id: TABS_WRAPPER_ID,
      matches: tabsMatchesPath,
      component: PluginTabsEditorLayout,
      useSourceHidden: usePluginTabsSourceHidden,
    });
    unsubscribeTabsPrune = useTabs.subscribe((state, prev) => {
      if (state.panes !== prev.panes) pruneClosedBottomTabs(state.panes);
    });
  }
  return () => {
    if (disposed) return;
    disposed = true;
    useTabsEditors.setState((s) => ({ entries: s.entries.filter((e) => e.key !== key) }));
    if (useTabsEditors.getState().entries.length === 0) {
      disposeTabsWrapper?.();
      disposeTabsWrapper = null;
      unsubscribeTabsPrune?.();
      unsubscribeTabsPrune = null;
      useBottomTabs.setState({ activeByTab: {} });
    }
  };
}

/** Switches an open matching editor tab to the given `layout = "tabs"` custom editor. */
export function revealCustomEditorTab(pluginId: string, editorId: string, path?: string): boolean {
  const key = `${pluginId}/${editorId}`;
  const entry = useTabsEditors.getState().entries.find((e) => e.key === key);
  if (!entry) return false;
  const target = path ? ipcPath(path) : null;
  const { panes, activePane } = useTabs.getState();
  const order =
    activePane && panes[activePane]
      ? [
          panes[activePane],
          ...Object.entries(panes)
            .filter(([id]) => id !== activePane)
            .map(([, p]) => p),
        ]
      : Object.values(panes);
  for (const pane of order) {
    const activeTab = pane.active ? pane.tabs.find((t) => t.id === pane.active) : undefined;
    const candidates = activeTab ? [activeTab, ...pane.tabs.filter((t) => t.id !== activeTab.id)] : pane.tabs;
    const hit = candidates.find(
      (t) => t.input.path && entry.matches(t.input.path) && (!target || ipcPath(t.input.path) === target),
    );
    if (hit) {
      if (hit.input.path) setTextEditorWrapperOverride(hit.input.path, TABS_WRAPPER_ID);
      setBottomTab(hit.id, key);
      return true;
    }
  }
  return false;
}

/** Reports whether `path` is currently active in a standalone plugin tab or open in a text tab. */
export function openTabStateForPath(path: string): { activeIsCustomTab: boolean; textTabOpen: boolean } {
  const { panes, activePane } = useTabs.getState();
  const target = ipcPath(path);
  const activeTab = panes[activePane]?.tabs.find((t) => t.id === panes[activePane]?.active);
  const activeIsCustomTab =
    activeTab?.input.kind === CUSTOM_EDITOR_KIND && !!activeTab.input.path && ipcPath(activeTab.input.path) === target;
  const textTabOpen = Object.values(panes).some((p) =>
    p.tabs.some((t) => t.input.kind === "file" && !!t.input.path && ipcPath(t.input.path) === target),
  );
  return { activeIsCustomTab, textTabOpen };
}

/** Switches any open `layout = "tabs"` editor for `path` back to its `Text` tab. */
export function selectTextBottomTabForPath(path: string): void {
  const target = path.replace(/\\/g, "/");
  const { panes } = useTabs.getState();
  const { activeByTab } = useBottomTabs.getState();
  for (const pane of Object.values(panes)) {
    for (const tab of pane.tabs) {
      const tabPath = tab.input.path?.replace(/\\/g, "/");
      if (tabPath && tabPath === target && activeByTab[tab.id] && activeByTab[tab.id] !== "text") {
        setBottomTab(tab.id, "text");
      }
    }
  }
}
