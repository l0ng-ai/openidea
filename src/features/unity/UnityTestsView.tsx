import { useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { formatDuration, nodeDuration, nodeOutput, nodeStatus, type TestNode } from "@/features/run/testing";
import { StatusIcon, TestStatusBar } from "@/features/run/TestTreeView";
import { openTarget } from "@/features/run/navigate";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { IconButton, Spinner, SplitGroup, SplitHandle, SplitPanel, Toolbar, Tree } from "@/ui";
import { clearUnityTestFilter, useUnityTests } from "./tests";
import { useUnityPipeline } from "./store";
import styles from "./UnityTests.module.css";

/** Tool window for Unity EditMode/PlayMode test runs, their progress and per-test results. */
export function UnityTestsView() {
  const { run, filter, results, version } = useUnityTests();
  const pipeline = useUnityPipeline((s) => s.state);
  const root = useProject((s) => s.project?.root ?? null);
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [stacked, setStacked] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const connected = pipeline.kind === "connected";
  const running = run?.status === "running";

  const roots = useMemo(() => [...results.roots], [results, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const effectiveExpanded = useMemo(() => {
    if (expanded) return expanded;
    const set = new Set<string>();
    const visit = (nodes: readonly TestNode[], depth: number) => {
      for (const node of nodes) {
        if (!node.children.length) continue;
        if (depth < 3 || nodeStatus(node) === "failed") set.add(node.id);
        visit(node.children, depth + 1);
      }
    };
    visit(roots, 0);
    return set;
  }, [expanded, roots]);

  const lead = selected ? results.get(selected) : undefined;
  const output = lead ? nodeOutput(lead) : [];

  const statusText =
    run?.status === "running"
      ? run.mode === "playMode"
        ? tx("Running PlayMode tests…")
        : tx("Running EditMode tests…")
      : run?.status === "failed"
        ? (run.message ?? tx("Unity tests failed to run"))
        : run?.status === "cancelled"
          ? tx("Unity tests were cancelled")
          : null;

  const empty = running
    ? tx("Waiting for test results…")
    : run?.status === "failed"
      ? (run.message ?? tx("Unity tests failed to run"))
      : !run
        ? tx("Run EditMode or PlayMode tests from the Unity Editor")
        : tx("No test results");

  const jump = (node: TestNode) => {
    if (node.location) void openTarget(node.location, root ?? "", true);
  };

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

  return (
    <div className={styles.pane}>
      <Toolbar className={styles.toolbar} aria-label={tx("Unity Tests")}>
        <IconButton
          icon="run"
          size="small"
          iconSize={16}
          action="unity.runEditModeTests"
          disabled={!connected || running}
        />
        <IconButton
          icon="run"
          size="small"
          iconSize={16}
          action="unity.runPlayModeTests"
          disabled={!connected || running}
        />
        <span className={styles.separator} />
        <IconButton icon="filter" size="small" iconSize={16} action="unity.filterTests" />
        {filter && (
          <IconButton
            icon="close"
            size="small"
            iconSize={16}
            title="Clear Filter"
            onClick={() => clearUnityTestFilter()}
          />
        )}
        {filter && (
          <span className={styles.filter} title={filter}>
            {`${tx("Filter")}: ${filter}`}
          </span>
        )}
        {statusText && (
          <span className={styles.status}>
            {running ? (
              <Spinner size={14} />
            ) : (
              <StatusIcon status={run?.status === "cancelled" ? "skipped" : "failed"} />
            )}
            <span>{statusText}</span>
          </span>
        )}
      </Toolbar>
      <TestStatusBar results={results} version={version} running={!!running} />
      <div ref={body} className={styles.body}>
        <SplitGroup
          orientation={stacked ? "vertical" : "horizontal"}
          id={`unity-tests-${stacked ? "stacked" : "side"}`}
          storageKey={`openidea.unityTests.split.${stacked ? "stacked" : "side"}`}
          className={styles.split}
          defaultLayout={stacked ? { tree: 60, output: 40 } : { tree: 45, output: 55 }}
        >
          <SplitPanel id="tree" minSize={stacked ? "28%" : "160px"}>
            <Tree<TestNode>
              aria-label="Unity Tests"
              className={styles.tree}
              roots={roots}
              getKey={(node) => node.id}
              getLabel={(node) => node.name}
              getChildren={(node) => (node.children.length ? node.children : undefined)}
              isExpandable={(node) => node.children.length > 0}
              expanded={effectiveExpanded}
              onExpandedChange={setExpanded}
              selected={selected ? new Set([selected]) : new Set()}
              onSelectionChange={(_, node) => setSelected(node?.id ?? null)}
              activateExpandable
              onActivate={jump}
              renderNode={(node) => {
                const status = nodeStatus(node);
                const duration = nodeDuration(node);
                return (
                  <span className={styles.row}>
                    <StatusIcon status={status} />
                    <span className={clsx(styles.name, status === "skipped" && styles.skipped)} title={node.name}>
                      {node.name}
                    </span>
                    {duration !== undefined && <span className={styles.duration}>{formatDuration(duration)}</span>}
                  </span>
                );
              }}
              empty={<div className={styles.empty}>{empty}</div>}
            />
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="output" minSize={stacked ? "28%" : "200px"}>
            {output.length ? (
              <pre className={styles.output} aria-label="Test output" tabIndex={0}>
                {output.join("\n")}
              </pre>
            ) : (
              <div className={styles.empty}>{lead ? tx("No output") : tx("Select a test to see its output")}</div>
            )}
          </SplitPanel>
        </SplitGroup>
      </div>
    </div>
  );
}
