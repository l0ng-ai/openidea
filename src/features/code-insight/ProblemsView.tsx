import { writeClipboardText } from "@/platform/clipboard";
import { menuGroupItems } from "@/workbench/contributions";
/** Problems tool window: "File" (current editor) and "Project Errors" tabs. */
import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { create } from "zustand";
import clsx from "clsx";
import type { Diagnostic, Severity } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { useEditorRegistry } from "@/editor/api";
import { useFileTabSize } from "@/editor/core/fileTabSize";
import { previewColors } from "@/editor/lineTokens";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { formatBinding, hasPrimaryModifier, hostBinding, shortcutLabel } from "@/platform/keymap";
import { basename, relativeDir, useProject } from "@/platform/project";
import { diagnosticInspection, isTypoStyled, producerOf, type InspectionRef } from "@/platform/inspections";
import { problemControls } from "@/platform/inspectionControls";
import { editorService, maybeEditorService, useOccurrenceNavigator } from "@/workbench/contributions";
import { useToolWindowPanelAnchor } from "@/workbench/toolwindows/store";
import {
  EmptyState,
  Icon,
  IconButton,
  SourcePreview,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  Toolbar,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
  type TreeRowState,
  T,
} from "@/ui";
import { previewText } from "./ipc";
import {
  DEFAULT_PROBLEM_ORDER,
  countSeverities,
  currentProblemsPath,
  filePaths,
  fileDiagnostics,
  producerFor,
  sortProblems,
  useProblems,
  type FileDiagnostics,
  type ProblemOrder,
  type ProblemsMap,
} from "./problemsStore";
import styles from "./ProblemsView.module.css";

type Tab = "file" | "project";

interface ViewState {
  tab: Tab;
  show: Record<"error" | "warning" | "info", boolean>;
  setTab(tab: Tab): void;
  toggle(sev: "error" | "warning" | "info"): void;
}

export const useProblemsView = create<ViewState>((set) => ({
  tab: "file",
  show: { error: true, warning: true, info: true },
  setTab: (tab) => set({ tab }),
  toggle: (sev) => set((s) => ({ show: { ...s.show, [sev]: !s.show[sev] } })),
}));

// ---------------------------------------------------------------------------
// View options (persisted), in the tool window's ⋮ menu. IDEA's defaults:
// no autoscroll, no preview, sorted by severity.

const OPTIONS_KEY = "openidea.problems.view.v1";

interface ProblemsOptions extends ProblemOrder {
  /** Selecting a problem opens it in the editor. */
  autoscroll: boolean;
  /** Source preview in the Problems tool window. */
  preview: boolean;
  /** A file's problems under the inspection that reported them. */
  groupByInspection: boolean;
}

function loadOptions(): Partial<ProblemsOptions> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(OPTIONS_KEY) ?? "{}") as Partial<ProblemsOptions>;
  } catch {
    return {};
  }
}

export const useProblemsOptions = create<ProblemsOptions>(() => ({
  autoscroll: false,
  preview: false,
  groupByInspection: false,
  ...DEFAULT_PROBLEM_ORDER,
  ...loadOptions(),
}));

useProblemsOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** The Problems tool window's ⋮ menu entries. */
export function useProblemsHeaderMenu(): MenuItem[] {
  const o = useProblemsOptions();
  const tscWatch = useProject((s) => s.settings?.languages?.typescript?.watchProblems ?? false);
  const hasProject = useProject((s) => s.project !== null);
  const toggle = (key: keyof ProblemsOptions) => () => useProblemsOptions.setState({ [key]: !o[key] });
  return [
    { kind: "header", label: "Sort By" },
    { id: "bySeverity", label: "Severity", checked: o.bySeverity, run: toggle("bySeverity") },
    { id: "byName", label: "Name", checked: o.byName, run: toggle("byName") },
    { kind: "separator" },
    {
      id: "groupByInspection",
      label: "Group by Inspection",
      checked: o.groupByInspection,
      run: toggle("groupByInspection"),
    },
    { kind: "separator" },
    { id: "preview", label: "Show Preview", checked: o.preview, run: toggle("preview") },
    { id: "autoscroll", label: "Autoscroll to Source", checked: o.autoscroll, run: toggle("autoscroll") },
    { kind: "separator" },
    {
      id: "tscWatch",
      label: "TypeScript Project Errors (tsc --watch)",
      checked: tscWatch,
      disabled: !hasProject,
      run: () => void setTscWatch(!tscWatch),
    },
  ];
}

/** Runs the project's own `tsc --watch` and lists its errors in Problems (project setting). */
async function setTscWatch(on: boolean) {
  const settings = await call(
    commands.settingsSet("project", "languages.typescript.watchProblems", JSON.stringify(on)),
  );
  useProject.setState({ settings });
}

const group = (s: Severity): "error" | "warning" | "info" => (s === "hint" ? "info" : s);

type FileNode = { kind: "file"; key: string; path: string; items: Diagnostic[]; error: boolean };
type DiagNode = { kind: "diag"; key: string; path: string; d: Diagnostic };
type GroupNode = {
  kind: "group";
  key: string;
  path: string;
  inspection: InspectionRef;
  items: Diagnostic[];
  children: DiagNode[];
};
type Node = FileNode | GroupNode | DiagNode;

/** The inspection that reported `d` (for Disable inspection / Change Severity). */
export function diagInspection(map: ProblemsMap, path: string, d: Diagnostic): InspectionRef | null {
  return diagnosticInspection(producerFor(map, path, d) ?? producerOf(d), d);
}

const inspectionMenu = (inspection: InspectionRef | null): MenuItem[] =>
  inspection ? [{ kind: "separator" }, ...problemControls(inspection)] : [];

/** "2 errors, 1 warning, 3 typos" for a file's or an inspection's problems. */
function severityCounts(items: readonly Diagnostic[], tx: ReturnType<typeof useTx>): string {
  const c = countSeverities(items.filter((d) => !isTypoStyled(d)));
  const infos = c.info + c.hint;
  const typos = items.filter(isTypoStyled).length;
  return [
    c.error && (c.error === 1 ? tx`${c.error} error` : tx`${c.error} errors`),
    c.warning && (c.warning === 1 ? tx`${c.warning} warning` : tx`${c.warning} warnings`),
    infos && (infos === 1 ? tx`${infos} info` : tx`${infos} infos`),
    typos && (typos === 1 ? tx`${typos} typo` : tx`${typos} typos`),
  ]
    .filter(Boolean)
    .join(", ");
}

const SEVERITY_ICON: Record<Severity, string> = { error: "error", warning: "warning", info: "info", hint: "info" };

/** Typos have the info severity but their own icon and count, as in the editor's inspection widget. */
const problemIcon = (d: Diagnostic) => (isTypoStyled(d) ? "typo" : SEVERITY_ICON[d.severity]);

interface CachedFileNode {
  path: string;
  show: ViewState["show"];
  order: ProblemOrder;
  node: FileNode | null;
}

// Keyed by the file's sources map, which the store replaces only when that file's diagnostics
// change: a single-file update re-filters and re-sorts that file alone.
const fileNodes = new WeakMap<FileDiagnostics, CachedFileNode>();

function fileNode(map: ProblemsMap, path: string, show: ViewState["show"], order: ProblemOrder): FileNode | null {
  const sources = map.get(path);
  if (!sources) return null;
  const hit = fileNodes.get(sources);
  if (
    hit?.path === path &&
    hit.show.error === show.error &&
    hit.show.warning === show.warning &&
    hit.show.info === show.info &&
    hit.order.bySeverity === order.bySeverity &&
    hit.order.byName === order.byName
  )
    return hit.node;
  const items = sortProblems(
    fileDiagnostics(map, path).filter((d) => show[group(d.severity)]),
    order,
  );
  const node: FileNode | null = items.length
    ? { kind: "file", key: path, path, items, error: items.some((d) => d.severity === "error") }
    : null;
  fileNodes.set(sources, { path, show: { ...show }, order: { ...order }, node });
  return node;
}

export function buildProblemNodes(
  map: ProblemsMap,
  paths: readonly string[],
  show: ViewState["show"],
  order: ProblemOrder = DEFAULT_PROBLEM_ORDER,
): FileNode[] {
  const files: FileNode[] = [];
  for (const path of paths) {
    const node = fileNode(map, path, show, order);
    if (node) files.push(node);
  }
  return files.sort((a, b) => Number(!a.error) - Number(!b.error) || a.path.localeCompare(b.path));
}

const diagNodes = new WeakMap<FileNode, { flat: DiagNode[]; grouped?: Node[] }>();

function diagChildren(map: ProblemsMap, n: FileNode, byInspection: boolean): Node[] {
  let children = diagNodes.get(n);
  if (!children) {
    children = { flat: n.items.map((d, i) => ({ kind: "diag", key: `${n.path}\u0000${i}`, path: n.path, d })) };
    diagNodes.set(n, children);
  }
  if (!byInspection) return children.flat;
  return (children.grouped ??= inspectionGroups(map, n.path, children.flat));
}

/**
 * IDEA's Group by Inspection: one node per inspection, in the order of its first problem;
 * problems without an inspection stay right under the file.
 */
function inspectionGroups(map: ProblemsMap, path: string, diags: DiagNode[]): Node[] {
  const producers = new Map<Diagnostic, string>();
  for (const [source, items] of map.get(path) ?? []) for (const d of items) producers.set(d, source);
  const groups = new Map<string | null, { inspection: InspectionRef | null; children: DiagNode[] }>();
  for (const n of diags) {
    const inspection = diagnosticInspection(producers.get(n.d) ?? producerOf(n.d), n.d);
    const id = inspection?.id ?? null;
    const group = groups.get(id);
    if (group) group.children.push(n);
    else groups.set(id, { inspection, children: [n] });
  }
  return [...groups.values()].flatMap(({ inspection, children }): Node[] =>
    inspection
      ? [
          {
            kind: "group",
            key: `${path}${GROUP_KEY}${inspection.id}`,
            path,
            inspection,
            items: children.map((c) => c.d),
            children,
          },
        ]
      : children,
  );
}

const GROUP_KEY = "\u0000inspection\u0000";

/** Keys of `file`'s inspection nodes. */
const groupKeys = (map: ProblemsMap, file: FileNode): string[] =>
  diagChildren(map, file, true).flatMap((c) => (c.kind === "group" ? [c.key] : []));

function open(path: string, d: Diagnostic, focus = true): Promise<void> {
  return editorService().openFile(path, {
    selection: { line: d.range.start.line, col: d.range.start.col },
    focus,
    preview: !focus,
  });
}

const problemText = (d: Diagnostic) => `${d.message}${d.source ? ` (${d.source}${d.code ? `(${d.code})` : ""})` : ""}`;

/** ⌥⏎ on a problem: jump to it and show its quick fixes (the editor's context actions). */
async function showQuickFixes(path: string, d: Diagnostic) {
  await open(path, d, true);
  void executeAction("code.showIntentions");
}

const subscribeActiveInput = (fn: () => void) => maybeEditorService()?.onActiveInputChange?.(fn) ?? (() => {});
const activeInput = () => maybeEditorService()?.activeInput?.() ?? null;

function useCurrentPath(): string | null {
  const text = useEditorRegistry((s) => s.active?.ctx.path ?? null);
  return currentProblemsPath(text, useSyncExternalStore(subscribeActiveInput, activeInput));
}

function ProblemsToolbar({
  orientation,
  onCollapseAll,
}: {
  orientation: "horizontal" | "vertical";
  onCollapseAll: (collapse: boolean) => void;
}) {
  const show = useProblemsView((s) => s.show);
  const toggle = useProblemsView((s) => s.toggle);
  return (
    <Toolbar aria-label="Problems actions" orientation={orientation} className={styles.toolbar}>
      <IconButton icon="arrow-up" action="navigate.prevOccurrence" size="small" />
      <IconButton icon="arrow-down" action="navigate.nextOccurrence" size="small" />
      <IconButton icon="expand-all" title="Expand All" size="small" onClick={() => onCollapseAll(false)} />
      <IconButton icon="collapse-all" title="Collapse All" size="small" onClick={() => onCollapseAll(true)} />
      <IconButton icon="error" title="Show Errors" size="small" pressed={show.error} onClick={() => toggle("error")} />
      <IconButton
        icon="warning"
        title="Show Warnings"
        size="small"
        pressed={show.warning}
        onClick={() => toggle("warning")}
      />
      <IconButton
        icon="info"
        title="Show Infos and Hints"
        size="small"
        pressed={show.info}
        onClick={() => toggle("info")}
      />
    </Toolbar>
  );
}

/** Scope tabs in the tool window header: "File: name  2" / "Project Errors". */
export function ProblemsTabs() {
  const tab = useProblemsView((s) => s.tab);
  const setTab = useProblemsView((s) => s.setTab);
  const current = useCurrentPath();
  const fileCount = useProblems((s) => {
    if (!current) return 0;
    const c = countSeverities(filePaths(s.map, current).flatMap((path) => fileDiagnostics(s.map, path)));
    return c.error + c.warning;
  });
  const projectErrors = useProblems((s) => s.counts.error);
  return (
    <Tabs
      variant="compact"
      aria-label="Problems scope"
      className={styles.tabs}
      activeId={tab}
      onSelect={(id) => setTab(id as Tab)}
      items={[
        {
          id: "file",
          label: current ? (
            <>
              <T>File</T> <span className={styles.tabFile}>{basename(current)}</span>
            </>
          ) : (
            "File"
          ),
          text: "File",
          trailing: fileCount > 0 ? <span className={styles.tabCount}>{fileCount}</span> : undefined,
        },
        {
          id: "project",
          label: "Project Errors",
          trailing: projectErrors ? <span className={styles.tabCount}>{projectErrors}</span> : undefined,
        },
      ]}
    />
  );
}

const DEFAULT_PREVIEW_LAYOUT = { problems: 50, preview: 50 };

export function ProblemsView() {
  const tx = useTx();
  const map = useProblems((s) => s.map);
  const { tab, show } = useProblemsView();
  const options = useProblemsOptions();
  const byInspection = options.groupByInspection;
  const current = useCurrentPath();
  const root = useProject((s) => s.project?.root ?? "");
  const sideDocked = useToolWindowPanelAnchor("problems", "bottom") !== "bottom";
  const previewMinimum = sideDocked ? "25%" : 120;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [lead, setLead] = useState<Node | null>(null);
  const tree = useRef<TreeHandle>(null);
  const order = useMemo(
    () => ({ bySeverity: options.bySeverity, byName: options.byName }),
    [options.bySeverity, options.byName],
  );

  const roots = useMemo(() => {
    const paths = tab === "file" ? (current ? filePaths(map, current) : []) : [...map.keys()];
    return buildProblemNodes(map, paths, show, order);
  }, [map, tab, current, show, order]);

  useOccurrenceNavigator("problems", (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    const n = step?.node as Node | undefined;
    if (!step || n?.kind !== "diag") return null;
    void open(n.path, n.d, focus);
    return step;
  });

  const target = (n: Node | null) =>
    n?.kind === "diag" ? { path: n.path, d: n.d } : n?.items[0] ? { path: n.path, d: n.items[0] } : null;
  const copy = (n: Node | null) => {
    if (n?.kind === "diag") void writeClipboardText(problemText(n.d));
  };
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = target(lead);
    if (e.key === "Enter" && e.altKey && !e.metaKey && !e.ctrlKey && t) {
      e.preventDefault();
      e.stopPropagation();
      void showQuickFixes(t.path, t.d);
    } else if ((e.key === "c" || e.key === "C") && hasPrimaryModifier(e) && !e.altKey && lead?.kind === "diag") {
      e.preventDefault();
      e.stopPropagation();
      copy(lead);
    }
  };

  // Inspection nodes start expanded; only the open files' ones are listed (Tree needs no more).
  const expanded = useMemo(() => {
    const keys = new Set<string>();
    for (const r of roots) {
      if (collapsed.has(r.key)) continue;
      keys.add(r.key);
      if (byInspection) for (const key of groupKeys(map, r)) if (!collapsed.has(key)) keys.add(key);
    }
    return keys;
  }, [map, roots, byInspection, collapsed]);

  const getChildren = useCallback(
    (n: Node): Node[] | undefined =>
      n.kind === "file" ? diagChildren(map, n, byInspection) : n.kind === "group" ? n.children : undefined,
    [map, byInspection],
  );

  const renderNode = (n: Node, state: TreeRowState) => {
    if (n.kind === "group") {
      const counts = severityCounts(n.items, tx);
      return (
        <span className={styles.row}>
          <span className={clsx(styles.fileName, state.selected && styles.selectedText)} title={n.inspection.name}>
            {n.inspection.name}
          </span>
          <span className={styles.count} title={counts}>
            {counts}
          </span>
        </span>
      );
    }
    if (n.kind === "file") {
      const name = basename(n.path);
      const directory = relativeDir(root, n.path);
      const counts = severityCounts(n.items, tx);
      return (
        <span className={styles.row}>
          <Icon name={fileIconName(name, n.path)} size={16} className={styles.fileIcon} />
          <span className={styles.fileLocation}>
            <span
              className={clsx(styles.fileName, n.error && styles.fileError, state.selected && styles.selectedText)}
              title={name}
            >
              {name}
            </span>
            {directory && (
              <span className={styles.directory} title={directory}>
                {directory}
              </span>
            )}
          </span>
          <span className={styles.count} title={counts}>
            {counts}
          </span>
        </span>
      );
    }
    const d = n.d;
    const source = d.source && (d.code ? `${d.source}(${d.code})` : d.source);
    return (
      <span className={styles.row} title={d.message}>
        <Icon name={problemIcon(d)} size={14} className={styles[`sev-${d.severity}`]} />
        <span className={clsx(styles.message, d.deprecated && styles.deprecated)}>{d.message.split("\n")[0]}</span>
        <span className={styles.position}>:{d.range.start.line + 1}</span>
        {source && (
          <span className={styles.source} title={source}>
            {source}
          </span>
        )}
      </span>
    );
  };

  const empty =
    tab === "file" && !current ? (
      <EmptyState icon="problems" title="No file is open" />
    ) : (
      <EmptyState icon="check" title={tab === "file" ? "No problems in this file" : "No problems found"} />
    );

  const selected = target(lead);
  const previewTabSize = useFileTabSize(selected?.path ?? null);
  const treeView = (
    <Tree<Node>
      aria-label="Problems"
      className={styles.tree}
      handleRef={tree}
      roots={roots}
      getKey={(n) => n.key}
      getLabel={(n) => (n.kind === "file" ? basename(n.path) : n.kind === "group" ? n.inspection.name : n.d.message)}
      getChildren={getChildren}
      isExpandable={(n) => n.kind !== "diag"}
      expanded={expanded}
      onExpandedChange={(_next, node, isOpen) =>
        setCollapsed((prev) => {
          const s = new Set(prev);
          if (isOpen) s.delete(node.key);
          else {
            s.add(node.key);
            // As Collapse All does: reopening the file shows its inspections closed.
            if (node.kind === "file" && byInspection) for (const key of groupKeys(map, node)) s.add(key);
          }
          return s;
        })
      }
      renderNode={renderNode}
      onActivate={(n) => {
        if (n.kind === "diag") void open(n.path, n.d);
        else if (n.items[0]) void open(n.path, n.items[0]);
      }}
      onSelectionChange={(_sel, node) => {
        setLead(node);
        // Autoscroll to Source (off by default, as in IDEA): show the problem without leaving the list.
        if (node?.kind === "diag" && useProblemsOptions.getState().autoscroll) void open(node.path, node.d, false);
      }}
      onContextMenu={(n, _sel, e) => {
        const t = target(n);
        if (!n || !t) return;
        showContextMenu(e, [
          {
            id: "showFixes",
            label: "Show Quick Fixes",
            icon: "bulb",
            shortcut: shortcutLabel("code.showIntentions") ?? undefined,
            run: () => void showQuickFixes(t.path, t.d),
          },
          { id: "jump", label: "Jump to Source", shortcut: "F4", run: () => void open(t.path, t.d) },
          { kind: "separator" },
          {
            id: "copy",
            label: "Copy Problem Description",
            icon: "copy",
            shortcut: formatBinding(hostBinding("Meta+C")),
            disabled: n.kind !== "diag",
            run: () => copy(n),
          },
          ...inspectionMenu(
            n.kind === "diag" ? diagInspection(map, n.path, n.d) : n.kind === "group" ? n.inspection : null,
          ),
          ...menuGroupItems("problems", {
            paths: [t.path],
            line: t.d.range.start.line,
            column: t.d.range.start.col,
          }),
        ]);
      }}
      activateExpandable={false}
      multiSelect={false}
      empty={empty}
    />
  );
  const list = (
    <div className={clsx(styles.results, sideDocked && styles.resultsStacked)}>
      <ProblemsToolbar
        orientation={sideDocked ? "horizontal" : "vertical"}
        onCollapseAll={(collapse) =>
          // Touch only the files shown and their inspections; the rest keep their state for the other tab.
          setCollapsed((prev) => {
            const s = new Set(prev);
            for (const root of roots) {
              if (!collapse) {
                // Also the inspections collapsed while grouping was on, whether or not it still is.
                s.delete(root.key);
                for (const key of s) if (key.startsWith(`${root.key}${GROUP_KEY}`)) s.delete(key);
                continue;
              }
              s.add(root.key);
              if (byInspection) for (const key of groupKeys(map, root)) s.add(key);
            }
            return s;
          })
        }
      />
      {treeView}
    </div>
  );

  return (
    <div className={styles.view}>
      <div className={styles.body} onKeyDownCapture={onKeyDownCapture}>
        {options.preview ? (
          <SplitGroup
            orientation={sideDocked ? "vertical" : "horizontal"}
            id="problems-preview-split"
            storageKey={sideDocked ? "openidea.problems.previewSplit.vertical" : "openidea.problems.previewSplit"}
            defaultLayout={DEFAULT_PREVIEW_LAYOUT}
          >
            <SplitPanel id="problems" minSize={previewMinimum} className={styles.panel}>
              {list}
            </SplitPanel>
            <SplitHandle />
            <SplitPanel id="preview" minSize={previewMinimum} className={styles.panel}>
              <SourcePreview
                path={selected?.path ?? null}
                line={selected?.d.range.start.line ?? 0}
                highlights={selected ? [diagHighlight(selected.d)] : []}
                load={previewText}
                colorize={previewColors}
                tabSize={previewTabSize}
              />
            </SplitPanel>
          </SplitGroup>
        ) : (
          list
        )}
      </div>
    </div>
  );
}

/** The problem's range on its first line. */
function diagHighlight(d: Diagnostic) {
  const { start, end } = d.range;
  const to = end.line === start.line ? end.col : Number.MAX_SAFE_INTEGER;
  return { line: start.line, ranges: [[start.col, Math.max(start.col + 1, to)] as const] };
}
