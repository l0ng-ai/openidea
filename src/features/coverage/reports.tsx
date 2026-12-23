/**
 * Coverage reports collected elsewhere: "Import a report collected in CI from
 * disk" (lcov, JaCoCo or Cobertura XML, Go cover profile, SimpleCov, coverage.py data) and "Manage Coverage Reports"
 * (choose the shown suites, delete suites and remembered imports).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { basename } from "@/platform/project";
import {
  Dialog,
  Icon,
  List,
  SINGLE_FIRST,
  T,
  isRowSelected,
  rowSelectionMode,
  selectRow,
  selectedRows,
  type RowSelection,
} from "@/ui";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { formatPercent } from "./model";
import {
  addSuite,
  captureCoverageProject,
  closeSuite,
  forgetImport,
  importedReports,
  rememberImport,
  reportEntries,
  showSuites,
  useCoverage,
  type ReportEntry,
  type Suite,
} from "./store";
import styles from "./Coverage.module.css";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function pickReport(): Promise<string | null> {
  return choosePath({
    directory: false,
    title: "Import Coverage Report",
    filters: [
      {
        name: "Coverage reports (lcov, JaCoCo XML, Go cover profile)",
        extensions: ["info", "lcov", "xml", "out", "txt", "cov", "coverprofile", "json"],
      },
      { name: "All files", extensions: ["*"] },
    ],
  });
}

/** Says how many files of an import are not in the project; coverage.py data maps them with `[paths]`. */
function outsideText(outside: number, runner: string): string | undefined {
  if (!outside) return undefined;
  if (runner === "coverage.py")
    return outside === 1
      ? "1 file of the data has no source in this project. Map it with [paths] in the coverage.py configuration."
      : tx`${outside} files of the data have no source in this project. Map them with [paths] in the coverage.py configuration.`;
  return outside === 1
    ? "1 file of the report is not in this project."
    : tx`${outside} files of the report are not in this project.`;
}

/** Imports `path` (asks for a file without one) and shows it like a run's suite; `keep` as in `addSuite`. */
export async function importReport(path?: string, keep?: readonly string[]): Promise<Suite | null> {
  if (!isTauri()) {
    notifications().notify({ group: "run", level: "warning", title: "Importing coverage needs the desktop app" });
    return null;
  }
  const project = captureCoverageProject();
  if (!project) return null;
  const file = path ?? (await pickReport());
  if (!file || !project.isCurrent()) return null;
  try {
    const data = await call(commands.coverageImport(file));
    const name = basename(file);
    const suite = project.isCurrent() ? addSuite(name, data, file, keep) : null;
    rememberImport(project.root, { path: file, name, importedAt: suite?.createdAt ?? Date.now() });
    if (!suite) return null;
    try {
      toolWindowService().show("coverage");
    } catch {
      /* no workbench (tests) */
    }
    const [covered, total] = data.files.reduce((a, f) => [a[0]! + f.linesCovered, a[1]! + f.linesTotal], [0, 0]);
    // Paths the backend could not map into the project keep the machine's they were recorded on.
    const prefix = project.root.replace(/\/$/, "") + "/";
    const outside = data.files.filter((f) => !f.path.startsWith(prefix)).length;
    notifications().notify({
      group: "run",
      level: outside ? "warning" : "info",
      // Per file: several reports can be loaded together, each with its own result.
      key: `coverage-import:${file}`,
      muteId: "coverage-import",
      title: `Imported coverage '${suite.name}': ${formatPercent(covered!, total!)} lines`,
      body: !data.files.length ? "The report covers no files of this project." : outsideText(outside, data.runner),
    });
    return suite;
  } catch (e) {
    if (!project.isCurrent()) return null;
    notifications().notify({
      group: "run",
      level: "error",
      key: `coverage-import:${file}`,
      muteId: "coverage-import",
      title: `Cannot import ${basename(file)}`,
      body: errorText(e),
    });
    return null;
  }
}

const useManageDialog = create<{ open: boolean }>(() => ({ open: false }));

export const openManageReports = () => useManageDialog.setState({ open: true });
export const closeManageReports = () => useManageDialog.setState({ open: false });

export function ManageReportsOverlay() {
  const open = useManageDialog((s) => s.open);
  return open ? <ManageReportsDialog onClose={closeManageReports} /> : null;
}

/** `sel` after the rows changed: the same reports stay selected (a loaded import gets a new key). */
function followRows(sel: RowSelection, from: readonly ReportEntry[], to: readonly ReportEntry[]): RowSelection {
  const indexOf = (e: ReportEntry) => to.findIndex((x) => x.key === e.key || (!!e.file && x.file === e.file));
  const kept = selectedRows(from, sel)
    .map(indexOf)
    .filter((i) => i >= 0);
  const old = from[sel.lead];
  const same = old ? indexOf(old) : -1;
  const lead = same >= 0 ? same : (kept[0] ?? Math.max(0, Math.min(sel.lead, to.length - 1)));
  return { lead, anchor: lead, keys: kept.length > 1 ? new Set(kept.map((i) => to[i]!.key)) : null };
}

function ManageReportsDialog({ onClose }: { onClose: () => void }) {
  const suites = useCoverage((s) => s.suites);
  const activeIds = useCoverage((s) => s.activeIds);
  const [imported, setImported] = useState(() => importedReports());
  const entries = useMemo(() => reportEntries(suites, imported), [suites, imported]);
  const [selection, setSelection] = useState<RowSelection>(() => {
    const shown = entries.filter((e) => e.suite && activeIds.includes(e.suite.id));
    const lead = Math.max(0, entries.indexOf(shown[0]!));
    return { lead, anchor: lead, keys: shown.length > 1 ? new Set(shown.map((e) => e.key)) : null };
  });
  const [rows, setRows] = useState(entries);
  if (rows !== entries) {
    setRows(entries);
    setSelection(followRows(selection, rows, entries));
  }
  const selected = selectedRows(entries, selection);
  const [loading, setLoading] = useState(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const show = async (chosen: readonly ReportEntry[]) => {
    if (loading) return;
    setLoading(true);
    const project = captureCoverageProject();
    const ids = chosen.flatMap((e) => (e.suite ? [e.suite.id] : []));
    for (const { suite, file } of chosen) {
      if (suite || !file) continue;
      // oxlint-disable-next-line no-await-in-loop -- each import keeps the suites loaded before it
      const loaded = await importReport(file, ids);
      // Cancel stops the rest, and a later choice is not replaced.
      if (!open.current) return;
      if (!project?.isCurrent()) {
        setLoading(false);
        return;
      }
      if (loaded) ids.push(loaded.id);
    }
    setLoading(false);
    if (!ids.length) return;
    showSuites(ids);
    onClose();
  };
  const remove = () => {
    for (const { suite, file } of selected) {
      if (suite) closeSuite(suite.id);
      if (file) forgetImport(file);
    }
    setImported(importedReports());
  };
  const importMore = async () => {
    if (!(await importReport())) return;
    setImported(importedReports());
    setSelection(SINGLE_FIRST);
  };

  return (
    <Dialog
      open
      title="Coverage Reports"
      onClose={onClose}
      width={560}
      buttons={[
        { label: "Import…", role: "extra", disabled: loading, onClick: () => void importMore() },
        { label: "Delete", role: "extra", disabled: loading || !selected.length, onClick: remove },
        {
          label: "Show Selected",
          role: "default",
          disabled: loading || !selected.length,
          onClick: () => void show(selected),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.reports}>
        <List<ReportEntry>
          aria-label="Coverage reports"
          items={entries}
          getKey={(e) => e.key}
          activeIndex={selection.lead}
          onSelect={(index, e) => setSelection(selectRow(entries, selection, index, rowSelectionMode(e)))}
          isSelected={(row) => isRowSelected(selection, row.key)}
          onActivate={(row, _index, e) => {
            if (e.type === "keydown") void show(selected);
            else if (e.detail === 2) void show([row]);
          }}
          renderItem={(e) => (
            <span className={styles.reportRow}>
              <Icon name={e.file ? "folder-open" : "run-coverage"} size={16} className={styles.icon} />
              <span className={styles.label}>{e.name}</span>
              <span className={styles.reportDetail}>{e.detail}</span>
              <span className={styles.reportTime}>
                {e.suite && activeIds.includes(e.suite.id) ? <T>shown</T> : e.suite ? null : <T>not loaded</T>}{" "}
                {new Date(e.time).toLocaleString()}
              </span>
            </span>
          )}
          empty={
            <div className={styles.reportsEmpty}>
              <T>No coverage reports. Run with coverage or import a report.</T>
            </div>
          }
        />
      </div>
      <div className={styles.reportsHint}>
        <T>Select several reports to show their merged coverage.</T>
      </div>
    </Dialog>
  );
}
