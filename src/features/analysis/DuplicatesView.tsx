/** Duplicates tool window: clone groups, and the selected group's fragments side by side. */
import { useCallback, useMemo, useState } from "react";
import { ResultLine, currentRange, resultAt, useResultEdits } from "@/editor/resultPositions";
import type { DuplicateGroup, Fragment } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { basename } from "@/platform/project";
import { editorService } from "@/workbench/contributions";
import { EmptyState, Icon, IconButton, Spinner, Tree, fileIconName, showContextMenu } from "@/ui";
import {
  cancelDuplicates,
  diffPair,
  fragmentEnd,
  fragmentLines,
  rerunDuplicates,
  selectedDiffPair,
  showDuplicatesDiff,
  useDuplicates,
} from "./duplicates";
import styles from "./Analysis.module.css";
import { tx } from "@/platform/i18n";

type Node =
  | { kind: "group"; key: string; index: number; group: DuplicateGroup }
  | { kind: "fragment"; key: string; index: number; at: number; fragment: Fragment };

function openFragment(f: Fragment, focus = true) {
  const { line, col } = currentRange(resultAt(f.range));
  void editorService().openFile(f.path, {
    selection: { line, col },
    focus,
    preview: !focus,
  });
}

/** `12–20`: the lines a fragment is on now. */
function FragmentRange({ fragment: f }: { fragment: Fragment }) {
  return (
    <>
      <ResultLine path={f.path} result={resultAt(f.range)} />–<ResultLine path={f.path} result={fragmentEnd(f)} />
    </>
  );
}

export function DuplicatesHeaderActions() {
  const running = useDuplicates((s) => s.running);
  const last = useDuplicates((s) => s.last);
  const comparable = useDuplicates((s) => selectedDiffPair(s) !== null);
  return (
    <>
      <IconButton icon="rerun" title="Rerun" size="small" disabled={!last || running} onClick={rerunDuplicates} />
      <IconButton icon="stop" title="Stop" size="small" disabled={!running} onClick={cancelDuplicates} />
      <IconButton
        icon="diff"
        title="Show Diff"
        shortcut={shortcutLabel("analysis.duplicates.showDiff")}
        size="small"
        disabled={!comparable}
        onClick={() => void showDuplicatesDiff()}
      />
    </>
  );
}

function FragmentPane({ fragment }: { fragment: Fragment }) {
  useResultEdits(fragment.path);
  const lines = fragmentLines(fragment);
  // Kept through edits that don't move it: a fragment can have thousands of lines.
  const code = useMemo(
    () => (
      <pre className={styles.code}>
        {lines.map((l) => (
          <div key={l.was}>
            <span className={styles.lineNo}>{l.no}</span>
            {l.text}
          </div>
        ))}
      </pre>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the lines by value
    [fragment, lines.map((l) => l.no).join()],
  );
  return (
    <section className={styles.fragment} aria-label={fragment.relPath}>
      <button
        type="button"
        className={styles.fragmentHeader}
        onClick={() => openFragment(fragment)}
        title={tx("Open in editor")}
      >
        <Icon name={fileIconName(basename(fragment.path), fragment.path)} size={16} className={styles.fileIcon} />
        <span className={styles.strong}>{basename(fragment.path)}</span>
        <span className={styles.muted}>
          <FragmentRange fragment={fragment} />
        </span>
      </button>
      {code}
    </section>
  );
}

export function DuplicatesView() {
  const { running, report, scopeLabel, error, selected } = useDuplicates();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const roots = useMemo<Node[]>(
    () => (report?.groups ?? []).map((group, index) => ({ kind: "group", key: `g${index}`, index, group })),
    [report],
  );
  const getChildren = useCallback(
    (n: Node): Node[] | undefined =>
      n.kind === "group"
        ? n.group.fragments.map((fragment, at) => ({
            kind: "fragment",
            key: `${n.key}:${at}`,
            index: n.index,
            at,
            fragment,
          }))
        : undefined,
    [],
  );
  const group = selected !== null ? report?.groups[selected] : undefined;

  const status = running
    ? `Looking for duplicates in ${scopeLabel ?? ""}…`
    : report
      ? `${scopeLabel}: ${report.groups.length}${report.truncated ? "+" : ""} duplicate group${report.groups.length === 1 ? "" : "s"} in ${report.files} files (${report.tokens} tokens)` +
        (report.cancelled ? " (stopped)" : "")
      : null;

  return (
    <div className={styles.view}>
      {status && (
        <div className={styles.status} role="status">
          {running && <Spinner size={12} />}
          <span className={styles.statusText}>{status}</span>
        </div>
      )}
      <div className={styles.split}>
        <div className={styles.groups}>
          <Tree<Node>
            aria-label="Duplicate groups"
            roots={roots}
            getKey={(n) => n.key}
            getLabel={(n) => (n.kind === "group" ? `${n.group.tokens} tokens` : n.fragment.relPath)}
            getChildren={getChildren}
            isExpandable={(n) => n.kind === "group"}
            expanded={expanded}
            onExpandedChange={(next) => setExpanded(next)}
            renderNode={(n) =>
              n.kind === "group" ? (
                <span className={styles.row}>
                  <span className={styles.strong}>
                    {tx`${n.group.fragments.length} occurrences · ${n.group.lines} lines`}
                  </span>
                  <span className={styles.count}>{tx`${n.group.tokens} tokens`}</span>
                </span>
              ) : (
                <span className={styles.row}>
                  <Icon
                    name={fileIconName(basename(n.fragment.path), n.fragment.path)}
                    size={16}
                    className={styles.fileIcon}
                  />
                  <span>{basename(n.fragment.path)}</span>
                  <span className={styles.muted}>
                    :<FragmentRange fragment={n.fragment} />
                  </span>
                  <span className={styles.count}>{n.fragment.relPath}</span>
                </span>
              )
            }
            onSelectionChange={(_sel, lead) => {
              if (lead)
                useDuplicates.setState({ selected: lead.index, fragment: lead.kind === "fragment" ? lead.at : null });
            }}
            onContextMenu={(n, _sel, e) => {
              if (!n) return;
              // The right-clicked row's pair: an already selected row may not be the store's selection.
              const pair = diffPair(report?.groups[n.index], n.kind === "fragment" ? n.at : null);
              showContextMenu(e, [
                {
                  label: "Show Diff",
                  icon: "diff",
                  shortcut: shortcutLabel("analysis.duplicates.showDiff"),
                  disabled: !pair,
                  run: () => void showDuplicatesDiff(pair),
                },
              ]);
            }}
            onActivate={(n) => {
              if (n.kind === "fragment") openFragment(n.fragment);
            }}
            activateExpandable={false}
            multiSelect={false}
            empty={
              error ? (
                <EmptyState icon="error" title={error} />
              ) : running ? (
                <EmptyState icon="search" title="Analysing…" />
              ) : report ? (
                <EmptyState icon="check" title="No duplicates found" />
              ) : (
                <EmptyState icon="search" title="Run Code › Analyze Code › Locate Duplicates… to find copied code" />
              )
            }
          />
        </div>
        <div className={styles.fragments}>
          {group ? (
            group.fragments.map((f) => (
              <FragmentPane key={`${selected}:${f.path}:${f.range.start.line}:${f.range.start.col}`} fragment={f} />
            ))
          ) : (
            <EmptyState title={report?.groups.length ? "Select a group" : undefined} />
          )}
        </div>
      </div>
    </div>
  );
}
