import { menuGroupItems } from "@/workbench/contributions";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { ResultLine, currentRange, type ResultRange } from "@/editor/resultPositions";
import { executeAction } from "@/platform/actions";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";
import { hasExportableMatches } from "./findExport";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Tabs,
  Tree,
  fileIconName,
  showContextMenu,
  type TreeHandle,
  type TreeRowState,
  T,
} from "@/ui";
import { notifications, useOccurrenceNavigator } from "@/workbench/contributions";
import { openLocation } from "../common/open";
import { FindTreeBuilder, allExpandableKeys, nodeGroups, type Node } from "./findTree";
import { CodePreview, MatchText } from "./parts";
import { confirmReplacement } from "./ReplaceAllConfirmation";
import {
  NO_MARKS,
  countUsages,
  excludedStarts,
  groupState,
  loadReplacePreview,
  pendingUsages,
  remapExcluded,
  replaceTargets,
  replacedText,
  skipTargets,
  startReplace,
  toggleExcluded,
  usageKey,
  type AppliedReplace,
  type ExcludedStarts,
  type ReplaceMarks,
  type ReplaceProgress,
  type ReplaceRun,
  type Usage,
} from "./replaceFlow";
import { highlightsOf, placeToOpen } from "./session";
import {
  closeFindTab,
  findTreeActions,
  pinFindTab,
  rerunFindTab,
  setFindMarks,
  stopFindTab,
  useFindMarks,
  useFindViewOptions,
  useFindWindow,
  type FindTab,
} from "./windowStore";
import styles from "./FindToolWindow.module.css";
import { t, tx } from "@/platform/i18n";

/** Preview target of a node: a match, or a file's first match. */
function previewOf(node: Node | null): { path: string; line: number; place: ResultRange } | null {
  if (!node || node.kind === "dir") return null;
  if (node.kind === "match") return node;
  const first = node.children[0];
  return first?.kind === "match" ? first : null;
}

const useCollapsed = create<{ byTab: Record<number, ReadonlySet<string>> }>(() => ({ byTab: {} }));
const setCollapsed = (tab: number, keys: ReadonlySet<string>) =>
  useCollapsed.setState((s) => ({ byTab: { ...s.byTab, [tab]: keys } }));

/** Search tabs in the tool window header. */
export function FindTabs() {
  const tabs = useFindWindow((s) => s.tabs);
  const activeId = useFindWindow((s) => s.active);
  const tab = tabs.find((t) => t.id === activeId) ?? tabs[tabs.length - 1];
  if (!tab) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.tabs}
      aria-label="Searches"
      items={tabs.map((t) => ({
        id: String(t.id),
        label: t.title,
        closable: true,
        pinned: t.pinned,
      }))}
      activeId={String(tab.id)}
      onSelect={(id) => useFindWindow.setState({ active: Number(id) })}
      onClose={(id) => closeFindTab(Number(id))}
      onTogglePin={(id) => {
        const t = tabs.find((x) => x.id === Number(id));
        if (t) pinFindTab(t.id, !t.pinned);
      }}
      onContextMenu={(id, e) => {
        const t = tabs.find((x) => x.id === Number(id));
        if (!t) return;
        // IDEA's content tab menu.
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeFindTab(t.id) },
          { id: "closeAll", label: "Close All Tabs", run: () => tabs.forEach((o) => closeFindTab(o.id)) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => tabs.forEach((o) => o.id !== t.id && closeFindTab(o.id)),
          },
          { kind: "separator" },
          { id: "pin", label: t.pinned ? "Unpin Tab" : "Pin Tab", run: () => pinFindTab(t.id, !t.pinned) },
        ]);
      }}
    />
  );
}

export function FindToolWindow() {
  const tabs = useFindWindow((s) => s.tabs);
  const activeId = useFindWindow((s) => s.active);
  const tab = tabs.find((t) => t.id === activeId) ?? tabs[tabs.length - 1];
  if (!tab) {
    return (
      <EmptyState title="No search results" icon="search">
        {tx`Use Find in Files (${shortcutLabel("find.inPath") ?? formatBinding(hostBinding("Meta+Shift+F"))}) and choose “Open in Find Window”.`}
      </EmptyState>
    );
  }
  return <FindTabView key={tab.id} tab={tab} />;
}

function FindTabView({ tab }: { tab: FindTab }) {
  const groupByDirectory = useFindViewOptions((o) => o.groupByDirectory);
  const showPreview = useFindViewOptions((o) => o.preview);
  const body = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const frame = body.current;
    if (!showPreview || !frame) return;
    const measure = () => setStacked(frame.clientWidth < 580);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [showPreview]);
  const previewLayout = stacked ? "openidea.find.previewSplit.vertical" : "openidea.find.previewSplit";
  const minPanelSize = stacked ? "30%" : 160;
  const findTree = useMemo(() => new FindTreeBuilder(groupByDirectory), [groupByDirectory]);
  const roots = useMemo(() => findTree.sync(tab.state.files), [findTree, tab.state.files]);
  const tree = useRef<TreeHandle>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [leadNode, setLeadNode] = useState<Node | null>(null);
  const collapsed = useCollapsed((s) => s.byTab[tab.id]);
  const expanded = useMemo(() => {
    const all = new Set(findTree.expandable);
    if (collapsed) for (const k of collapsed) all.delete(k);
    return all;
  }, [findTree, roots, collapsed]); // eslint-disable-line react-hooks/exhaustive-deps -- roots: the builder changed under it
  const st = tab.state;
  const marks = useFindMarks((m) => m.byTab[tab.id]) ?? NO_MARKS;
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [running, setRunning] = useState<ReplaceRun | null>(null);
  const [progress, setProgress] = useState<ReplaceProgress | null>(null);
  const busy = !!running;
  const canExport = hasExportableMatches(roots, marks);
  const byKey = findTree.byKey;
  const selectedGroups = () => [...selection].flatMap((k) => (byKey.get(k) ? nodeGroups(byKey.get(k)!) : []));

  const exclude = () => {
    const groups = selectedGroups();
    if (!groups.length) return;
    const next = toggleExcluded(marks, groups);
    setFindMarks(tab.id, next);
    // Excluding moves on to the next usage, as in IDEA (including keeps the selection).
    if (groups.some((g) => groupState(g, next) === "excluded"))
      tree.current?.selectOccurrence(1, { skipSubtree: true });
  };

  useOccurrenceNavigator("find", (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    const n = step?.node as Node | undefined;
    if (!step || n?.kind !== "match") return null;
    void openLocation(n.path, placeToOpen(n.place), { focus });
    return step;
  });

  // After the search ran again, what is in the selected row now.
  const preview = previewOf(leadNode && (byKey.get(leadNode.key) ?? leadNode));
  const highlightsNow = () => highlightsOf(preview ? findTree.filesByPath.get(preview.path) : undefined);
  const highlights = useMemo(() => highlightsNow(), [preview?.path, st.files]); // eslint-disable-line react-hooks/exhaustive-deps

  // Of the results `usages` are in: a search can run again while the menu or the question is open.
  const resultsByPath = useMemo(() => new Map(st.files.map((f) => [f.path, f])), [st.files]);
  const resultsOf = (path: string) => resultsByPath.get(path);
  const replace = async (usages: Usage[], allInScope = false) => {
    if (tab.replacement === null || !usages.length || running) return;
    const applied: AppliedReplace[] = [];
    let sent: ExcludedStarts | undefined;
    let moved = false;
    const targets = () => (allInScope ? skipTargets(marks, resultsOf) : replaceTargets(usages, resultsOf));
    const run = startReplace(
      {
        query: tab.query,
        replacement: tab.replacement,
        preserveCase: !!tab.preserveCase,
        targets: targets(),
        retarget: () => {
          sent = excludedStarts(marks, resultsOf);
          const now = targets();
          const found = new Set(usages.map(usageKey));
          moved = now.some(({ path, only }) => only?.some((pos) => !found.has(usageKey({ path, ...pos }))));
          return now;
        },
        allInScope,
      },
      { onProgress: setProgress, onApplied: (file) => applied.push(file) },
    );
    setRunning(run);
    let completed = false;
    try {
      const summary = await run.result;
      completed = true;
      notifications().notify({
        group: "search",
        level: summary.failed || summary.unsaved || summary.skipped ? "warning" : "info",
        title: replacedText(summary),
        key: "search.replace",
      });
      // Another match can be where a skipped or moved one was found: which to replace is chosen again.
      if (summary.skipped || moved) {
        setSelection(new Set());
        setLeadNode(null);
      }
    } catch (e) {
      notifications().notify({
        group: "search",
        level: "error",
        title: "Replace failed",
        body: String((e as Error)?.message ?? e),
      });
    } finally {
      if (completed || applied.length) {
        const current = useFindMarks.getState().byTab[tab.id] ?? NO_MARKS;
        const next = remapExcluded(current, applied, sent);
        if (next !== current) setFindMarks(tab.id, next);
        rerunFindTab(
          tab.id,
          applied.map((file) => file.path),
        );
      }
      setRunning(null);
      setProgress(null);
    }
  };

  const previewReplace = async () => {
    if (tab.replacement === null) return;
    const groups = selectedGroups();
    const path = groups[0]?.path;
    if (!path) return;
    const usages = pendingUsages(
      groups.filter((g) => g.path === path),
      marks,
    );
    try {
      const p = await loadReplacePreview(tab.query, tab.replacement, !!tab.preserveCase, path, usages, resultsOf);
      await executeAction("diff.compareTexts", {
        path,
        title: `Replace Preview`,
        left: { text: p.before, label: "Original" },
        right: { text: p.after, label: "After Replace" },
        line: replaceTargets(usages.slice(0, 1), resultsOf)[0]?.only?.[0]?.line,
      });
    } catch (e) {
      notifications().notify({
        group: "search",
        level: "error",
        title: "Preview failed",
        body: String((e as Error)?.message ?? e),
      });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.altKey && !e.ctrlKey) {
      e.preventDefault();
      exclude();
    }
  };

  const replaceMode = tab.replacement !== null;
  // Replace All stays disabled while results stream in, so the pass over every usage waits for the end.
  const allPending = useMemo(
    () => (replaceMode && st.status !== "searching" ? pendingUsages(roots.flatMap(nodeGroups), marks) : []),
    [replaceMode, st.status, roots, marks],
  );
  // Past the search's limit, every match in the scope is replaced, listed or not (as in IDEA).
  const allInScope = !!st.summary?.limitHit;
  const confirmReplaceAll = async () => {
    const ok = await confirmReplacement({
      counts: allInScope ? null : countUsages(allPending),
      pattern: tab.query.pattern,
      replacement: tab.replacement ?? "",
      hasExclusions: marks.excluded.size > 0,
    });
    if (ok) void replace(allPending, allInScope);
  };
  const selectedPending = pendingUsages(selectedGroups(), marks);

  return (
    <div className={styles.root} onKeyDown={onKeyDown}>
      <FindActions tab={tab} roots={roots} canExport={canExport} canExclude={selection.size > 0} onExclude={exclude} />
      <div ref={body} className={styles.body}>
        <div className={styles.summary}>
          {(st.status === "searching" || busy) && <Spinner size={16} variant="spokes" />}
          <span className={styles.count}>
            {st.status === "invalid" || st.status === "error"
              ? (st.error ?? tx("Search failed"))
              : progress
                ? tx`Replacing… ${progress.done}/${progress.total} files`
                : t(st.summary?.limitHit ? "search.find.matchesIncomplete" : "search.find.matches", {
                    matches: st.matchCount,
                    files: st.files.length,
                  }) + (marks.excluded.size ? ` · ${tx`${marks.excluded.size} excluded`}` : "")}
          </span>
        </div>
        <SplitGroup
          orientation={showPreview && stacked ? "vertical" : "horizontal"}
          className={styles.split}
          id="find-results-split"
          storageKey={showPreview ? previewLayout : undefined}
        >
          <SplitPanel id="results" minSize={showPreview ? minPanelSize : undefined} className={styles.splitPanel}>
            <div ref={resultsRef} className={styles.resultsScope}>
              <Tree<Node>
                className={styles.tree}
                aria-label="Find results"
                handleRef={tree}
                roots={roots}
                getKey={(n) => n.key}
                getLabel={(n) => (n.kind === "dir" ? n.label : n.kind === "file" ? n.name : n.text)}
                getChildren={(n) => (n.kind === "match" ? undefined : n.children)}
                isExpandable={(n) => n.kind !== "match"}
                isOccurrence={(n) => n.kind === "match" && groupState(nodeGroups(n)[0]!, marks) !== "excluded"}
                expanded={expanded}
                onExpandedChange={(next) => {
                  const all = allExpandableKeys(roots);
                  setCollapsed(tab.id, new Set([...all].filter((k) => !next.has(k))));
                }}
                selected={selection}
                onSelectionChange={(next, lead) => {
                  setSelection(next);
                  setLeadNode(lead);
                  if (tab.editorResults && lead?.kind === "match")
                    void openLocation(lead.path, placeToOpen(lead.place), { focus: false });
                }}
                multiSelect
                onActivate={(n) => {
                  if (n.kind === "match") void openLocation(n.path, placeToOpen(n.place), { focus: true });
                  else if (n.kind === "file") {
                    const first = previewOf(n);
                    void openLocation(n.path, first && { line: currentRange(first.place).line });
                  }
                }}
                onContextMenu={(_n, sel, e) => {
                  const groups = [...sel].flatMap((k) => (byKey.get(k) ? nodeGroups(byKey.get(k)!) : []));
                  const at = _n?.kind === "match" ? currentRange(_n.place) : null;
                  const excludedAll = groups.length > 0 && groups.every((g) => groupState(g, marks) === "excluded");
                  showContextMenu(e, [
                    ...(_n?.kind === "match" && at
                      ? menuGroupItems("searchResults", { paths: [_n.path], line: at.line, column: at.col })
                      : []),
                    {
                      id: "exclude",
                      label: excludedAll ? "Include" : "Exclude",
                      shortcut: "⌫",
                      disabled: !groups.length,
                      run: exclude,
                    },
                    ...(replaceMode
                      ? [
                          {
                            id: "replace",
                            label: "Replace Selected",
                            disabled: busy || !pendingUsages(groups, marks).length,
                            run: () => void replace(pendingUsages(groups, marks)),
                          },
                          {
                            id: "preview",
                            label: "Preview Replacement",
                            disabled: busy || !groups.length,
                            run: () => void previewReplace(),
                          },
                        ]
                      : []),
                    { kind: "separator" as const },
                    {
                      kind: "action" as const,
                      action: "find.exportToTextFile",
                      context: { activeToolWindow: "find" },
                      disabled: !canExport || busy,
                    },
                  ]);
                }}
                activateExpandable={false}
                renderNode={(n, s) => <FindNode node={n} state={s} tab={tab} marks={marks} />}
                empty={
                  <span className={styles.empty}>
                    {st.status === "searching" || st.status === "validating" ? "Searching…" : "No matches"}
                  </span>
                }
              />
            </div>
          </SplitPanel>
          {showPreview && (
            <>
              <SplitHandle aria-label={tx("Resize find preview")} />
              <SplitPanel id="preview" minSize={minPanelSize} defaultSize="45%" className={styles.splitPanel}>
                <CodePreview
                  path={preview?.path ?? null}
                  line={preview?.line ?? 0}
                  highlights={highlights}
                  locate={() => ({ line: preview ? currentRange(preview.place).line : 0, highlights: highlightsNow() })}
                  findInFiles="toolWindow"
                  findScope={resultsRef}
                />
              </SplitPanel>
            </>
          )}
        </SplitGroup>
        {replaceMode && (
          <div className={styles.replaceActions}>
            {running && (
              <Button size="small" onClick={() => running.cancel()}>
                <T>Stop</T>
              </Button>
            )}
            <Button
              size="small"
              variant="ghost"
              disabled={!selection.size || busy}
              onClick={() => void previewReplace()}
            >
              <T>Preview</T>
            </Button>
            <Button
              size="small"
              disabled={!selectedPending.length || busy}
              onClick={() => void replace(selectedPending)}
            >
              <T>Replace Selected</T>
            </Button>
            <Button
              size="small"
              disabled={busy || !allPending.length || st.status === "searching"}
              onClick={() => void confirmReplaceAll()}
            >
              <T>Replace All</T>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function FindNode({ node, state, tab, marks }: { node: Node; state: TreeRowState; tab: FindTab; marks: ReplaceMarks }) {
  const excluded = nodeGroups(node).every((g) => groupState(g, marks) === "excluded");
  return (
    <span className={clsx(styles.nodeWrap, excluded && styles.excluded)}>
      <FindNodeContent node={node} state={state} tab={tab} />
    </span>
  );
}

function FindNodeContent({ node, state, tab }: { node: Node; state: TreeRowState; tab: FindTab }) {
  switch (node.kind) {
    case "dir":
      return (
        <span className={styles.node}>
          <Icon name={state.expanded ? "folder-open" : "folder"} size={16} className={styles.icon} />
          <span className={styles.label}>{node.label}</span>
          <span className={styles.meta}>
            {node.count} {node.count === 1 ? "match" : "matches"}
          </span>
        </span>
      );
    case "file":
      return (
        <span className={styles.node}>
          <Icon name={fileIconName(node.name)} size={16} className={styles.icon} />
          <span className={styles.label}>{node.name}</span>
          <span className={styles.meta}>{node.count}</span>
          {!state.depth && node.dir && (
            <span className={styles.directory} title={node.dir}>
              {node.dir}
            </span>
          )}
        </span>
      );
    case "match":
      return (
        <span className={styles.node}>
          <span className={styles.lineNo}>
            <ResultLine path={node.path} result={node.place} />
          </span>
          <span className={styles.code}>
            <MatchText
              text={node.text}
              ranges={node.ranges}
              source={{ path: node.path, line: node.line, col: node.textCol }}
              replacement={tab.replacement}
              query={tab.query}
              preserveCase={!!tab.preserveCase}
            />
          </span>
        </span>
      );
  }
}

function FindActions({
  tab,
  roots,
  canExport,
  canExclude,
  onExclude,
}: {
  tab: FindTab;
  roots: readonly Node[];
  canExport: boolean;
  canExclude: boolean;
  onExclude: () => void;
}) {
  const searching = tab.state.status === "searching";
  const setAll = (collapse: boolean) => setCollapsed(tab.id, collapse ? allExpandableKeys(roots) : new Set());
  useLayoutEffect(() => {
    findTreeActions.setAll = setAll;
    return () => {
      findTreeActions.setAll = null;
    };
  });
  return (
    <div className={styles.toolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Find actions")}>
      <IconButton icon="arrow-up" action="navigate.prevOccurrence" size="small" />
      <IconButton icon="arrow-down" action="navigate.nextOccurrence" size="small" />
      {searching ? (
        <IconButton icon="stop" title="Stop" size="small" onClick={() => stopFindTab(tab.id)} />
      ) : (
        <IconButton
          icon="refresh"
          title="Rerun"
          shortcut={shortcutLabel("find.rerun")}
          size="small"
          onClick={() => rerunFindTab(tab.id)}
        />
      )}
      <IconButton
        icon="expand-all"
        title="Expand All"
        shortcut={shortcutLabel("find.expandAll")}
        size="small"
        onClick={() => setAll(false)}
      />
      <IconButton
        icon="collapse-all"
        title="Collapse All"
        shortcut={shortcutLabel("find.collapseAll")}
        size="small"
        onClick={() => setAll(true)}
      />
      <IconButton icon="minus" title="Exclude / include (⌫)" size="small" disabled={!canExclude} onClick={onExclude} />
      <IconButton
        icon="export"
        title="Export to Text File…"
        action="find.exportToTextFile"
        size="small"
        disabled={!canExport || searching}
      />
      <IconButton icon="close" title="Close Tab" size="small" onClick={() => closeFindTab(tab.id)} />
    </div>
  );
}
