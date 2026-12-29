/**
 * Build › Sync (IDEA's Sync tab): the last Gradle sync on the left, the sync, each of its builds
 * with their steps, and each failure under the build it belongs to; the output of the selected
 * node, or the full text of the selected failure, on the right.
 */
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  Button,
  EmptyState,
  Icon,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  T,
  Tree,
  type TreeHandle,
  type TreeRowState,
} from "@/ui";
import { OutputConsole } from "@/ui/OutputConsole";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { useBuildSync, type SyncBuild, type SyncRun, type SyncRunStatus } from "@/platform/buildSync";
import { chooseGradleJvmAction, gradleJvmUnsuitable, translateGradleJvmHint } from "@/platform/buildToolRecovery";
import { downloadJdkActions } from "@/platform/jdk";
import { useConsoleFont } from "@/platform/consoleFont";
import { tx } from "@/platform/i18n";
import type { BuildSyncFailure } from "@/platform/ipc";
import { formatDuration } from "./model";
import styles from "./Build.module.css";

export type SyncNode =
  | { kind: "root"; key: string }
  | { kind: "build"; key: string; build: SyncBuild }
  | { kind: "step"; key: string; title: string; done: boolean }
  | { kind: "failure"; key: string; failure: BuildSyncFailure };

const ROOT = "sync";
const buildKey = (dir: string) => `build\u0000${dir}`;
const failureKey = (dir: string, index: number) => `failure\u0000${dir}\u0000${index}`;
const RUN_FAILURE = "runFailure";

/** The sync's own error, when it stopped before reaching a build, as a failure of the sync. */
function runFailure(run: SyncRun): BuildSyncFailure | null {
  if (!run.error) return null;
  return { cause: run.error.split("\n")[0] ?? run.error, detail: run.error, hint: null };
}

export function syncChildren(run: SyncRun, node: SyncNode): SyncNode[] | undefined {
  if (node.kind === "root") {
    const failure = runFailure(run);
    return [
      ...run.builds.map((build): SyncNode => ({ kind: "build", key: buildKey(build.dir), build })),
      ...(failure ? [{ kind: "failure", key: RUN_FAILURE, failure } as const] : []),
    ];
  }
  if (node.kind !== "build") return undefined;
  const { build } = node;
  return [
    ...build.steps.map((step, i): SyncNode => ({
      kind: "step",
      key: `step\u0000${build.dir}\u0000${i}`,
      title: step.title,
      done: step.done,
    })),
    ...build.failures.map((failure, i): SyncNode => ({ kind: "failure", key: failureKey(build.dir, i), failure })),
  ];
}

/** The node a key names in this run, for the details pane. */
function findSyncNode(run: SyncRun, key: string | null): SyncNode | undefined {
  if (!key) return undefined;
  const root: SyncNode = { kind: "root", key: ROOT };
  if (key === ROOT) return root;
  for (const child of syncChildren(run, root) ?? []) {
    if (child.key === key) return child;
    for (const grandchild of syncChildren(run, child) ?? []) if (grandchild.key === key) return grandchild;
  }
  return undefined;
}

/** The build a node belongs to, whose output the details pane shows. */
function ownerBuild(run: SyncRun, key: string | null): SyncBuild | undefined {
  const dir = key?.split("\u0000")[1];
  return key === ROOT || dir === undefined ? undefined : run.builds.find((b) => b.dir === dir);
}

function initialSelection(run: SyncRun): string | null {
  const target = run.builds.find((b) => b.dir === run.reveal?.dir);
  if (target) return target.failures.length ? failureKey(target.dir, 0) : buildKey(target.dir);
  if (run.error) return RUN_FAILURE;
  const build = run.builds.find((b) => b.failures.length);
  return build ? failureKey(build.dir, 0) : null;
}

function StatusIcon({ status }: { status: SyncRunStatus }) {
  if (status === "running") return <Spinner size={14} label={tx("Syncing")} />;
  const name = status === "success" ? "success" : status === "failed" ? "error" : "warning";
  return <Icon name={name} size={14} className={styles[`status-${status}`]} />;
}

function statusText(status: SyncRunStatus): string {
  if (status === "running") return tx("syncing…");
  if (status === "success") return tx("finished");
  if (status === "failed") return tx("failed");
  return tx("cancelled");
}

function SyncTree({
  run,
  selected,
  onSelect,
}: {
  run: SyncRun;
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const tree = useRef<TreeHandle>(null);
  const [shown, setShown] = useState(run.reveal);
  if (shown !== run.reveal) {
    setShown(run.reveal);
    if (run.reveal) {
      const next = new Set(collapsed);
      next.delete(ROOT);
      if (run.reveal.dir !== undefined) next.delete(buildKey(run.reveal.dir));
      setCollapsed(next);
    }
  }
  const roots = useMemo((): SyncNode[] => [{ kind: "root", key: ROOT }], []);
  // A build that succeeded starts collapsed; a running or failed one shows its steps and failures.
  const expanded = useMemo(() => {
    const keys = new Set<string>([ROOT]);
    for (const b of run.builds) if (b.status !== "success") keys.add(buildKey(b.dir));
    for (const k of collapsed) keys.delete(k);
    return keys;
  }, [run.builds, collapsed]);
  const selection = useMemo(() => new Set(selected ? [selected] : []), [selected]);
  const getChildren = useCallback((n: SyncNode) => syncChildren(run, n), [run]);

  const revealSelection = useEffectEvent(() => {
    const key = initialSelection(run);
    if (key) tree.current?.reveal(key);
  });
  useEffect(() => {
    if (run.reveal) revealSelection();
  }, [run.reveal]);

  const renderNode = (n: SyncNode, _state: TreeRowState) => {
    if (n.kind === "root") {
      const at = new Date(run.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const elapsed = run.durationMs != null ? formatDuration(run.durationMs) : null;
      const detail = `${statusText(run.status)} ${tx`at ${at}`}`;
      return (
        <span className={styles.row} title={[run.title, detail, elapsed].filter(Boolean).join(" ")}>
          <StatusIcon status={run.status} />
          <span className={clsx(styles.strong, styles.syncTitle)}>{run.title}</span>
          <span className={clsx(styles.muted, styles.rootDetail)}>{detail}</span>
          {elapsed && <span className={clsx(styles.muted, styles.duration)}>{elapsed}</span>}
        </span>
      );
    }
    if (n.kind === "build") {
      const { build } = n;
      const elapsed = build.durationMs != null ? formatDuration(build.durationMs) : null;
      return (
        <span className={styles.row} title={build.dir || build.name}>
          <StatusIcon status={build.status} />
          <span className={styles.strong}>{build.name}</span>
          {build.dir && build.dir !== build.name && (
            <span className={clsx(styles.muted, styles.directory)}>{build.dir}</span>
          )}
          {elapsed && <span className={clsx(styles.muted, styles.duration)}>{elapsed}</span>}
        </span>
      );
    }
    if (n.kind === "step") {
      return (
        <span className={styles.row} title={n.title}>
          {n.done ? (
            <Icon name="success" size={14} className={styles["status-success"]} />
          ) : (
            <Spinner size={14} label={n.title} />
          )}
          <span className={styles.message}>{n.title}</span>
        </span>
      );
    }
    return (
      <span className={styles.row} title={n.failure.cause}>
        <Icon name="error" size={14} className={styles["sev-error"]} />
        <span className={styles.message}>{n.failure.cause}</span>
      </span>
    );
  };

  return (
    <div className={styles.treeHost}>
      <Tree<SyncNode>
        handleRef={tree}
        aria-label={tx("Sync")}
        roots={roots}
        getKey={(n) => n.key}
        getLabel={(n) =>
          n.kind === "root"
            ? run.title
            : n.kind === "build"
              ? n.build.name
              : n.kind === "step"
                ? n.title
                : n.failure.cause
        }
        getChildren={getChildren}
        isExpandable={(n) => n.kind === "root" || n.kind === "build"}
        expanded={expanded}
        onExpandedChange={(_next, node, isOpen) =>
          setCollapsed((prev) => {
            const s = new Set(prev);
            if (isOpen) s.delete(node.key);
            else s.add(node.key);
            return s;
          })
        }
        renderNode={renderNode}
        selected={selection}
        onSelectionChange={(_sel, lead) => onSelect(lead?.key ?? null)}
        multiSelect={false}
        empty={<EmptyState title="No sync output" />}
      />
    </div>
  );
}

/** The full text of a failure, its stack trace included, with what fixes it. */
function FailureDetail({ failure }: { failure: BuildSyncFailure }) {
  const text = [failure.hint, failure.detail].filter(Boolean).join("\n");
  const fixes = [
    ...(failure.hint && gradleJvmUnsuitable(failure.hint) ? [chooseGradleJvmAction()] : []),
    ...downloadJdkActions(text),
  ];
  return (
    <div
      className={styles.detail}
      tabIndex={0}
      onKeyDown={copySelectionOnKeyDown}
      role="document"
      aria-label={tx("Sync failure")}
    >
      {failure.hint && <div className={styles.detailHint}>{translateGradleJvmHint(failure.hint)}</div>}
      <div className={clsx(styles.detailText, styles.err)}>{failure.detail}</div>
      {fixes.length > 0 && (
        <div className={styles.detailActions}>
          {fixes.map((fix) => (
            <Button key={fix.label} size="small" variant="secondary" onClick={fix.run}>
              {fix.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

function SyncOutput({ lines }: { lines: string[] }) {
  const rows = useMemo(() => lines.map((text) => ({ text })), [lines]);
  return <OutputConsole lines={rows} label={tx("Sync output")} lineClassName={() => styles.out} />;
}

export function SyncView() {
  const run = useBuildSync((s) => s.run);
  const font = useConsoleFont();
  const [selected, setSelected] = useState(() => (run?.status === "failed" ? initialSelection(run) : null));
  const node = run ? findSyncNode(run, selected) : undefined;
  if (selected && !node) setSelected(null);
  if (!run) {
    return (
      <div className={styles.view}>
        <EmptyState title="No sync output">
          <T>Reload the Gradle projects to see each build's sync here</T>
        </EmptyState>
      </div>
    );
  }
  const build = node ? ownerBuild(run, selected) : undefined;
  return (
    <div className={styles.view}>
      <SplitGroup
        orientation="horizontal"
        className={styles.split}
        id="build-sync-split"
        storageKey="openidea.build.syncSplit"
      >
        <SplitPanel id="build-sync-tree" defaultSize="33%" minSize="120px" className={styles.pane}>
          <SyncTree run={run} selected={selected} onSelect={setSelected} />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel
          id="build-sync-output"
          minSize="120px"
          className={styles.pane}
          style={{
            fontFamily: font.family,
            fontSize: font.size,
            fontWeight: font.weight,
            lineHeight: `${font.rowHeight}px`,
          }}
        >
          {node?.kind === "failure" ? (
            <FailureDetail failure={node.failure} />
          ) : (
            <SyncOutput lines={build ? build.lines : run.lines} />
          )}
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}
