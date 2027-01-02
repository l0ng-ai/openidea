/**
 * Inspection Results tool window: inspection → file → problem (or severity
 * first, on request), with the selected problem's details on the right.
 */
import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { shortcutLabel } from "@/platform/keymap";
import { basename, relativeDir, relativePath, useProject } from "@/platform/project";
import { AtResult, ResultLine, currentRange, resultAt } from "@/editor/resultPositions";
import { tx } from "@/platform/i18n";
import { diagnosticInspection, producerOf, type InspectionRef } from "@/platform/inspections";
import { problemControls } from "@/platform/inspectionControls";
import { editorService, useOccurrenceNavigator } from "@/workbench/contributions";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  ProgressBar,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
  type TreeRowState,
  T,
  selectableText,
} from "@/ui";
import {
  canExportInspection,
  cancelInspection,
  groupInspection,
  problemId,
  rerunInspection,
  severityKey,
  toggleExcludedProblems,
  useInspection,
  type InspectState,
  type InspectionKindGroup,
  type InspectionProblem,
  type SeverityKey,
} from "./inspect";
import { useInspectionOptions } from "./inspectionOptions";
import styles from "./Analysis.module.css";

export type Node =
  | { kind: "severity"; key: string; severity: SeverityKey; count: number; children: Node[] }
  | { kind: "inspection"; key: string; name: string; severity: SeverityKey; count: number; children: Node[] }
  | { kind: "file"; key: string; path: string; count: number; children: Node[] }
  | { kind: "problem"; key: string; p: InspectionProblem };

export const SEVERITY_LABEL: Record<SeverityKey, string> = {
  error: "Errors",
  warning: "Warnings",
  info: "Weak warnings and hints",
};

const SEVERITY_RANK: Record<SeverityKey, number> = { error: 0, warning: 1, info: 2 };

/** Inspections across severities, merged by name (the same check may report errors and warnings). */
function mergeKinds(
  groups: ReturnType<typeof groupInspection>,
): Array<InspectionKindGroup & { severity: SeverityKey }> {
  const byKind = new Map<string, InspectionKindGroup & { severity: SeverityKey }>();
  const filesByKind = new Map<string, Map<string, InspectionKindGroup["files"][number]>>();
  for (const g of groups) {
    for (const k of g.kinds) {
      const prev = byKind.get(k.kind);
      if (!prev) {
        const files = k.files.map((f) => ({ ...f, problems: [...f.problems] }));
        byKind.set(k.kind, { ...k, files, severity: g.severity });
        filesByKind.set(k.kind, new Map(files.map((f) => [f.path, f])));
        continue;
      }
      prev.count += k.count;
      const byPath = filesByKind.get(k.kind)!;
      for (const f of k.files) {
        const same = byPath.get(f.path);
        if (same) same.problems.push(...f.problems);
        else {
          const copy = { ...f, problems: [...f.problems] };
          prev.files.push(copy);
          byPath.set(f.path, copy);
        }
      }
    }
  }
  const pos = (p: InspectionProblem) => p.d.range.start.line * 1e6 + p.d.range.start.col;
  return [...byKind.values()]
    .map((k) => {
      k.files.sort((a, b) => a.relPath.localeCompare(b.relPath));
      k.files.forEach((f) => f.problems.sort((a, b) => pos(a) - pos(b)));
      return k;
    })
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.kind.localeCompare(b.kind));
}

function kindNode(k: InspectionKindGroup, severity: SeverityKey, prefix: string): Node {
  const kindKey = `${prefix}\u0000${k.kind}`;
  return {
    kind: "inspection",
    key: kindKey,
    name: k.kind,
    severity,
    count: k.count,
    children: k.files.map((f) => {
      const fileKey = `${kindKey}\u0000${f.path}`;
      return {
        kind: "file",
        key: fileKey,
        path: f.path,
        count: f.problems.length,
        children: f.problems.map((p, i) => ({ kind: "problem", key: `${fileKey}\u0000${i}`, p }) as Node),
      } as Node;
    }),
  };
}

/** Result tree: inspection → file → problem, under severity groups with `bySeverity`. */
export function buildInspectionNodes(groups: ReturnType<typeof groupInspection>, bySeverity = true): Node[] {
  if (!bySeverity) return mergeKinds(groups).map((k) => kindNode(k, k.severity, "kind"));
  return groups.map((s) => ({
    kind: "severity",
    key: s.severity,
    severity: s.severity,
    count: s.count,
    children: s.kinds.map((k) => kindNode(k, s.severity, s.severity)),
  }));
}

function nodeProblems(n: Node): InspectionProblem[] {
  return n.kind === "problem" ? [n.p] : n.children.flatMap(nodeProblems);
}

/** The one inspection all of the node's problems come from, or null. */
function nodeInspection(n: Node): InspectionRef | null {
  let found: InspectionRef | null = null;
  for (const p of nodeProblems(n)) {
    const ref = diagnosticInspection(producerOf(p.d), p.d);
    if (!ref || (found && found.id !== ref.id)) return null;
    found = ref;
  }
  return found;
}

const inspectionMenu = (inspection: InspectionRef | null): MenuItem[] =>
  inspection ? [{ kind: "separator" }, ...problemControls(inspection)] : [];

function open(p: InspectionProblem, focus = true): Promise<void> {
  const { line, col } = currentRange(resultAt(p.d.range));
  return editorService().openFile(p.path, {
    selection: { line, col },
    focus,
    preview: !focus,
  });
}

/** Jump to the problem and show the editor's quick fixes there. */
async function showFixes(p: InspectionProblem) {
  await open(p, true);
  void executeAction("code.showIntentions");
}

const EXPORT_ITEMS: MenuItem[] = [
  { kind: "action", action: "inspection.exportToHtml" },
  { kind: "action", action: "inspection.exportToXml" },
];

function ExportButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const enabled = useInspection(canExportInspection);
  return (
    <>
      <IconButton
        ref={ref}
        icon="export"
        title="Export Inspection Results"
        size="small"
        disabled={!enabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu open={open} anchor={ref} items={EXPORT_ITEMS} placement="bottom-start" onClose={() => setOpen(false)} />
    </>
  );
}

export function InspectionHeaderActions() {
  const running = useInspection((s) => s.running);
  const last = useInspection((s) => s.last);
  const empty = useInspection((s) => s.files.size === 0);
  const setAllExpanded = (open: boolean) => useInspection.setState({ expandAll: open, toggled: new Map() });
  return (
    <>
      <IconButton icon="arrow-up" action="navigate.prevOccurrence" size="small" />
      <IconButton icon="arrow-down" action="navigate.nextOccurrence" size="small" />
      <IconButton
        icon="expand-all"
        title="Expand All"
        size="small"
        disabled={empty}
        onClick={() => setAllExpanded(true)}
      />
      <IconButton
        icon="collapse-all"
        title="Collapse All"
        size="small"
        disabled={empty}
        onClick={() => setAllExpanded(false)}
      />
      <IconButton
        icon="rerun"
        title="Rerun Inspection"
        size="small"
        disabled={!last || running}
        onClick={rerunInspection}
      />
      <IconButton icon="stop" title="Stop" size="small" disabled={!running} onClick={cancelInspection} />
      <ExportButton />
    </>
  );
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** What a finished run covered and found, also at the top of its export; null when it has no summary. */
export function runSummary({
  scopeLabel,
  summary,
  maskFallback,
  excluded,
}: Pick<InspectState, "scopeLabel" | "summary" | "maskFallback" | "excluded">): string | null {
  if (!summary) return null;
  return (
    `${scopeLabel}: ${plural(summary.problems, "problem")}` +
    (maskFallback
      ? ` (${tx("file mask applied to results only")})`
      : ` in ${plural(summary.files, "file")}` +
        (summary.skipped ? `, ${summary.skipped} without a language server` : "") +
        (summary.failed ? `, ${summary.failed} failed` : "")) +
    (summary.cancelled ? " (stopped)" : "") +
    (excluded.size ? `, ${excluded.size} excluded` : "")
  );
}

/** Progress and the run summary; subscribes to `done` so the results tree does not. */
function InspectionStatus() {
  const running = useInspection((s) => s.running);
  const total = useInspection((s) => s.total);
  const done = useInspection((s) => s.done);
  const summary = useInspection((s) => s.summary);
  const scopeLabel = useInspection((s) => s.scopeLabel);
  const maskFallback = useInspection((s) => s.maskFallback);
  const excluded = useInspection((s) => s.excluded);
  const status = running
    ? total
      ? `Inspecting ${scopeLabel ?? ""}… ${done}/${total} files`
      : `Inspecting ${scopeLabel ?? ""}… ${plural(done, "file")}`
    : runSummary({ scopeLabel, summary, maskFallback, excluded });
  if (!status) return null;
  return (
    <div className={styles.status} role="status">
      <span className={styles.statusText}>{status}</span>
      {running && (
        <ProgressBar value={total ? done / total : null} className={styles.progress} aria-label="Inspection progress" />
      )}
    </div>
  );
}

export function InspectionView() {
  const files = useInspection((s) => s.files);
  const running = useInspection((s) => s.running);
  const summary = useInspection((s) => s.summary);
  const error = useInspection((s) => s.error);
  const excluded = useInspection((s) => s.excluded);
  const toggled = useInspection((s) => s.toggled);
  const expandAll = useInspection((s) => s.expandAll);
  const bySeverity = useInspectionOptions((o) => o.groupBySeverity);
  const root = useProject((s) => s.project?.root ?? "");
  const roots = useMemo(() => buildInspectionNodes(groupInspection(files.values()), bySeverity), [files, bySeverity]);
  const [lead, setLead] = useState<Node | null>(null);
  const tree = useRef<TreeHandle>(null);
  // Groups start expanded; files too unless there are many problems.
  const expanded = useMemo(() => {
    const out = new Set<string>();
    const total = roots.reduce((n, r) => n + (r.kind === "problem" ? 0 : r.count), 0);
    const depthOpen = (total <= 200 ? 3 : 2) - (bySeverity ? 0 : 1);
    const visit = (nodes: Node[], depth: number) => {
      for (const n of nodes) {
        if (n.kind === "problem") continue;
        if (toggled.get(n.key) ?? expandAll ?? depth < depthOpen) out.add(n.key);
        visit(n.children, depth + 1);
      }
    };
    visit(roots, 0);
    return out;
  }, [roots, toggled, expandAll, bySeverity]);

  const getChildren = useCallback((n: Node) => (n.kind === "problem" ? undefined : n.children), []);
  const isExcluded = (n: Node) => nodeProblems(n).every((p) => excluded.has(problemId(p)));

  useOccurrenceNavigator("inspection", (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    const n = step?.node as Node | undefined;
    if (!step || n?.kind !== "problem") return null;
    void open(n.p, focus);
    return step;
  });

  const exclude = (n: Node | null) => {
    if (!n) return;
    const problems = nodeProblems(n);
    const wasExcluded = isExcluded(n);
    toggleExcludedProblems(problems);
    // Excluding moves on to the next problem, as in IDEA.
    if (!wasExcluded) tree.current?.selectOccurrence(1, { skipSubtree: true });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.altKey && !e.ctrlKey) {
      e.preventDefault();
      exclude(lead);
    }
  };

  const renderNode = (n: Node, state: TreeRowState) => {
    const off = isExcluded(n) && styles.excluded;
    switch (n.kind) {
      case "severity":
        return (
          <span className={clsx(styles.row, off)}>
            <Icon name={n.severity} size={14} className={styles[`sev-${n.severity}`]} />
            <span className={styles.strong}>{SEVERITY_LABEL[n.severity]}</span>
            <span className={styles.resultMeta}>{plural(n.count, "problem")}</span>
          </span>
        );
      case "inspection":
        return (
          <span className={clsx(styles.row, off)} title={n.name}>
            {!bySeverity && <Icon name={n.severity} size={14} className={styles[`sev-${n.severity}`]} />}
            <span className={clsx(styles.strong, styles.resultLabel)}>{n.name}</span>
            <span className={styles.resultMeta}>{n.count}</span>
          </span>
        );
      case "file": {
        const directory = relativeDir(root, n.path);
        return (
          <span className={clsx(styles.row, off)} title={relativePath(root, n.path)}>
            <Icon name={fileIconName(basename(n.path), n.path)} size={16} className={styles.fileIcon} />
            <span className={clsx(styles.resultLabel, state.selected && styles.strong)}>{basename(n.path)}</span>
            {directory && <span className={clsx(styles.resultMeta, styles.resultDirectory)}>{directory}</span>}
            <span className={styles.resultMeta}>{n.count}</span>
          </span>
        );
      }
      case "problem":
        return (
          <span className={clsx(styles.row, off)} title={n.p.d.message}>
            <span className={styles.message}>{n.p.d.message.split("\n")[0]}</span>
            <span className={styles.resultMeta}>
              :<ResultLine path={n.p.path} result={resultAt(n.p.d.range)} />
            </span>
          </span>
        );
    }
  };

  return (
    <div className={styles.view}>
      <InspectionStatus />
      <div className={styles.body} onKeyDown={onKeyDown}>
        <SplitGroup
          orientation="horizontal"
          id="inspection-details-split"
          storageKey={roots.length > 0 ? "openidea.inspection.results.layout.v1" : undefined}
        >
          <SplitPanel id="results" minSize={160} className={styles.panel}>
            <Tree<Node>
              aria-label="Inspection results"
              handleRef={tree}
              roots={roots}
              getKey={(n) => n.key}
              getLabel={(n) =>
                n.kind === "severity"
                  ? SEVERITY_LABEL[n.severity]
                  : n.kind === "inspection"
                    ? n.name
                    : n.kind === "file"
                      ? basename(n.path)
                      : n.p.d.message
              }
              getChildren={getChildren}
              isExpandable={(n) => n.kind !== "problem"}
              isOccurrence={(n) => n.kind === "problem" && !excluded.has(problemId(n.p))}
              expanded={expanded}
              onExpandedChange={(next) =>
                useInspection.setState((s) => {
                  // Record what changed; collapsing a group also collapses the groups below it.
                  const updated = new Map(s.toggled);
                  for (const key of expanded) if (!next.has(key)) updated.set(key, false);
                  for (const key of next) if (!expanded.has(key)) updated.set(key, true);
                  return { toggled: updated };
                })
              }
              renderNode={renderNode}
              onActivate={(n) => {
                if (n.kind === "problem") void open(n.p);
              }}
              onSelectionChange={(_sel, node) => {
                setLead(node);
                // Autoscroll to Source (off by default, as in IDEA).
                if (node?.kind === "problem" && useInspectionOptions.getState().autoscroll) void open(node.p, false);
              }}
              onContextMenu={(n, _sel, e) => {
                if (!n) return;
                showContextMenu(e, [
                  ...(n.kind === "problem"
                    ? [
                        {
                          id: "jump",
                          label: "Jump to Source",
                          shortcut: shortcutLabel("view.jumpToSource", "F4"),
                          run: () => void open(n.p),
                        },
                        {
                          id: "fixes",
                          label: "Show Quick Fixes",
                          icon: "bulb",
                          shortcut: shortcutLabel("code.showIntentions") ?? undefined,
                          run: () => void showFixes(n.p),
                        },
                        { kind: "separator" as const },
                      ]
                    : []),
                  { id: "exclude", label: isExcluded(n) ? "Include" : "Exclude", shortcut: "⌫", run: () => exclude(n) },
                  // Exclude hides problems from these results; Disable Inspection turns the check off in the profile.
                  ...inspectionMenu(nodeInspection(n)),
                ]);
              }}
              activateExpandable={false}
              multiSelect={false}
              empty={
                error ? (
                  <EmptyState icon="error" title={error} />
                ) : running ? (
                  <EmptyState icon="problems" title="Inspecting…" />
                ) : summary ? (
                  <EmptyState icon="check" title="No problems found" />
                ) : (
                  <EmptyState icon="problems" title="Run Code › Inspect Code… to analyse files" />
                )
              }
            />
          </SplitPanel>
          {roots.length > 0 && (
            <>
              <SplitHandle aria-label={tx("Resize inspection panes")} />
              <SplitPanel id="details" minSize={160} defaultSize="50%" className={styles.panel}>
                <section className={styles.details} aria-label={tx("Inspection details")}>
                  <ProblemDetails node={lead} root={root} />
                </section>
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    </div>
  );
}

/** Right pane: the selected problem (or group) in full, with its actions. */
function ProblemDetails({ node, root }: { node: Node | null; root: string }) {
  if (!node || node.kind === "severity" || node.kind === "file") {
    const count = node ? nodeProblems(node).length : 0;
    return (
      <div className={styles.detailsEmpty}>
        {node ? plural(count, "problem") : <T>Select a problem to see its details</T>}
      </div>
    );
  }
  if (node.kind === "inspection") {
    return (
      <div className={styles.detailsBody}>
        <div className={styles.detailsTitle}>{node.name}</div>
        <div className={styles.muted}>
          {SEVERITY_LABEL[node.severity]} · {plural(node.count, "problem")}
        </div>
      </div>
    );
  }
  const { p } = node;
  const sev = severityKey(p.d);
  const pathParts = relativePath(root, p.path).split("/");
  const dirCrumbs = pathParts.slice(0, -1).map((part, i, parts) => ({
    part,
    key: parts.slice(0, i + 1).join("/"),
  }));
  return (
    <>
      <div className={styles.detailsActions} role="group" aria-label={tx("Inspection actions")}>
        <Button size="small" icon="bulb" className={styles.detailAction} onClick={() => void showFixes(p)}>
          <T>Show Quick Fixes</T>
        </Button>
        <Button size="small" variant="ghost" className={styles.detailAction} onClick={() => void open(p)}>
          <T>Jump to Source</T>
        </Button>
      </div>
      <div className={styles.detailsBody}>
        <div className={styles.detailsTitle}>
          <Icon name={sev} size={14} className={styles[`sev-${sev}`]} />
          <span>{p.d.source ? `${p.d.source}${p.d.code ? ` (${p.d.code})` : ""}` : <T>Language server</T>}</span>
        </div>
        <div className={clsx(styles.detailsLocation, selectableText)}>
          {dirCrumbs.map(({ part, key }) => (
            <span key={key}>
              {part}/<wbr />
            </span>
          ))}
          {pathParts.at(-1)}
          <span className={styles.detailsCoordinates}>
            <AtResult path={p.path} result={resultAt(p.d.range)}>
              {({ line, col }) => `:${line + 1}:${col + 1}`}
            </AtResult>
          </span>
        </div>
        <p className={clsx(styles.detailsMessage, selectableText)}>{p.d.message}</p>
      </div>
    </>
  );
}
