/** Coverage tool window: one tab per recent suite (and one for merged suites), a sortable tree of directories and files. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { tx, useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { EmptyState, Icon, IconButton, Tabs, Tree, fileIconName, T, type TreeHandle } from "@/ui";
import {
  editorService,
  localChangedPaths,
  maybeEditorService,
  useLocalChanges,
  usePaneShown,
} from "@/workbench/contributions";
import { ColumnDivider } from "./ColumnDivider";
import { coverageColumns, readCoverageWidths, saveCoverageWidths } from "./columns";
import { coverageTree, formatPercent, sortTree, type CoverageNode, type SortKey } from "./model";
import {
  activeSuite,
  closeSuite,
  MERGED_ID,
  selectSuite,
  setCoverageVisible,
  setHideFullyCovered,
  setShowOnlyModified,
  useCoverage,
} from "./store";
import { useCoverageViewOptions } from "./viewOptions";
import styles from "./Coverage.module.css";

export function CoverageTabs() {
  const suites = useCoverage((s) => s.suites);
  const active = useCoverage((s) => activeSuite(s));
  if (!suites.length) return null;
  return (
    <Tabs
      variant="compact"
      aria-label="Coverage suites"
      className={styles.tabs}
      activeId={active?.id ?? null}
      onSelect={selectSuite}
      onClose={closeSuite}
      items={(active?.id === MERGED_ID ? [active, ...suites] : suites).map((s) => ({
        id: s.id,
        label: s.name,
        verbatim: true,
        closable: true,
        tooltip:
          s.id === MERGED_ID
            ? tx`Merged coverage: ${s.name}`
            : `${s.data.runner}, ${new Date(s.createdAt).toLocaleTimeString()}`,
      }))}
    />
  );
}

export function CoverageHeaderActions() {
  const visible = useCoverage((s) => s.visible);
  const hasSuite = useCoverage((s) => s.activeIds.length > 0);
  const hideCovered = useCoverage((s) => s.hideFullyCovered);
  const onlyModified = useCoverage((s) => s.showOnlyModified);
  const hasVcs = useLocalChanges((s) => !!s.provider);
  return (
    <>
      <IconButton icon="folder-open" size="small" action="coverage.importReport" />
      <IconButton icon="list" size="small" action="coverage.manageReports" />
      <IconButton icon="export" size="small" action="coverage.generateReport" />
      <IconButton
        icon={visible ? "close" : "eye"}
        size="small"
        title={visible ? "Hide Coverage" : "Show Coverage"}
        disabled={!hasSuite}
        onClick={() => setCoverageVisible(!visible)}
      />
      <IconButton
        icon="filter"
        size="small"
        title="Hide Fully Covered Files"
        pressed={hideCovered}
        disabled={!hasSuite}
        onClick={() => setHideFullyCovered(!hideCovered)}
      />
      <IconButton
        icon="changelist"
        size="small"
        title="Show Only Modified Files"
        pressed={onlyModified}
        disabled={!hasSuite || !hasVcs}
        onClick={() => setShowOnlyModified(!onlyModified)}
      />
    </>
  );
}

function Metric({ covered, total, compact }: { covered: number; total: number; compact: boolean }) {
  const value = formatPercent(covered, total);
  const [percentage, count] = value.split(" ", 2);
  return (
    <span className={styles.value} title={value}>
      {percentage}
      {count && <span className={compact ? styles.compactCount : undefined}> {count}</span>}
    </span>
  );
}

const COLUMNS: Array<{ key: SortKey; label: string }> = [
  { key: "name", label: "Element" },
  { key: "lines", label: "Line, %" },
  { key: "branches", label: "Branch, %" },
];

const activeTabPath = () => maybeEditorService()?.activeInput?.()?.path ?? null;
const subscribeActiveTab = (fn: () => void) => maybeEditorService()?.onActiveInputChange?.(fn) ?? (() => {});

/** The directories above the file `path`, outermost first; null when the tree doesn't show the file. */
function parentsOf(nodes: readonly CoverageNode[], path: string): string[] | null {
  for (const n of nodes) {
    if (!n.dir) {
      if (n.path === path) return [];
      continue;
    }
    const below = parentsOf(n.children, path);
    if (below) return [n.path, ...below];
  }
  return null;
}

export function CoverageView() {
  const tx = useTx();
  const suite = useCoverage((s) => activeSuite(s));
  const visible = useCoverage((s) => s.visible);
  const hideCovered = useCoverage((s) => s.hideFullyCovered);
  const onlyModified = useCoverage((s) => s.showOnlyModified);
  // Without a VCS provider there are no change lists to filter by.
  const changeLists = useLocalChanges((s) => (onlyModified && s.provider ? s.lists : null));
  const modified = useMemo(
    () => (changeLists ? new Set(localChangedPaths(changeLists, null, true)) : null),
    [changeLists],
  );
  const root = useProject((s) => s.project?.root ?? "");
  const [sort, setSort] = useState<{ key: SortKey; ascending: boolean }>({ key: "name", ascending: true });
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  // Expanded to show the active file, apart from `expanded`: its default still opens the folders of another tree.
  const [followedDirs, setFollowedDirs] = useState<readonly string[]>([]);
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  const [preferred, setPreferred] = useState(readCoverageWidths);
  useEffect(() => {
    if (!pane) return;
    const observer = new ResizeObserver(() => setPaneWidth(pane.clientWidth));
    observer.observe(pane);
    return () => observer.disconnect();
  }, [pane]);
  useEffect(() => saveCoverageWidths(preferred), [preferred]);

  const roots = useMemo(
    () =>
      suite ? sortTree(coverageTree(suite.data, root, true, hideCovered, modified), sort.key, sort.ascending) : [],
    [suite, root, sort, hideCovered, modified],
  );
  const effectiveExpanded = useMemo(
    () => new Set([...(expanded ?? roots.filter((n) => n.dir).map((n) => n.path)), ...followedDirs]),
    [expanded, roots, followedDirs],
  );

  const { selectOpened, navigateOnClick } = useCoverageViewOptions();
  const tree = useRef<TreeHandle>(null);
  const activePath = useSyncExternalStore(subscribeActiveTab, activeTabPath);
  const paneShown = usePaneShown();
  const parents = useMemo(
    () => (selectOpened && paneShown && activePath ? parentsOf(roots, activePath) : null),
    [selectOpened, paneShown, activePath, roots],
  );
  const follow = suite && activePath && parents ? { suite, path: activePath } : null;
  const [followed, setFollowed] = useState<typeof follow>(null);
  if (follow?.path !== followed?.path || follow?.suite !== followed?.suite) {
    setFollowed(follow);
    if (parents) setFollowedDirs((dirs) => [...new Set([...dirs, ...parents])]);
  }
  // Files a selection is opening: their tabs must not pull the selection back while it moves on.
  const opening = useRef(new Set<{ path: string }>());
  const revealing = useRef(false);
  useEffect(() => {
    if (!followed) return;
    const own = [...opening.current].find((o) => o.path === followed.path);
    if (own) {
      opening.current.delete(own);
      return;
    }
    revealing.current = true;
    tree.current?.reveal(followed.path);
    revealing.current = false;
  }, [followed]);

  if (!suite) {
    return (
      <EmptyState title="No coverage data">
        <span>
          <T>Run a configuration with coverage to see which lines its tests execute.</T>
        </span>
        <span className={styles.links}>
          <button type="button" className={styles.link} onClick={() => void executeAction("run.coverage")}>
            <T>Run with Coverage</T>
          </button>
          <button type="button" className={styles.link} onClick={() => void executeAction("coverage.importReport")}>
            <T>Import a report collected in CI from disk</T>
          </button>
        </span>
      </EmptyState>
    );
  }
  const branches = suite.data.hasBranches;
  const columns = branches ? COLUMNS : COLUMNS.slice(0, 2);
  const { min, budget, widths } = coverageColumns(paneWidth, branches, preferred);
  const statsWidth = widths.lines + widths.branches;
  const columnStyle = {
    "--coverage-lines-width": `${widths.lines}px`,
    "--coverage-branches-width": `${widths.branches}px`,
    "--coverage-stats-width": `${statsWidth}px`,
  } as CSSProperties;
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, ascending: !s.ascending } : { key, ascending: key === "name" }));
  const resizeLines = (lines: number) =>
    setPreferred((old) => ({ ...old, lines, ...(branches && { branches: widths.branches }) }));
  const resizeBranches = (width: number) => setPreferred({ lines: statsWidth - width, branches: width });

  return (
    <div ref={setPane} className={clsx(styles.view, !branches && styles.noBranches)} style={columnStyle}>
      {!visible && (
        <div className={styles.banner}>
          <T>Coverage is hidden in editors and the project view.</T>
        </div>
      )}
      <div className={styles.header} role="row">
        {columns.map((c) => (
          <div className={styles.heading} key={c.key}>
            <button
              type="button"
              role="columnheader"
              aria-sort={sort.key === c.key ? (sort.ascending ? "ascending" : "descending") : "none"}
              className={styles.headerCell}
              title={tx(c.label)}
              onClick={() => toggleSort(c.key)}
            >
              <span className={styles.label}>{tx(c.label)}</span>
              {sort.key === c.key && <Icon name={sort.ascending ? "chevron-up" : "chevron-down"} size={12} />}
            </button>
            {c.key !== "name" && paneWidth > 0 && (
              <ColumnDivider
                title={c.label}
                width={widths[c.key]}
                min={min}
                max={c.key === "lines" ? budget - widths.branches : statsWidth - min}
                onResize={c.key === "lines" ? resizeLines : resizeBranches}
                onReset={() => setPreferred(branches ? {} : { branches: preferred.branches })}
              />
            )}
          </div>
        ))}
      </div>
      <Tree<CoverageNode>
        aria-label="Coverage"
        className={styles.tree}
        handleRef={tree}
        indent={12}
        maxRowInset="var(--coverage-max-row-inset)"
        roots={roots}
        getKey={(n) => n.path}
        getLabel={(n) => n.name}
        getChildren={(n) => (n.dir ? n.children : undefined)}
        isExpandable={(n) => n.dir}
        expanded={effectiveExpanded}
        onExpandedChange={(next) => {
          setExpanded(next);
          setFollowedDirs([]);
        }}
        onSelectionChange={(selected, lead, reason) => {
          if (!navigateOnClick || !lead || lead.dir || selected.size !== 1 || !selected.has(lead.path)) return;
          if (reason || revealing.current) return;
          const request = { path: lead.path };
          opening.current.add(request);
          void editorService()
            .openFile(lead.path, { focus: false, preview: true, external: false })
            .finally(() => opening.current.delete(request));
        }}
        onActivate={(n) => {
          if (!n.dir) void editorService().openFile(n.path);
        }}
        renderNode={(n) => (
          <span className={styles.row}>
            <span className={styles.name}>
              <Icon name={n.dir ? "folder" : fileIconName(n.name)} size={16} className={styles.icon} />
              <span className={styles.label} title={n.name}>
                {n.name}
              </span>
            </span>
            <Metric covered={n.linesCovered} total={n.linesTotal} compact={widths.lines < 92} />
            {branches && <Metric covered={n.branchesCovered} total={n.branchesTotal} compact={widths.branches < 92} />}
          </span>
        )}
        empty={
          <EmptyState
            title={
              !suite.data.files.length
                ? "The report covers no files"
                : !modified
                  ? "All files are fully covered"
                  : hideCovered && suite.data.files.some((f) => modified.has(f.path))
                    ? "All modified files are fully covered"
                    : "No modified files in the report"
            }
          />
        }
      />
    </div>
  );
}
