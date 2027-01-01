/**
 * Local History › Show History for Selection (IDEA): the Local History revisions of a
 * file in which the selected lines were different, newest first, each shown as the block
 * then against the block now. The block is followed back through the revisions by a line
 * diff of each one with the next newer one.
 */
import { useEffect, useState } from "react";
import type { HistoryEntry } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { List, Spinner, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import type { EditorInput } from "@/workbench/contributions";
import { DiffEditor } from "./DiffEditor";
import { diffInput } from "./diffInput";
import { baseName, formatTime } from "./model";
import { diff3 } from "./mergeDiff3";
import { errorMessage } from "./ops";
import { blockOf } from "./SelectionHistory";
import type { SelectionHistoryData } from "./selectionHistoryKind";
import styles from "./LocalHistory.module.css";
import { tx } from "@/platform/i18n";

/**
 * Where lines `from..=to` of `newer` were in `older`: a changed line at either end takes the
 * whole change with it. `"absent"` when the lines were all added after `older`, `null` when
 * the texts have too many distinct lines to compare.
 */
export function linesBefore(
  older: readonly string[],
  newer: readonly string[],
  [from, to]: readonly [number, number],
): [number, number] | "absent" | null {
  const clusters = diff3(newer, older, newer);
  if (!clusters) return null;
  const edits = clusters.map(({ base, left }) => ({ fromA: base[0], toA: base[1], fromB: left[0], toB: left[1] }));
  // `newer` line `n` in `older`: the start (or end) of the change holding it, else shifted by the changes before it.
  const map = (n: number, end: boolean) => {
    let shift = 0;
    for (const e of edits) {
      if (e.fromB <= n && n < e.toB) return end ? e.toA - 1 : e.fromA;
      if (e.toB > n) break;
      shift += e.toA - e.fromA - (e.toB - e.fromB);
    }
    return n + shift;
  };
  const start = map(from, false);
  const end = map(to, true);
  return end < start ? "absent" : [start, end];
}

export interface LocalBlockRevision {
  entry: HistoryEntry;
  /** The selected lines as they were in this revision ("" when they did not exist yet). */
  block: string;
}

/** Lines of a text, without their line breaks. */
const linesOf = (text: string) => text.split("\n").map((line) => line.replace(/\r$/, ""));

/**
 * The revisions (`entries` newest first, their text read by `read`) in which the block at
 * `lines` of `current` differs from the next newer state: the newest revision of each earlier
 * version of the block. Stops where the block did not exist yet, where its place can no longer
 * be told, or where a revision cannot be read (failing only when nothing was found before it).
 */
export async function localBlockHistory(
  current: string,
  lines: readonly [number, number],
  entries: readonly HistoryEntry[],
  read: (id: string) => Promise<string>,
): Promise<LocalBlockRevision[]> {
  const out: LocalBlockRevision[] = [];
  let newer = linesOf(current);
  let range: readonly [number, number] = lines;
  let newerBlock = blockOf(current, lines);
  for (const entry of entries) {
    let text: string;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each revision is diffed with the next newer one, and the walk usually stops early
      text = await read(entry.id);
    } catch (error) {
      if (!out.length) throw error;
      break;
    }
    const older = linesOf(text);
    const before = linesBefore(older, newer, range);
    if (before === null) break;
    const block = before === "absent" ? "" : blockOf(text, before);
    if (block !== newerBlock) out.push({ entry, block });
    if (before === "absent") break;
    newer = older;
    range = before;
    newerBlock = block;
  }
  return out;
}

export function LocalSelectionHistoryEditor({ input }: { input: EditorInput }) {
  const data = input.data as SelectionHistoryData;
  const [result, setResult] = useState<{ data: SelectionHistoryData; rows: LocalBlockRevision[] } | null>(null);
  const [failure, setFailure] = useState<{ data: SelectionHistoryData; error: string } | null>(null);
  const [active, setActive] = useState(0);
  const rows = result?.data === data ? result.rows : null;
  const error = failure?.data === data ? failure.error : null;

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const entries = await call(commands.historyList(data.path));
        const snapshots = entries.filter((e) => e.kind !== "label");
        const rows = await localBlockHistory(data.text, data.lines, snapshots, (id) =>
          call(commands.historyContent(id)),
        );
        if (!live) return;
        setActive(0);
        setResult({ data, rows });
      } catch (e) {
        if (live) setFailure({ data, error: errorMessage(e) });
      }
    })();
    return () => {
      live = false;
    };
  }, [data]);

  const current = rows?.[Math.min(active, rows.length - 1)];
  const [from, to] = data.lines;
  const range = `${baseName(data.path)}:${from + 1}-${to + 1}`;
  const revisionLabel = (e: HistoryEntry) => `${formatTime(e.timestampMs)} · ${e.label}`;

  const detail = current ? (
    <DiffEditor
      key={`${current.entry.id}:${current.entry.timestampMs ?? ""}`}
      input={diffInput({
        path: data.path,
        left: { type: "text", text: current.block, label: revisionLabel(current.entry) },
        right: { type: "text", text: blockOf(data.text, data.lines), label: tx("Current") },
      })}
    />
  ) : (
    <div className={styles.message}>
      <T>Select a revision</T>
    </div>
  );

  return (
    <SplitGroup
      className={`${styles.root} ${styles.resizable}`}
      orientation="horizontal"
      storageKey="openidea.localSelectionHistory.layout"
    >
      <SplitPanel id="revisions" defaultSize="28%" minSize="160px" maxSize="52%">
        <div className={styles.header}>
          <span className={styles.title} title={range}>
            {tx`Local History: ${range}`}
          </span>
        </div>
        {error ? (
          <div className={styles.message}>{error}</div>
        ) : !rows ? (
          <div className={styles.message}>
            <Spinner size={14} />
          </div>
        ) : (
          <List
            items={rows}
            getKey={(row) => `${row.entry.id}:${row.entry.timestampMs ?? ""}`}
            activeIndex={Math.min(active, rows.length - 1)}
            onActiveChange={setActive}
            onActivate={(_row, i) => setActive(i)}
            rowHeight={44}
            aria-label="Revisions"
            className={styles.list}
            empty={<span className={styles.message}>{tx`No local history for these lines yet`}</span>}
            renderItem={(row) => (
              <span className={styles.entry}>
                <span className={styles.primaryRow}>
                  <span className={styles.primary} title={row.entry.label}>
                    {row.entry.label}
                  </span>
                </span>
                <span className={styles.meta}>{formatTime(row.entry.timestampMs)}</span>
              </span>
            )}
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
