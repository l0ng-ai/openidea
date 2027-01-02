/**
 * Local History editor tab: revisions of a file — or, for a folder, of every
 * file under it (deleted ones included) — plus labels and system events
 * ("Before Git checkout"), with diff and revert.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type { HistoryEntry } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { relativePath, useProject } from "@/platform/project";
import { Button, Icon, IconButton, List, Spinner, SplitGroup, SplitHandle, SplitPanel, T, showContextMenu } from "@/ui";
import { notifications, type EditorInput } from "@/workbench/contributions";
import { DiffEditor } from "./DiffEditor";
import { confirmDialog } from "./dialogs";
import { diffInput } from "./diffInput";
import type { LocalHistoryChange } from "./localHistoryPatch";
import { baseName, formatSize, formatTime } from "./model";
import { errorMessage, runOp } from "./ops";
import { copyLocalHistoryAsPatch, showCreatePatchForLocalHistory } from "./patches";
import styles from "./LocalHistory.module.css";
import { tx } from "@/platform/i18n";

export { LOCAL_HISTORY_KIND, localHistoryInput, openLocalHistory } from "./localHistoryKind";

const isLabel = (e: HistoryEntry) => e.kind === "label";
const time = (e: HistoryEntry) => e.timestampMs ?? 0;

/** Per file, the newest snapshot recorded before `at` (the state at a label). */
/** The backend's label of the snapshot taken when a file is deleted (`ide-workspace::history::DELETED`). */
const DELETED = "Deleted";

export function snapshotsBefore(entries: readonly HistoryEntry[], at: number): Map<string, HistoryEntry> {
  const out = new Map<string, HistoryEntry>();
  for (const e of entries) {
    if (isLabel(e) || time(e) >= at) continue;
    const prev = out.get(e.path);
    if (!prev || time(prev) < time(e)) out.set(e.path, e);
  }
  return out;
}

/**
 * Several revisions selected (IDEA): the oldest and newest of them when they are snapshots of
 * one file, to diff against each other. `entries` are newest first.
 */
export function revisionRange(
  entries: readonly HistoryEntry[],
  selected: Iterable<number>,
): { older: HistoryEntry; newer: HistoryEntry } | null {
  const picked = [...selected]
    .sort((a, b) => a - b)
    .map((i) => entries[i])
    .filter((e): e is HistoryEntry => !!e && !isLabel(e));
  if (picked.length < 2 || picked.some((e) => e.path !== picked[0]!.path)) return null;
  return { newer: picked[0]!, older: picked[picked.length - 1]! };
}

export interface HistoryView {
  entries: HistoryEntry[];
  deleted: ReadonlySet<string>;
  /** Snapshots of files other than the opened path: a folder's history. */
  folder: boolean;
}

export function LocalHistoryEditor({ input }: { input: EditorInput }) {
  const { path } = input.data as { path: string };
  const root = useProject((s) => s.project?.root ?? "");
  const [view, setView] = useState<HistoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  // Rows selected besides the active one: Cmd/Ctrl-click adds, Shift-click extends from `anchor`.
  const [extra, setExtra] = useState<ReadonlySet<number>>(() => new Set());
  const anchor = useRef(0);
  const previous = useRef(0);
  const pointer = useRef(false);
  const container = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);

  useEffect(() => {
    const el = container.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width;
      if (width) setStacked(width < 620);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const load = useCallback(() => {
    call(commands.historyListDir(path))
      .then((h) => {
        const entries = [...h.entries].sort((a, b) => time(b) - time(a));
        const folder = entries.some((e) => !isLabel(e) && e.path !== path);
        setView({ entries, deleted: new Set(h.deleted), folder });
        setExtra(new Set());
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [path]);
  useEffect(load, [load]);

  const entries = view?.entries ?? [];
  const current = entries[Math.min(active, entries.length - 1)];
  const atLabel = current && isLabel(current) ? snapshotsBefore(entries, time(current)) : null;
  // A file's history at a label: its last revision before the label.
  const fileAtLabel = atLabel && !view?.folder ? atLabel.get(path) : undefined;

  const restore = async (targets: HistoryEntry[], question: string) => {
    const ok = await confirmDialog({ title: "Revert", message: question, okLabel: "Revert" });
    if (!ok) return;
    await runOp(
      tx("Revert from Local History"),
      async () => {
        // oxlint-disable-next-line no-await-in-loop -- restores write snapshots to disk under one operation; a failure stops the remaining files
        for (const e of targets) await call(commands.historyRestore(e.path, e.id));
      },
      {
        success:
          targets.length === 1 ? tx`${baseName(targets[0]!.path)} reverted` : tx`${targets.length} files reverted`,
        refresh: true,
      },
    );
    load();
  };

  const revert = () => {
    if (!current || !view) return;
    if (!isLabel(current)) {
      void restore(
        [current],
        tx`Revert ${baseName(current.path)} to the revision from ${formatTime(current.timestampMs)} (${current.label})?`,
      );
      return;
    }
    // A file whose last revision before the label is its deletion was absent then: nothing to restore.
    const recorded = view.folder ? [...(atLabel?.values() ?? [])] : fileAtLabel ? [fileAtLabel] : [];
    const targets = recorded.filter((e) => e.label !== DELETED);
    if (!view.folder && fileAtLabel?.label === DELETED) {
      notifications().notify({
        level: "info",
        title: tx`${baseName(path)} did not exist at label '${current.label}'`,
        key: "localHistory.revert",
      });
      return;
    }
    if (!targets.length) {
      notifications().notify({
        level: "info",
        title: "Nothing recorded before this label",
        key: "localHistory.revert",
      });
      return;
    }
    void restore(
      targets,
      view.folder
        ? tx`Revert ${targets.length} files under ${baseName(path)} to label '${current.label}'?`
        : tx`Revert ${baseName(path)} to label '${current.label}'?`,
    );
  };

  const diffFor = (e: HistoryEntry | undefined, deleted: boolean) =>
    e && (
      <DiffEditor
        key={e.id + e.path}
        input={diffInput({
          path: e.path,
          left: { type: "history", id: e.id, label: `${formatTime(e.timestampMs)} · ${e.label}` },
          right: deleted ? { type: "text", text: "", label: "Deleted" } : { type: "worktree", label: "Current" },
        })}
      />
    );

  const rangeLabel = (e: HistoryEntry) => `${formatTime(e.timestampMs)} · ${e.label}`;
  const range = extra.size ? revisionRange(entries, [active, ...extra]) : null;

  /** What the diff shows with `row` active and `others` selected besides it, for a patch. */
  const changeAt = (row: number, others: ReadonlySet<number>): LocalHistoryChange | null => {
    if (others.size) {
      const picked = revisionRange(entries, [row, ...others]);
      if (!picked) return null;
      const { older, newer } = picked;
      return { path: newer.path, before: older.id, after: newer.id, deleted: !!view?.deleted.has(newer.path) };
    }
    const entry = entries[row];
    const revision = entry && isLabel(entry) && !view?.folder ? snapshotsBefore(entries, time(entry)).get(path) : entry;
    if (!revision || isLabel(revision)) return null;
    return { path: revision.path, before: revision.id, after: null, deleted: !!view?.deleted.has(revision.path) };
  };
  const change = changeAt(Math.min(active, entries.length - 1), extra);

  const openMenu = (row: number, e: MouseEvent) => {
    // Right-clicking a selected row keeps the selection; another row becomes the only one.
    const others = row === active || extra.has(row) ? extra : new Set<number>();
    if (!others.size) {
      anchor.current = row;
      setActive(row);
      setExtra(others);
    }
    const target = changeAt(others.size ? active : row, others);
    showContextMenu(e, [
      {
        label: "Create Patch…",
        icon: "file-patch",
        disabled: !target,
        run: () => target && showCreatePatchForLocalHistory(target),
      },
      {
        label: "Copy as Patch to Clipboard",
        icon: "copy",
        disabled: !target,
        run: () => target && void copyLocalHistoryAsPatch(target),
      },
    ]);
  };

  let detail;
  if (!current)
    detail = (
      <div className={styles.message}>
        <T>Select a revision</T>
      </div>
    );
  else if (range)
    detail = (
      <DiffEditor
        key={range.older.id + range.newer.id + range.newer.path}
        input={diffInput({
          path: range.newer.path,
          left: { type: "history", id: range.older.id, label: rangeLabel(range.older) },
          right: { type: "history", id: range.newer.id, label: rangeLabel(range.newer) },
        })}
      />
    );
  else if (extra.size)
    detail = (
      <div className={styles.message}>
        <T>Select revisions of one file to compare them</T>
      </div>
    );
  else if (!isLabel(current)) detail = diffFor(current, !!view?.deleted.has(current.path));
  else if (fileAtLabel) detail = diffFor(fileAtLabel, !!view?.deleted.has(path));
  else
    detail = (
      <div className={styles.message}>
        {tx`Label '${current.label}'`}
        {view?.folder && atLabel?.size
          ? ` · ${atLabel.size === 1 ? tx`${atLabel.size} file recorded before it` : tx`${atLabel.size} files recorded before it`}`
          : ""}
      </div>
    );

  const revertLabel = current && !isLabel(current) && view?.deleted.has(current.path) ? "Restore" : "Revert";

  return (
    <SplitGroup
      elementRef={container}
      className={`${styles.root} ${styles.resizable}`}
      orientation={stacked ? "vertical" : "horizontal"}
      storageKey="openidea.localHistory.layout"
    >
      <SplitPanel
        id="revisions"
        defaultSize="28%"
        minSize={stacked ? "24%" : "160px"}
        maxSize="52%"
        onMouseDownCapture={(e) => {
          pointer.current = e.button === 0 && !!(e.target as Element).closest('[role="option"]');
        }}
      >
        <div className={styles.header}>
          <span className={styles.title}>
            <T>Local History</T>
          </span>
          <IconButton
            icon="file-patch"
            title="Create Patch…"
            disabled={!change}
            onClick={() => change && showCreatePatchForLocalHistory(change)}
          />
          <Button size="small" disabled={!current} onClick={revert}>
            {revertLabel}
          </Button>
        </div>
        {error ? (
          <div className={styles.message}>{error}</div>
        ) : !view ? (
          <div className={styles.message}>
            <Spinner size={14} />
          </div>
        ) : (
          <List
            items={entries}
            getKey={(e) => `${e.kind ?? "snapshot"}:${e.id}:${e.path}:${e.timestampMs ?? ""}`}
            activeIndex={Math.min(active, entries.length - 1)}
            isSelected={(_e, i) => extra.has(i)}
            onActiveChange={(i) => {
              previous.current = active;
              // Keyboard navigation selects one row; clicks are resolved in onActivate.
              if (!pointer.current) {
                anchor.current = i;
                setExtra(new Set());
              }
              setActive(i);
            }}
            onActivate={(_e, i, ev) => {
              if (!pointer.current) return setActive(i);
              pointer.current = false;
              setActive(i);
              if (ev.shiftKey) {
                const [from, to] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
                setExtra(new Set(Array.from({ length: to - from + 1 }, (_, k) => from + k).filter((k) => k !== i)));
              } else if (ev.metaKey || ev.ctrlKey) {
                anchor.current = i;
                setExtra((s) => {
                  const next = new Set(s);
                  if (next.has(i)) next.delete(i);
                  else if (previous.current !== i) next.add(previous.current);
                  return next;
                });
              } else {
                anchor.current = i;
                setExtra(new Set());
              }
            }}
            onContextMenu={(_e, i, ev) => openMenu(i, ev)}
            rowHeight={view.folder ? 56 : 44}
            aria-label="Revisions"
            className={styles.list}
            empty={
              <span className={styles.message}>
                {view.folder ? tx`No local history for this folder yet` : tx`No local history for this path yet`}
              </span>
            }
            renderItem={(e) => {
              const label = isLabel(e);
              const pathText = !label && view.folder ? relativePath(root, e.path) || baseName(e.path) : null;
              return (
                <span className={styles.entry}>
                  <span className={styles.primaryRow}>
                    {label && <Icon name="bookmark" size={12} />}
                    <span className={styles.primary} title={e.label}>
                      {e.label}
                    </span>
                  </span>
                  {pathText && (
                    <span className={view.deleted.has(e.path) ? styles.deletedPath : styles.path} title={pathText}>
                      {pathText}
                    </span>
                  )}
                  <span className={styles.meta}>
                    {formatTime(e.timestampMs)}
                    {!label && ` · ${formatSize(e.size)}`}
                  </span>
                </span>
              );
            }}
          />
        )}
      </SplitPanel>
      <SplitHandle aria-label={tx("Revisions")} />
      <SplitPanel id="preview" defaultSize="72%">
        {detail}
      </SplitPanel>
    </SplitGroup>
  );
}
