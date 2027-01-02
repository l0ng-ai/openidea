import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { isJumpToSourceKey, shortcutLabel } from "@/platform/keymap";
import {
  Checkbox,
  Dialog,
  EmptyState,
  HighlightedText,
  Icon,
  IconButton,
  Menu,
  SymbolBadge,
  Tree,
  type MenuItem,
  type TreeHandle,
  T,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import type { OutlineItem } from "@/platform/ipc";
import { useShownLine } from "@/editor/api";
import { useTabs } from "@/editor/core/controller";
import {
  type EditorOutline,
  type EditorOutlineNode,
  useEditorOutlines,
  useFileDecoration,
} from "@/workbench/contributions";
import { badgeKind, basename, openLocation } from "../common/open";
import { useTracking } from "../common/tracking";
import {
  allKeys,
  filterOutline,
  hasFields,
  hasVisibility,
  isWidgetBuild,
  parentKeys,
  symbolPathAt,
  visibleCount,
  widgetLetter,
  type OutlineNode,
} from "./outline";
import {
  getOutlineNodes,
  inheritedOption,
  isMarkdownOutline,
  releaseInheritedMembers,
  requestInheritedMembers,
  setStructureExpansion,
  useStructureExpansion,
  useLiveOutline,
  useOutline,
  useOutlineNodes,
  useStructureOptions,
} from "./store";
import styles from "./StructureView.module.css";
import { tx } from "@/platform/i18n";

function viewOptionItems(
  items: readonly OutlineItem[],
  widgets: boolean,
  inheritedSupported: boolean,
  language: string | null,
): MenuItem[] {
  const o = useStructureOptions.getState();
  const python = language === "python";
  const inherited = inheritedOption(language);
  const visibility = !python && hasVisibility(items);
  const sort: MenuItem[] = [
    { kind: "header", label: "Sort" },
    {
      label: python ? "Alphabetically" : "Sort Alphabetically",
      checked: o.alphabetical,
      run: () => useStructureOptions.setState({ alphabetical: !o.alphabetical }),
    },
  ];
  if (visibility)
    sort.push({
      label: "Sort by Visibility",
      checked: o.sortByVisibility,
      run: () => useStructureOptions.setState({ sortByVisibility: !o.sortByVisibility }),
    });
  if (python || inheritedSupported)
    sort.push({
      label: "Methods by Defining Type",
      checked: o.methodsByDefiningType,
      run: () => useStructureOptions.setState({ methodsByDefiningType: !o.methodsByDefiningType }),
    });
  const filters: MenuItem[] = [];
  if (python || hasFields(items) || !o.showFields)
    filters.push({
      label: python ? "Fields" : "Show Fields",
      checked: o.showFields,
      run: () => useStructureOptions.setState({ showFields: !o.showFields }),
    });
  if (visibility)
    filters.push({
      label: "Show Non-Public",
      checked: o.showNonPublic,
      run: () => useStructureOptions.setState({ showNonPublic: !o.showNonPublic }),
    });
  if (python || inheritedSupported)
    filters.push({
      label: python ? "Inherited" : "Show Inherited",
      checked: o[inherited],
      run: () => useStructureOptions.setState({ [inherited]: !o[inherited] }),
    });
  if (widgets)
    filters.push({
      label: "Show Only Widgets",
      checked: o.showOnlyWidgets,
      run: () => useStructureOptions.setState({ showOnlyWidgets: !o.showOnlyWidgets }),
    });
  return filters.length ? [...sort, { kind: "separator" }, { kind: "header", label: "Show" }, ...filters] : sort;
}

/** The Flutter plugin's widget icon: a disc with the class's initial, pink for a private class. */
function WidgetBadge({ name }: { name: string }) {
  return (
    <span className={clsx(styles.badge, styles.widgetBadge, name.startsWith("_") && styles.privateWidget)} aria-hidden>
      {widgetLetter(name)}
    </span>
  );
}

const navigate = (path: string, node: OutlineNode, focus: boolean) => {
  if (node.group) {
    const p = node.group.selection ?? node.children[0]?.item.selection_range.start;
    if (p) void openLocation(node.group.path, { line: p.line, col: p.col }, { focus });
    return;
  }
  const p = node.item.selection_range.start;
  void openLocation(node.inherited?.path ?? path, { line: p.line, col: p.col }, { focus });
};

/** A symbol row; inherited members are greyed and name their supertype. */
function SymbolRow({
  node,
  indices,
  selected,
  dim,
}: {
  node: OutlineNode;
  indices?: readonly number[] | null;
  selected: boolean;
  dim?: boolean;
}) {
  const path = useOutline((s) => s.path);
  const markdown = useOutline(isMarkdownOutline);
  const decoration = useFileDecoration(path ?? "");
  const color = !dim && !node.inherited && !node.group ? decoration.color : undefined;
  return (
    <span className={clsx(styles.node, dim && styles.ancestor, node.inherited && styles.inherited)}>
      {markdown ? null : node.item.kind === "widget" ? (
        <WidgetBadge name={node.item.name} />
      ) : (
        <SymbolBadge
          kind={badgeKind(node.item.kind, node.group?.path ?? node.inherited?.path ?? path, node.item.flavor)}
          className={styles.badge}
        />
      )}
      <HighlightedText
        className={clsx(styles.name, isWidgetBuild(node.item) && styles.widgetBuild)}
        text={node.item.name}
        indices={indices}
        tone={selected ? "accent" : "strong"}
        style={color ? { color } : undefined}
      />
      {node.item.detail && <span className={styles.detail}>{node.item.detail}</span>}
      {node.inherited && <span className={styles.detail}>{`↑${node.inherited.owner}`}</span>}
    </span>
  );
}

function useCustomOutline() {
  const tabId = useTabs((s) => s.panes[s.activePane]?.active ?? null);
  const path = useTabs((s) => {
    const pane = s.panes[s.activePane];
    if (!pane) return null;
    return pane.tabs.find((tab) => tab.id === pane.active)?.input.path ?? null;
  });
  const outline = useEditorOutlines((s) => (tabId ? s.byTab.get(tabId) : undefined));
  return { tabId, outline, path };
}

function CustomStructureTree({
  outline,
  path,
  onActivate,
}: {
  outline: EditorOutline;
  path: string | null;
  onActivate?: () => void;
}) {
  const decoration = useFileDecoration(path ?? "");
  if (!outline.nodes.length)
    return (
      <EmptyState>
        <T>No structure to show</T>
      </EmptyState>
    );
  return (
    <Tree<EditorOutlineNode>
      aria-label="Structure"
      className={styles.tree}
      roots={outline.nodes}
      getKey={(node) => node.id}
      getLabel={(node) => node.label}
      getChildren={(node) => (node.children.length ? node.children : undefined)}
      isExpandable={(node) => node.children.length > 0}
      defaultExpanded={outline.nodes.map((node) => node.id)}
      multiSelect={false}
      activateExpandable
      autoFocus={!!onActivate}
      onSelectionChange={(_next, lead) => {
        if (lead && !onActivate && useStructureOptions.getState().autoscrollToSource) outline.navigate(lead.id, false);
      }}
      onActivate={(node) => {
        outline.navigate(node.id, true);
        onActivate?.();
      }}
      renderNode={(node, state) => (
        <span className={styles.node}>
          <HighlightedText
            className={styles.name}
            text={node.label}
            indices={state.matches}
            tone={state.selected ? "accent" : "strong"}
            style={decoration.color ? { color: decoration.color } : undefined}
          />
          {node.detail && <span className={styles.detail}>{node.detail}</span>}
        </span>
      )}
    />
  );
}

export function StructureView() {
  const { tabId, outline, path } = useCustomOutline();
  return outline ? <CustomStructureTree key={tabId} outline={outline} path={path} /> : <TextStructureView />;
}

const outlineKey = (n: OutlineNode) => n.key;
const outlineLabel = (n: OutlineNode) =>
  n.item.kind === "widget" ? `${n.item.name} ${n.item.detail ?? ""}` : n.item.name;
const outlineChildren = (n: OutlineNode) => (n.children.length ? n.children : undefined);
const outlineExpandable = (n: OutlineNode) => n.children.length > 0;

function TextStructureView() {
  useLiveOutline();
  const path = useOutline((s) => s.path);
  const items = useOutline((s) => s.items);
  const loading = useOutline((s) => s.loading);
  const error = useOutline((s) => s.error);
  const autoscroll = useStructureOptions((s) => s.autoscrollFromSource);
  // Watch the caret only while following it, so typing in the editor doesn't re-render the outline.
  const caret = useTracking((s) => (autoscroll ? s.caret : null));
  const shownLine = useShownLine(path);
  const markdown = useOutline(isMarkdownOutline);
  const doc = useOutline((s) => s.doc);
  const expansion = useStructureExpansion((s) => (doc === null ? undefined : s.byDoc.get(doc)));
  const nodes = useOutlineNodes(true);
  const tree = useRef<TreeHandle>(null);
  const revealing = useRef(false);

  const expandable = useMemo(() => allKeys(nodes), [nodes]);
  const expanded = useMemo(() => {
    const roots = markdown ? new Set(nodes.map((n) => n.key)) : null;
    return new Set(expandable.filter((key) => expansion?.get(key) ?? (!roots || roots.has(key))));
  }, [expandable, expansion, markdown, nodes]);

  // Autoscroll from source: select the innermost symbol around the caret, or
  // around the line on screen of a Markdown file shown Preview only.
  const caretPath = useMemo(() => {
    if (!autoscroll) return [];
    if (shownLine !== null) return symbolPathAt(nodes, { line: shownLine, col: 0 });
    if (!caret || caret.path !== path) return [];
    return symbolPathAt(nodes, { line: caret.line, col: caret.col });
  }, [autoscroll, caret, shownLine, path, nodes]);
  const caretKey = caretPath[caretPath.length - 1] ?? null;

  useEffect(() => {
    if (!caretKey) return;
    const ancestors = caretPath.slice(0, -1);
    if (ancestors.some((key) => !expanded.has(key))) {
      setStructureExpansion(doc, expandable, new Set([...expanded, ...ancestors]));
      return;
    }
    revealing.current = true;
    tree.current?.reveal(caretKey);
    revealing.current = false;
  }, [caretKey, caretPath, doc, expandable, expanded]);

  if (!path)
    return (
      <EmptyState>
        <T>No structure to show</T>
      </EmptyState>
    );
  if (!items) {
    return error ? (
      <EmptyState title="Structure unavailable">{error}</EmptyState>
    ) : (
      <div className={styles.loading}>{loading ? tx("Loading…") : null}</div>
    );
  }

  if (!nodes.length)
    return (
      <EmptyState>
        <T>no symbols</T>
      </EmptyState>
    );

  return (
    <div className={styles.root}>
      <Tree<OutlineNode>
        className={styles.tree}
        aria-label="Structure"
        handleRef={tree}
        roots={nodes}
        getKey={outlineKey}
        getLabel={outlineLabel}
        getChildren={outlineChildren}
        isExpandable={outlineExpandable}
        expanded={expanded}
        onExpandedChange={(keys) => setStructureExpansion(doc, expandable, keys)}
        onSelectionChange={(_next, lead) => {
          if (revealing.current || !lead) return;
          if (useStructureOptions.getState().autoscrollToSource) navigate(path, lead, false);
        }}
        multiSelect={false}
        activateExpandable
        onActivate={(n) => navigate(path, n, true)}
        renderNode={(n, s) => <SymbolRow node={n} indices={s.matches} selected={s.selected} />}
      />
    </div>
  );
}

export function StructureHeaderActions() {
  const { outline } = useCustomOutline();
  const available = useOutline(
    (s) => !!s.path && ((s.language !== "plaintext" && s.language !== "ignore") || !!s.items?.length),
  );
  return !outline && available ? <StructureViewOptions /> : null;
}

function StructureViewOptions() {
  const language = useOutline((s) => s.language);
  const markdown = useOutline(isMarkdownOutline);
  const inheritedSupported = useOutline((s) => s.inheritedSupported);
  const flutter = useOutline((s) => s.flutter);
  const items = useOutline((s) => s.flutter ?? s.items);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    return useOutline.subscribe((next, prev) => {
      if (next.path !== prev.path || next.doc !== prev.doc || isMarkdownOutline(next)) setOpen(false);
    });
  }, [open]);
  const showMenu = open && !markdown;
  return (
    <>
      <IconButton
        ref={anchor}
        icon="group-by"
        title="View Options"
        size="small"
        iconSize={16}
        disabled={markdown}
        aria-haspopup="menu"
        aria-expanded={showMenu}
        onClick={() => setOpen((value) => !value)}
      />
      <Menu
        open={showMenu}
        anchor={anchor}
        items={showMenu ? viewOptionItems(items ?? [], !!flutter, inheritedSupported, language) : []}
        onClose={() => setOpen(false)}
        placement="bottom-end"
        aria-label="View Options"
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// ⌘F12 File Structure popup

import { useFileStructurePopup } from "./popupStore";
export { useFileStructurePopup };

export function FileStructureOverlay() {
  const open = useFileStructurePopup((s) => s.open);
  const { tabId, outline, path } = useCustomOutline();
  if (!open) return null;
  if (!outline) return <FileStructureDialog />;
  const close = () => useFileStructurePopup.setState({ open: false });
  return (
    <Dialog
      open
      onClose={close}
      width={540}
      position="top"
      transparentBackdrop
      aria-label="File Structure"
      title={tx("File Structure")}
    >
      <div className={styles.customPopupTree}>
        <CustomStructureTree key={tabId} outline={outline} path={path} onActivate={close} />
      </div>
    </Dialog>
  );
}

const POPUP_ROW = 22;

type TemporaryFilter = "showFields" | "showNonPublic" | "showInherited";
interface AutoFilter {
  key: TemporaryFilter;
  queryLength: number;
}
interface PopupFilters {
  showFields: boolean;
  showNonPublic: boolean;
  showInherited: boolean;
}
const TEMPORARY_FILTERS: readonly TemporaryFilter[] = ["showFields", "showNonPublic", "showInherited"];

function effectivePopupFilters(options: PopupFilters, autoFilters: readonly AutoFilter[]): PopupFilters {
  const enabled = (key: TemporaryFilter) => autoFilters.some((entry) => entry.key === key);
  return {
    showFields: options.showFields || enabled("showFields"),
    showNonPublic: options.showNonPublic || enabled("showNonPublic"),
    showInherited: options.showInherited || enabled("showInherited"),
  };
}

function FileStructureDialog() {
  useLiveOutline("popup");
  useEffect(() => () => releaseInheritedMembers(), []);
  const rowHeight = useRowHeight(POPUP_ROW);
  const path = useOutline((s) => s.path);
  const items = useOutline((s) => s.items);
  const loading = useOutline((s) => s.loading);
  const language = useOutline((s) => s.language);
  const markdown = isMarkdownOutline({ language });
  const python = language === "python";
  const alphabetical = useStructureOptions((s) => s.alphabetical);
  const narrowDown = useStructureOptions((s) => s.narrowDown);
  const showFields = useStructureOptions((s) => s.showFields);
  const showNonPublic = useStructureOptions((s) => s.showNonPublic);
  const showInherited = useStructureOptions((s) => s.showInherited);
  const methodsByDefiningType = useStructureOptions((s) => s.methodsByDefiningType);
  const inheritedSupported = useOutline((s) => s.inheritedSupported);
  const [query, setQuery] = useState("");
  const [autoFilters, setAutoFilters] = useState<AutoFilter[]>([]);
  const effectiveOptions = useMemo(
    () => effectivePopupFilters({ showFields, showNonPublic, showInherited }, autoFilters),
    [showFields, showNonPublic, showInherited, autoFilters],
  );
  const nodes = useOutlineNodes(false, effectiveOptions);
  const [showOptions, setShowOptions] = useState(false);
  // IDEA opens the popup fully expanded.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const caret = useMemo(() => useTracking.getState().caret, []);
  const tree = useRef<TreeHandle>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);

  const caretPath = useMemo(
    () => (caret && caret.path === path ? symbolPathAt(nodes, { line: caret.line, col: caret.col }) : []),
    [caret, path, nodes],
  );
  const caretKey = caretPath[caretPath.length - 1] ?? null;
  const filter = useMemo(
    () => filterOutline(nodes, query, narrowDown, caretPath),
    [nodes, query, narrowDown, caretPath],
  );
  const parents = useMemo(() => parentKeys(filter.nodes), [filter.nodes]);
  const byKey = useMemo(() => {
    const m = new Map<string, OutlineNode>();
    const walk = (list: readonly OutlineNode[]) => list.forEach((n) => (m.set(n.key, n), walk(n.children)));
    walk(filter.nodes);
    return m;
  }, [filter.nodes]);
  const expanded = useMemo(
    () => new Set(allKeys(filter.nodes).filter((k) => !collapsed.has(k))),
    [filter.nodes, collapsed],
  );

  // Preselect the symbol at the caret, then the caret-aware best match while filtering.
  const hasQuery = !!query.trim();
  useLayoutEffect(() => {
    const key = hasQuery ? filter.preferred : (caretKey ?? filter.nodes[0]?.key);
    if (key) tree.current?.reveal(key);
    else tree.current?.clearSelection();
  }, [query, hasQuery, caretKey, filter.preferred, filter.nodes]);

  const close = () => {
    releaseInheritedMembers();
    useFileStructurePopup.setState({ open: false });
  };
  const choose = (node: OutlineNode | undefined) => {
    if (!node || !path) return;
    close();
    setTimeout(() => navigate(path, node, true), 0);
  };
  const setExpanded = (key: string, open: boolean) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });

  const availableFilters: Record<TemporaryFilter, boolean> = {
    showFields: hasFields(items ?? []),
    showNonPublic: !python && hasVisibility(items ?? []),
    showInherited: inheritedSupported,
  };
  const changeQuery = (nextQuery: string) => {
    setQuery(nextQuery);
    setCollapsed(new Set());
    let nextAuto = autoFilters;
    if (nextQuery.length < query.length) {
      // IDEA restores every auto-click whose query was at least this long, newest first.
      nextAuto = autoFilters.filter((entry) => entry.queryLength < nextQuery.length);
      if (nextAuto.length !== autoFilters.length) {
        if (
          autoFilters.some((entry) => entry.key === "showInherited") &&
          !nextAuto.some((entry) => entry.key === "showInherited")
        )
          releaseInheritedMembers();
        setAutoFilters(nextAuto);
        return;
      }
    }
    if (!nextQuery.trim() || !narrowDown) {
      setAutoFilters(nextAuto);
      return;
    }
    const persisted = useStructureOptions.getState();
    let options = effectivePopupFilters(persisted, nextAuto);
    const hasMatch = () => filterOutline(getOutlineNodes(false, options), nextQuery, narrowDown).best !== null;
    if (!hasMatch()) {
      for (const key of TEMPORARY_FILTERS) {
        if (options[key] || !availableFilters[key]) continue;
        nextAuto = [{ key, queryLength: nextQuery.length }, ...nextAuto];
        options = effectivePopupFilters(persisted, nextAuto);
        if (key === "showInherited") requestInheritedMembers();
        if (hasMatch()) break;
      }
    }
    setAutoFilters(nextAuto);
  };
  const changeFilter = (key: TemporaryFilter, value: boolean) => {
    // A manual edit takes ownership of the checkbox; later backspaces must not undo it.
    setAutoFilters((entries) => entries.filter((entry) => entry.key !== key));
    if (key === "showInherited") releaseInheritedMembers();
    useStructureOptions.setState({ [key]: value });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const lead = tree.current?.leadKey() ?? null;
    const node = lead ? byKey.get(lead) : undefined;
    switch (isJumpToSourceKey(e) ? "Enter" : e.key) {
      case "Enter":
        choose(node);
        break;
      case "Escape":
        // The first Esc clears the filter, the next one closes the popup.
        if (!query) return;
        e.stopPropagation();
        changeQuery("");
        break;
      case "ArrowDown":
      case "ArrowUp": {
        const dir = e.key === "ArrowDown" ? 1 : -1;
        if (hasQuery && !narrowDown && filter.order.length) {
          // Highlight mode: ↑/↓ jump between matches.
          const at = lead ? filter.order.indexOf(lead) : -1;
          const n = filter.order.length;
          const next = filter.order[at < 0 ? (dir > 0 ? 0 : n - 1) : (at + dir + n) % n]!;
          for (let p = parents.get(next); p; p = parents.get(p) ?? null) if (collapsed.has(p)) setExpanded(p, true);
          setTimeout(() => tree.current?.reveal(next), 0);
        } else tree.current?.moveSelection(dir);
        break;
      }
      // With a query the arrows move its caret, so it can be edited; without one they expand and
      // collapse the tree, as IDEA's speed search leaves them to the tree until something is typed.
      case "ArrowRight":
        if (query || !node || !node.children.length) return;
        if (!expanded.has(node.key)) setExpanded(node.key, true);
        else tree.current?.reveal(node.children[0]!.key);
        break;
      case "ArrowLeft": {
        if (query || !node) return;
        if (node.children.length && expanded.has(node.key)) setExpanded(node.key, false);
        else {
          const parent = parents.get(node.key);
          if (parent) tree.current?.reveal(parent);
        }
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };

  const height = Math.min(420, Math.max(1, visibleCount(filter.nodes, collapsed)) * rowHeight + 8);
  const name = path ? basename(path) : tx("File Structure");
  return (
    <Dialog
      open
      onClose={close}
      width={540}
      position="top"
      transparentBackdrop
      className={styles.structurePopup}
      aria-label="File Structure"
      title={
        <span className={styles.popupTitle}>
          <span className={styles.popupName} title={name}>
            {name}
          </span>
          <span className={styles.popupHint}>{shortcutLabel("navigate.fileStructure")}</span>
        </span>
      }
    >
      <div className={styles.popupToolbar}>
        <div className={styles.popupOptions} role="group" aria-label={tx("Structure actions")}>
          {(hasFields(items ?? []) || !showFields) && (
            <Checkbox
              label="Show fields"
              checked={effectiveOptions.showFields}
              onChange={(v) => changeFilter("showFields", v)}
            />
          )}
          {availableFilters.showNonPublic && (
            <Checkbox
              label="Show non-public"
              checked={effectiveOptions.showNonPublic}
              onChange={(v) => changeFilter("showNonPublic", v)}
            />
          )}
          {inheritedSupported && (
            <Checkbox
              label="Show inherited members"
              checked={effectiveOptions.showInherited}
              onChange={(v) => changeFilter("showInherited", v)}
            />
          )}
        </div>
        <IconButton
          ref={optionsButton}
          icon="settings"
          title="View Options"
          size="small"
          aria-haspopup="menu"
          aria-expanded={showOptions}
          onClick={() => setShowOptions((open) => !open)}
        />
        <Menu
          open={showOptions}
          onClose={() => setShowOptions(false)}
          anchor={optionsButton}
          placement="bottom-end"
          aria-label={tx("View Options")}
          items={[
            ...(!markdown
              ? ([
                  {
                    label: "Sort Alphabetically",
                    checked: alphabetical,
                    run: () => useStructureOptions.setState({ alphabetical: !alphabetical }),
                  },
                  ...(python || inheritedSupported
                    ? ([
                        {
                          label: "Methods by Defining Type",
                          checked: methodsByDefiningType,
                          run: () => useStructureOptions.setState({ methodsByDefiningType: !methodsByDefiningType }),
                        },
                      ] satisfies MenuItem[])
                    : []),
                  { kind: "separator" },
                ] satisfies MenuItem[])
              : []),
            {
              label: "Narrow down on typing",
              checked: narrowDown,
              run: () => useStructureOptions.setState({ narrowDown: !narrowDown }),
            },
          ]}
        />
      </div>
      <div className={styles.filterRow}>
        <Icon name="search" size={16} />
        <input
          data-autofocus
          className={styles.filter}
          value={query}
          placeholder={path ? tx("Type to filter symbols") : tx("No active editor")}
          aria-label={tx("Filter symbols")}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => changeQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {hasQuery && !narrowDown && !filter.best && filter.nodes.length > 0 && (
          <span className={styles.filterStatus} role="status">
            {tx("No matches")}
          </span>
        )}
      </div>
      <div className={styles.popupList} style={{ height }}>
        <Tree<OutlineNode>
          handleRef={tree}
          aria-label="Symbols"
          roots={filter.nodes}
          getKey={(n) => n.key}
          getLabel={(n) => n.item.name}
          getChildren={(n) => (n.children.length ? n.children : undefined)}
          isExpandable={(n) => n.children.length > 0}
          expanded={expanded}
          onExpandedChange={(_next, n, open) => setExpanded(n.key, open)}
          multiSelect={false}
          speedSearch={false}
          activateExpandable
          onActivate={(n) => choose(n)}
          rowHeight={rowHeight}
          indent={16}
          empty={
            <span className={styles.popupEmpty}>
              {!path ? tx("Open a file first") : loading && !items ? tx("Loading…") : tx("No symbols")}
            </span>
          }
          renderNode={(n, s) => {
            const matched = filter.matches.get(n.key);
            return <SymbolRow node={n} indices={matched} selected={s.selected} dim={hasQuery && !matched} />;
          }}
        />
      </div>
    </Dialog>
  );
}
