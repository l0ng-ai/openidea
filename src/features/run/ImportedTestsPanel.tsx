import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { tx } from "@/platform/i18n";
import { SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { ConsoleModel } from "./console";
import { ConsoleView } from "./ConsoleView";
import { runDirectory } from "./navigate";
import type { ImportedTestsTab } from "./stackTrace";
import { nodeOutput } from "./testing";
import { TestStatusBar, TestTreeView } from "./TestTreeView";
import styles from "./Run.module.css";

/** The tree of an imported report beside its output: the selected test's, else every test's. */
export function ImportedTestsPanel({ tab: { results, title, output } }: { tab: ImportedTestsTab }) {
  const [selected, setSelected] = useState<string | null>(null);
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const body = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const pane = body.current;
    if (!pane) return;
    const measure = () => setStacked(pane.clientWidth < 560);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    resize.observe(pane);
    return () => resize.disconnect();
  }, []);
  const all = useMemo(() => consoleOf([...output, ...results.roots.flatMap(nodeOutput)]), [results, output]);
  const own = useMemo(() => {
    const node = selected === null ? undefined : results.get(selected);
    const lines = node ? nodeOutput(node) : [];
    return lines.length ? consoleOf(lines) : null;
  }, [results, selected]);
  const model = own ?? all;
  const cwd = runDirectory(null);
  return (
    <div ref={body} className={styles.sessionBody}>
      <SplitGroup orientation={stacked ? "vertical" : "horizontal"} className={styles.testSplit}>
        <SplitPanel id="tests" defaultSize="34%" minSize={stacked ? "28%" : "140px"}>
          <TestTreeView
            results={results}
            version={results.version}
            cwd={cwd}
            running={false}
            name={title}
            selected={selected}
            onSelect={setSelected}
          />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="console" minSize={stacked ? "28%" : "200px"}>
          <div className={styles.consoleColumn}>
            <TestStatusBar results={results} version={results.version} running={false} />
            {own && (
              <div className={styles.notice}>
                <button type="button" className={styles.noticeLink} onClick={() => setSelected(null)}>
                  <T>Show all output</T>
                </button>
              </div>
            )}
            <ConsoleView
              model={model}
              version={model.size}
              softWrap={softWrap}
              follow={false}
              onFollowChange={() => {}}
              cwd={cwd}
              aria-label={tx`${title} output`}
            />
          </div>
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

function consoleOf(lines: readonly string[]): ConsoleModel {
  // The file is the only copy: nothing is dropped, as a running process's earlier lines are.
  const model = new ConsoleModel({ maxLines: Infinity });
  if (lines.length) model.append({ kind: "stdout", text: `${lines.join("\n")}\n` });
  model.flush();
  return model;
}
