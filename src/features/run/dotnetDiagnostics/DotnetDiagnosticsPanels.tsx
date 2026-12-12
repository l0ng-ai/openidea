/** The .NET Counters and Heap Snapshot tabs of the Run tool window. */
import { useMemo } from "react";
import { writeClipboardText } from "@/platform/clipboard";
import { canRevealInFileManager, revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { tx, useTx } from "@/platform/i18n";
import type { DotnetCounters } from "@/platform/ipc";
import { IconButton, List, SearchField, Spinner, T, Toolbar } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { updateRunTab } from "../stackTrace";
import runStyles from "../Run.module.css";
import { captureHeap, restartCounters, stopCounters } from "./actions";
import { filterTypes, type DotnetCountersTab, type GcHeapTab } from "./store";
import styles from "./DotnetDiagnostics.module.css";

const number = (n: number, digits = 0) =>
  n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** `bytes` of the heap report in B, KB, MB or GB, 1024-based. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${number(value, unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** The rows of the Counters tab: label and how its value reads. */
export function counterRows(c: DotnetCounters | null): Array<[string, string]> {
  const show = (v: number | null | undefined, text: (v: number) => string) => (v == null ? "—" : text(v));
  const perSecond = (v: number) => tx`${number(v)} / s`;
  // The counters' own MB (1,000,000 bytes), as dotnet-counters prints them.
  const mb = (v: number) => `${number(v, 1)} MB`;
  return [
    [tx("CPU usage"), show(c?.cpu, (v) => `${number(v, 1)} %`)],
    [tx("Working set"), show(c?.workingSetMb, mb)],
    [tx("GC heap size"), show(c?.gcHeapMb, mb)],
    [tx("Gen 0 collections"), show(c?.gen0Gcs, perSecond)],
    [tx("Gen 1 collections"), show(c?.gen1Gcs, perSecond)],
    [tx("Gen 2 collections"), show(c?.gen2Gcs, perSecond)],
    [tx("Thread pool queue length"), show(c?.threadPoolQueue, (v) => number(v))],
    [tx("Thread pool threads"), show(c?.threadPoolThreads, (v) => number(v))],
    [tx("Exceptions"), show(c?.exceptions, perSecond)],
  ];
}

function countersStatus(tab: DotnetCountersTab): string {
  const pid = tab.values?.pid;
  switch (tab.status) {
    case "connecting":
      return tx("Connecting to the .NET runtime…");
    case "running":
      return pid === undefined ? tx("Watching") : tx`Watching process ${String(pid)}`;
    case "stopped":
      return tx("Stopped. The last values are shown.");
    case "exited":
      return tx("The process exited.");
    case "failed":
      return tx("Cannot read the counters.");
  }
}

export function CountersPanel({ tab }: { tab: DotnetCountersTab }) {
  const tx = useTx();
  const live = tab.status === "connecting" || tab.status === "running";
  return (
    <div className={styles.root}>
      <Toolbar className={runStyles.toolbar} orientation="vertical" aria-label={tx("Counters actions")}>
        <div className={runStyles.toolbarGroup}>
          {live ? (
            <IconButton icon="stop" title="Stop Watching" onClick={() => stopCounters(tab.id)} />
          ) : (
            <IconButton
              icon="run"
              title="Watch Again"
              disabled={tab.status === "exited"}
              onClick={() => restartCounters(tab)}
            />
          )}
        </div>
      </Toolbar>
      <div className={styles.main}>
        <div className={styles.header} role="status">
          {tab.status === "connecting" && <Spinner size={12} />}
          <span className={styles.status}>{countersStatus(tab)}</span>
        </div>
        {tab.error && (
          <div className={styles.error} role="alert">
            {tab.error}
          </div>
        )}
        <div className={styles.counters} role="table" aria-label={tx("System.Runtime counters")}>
          {counterRows(tab.values).map(([label, value]) => (
            <div key={label} role="row" className={styles.counterRow}>
              <span role="rowheader" className={styles.counterName}>
                {label}
              </span>
              <span role="cell" className={styles.num}>
                {value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function GcHeapPanel({ tab }: { tab: GcHeapTab }) {
  const tx = useTx();
  const rowHeight = useRowHeight();
  const { heap } = tab;
  const rows = useMemo(() => (heap ? filterTypes(heap, tab.filter) : []), [heap, tab.filter]);
  const file = heap?.file;
  return (
    <div className={styles.root}>
      <Toolbar className={runStyles.toolbar} orientation="vertical" aria-label={tx("Heap snapshot actions")}>
        <div className={runStyles.toolbarGroup}>
          <IconButton
            icon="refresh"
            title="Capture Again"
            disabled={tab.capturing}
            onClick={() => void captureHeap(tab)}
          />
          {file && canRevealInFileManager() && (
            <IconButton
              icon="folder-open"
              title={revealInFileManagerLabel()}
              onClick={() => void revealInFileManager(file)}
            />
          )}
          {file && <IconButton icon="copy" title="Copy Path" onClick={() => void writeClipboardText(file)} />}
        </div>
      </Toolbar>
      <div className={styles.main}>
        <div className={styles.header}>
          {tab.capturing && <Spinner size={12} />}
          <span className={styles.status} role="status">
            {tab.capturing
              ? tx("Capturing a heap snapshot…")
              : heap
                ? tx`${number(heap.objects)} objects · ${formatBytes(heap.bytes)} · process ${String(heap.pid)}`
                : ""}
          </span>
          {heap && (
            <SearchField
              className={styles.filter}
              value={tab.filter}
              onChange={(filter) => updateRunTab(tab.id, "gcHeap", (t) => ({ ...t, filter }))}
              placeholder="Filter types"
              aria-label="Filter types"
            />
          )}
        </div>
        {tab.error && (
          <div className={styles.error} role="alert">
            {tab.error}
          </div>
        )}
        {heap && (
          <>
            <div className={styles.note}>
              <T>
                Live objects by type, largest first. Object Size is one object of the type, so totals of strings and
                arrays are estimates. Open the .gcdump file in PerfView or Visual Studio for paths to roots.
              </T>
            </div>
            <div className={styles.grid} role="grid" aria-label={tx("Heap snapshot")} aria-rowcount={rows.length + 1}>
              <div role="rowgroup">
                <div className={styles.head} role="row" aria-rowindex={1}>
                  <span role="columnheader">
                    <T>Type</T>
                  </span>
                  <span role="columnheader" className={styles.num}>
                    <T>Count</T>
                  </span>
                  <span role="columnheader" className={styles.num}>
                    <T>Object Size</T>
                  </span>
                  <span role="columnheader" className={styles.num}>
                    <T>Total Size</T>
                  </span>
                </div>
              </div>
              <List
                className={styles.list}
                items={rows}
                getKey={(t) => `${t.module}:${t.name}`}
                rowHeight={rowHeight}
                tableBody={{ headerRows: 1 }}
                empty={<span className={styles.note}>{tx("No matches")}</span>}
                renderItem={(t) => (
                  <div className={styles.row} role="none">
                    <span role="gridcell" className={styles.cell} title={t.module ? `${t.name} [${t.module}]` : t.name}>
                      {t.name}
                      {t.module && <span className={styles.module}>{t.module}</span>}
                    </span>
                    <span role="gridcell" className={`${styles.cell} ${styles.num}`}>
                      {number(t.count)}
                    </span>
                    <span role="gridcell" className={`${styles.cell} ${styles.num}`}>
                      {formatBytes(t.size)}
                    </span>
                    <span role="gridcell" className={`${styles.cell} ${styles.num}`}>
                      {formatBytes(t.total)}
                    </span>
                  </div>
                )}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
