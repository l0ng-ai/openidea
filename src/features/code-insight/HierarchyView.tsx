/** "hierarchy" tool window: call hierarchy (⌃⌥H), type hierarchy (⌃H) and method hierarchy (⇧⌘H). */
import { openCodeLocation } from "@/editor/api";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { basename, relativePath, useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { useScopeContext, type NamedScope } from "@/platform/scopes";
import { maybeEditorService, useOccurrenceNavigator } from "@/workbench/contributions";
import {
  EmptyState,
  IconButton,
  Select,
  Spinner,
  SymbolBadge,
  Tabs,
  showContextMenu,
  Tree,
  badgeKind,
  type SelectOption,
  type TreeHandle,
  type TreeRowState,
  T,
} from "@/ui";
import { isUnplaced } from "@/editor/navigation/structureNav";
import { AtResult, currentRange, resultAt } from "@/editor/resultPositions";
import {
  canExportHierarchy,
  closeHierarchyTab,
  collapseAllHierarchy,
  expandAllHierarchy,
  pinHierarchyTab,
  ROOT_ID,
  selectHierarchyTab,
  tabHierarchy,
  directionLabel,
  hierarchyTitle,
  hierarchyTarget,
  loadChildren,
  placedItem,
  prefetchLevel,
  refreshHierarchy,
  rootPlace,
  noneFoundLabel,
  openedPath,
  setDirection,
  useHierarchy,
  type HierarchyNode,
  type HierarchyRoot,
  type MethodPresence,
} from "./hierarchy";
import {
  customHierarchyScope,
  customHierarchyScopeName,
  matchesHierarchyScope,
  selectableCustomScopes,
  setHierarchyScope,
  useHierarchyScope,
  type HierarchyScope,
} from "./hierarchyScope";
import type { HierarchyDirection } from "@/bindings";
import styles from "./HierarchyView.module.css";
import { tx, useTx } from "@/platform/i18n";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";

type Node = { kind: "root"; id: string } | { kind: "item"; id: string; node: HierarchyNode };

/** The name a tab shows: a method hierarchy's root is `Class.method`. */
export const rootLabel = (root: HierarchyRoot) =>
  root.method ? `${root.name}.${root.method.replace(/\(.*$/, "")}` : root.name;

const OPTIONS_KEY = "openidea.hierarchy.view.v1";

type HierarchyOptions = {
  /** Autoscroll to Source: selecting a node shows it in the editor (IDEA: off). */
  autoscroll: boolean;
  /** Sort Alphabetically: each level by name instead of the language server's order (IDEA: off). */
  sortAlphabetically: boolean;
};
const DEFAULT_OPTIONS: HierarchyOptions = { autoscroll: false, sortAlphabetically: false };

/** The view's toggles. Persisted. */
export const useHierarchyOptions = create<HierarchyOptions>(() => {
  try {
    return { ...DEFAULT_OPTIONS, ...JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") };
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
});

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const byName = (a: HierarchyNode, b: HierarchyNode) =>
  names.compare(a.item.name, b.item.name) ||
  names.compare(a.item.detail ?? "", b.item.detail ?? "") ||
  names.compare(a.item.path, b.item.path);
/** Sorted copies by loaded level: levels arriving later don't re-sort the ones already shown. */
const sortedLevels = new WeakMap<readonly HierarchyNode[], HierarchyNode[]>();
export function sortedLevel(level: readonly HierarchyNode[]): HierarchyNode[] {
  let sorted = sortedLevels.get(level);
  if (!sorted) sortedLevels.set(level, (sorted = [...level].sort(byName)));
  return sorted;
}

useHierarchyOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** Tool window header: the `Callers of foo` content tabs. */
export function HierarchyTabs() {
  const state = useHierarchy();
  const tabs = state.tabs.flatMap((tab) => {
    const h = tabHierarchy(state, tab);
    return h.root ? [{ tab, label: hierarchyTitle(h.mode, h.direction, rootLabel(h.root)) }] : [];
  });
  if (!tabs.length || state.active === null) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.tabs}
      aria-label="Hierarchies"
      items={tabs.map(({ tab, label }) => ({ id: String(tab.id), label, closable: true, pinned: tab.pinned }))}
      activeId={String(state.active)}
      onSelect={(id) => selectHierarchyTab(Number(id))}
      onClose={(id) => closeHierarchyTab(Number(id))}
      onTogglePin={(id) => {
        const tab = tabs.find((t) => t.tab.id === Number(id))?.tab;
        if (tab) pinHierarchyTab(tab.id, !tab.pinned);
      }}
      onContextMenu={(id, e) => {
        const tab = tabs.find((t) => t.tab.id === Number(id))?.tab;
        if (!tab) return;
        // IDEA's content tab menu.
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeHierarchyTab(tab.id) },
          { id: "closeAll", label: "Close All Tabs", run: () => tabs.forEach((t) => closeHierarchyTab(t.tab.id)) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => tabs.forEach((t) => t.tab.id !== tab.id && closeHierarchyTab(t.tab.id)),
          },
          { kind: "separator" },
          { id: "pin", label: tab.pinned ? "Unpin Tab" : "Pin Tab", run: () => pinHierarchyTab(tab.id, !tab.pinned) },
        ]);
      }}
    />
  );
}

const BUILTIN_SCOPE_OPTIONS: readonly SelectOption<HierarchyScope>[] = [
  { value: "all", label: "All" },
  { value: "production", label: "Production" },
  { value: "test", label: "Tests" },
  { value: "project", label: "Project Files" },
  { value: "currentFile", label: "Current File" },
];

/** The scope's name in the toolbar's list. */
export function hierarchyScopeLabel(scope: HierarchyScope, t: (text: string) => string): string {
  const custom = customHierarchyScopeName(scope);
  if (custom !== null) return custom;
  const entry = BUILTIN_SCOPE_OPTIONS.find((opt) => opt.value === scope);
  return entry ? t(entry.label) : "";
}

function HierarchyToolbar({
  projectRoot,
  scope,
  customScopes,
  hasNodes,
  expanding,
  onExpandAll,
  onCollapseAll,
}: {
  projectRoot: string;
  scope: HierarchyScope;
  customScopes: readonly NamedScope[];
  hasNodes: boolean;
  expanding: boolean;
  onExpandAll: () => void;
  onCollapseAll: () => void;
}) {
  const mode = useHierarchy((s) => s.mode);
  const direction = useHierarchy((s) => s.direction);
  const canExport = useHierarchy(canExportHierarchy);
  const autoscroll = useHierarchyOptions((s) => s.autoscroll);
  const sortAlphabetically = useHierarchyOptions((s) => s.sortAlphabetically);
  const t = useTx();
  const options = useMemo<SelectOption<HierarchyScope>[]>(
    () => [
      ...BUILTIN_SCOPE_OPTIONS,
      ...(customScopes.length
        ? [
            { value: "custom:" as HierarchyScope, label: "Custom Scopes", section: true },
            ...customScopes.map((s) => ({
              value: customHierarchyScope(s.name),
              label: s.name,
              verbatim: true,
              detail: s.pattern,
              verbatimDetail: true,
            })),
          ]
        : []),
    ],
    [customScopes],
  );
  return (
    <div className={styles.toolbar} role="toolbar" aria-label={t("Hierarchy actions")}>
      <div className={styles.toolbarGroup}>
        <IconButton
          icon="arrow-up"
          size="small"
          iconSize={16}
          title={tx`${directionLabel(mode, "incoming")} Hierarchy`}
          pressed={direction === "incoming"}
          onClick={() => setDirection("incoming")}
        />
        <IconButton
          icon="arrow-down"
          size="small"
          iconSize={16}
          title={tx`${directionLabel(mode, "outgoing")} Hierarchy`}
          pressed={direction === "outgoing"}
          onClick={() => setDirection("outgoing")}
        />
      </div>
      <IconButton
        icon="sort"
        size="small"
        iconSize={16}
        title="Sort Alphabetically"
        pressed={sortAlphabetically}
        onClick={() => useHierarchyOptions.setState({ sortAlphabetically: !sortAlphabetically })}
      />
      <IconButton icon="refresh" size="small" iconSize={16} title="Refresh" onClick={refreshHierarchy} />
      <IconButton
        icon="expand-all"
        size="small"
        iconSize={16}
        title="Expand All"
        disabled={!hasNodes || expanding}
        onClick={onExpandAll}
      />
      <IconButton
        icon="collapse-all"
        size="small"
        iconSize={16}
        title="Collapse All"
        disabled={!hasNodes}
        onClick={onCollapseAll}
      />
      <div className={styles.toolbarGroup}>
        <IconButton icon="arrow-up" action="navigate.prevOccurrence" size="small" iconSize={16} />
        <IconButton icon="arrow-down" action="navigate.nextOccurrence" size="small" iconSize={16} />
        <IconButton
          icon="autoscroll-to-source"
          size="small"
          iconSize={16}
          title="Autoscroll to Source"
          pressed={autoscroll}
          onClick={() => useHierarchyOptions.setState({ autoscroll: !autoscroll })}
        />
      </div>
      <IconButton
        icon="export"
        action="hierarchy.exportToTextFile"
        size="small"
        iconSize={16}
        title="Export to Text File…"
        disabled={!canExport}
      />
      <Select<HierarchyScope>
        variant="ghost"
        aria-label={t("Scope")}
        title={t("Scope")}
        className={styles.scope}
        value={scope}
        options={options}
        onChange={(next) => setHierarchyScope(projectRoot, next)}
      />
    </div>
  );
}

/** How a class relates to the method: a subtype without its own inherits it, a supertype without one lacks it. */
export function presenceLabel(presence: MethodPresence, direction: HierarchyDirection, method: string): string {
  if (presence === "defines") return tx`defines ${method}`;
  return direction === "outgoing" ? tx`inherits ${method}` : tx`doesn't declare ${method}`;
}

/** The tree mounts only the rows on screen: each loads its level ahead while it is shown. */
function PrefetchLevel({ node }: { node: HierarchyNode }) {
  useEffect(() => prefetchLevel(node), [node]);
  return null;
}

export function HierarchyView() {
  const { mode, direction, root, children, failed, notes, presence, loading, expanded, expandingAll, generation } =
    useHierarchy();
  const projectRoot = useProject((s) => s.project?.root ?? "");
  const scopeCtx = useScopeContext();
  // Subscribe to attached project roots so scope filtering updates if they finish loading later.
  const attachedRoots = useProjectRoots((s) => s.attached);
  const customScopes = useMemo(() => selectableCustomScopes(scopeCtx.scopes), [scopeCtx.scopes]);
  const scope = useHierarchyScope(customScopes);
  const t = useTx();
  const roots = useMemo<Node[]>(() => (root ? [{ kind: "root", id: ROOT_ID }] : []), [root]);
  const scopeLabel = hierarchyScopeLabel(scope, t);

  const sortAlphabetically = useHierarchyOptions((s) => s.sortAlphabetically);
  const currentFile = root && openedPath(root);
  const filterLevel = useCallback(
    (list: readonly HierarchyNode[] | undefined): readonly HierarchyNode[] | undefined => {
      if (!list || scope === "all") return list;
      return list.filter((node) => matchesHierarchyScope(scope, node.item.path, scopeCtx, currentFile));
    },
    // `attachedRoots` updates attached-project root matching inside `matchesHierarchyScope`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope, scopeCtx, currentFile, attachedRoots],
  );
  const getChildren = useCallback(
    (n: Node): Node[] | undefined => {
      const level = children.get(n.id);
      const ordered = sortAlphabetically && level ? sortedLevel(level) : level;
      return filterLevel(ordered)?.map((c) => ({ kind: "item", id: c.id, node: c }) as Node);
    },
    [children, sortAlphabetically, filterLevel],
  );
  const isExpandable = useCallback(
    (n: Node) => {
      const loaded = filterLevel(children.get(n.id));
      return loaded === undefined || loaded.length > 0;
    },
    [children, filterLevel],
  );
  const isVisible = useCallback((node: HierarchyNode) => (filterLevel([node])?.length ?? 0) > 0, [filterLevel]);
  const expandedSet = useMemo(() => new Set(expanded), [expanded]);
  const tree = useRef<TreeHandle>(null);
  const targetOf = (n: Node) => {
    if (n.kind === "item") return hierarchyTarget(mode, direction, n.node.item);
    if (!root) return null;
    const { line, col } = currentRange(rootPlace(root));
    return { path: root.path, line, col };
  };
  /**
   * A row the server gave no place takes a request to open: the last one asked for wins, unless
   * another file than the row before's was opened meanwhile.
   */
  const lastShown = useRef<{ turn: number; path?: string }>({ turn: 0 });
  const show = async (n: Node, focus: boolean) => {
    const shown = lastShown.current;
    const turn = ++shown.turn;
    const activePath = () => maybeEditorService()?.activePath();
    const from = activePath();
    const item = n.kind === "root" ? root?.unplaced : n.node.item;
    const placed = item && isUnplaced(item) ? await placedItem(item) : null;
    if (turn !== shown.turn || ![from, shown.path].includes(activePath())) return;
    const t = placed ? hierarchyTarget(mode, direction, placed) : targetOf(n);
    shown.path = t?.path;
    if (t) void openCodeLocation(t.path, { line: t.line, col: t.col }, { focus });
  };

  // Every node is an occurrence, as in IDEA's hierarchy views.
  useOccurrenceNavigator("hierarchy", (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    if (!step) return null;
    void show(step.node as Node, focus);
    return step;
  });

  if (!root)
    return (
      <EmptyState>
        {tx`Use Call Hierarchy (${shortcutLabel("navigate.callHierarchy") ?? formatBinding("Ctrl+Alt+H")}), Type Hierarchy (${shortcutLabel("navigate.typeHierarchy") ?? formatBinding("Ctrl+H")}) or Method Hierarchy (${shortcutLabel("navigate.methodHierarchy") ?? formatBinding(hostBinding("Meta+Shift+H"))}) on a symbol to see its hierarchy here`}
      </EmptyState>
    );

  const rawRootChildren = children.get(ROOT_ID);
  const visibleRootChildren = filterLevel(rawRootChildren);
  const hasNodes = (visibleRootChildren?.length ?? 0) > 0;
  const renderNode = (n: Node, _state: TreeRowState) => {
    if (n.kind === "root") {
      return (
        <AtResult path={root.path} result={rootPlace(root)}>
          {({ line }) => (
            <span className={styles.row} title={`${root.name}\n${relativePath(projectRoot, root.path)}:${line + 1}`}>
              <SymbolBadge kind={mode === "call" ? "function" : "class"} />
              <span className={styles.name}>{root.name}</span>
              {root.method && <span className={styles.muted}>{tx`defines ${root.method}`}</span>}
              {loading && <Spinner size={12} />}
              {failed.has(ROOT_ID) && (
                <span className={styles.error}>
                  <T>failed to load</T>
                </span>
              )}
              {!loading && !failed.has(ROOT_ID) && visibleRootChildren?.length === 0 && (
                <span className={styles.muted}>
                  {rawRootChildren && rawRootChildren.length > 0
                    ? t`— none in ${scopeLabel}`
                    : noneFoundLabel(mode, direction)}
                </span>
              )}
              {root.detail && <span className={styles.muted}>{root.detail}</span>}
              <span className={styles.muted}>
                {basename(root.path)}:{line + 1}
              </span>
            </span>
          )}
        </AtResult>
      );
    }
    const { item } = n.node;
    const calls = item.fromRanges.length;
    return (
      <AtResult path={item.path} result={resultAt(item.selectionRange)}>
        {({ line }) => (
          <span className={styles.row} title={`${item.name}\n${relativePath(projectRoot, item.path)}:${line + 1}`}>
            <PrefetchLevel node={n.node} />
            <SymbolBadge kind={badgeKind(item.kind, item.path)} />
            <span className={styles.name}>{item.name}</span>
            {calls > 1 && <span className={styles.muted}>{tx`(${calls} calls)`}</span>}
            {mode === "method" && root.method && presence.has(n.id) && (
              <span className={styles.muted}>{presenceLabel(presence.get(n.id)!, direction, root.method)}</span>
            )}
            {n.node.recursion && (
              <span className={styles.muted}>
                <T>recursive</T>
              </span>
            )}
            {failed.has(n.id) && (
              <span className={styles.error}>
                <T>failed to load</T>
              </span>
            )}
            {item.detail && <span className={styles.muted}>{item.detail}</span>}
            <span className={styles.muted}>
              {basename(item.path)}:{line + 1}
            </span>
            {notes.has(n.id) && (
              <span className={styles.muted} title={notes.get(n.id)}>
                {notes.get(n.id)}
              </span>
            )}
          </span>
        )}
      </AtResult>
    );
  };

  return (
    <div className={styles.view}>
      <HierarchyToolbar
        projectRoot={projectRoot}
        scope={scope}
        customScopes={customScopes}
        hasNodes={hasNodes}
        expanding={expandingAll}
        onExpandAll={() => void expandAllHierarchy({ visible: isVisible })}
        onCollapseAll={collapseAllHierarchy}
      />
      {notes.has(ROOT_ID) && (
        <div className={styles.note} role="note">
          {notes.get(ROOT_ID)}
        </div>
      )}
      <div className={styles.body}>
        <Tree<Node>
          key={generation}
          aria-label={mode === "call" ? "Call hierarchy" : mode === "method" ? "Method hierarchy" : "Type hierarchy"}
          horizontalScroll
          roots={roots}
          getKey={(n) => n.id}
          getLabel={(n) => (n.kind === "root" ? root.name : n.node.item.name)}
          getChildren={getChildren}
          isExpandable={isExpandable}
          loadChildren={(n) => (n.kind === "item" ? loadChildren(n.node) : undefined)}
          onExpandedChange={(opened) => useHierarchy.setState({ expanded: [...opened] })}
          expanded={expandedSet}
          handleRef={tree}
          isOccurrence={() => true}
          onSelectionChange={(_sel, n) => {
            if (n && useHierarchyOptions.getState().autoscroll) void show(n, false);
          }}
          renderNode={renderNode}
          activateExpandable
          multiSelect={false}
          onActivate={(n) => void show(n, true)}
        />
      </div>
    </div>
  );
}
