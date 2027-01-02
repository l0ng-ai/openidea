/** Instances of one class under the Memory table: each opens into its fields and the objects that refer to it. */
import { useCallback, useEffect, useMemo } from "react";
import { Button, IconButton, Spinner, T, Tree } from "@/ui";
import { useTx } from "@/platform/i18n";
import type { DebugSessionId, JvmValue } from "@/platform/ipc";
import type { DebugSession } from "../state";
import { markForObjectId, useObjectMarks } from "../objectMarks";
import { useActionEnabled } from "../ui/useActionEnabled";
import {
  ensureFields,
  instancesOutdated,
  loadFields,
  loadReferrers,
  setInstancesExpanded,
  setInstancesLead,
  showInstances,
  showReferrers,
  useInstances,
  type NodeEntry,
} from "./instancesState";
import {
  childrenOf,
  inspectUnavailableText,
  instanceNodes,
  labelOf,
  outdatedText,
  type PaneNode,
  type Retry,
} from "./instancesTree";
import { keepKeysOnButton } from "./rowButtonKeys";
import { formatCount } from "./rows";
import styles from "./InstancesPane.module.css";

export function InstancesPane({ session }: { session: DebugSession }) {
  const tx = useTx();
  const id = session.id;
  const entry = useInstances((s) => s.bySession[id]);
  const canJump = useActionEnabled("debug.memory.jumpToSource");
  if (!entry) return null;
  const name = entry.className;
  const title = tx`Instances of ${name}`;
  const result = entry.result;
  const outdated = instancesOutdated(entry, session.stops);
  return (
    <section className={styles.pane} aria-label={title}>
      <div className={styles.header}>
        <span className={styles.title} title={title}>
          {title}
        </span>
        <IconButton
          icon="edit-source"
          action="debug.memory.jumpToSource"
          actionArg={name}
          title="Jump to Source"
          size="small"
          disabled={!canJump}
        />
        <IconButton
          icon="close"
          action="debug.memory.closeInstances"
          actionArg={id}
          title="Close Instances"
          size="small"
        />
      </div>
      {entry.loading && (
        <div className={styles.note} role="status">
          <Spinner size={12} /> <T>Loading…</T>
        </div>
      )}
      {entry.error && (
        <div className={styles.error} role="alert">
          {entry.error}
        </div>
      )}
      {result?.status === "unavailable" && (
        <div className={styles.note}>
          {result.reason.kind === "notSuspended" && session.status === "paused"
            ? // kotlin-lsp suspends the JVM for Pause without a stop event the instance reader can use.
              tx(
                "This debugger lists instances only when the program stops at a breakpoint or after a step, not after Pause.",
              )
            : inspectUnavailableText(result.reason, tx)}
          {result.reason.kind === "timedOut" && (
            <Button size="small" className={styles.retry} onClick={() => void showInstances(id, name)}>
              Retry
            </Button>
          )}
        </div>
      )}
      {result?.status === "ready" && (
        <>
          {outdated && (
            <div className={styles.banner} role="status">
              {outdatedText(tx)}
              <IconButton
                icon="refresh"
                action="debug.memory.showInstances"
                actionArg={name}
                title="Show Instances"
                size="small"
                disabled={session.status !== "paused"}
              />
            </div>
          )}
          {result.truncated && <Truncated count={result.instances.length} />}
          <InstanceTree
            key={`${name}:${result.generation}`}
            id={id}
            label={title}
            instances={result.instances}
            generation={result.generation}
            nodes={entry.nodes}
            expandedKeys={entry.expanded}
            outdated={outdated}
            paused={session.status === "paused"}
          />
        </>
      )}
    </section>
  );
}

function Truncated({ count }: { count: number }) {
  const tx = useTx();
  const n = formatCount(count);
  return <div className={styles.note}>{tx`Showing the first ${n} instances.`}</div>;
}

function InstanceTree({
  id,
  label,
  instances,
  generation,
  nodes,
  expandedKeys,
  outdated,
  paused,
}: {
  id: DebugSessionId;
  label: string;
  instances: JvmValue[];
  generation: number;
  nodes: Record<string, NodeEntry>;
  expandedKeys: string[];
  outdated: boolean;
  /** Referrers are read only while the program is paused, like the Show Referrers action. */
  paused: boolean;
}) {
  const tx = useTx();
  const sessionMarks = useObjectMarks((s) => s.bySession[id]);
  const expanded = useMemo(() => new Set(expandedKeys), [expandedKeys]);
  const roots = useMemo(() => instanceNodes(generation, instances), [generation, instances]);
  // The lead row only means something while this tree shows it.
  useEffect(() => () => setInstancesLead(id, null), [id]);
  const getChildren = useCallback((n: PaneNode) => childrenOf(n, nodes, tx), [nodes, tx]);
  const getLabel = useCallback((n: PaneNode) => labelOf(n, tx), [tx]);
  // Objects of an earlier stop cannot be read any more; what was already loaded stays open.
  const isExpandable = useCallback(
    (n: PaneNode) =>
      n.kind === "referrers" || (n.kind === "value" && !!n.ref && (!outdated || childrenOf(n, nodes) !== undefined)),
    [nodes, outdated],
  );

  const onReferrers = (n: PaneNode) => {
    if (n.kind === "value" && n.ref) showReferrers(id, n.key, n.ref);
  };

  const retry = ({ what, ref }: Retry) => void (what === "fields" ? loadFields(id, ref) : loadReferrers(id, ref));

  return (
    <Tree<PaneNode>
      jumpToSourceAction="debug.memory.jumpToSource"
      className={styles.tree}
      aria-label={label}
      roots={roots}
      getKey={(n) => n.key}
      getLabel={getLabel}
      getChildren={getChildren}
      isExpandable={isExpandable}
      expanded={expanded}
      onExpandedChange={(next, n, open) => {
        setInstancesExpanded(id, next);
        if (open && n.kind === "value" && n.ref) ensureFields(id, n.ref);
      }}
      onSelectionChange={(_selected, lead) =>
        setInstancesLead(id, lead?.kind === "value" && lead.ref ? { key: lead.key, ref: lead.ref } : null)
      }
      rowClassName={() => styles.row}
      renderNode={(n) => (
        <NodeRow
          node={n}
          mark={n.kind === "value" && n.ref ? markForObjectId(sessionMarks, n.ref.id) : null}
          referrersDisabled={outdated || !paused}
          onReferrers={onReferrers}
          onRetry={retry}
        />
      )}
      empty={
        <span className={styles.note}>
          <T>Nothing to show</T>
        </span>
      }
    />
  );
}

function NodeRow({
  node,
  mark,
  referrersDisabled,
  onReferrers,
  onRetry,
}: {
  node: PaneNode;
  mark: string | null;
  referrersDisabled: boolean;
  onReferrers: (n: PaneNode) => void;
  onRetry: (r: Retry) => void;
}) {
  switch (node.kind) {
    case "value": {
      const value = labelOf(node);
      return (
        <span className={styles.node}>
          {node.name != null && (
            <>
              <span className={styles.name} title={node.name}>
                {node.name}
              </span>
              <span className={styles.equals}> = </span>
            </>
          )}
          <span className={styles.value} title={value}>
            {value}
          </span>
          {mark && (
            <span className={styles.mark} title={mark}>
              [{mark}]
            </span>
          )}
          {node.ref && (
            <IconButton
              icon="hierarchy"
              title="Show Referrers"
              size="small"
              className={styles.rowButton}
              disabled={referrersDisabled}
              onKeyDown={keepKeysOnButton}
              onClick={() => onReferrers(node)}
            />
          )}
        </span>
      );
    }
    case "referrers":
      return (
        <span className={styles.group}>
          <T>Referrers</T>
        </span>
      );
    case "message":
      return (
        <span className={styles.message}>
          {node.text}
          {node.retry && (
            <Button
              size="small"
              variant="ghost"
              className={styles.retry}
              onKeyDown={keepKeysOnButton}
              onClick={() => onRetry(node.retry!)}
            >
              Retry
            </Button>
          )}
        </span>
      );
  }
}
