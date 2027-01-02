import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { shortcutLabel } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  IconButton,
  showContextMenu,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Toolbar,
  Tree,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import { openTarget } from "./navigate";
import { nodeOutput, nodeStatus, type TestNode } from "./testing";
import { StatusIcon } from "./TestTreeView";
import { discover, locate, runUnitTests, unitTestsSelection, useUnitTests, type UnitTestMode } from "./unitTests";
import runStyles from "./Run.module.css";
import styles from "./UnitTests.module.css";

export async function jumpToTest(node: TestNode) {
  const root = useProject.getState().project?.root ?? "";
  const found = await locate(node);
  if (found) await openTarget({ path: found.path, line: found.line, resolve: "path" }, root, true);
}

export function UnitTestsView() {
  const { projects, results, version, discovering, loaded, error } = useUnitTests();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lead, setLead] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [stacked, setStacked] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const tree = useRef<TreeHandle>(null);

  const root = useProject((s) => s.project?.root);
  // Opening the window (or another project in it) lists the tests; builds refresh it from then on.
  useEffect(() => {
    if (root && !useUnitTests.getState().loaded) void discover();
  }, [root]);
  useLayoutEffect(() => {
    const pane = body.current;
    if (!pane) return;
    const measure = () => setStacked(pane.clientWidth < 560);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  const roots = useMemo(() => [...results.roots], [results, version]); // eslint-disable-line react-hooks/exhaustive-deps
  // Projects, namespaces and classes start expanded, and failed tests' parents.
  const effectiveExpanded = useMemo(() => {
    if (expanded) return expanded;
    const set = new Set<string>();
    const visit = (nodes: readonly TestNode[], depth: number) => {
      for (const n of nodes) {
        if (!n.children.length) continue;
        if (depth < 3 || nodeStatus(n) === "failed") set.add(n.id);
        visit(n.children, depth + 1);
      }
    };
    visit(roots, 0);
    return set;
  }, [expanded, roots]);

  const byName = new Map(projects.map((p) => [p.name, p]));
  const leadNode = lead ? results.get(lead) : undefined;
  const leadProject = leadNode?.path.length === 1 ? byName.get(leadNode.path[0]!) : undefined;
  const output = leadProject?.error ? leadProject.error.split("\n") : leadNode ? nodeOutput(leadNode) : [];

  const run = (ids: string[], mode: UnitTestMode) => void runUnitTests(ids, mode);
  const contextMenu = (node: TestNode | null, sel: Set<string>, e: MouseEvent) => {
    if (!node) return;
    e.preventDefault();
    const ids = sel.has(node.id) ? [...sel] : [node.id];
    const count = ids.length;
    const name = count === 1 ? node.name : tx`${count} tests`;
    const items: MenuItem[] = [
      { label: tx`Run '${name}'`, verbatim: true, icon: "run", run: () => run(ids, "run") },
      { label: tx`Debug '${name}'`, verbatim: true, icon: "debug", run: () => run(ids, "debug") },
      {
        label: tx`Run '${name}' with Coverage`,
        verbatim: true,
        icon: "run-coverage",
        run: () => run(ids, "coverage"),
      },
      { kind: "separator" },
      {
        label: "Jump to Source",
        icon: "edit-source",
        shortcut: shortcutLabel("view.jumpToSource", "F4"),
        disabled: node.path.length < 3,
        run: () => void jumpToTest(node),
      },
    ];
    showContextMenu(e, items);
  };

  const empty = discovering
    ? tx("Discovering tests…")
    : error
      ? error
      : loaded && !projects.length
        ? tx("No .NET test projects")
        : tx("No tests");

  return (
    <div className={runStyles.testPane}>
      <Toolbar className={runStyles.testToolbar} aria-label="Unit Tests">
        <IconButton icon="run" size="small" iconSize={16} action="unitTests.run" disabled={!projects.length} />
        <IconButton icon="debug" size="small" iconSize={16} action="unitTests.debug" disabled={!projects.length} />
        <IconButton
          icon="run-coverage"
          size="small"
          iconSize={16}
          action="unitTests.runWithCoverage"
          disabled={!projects.length}
        />
        <span className={styles.separator} />
        {discovering ? (
          <IconButton icon="stop" size="small" iconSize={16} action="unitTests.stopDiscovery" />
        ) : (
          <IconButton icon="refresh" size="small" iconSize={16} action="unitTests.refresh" />
        )}
        <IconButton
          icon="expand-all"
          size="small"
          iconSize={16}
          title="Expand All"
          disabled={!roots.length}
          onClick={() => {
            const all = new Set<string>();
            const visit = (n: TestNode) => n.children.length && (all.add(n.id), n.children.forEach(visit));
            roots.forEach(visit);
            setExpanded(all);
          }}
        />
        <IconButton
          icon="collapse-all"
          size="small"
          iconSize={16}
          title="Collapse All"
          disabled={!roots.length}
          onClick={() => setExpanded(new Set())}
        />
        {discovering && (
          <span className={styles.status}>
            <Spinner size={14} />
            {tx("Discovering tests…")}
          </span>
        )}
      </Toolbar>
      <div ref={body} className={styles.body}>
        <SplitGroup
          orientation={stacked ? "vertical" : "horizontal"}
          id={`unit-tests-${stacked ? "stacked" : "side"}`}
          storageKey={`openidea.unitTests.split.${stacked ? "stacked" : "side"}`}
          className={styles.split}
          defaultLayout={stacked ? { tree: 60, output: 40 } : { tree: 45, output: 55 }}
        >
          <SplitPanel id="tree" minSize={stacked ? "28%" : "160px"}>
            <Tree<TestNode>
              aria-label="Unit Tests"
              className={runStyles.testTree}
              handleRef={tree}
              roots={roots}
              getKey={(n) => n.id}
              getLabel={(n) => n.name}
              getChildren={(n) => (n.children.length ? n.children : undefined)}
              isExpandable={(n) => n.children.length > 0}
              expanded={effectiveExpanded}
              onExpandedChange={(next) => setExpanded(next)}
              selected={selected}
              multiSelect
              onSelectionChange={(sel, node) => {
                setSelected(sel);
                setLead(node?.id ?? null);
                unitTestsSelection.ids = [...sel];
              }}
              onActivate={(n) => void jumpToTest(n)}
              onJumpToSource={(n) => void jumpToTest(n)}
              onContextMenu={contextMenu}
              renderNode={(n) => {
                const project = n.path.length === 1 ? byName.get(n.name) : undefined;
                const status = nodeStatus(n);
                return (
                  <span className={runStyles.testRow}>
                    {project?.discovering ? (
                      <Spinner size={16} variant="spokes" className={runStyles.testStatus} />
                    ) : (
                      <StatusIcon status={project?.error ? "failed" : status} />
                    )}
                    <span
                      className={clsx(runStyles.testName, status === "skipped" && runStyles.skipped)}
                      title={n.name}
                    >
                      {n.name}
                    </span>
                    {project?.error && <span className={styles.detail}>{tx("build failed")}</span>}
                  </span>
                );
              }}
              empty={<div className={runStyles.testEmpty}>{empty}</div>}
            />
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="output" minSize={stacked ? "28%" : "200px"}>
            {output.length ? (
              <pre className={styles.output} aria-label="Test output" tabIndex={0}>
                {output.join("\n")}
              </pre>
            ) : (
              <div className={runStyles.testEmpty}>
                {leadNode ? tx("No output") : tx("Select a test to see its output")}
              </div>
            )}
          </SplitPanel>
        </SplitGroup>
      </div>
    </div>
  );
}
