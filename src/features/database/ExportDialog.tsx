/**
 * IDEA's Export Data dialog: extractor (format) and its options on the left,
 * a live preview on the right; copies to the clipboard or writes a file.
 */
import { toBase64 } from "@/platform/base64";
import { writeDesktopBase64 } from "@/platform/desktopFiles";
import { hasMachineRoute } from "@/platform/tauriCore";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { writeClipboardText } from "@/platform/clipboard";
import { useEffect, useMemo, useState } from "react";
import { call, commands } from "@/platform/ipc";
import { Checkbox, Dialog, IconButton, Input, Select, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import {
  DEFAULT_EXPORT_OPTIONS,
  EXPORT_FORMATS,
  exportData,
  exportFailure,
  exportOptions,
  exportOrReport,
  type ExportData,
  type ExportFormat,
  type ExportOptions,
  type FormatEntry,
} from "./export";
import { CodePreview } from "./CodePreview";
import { SheetPreview } from "./SheetPreview";
import { sheetOf, xlsxFile } from "./xlsx";
import { closeDialog, COLUMN_SKIPS, skippedColumns, toggleSkippedColumns } from "./store";
import styles from "./Database.module.css";
import { cellPreview } from "./cellPreview";

const PREVIEW_ROWS = 100;
/** The dialog's formats: the text ones, and Excel, which only a file can hold. */
type FileFormat = ExportFormat | "xlsx";
const FILE_FORMATS: ReadonlyArray<FormatEntry & { id: FileFormat }> = [
  ...EXPORT_FORMATS,
  { id: "xlsx", label: "Excel", extension: "xlsx", options: DEFAULT_EXPORT_OPTIONS },
];

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

const EXPORT_DIR_KEY = "openidea.database.exportDir.v1";

/** The folder of the last file exported on this machine, where the next export starts. */
function lastExportDir(): string | null {
  try {
    return localStorage.getItem(EXPORT_DIR_KEY) || null;
  } catch {
    return null;
  }
}

function rememberExportDir(file: string): void {
  const dir = file.replace(/[\\/][^\\/]*$/, "");
  if (!dir || dir === file) return;
  try {
    localStorage.setItem(EXPORT_DIR_KEY, dir);
  } catch {
    // The next export starts in the home folder.
  }
}

export function ExportDialog({
  data,
  source,
  initialFormat = "csv",
}: {
  data: ExportData;
  source: string;
  initialFormat?: ExportFormat;
}) {
  const [format, setFormat] = useState<FileFormat>(initialFormat);
  /** What the user changed; the rest follows the format. */
  const [options, setOptions] = useState<Partial<ExportOptions>>({});
  const entry = FILE_FORMATS.find((f) => f.id === format)!;
  const ext = entry.extension;
  const paired = hasMachineRoute();
  const [dir, setDir] = useState(() => (paired ? (useProject.getState().project?.root ?? null) : lastExportDir()));
  const [file, setFile] = useState(() => (dir ? joinPath(dir, `${data.table}.${ext}`) : `${data.table}.${ext}`));
  useEffect(() => {
    if (paired || lastExportDir()) return;
    void import("@tauri-apps/api/path")
      .then((p) => p.homeDir())
      .then((home) => {
        setDir(home);
        setFile((f) => (f.includes("/") || f.includes("\\") ? f : joinPath(home, f)));
      })
      .catch(() => {});
  }, [paired]);
  const changeFormat = (f: FileFormat) => {
    setFormat(f);
    // The file follows the format's extension.
    const next = FILE_FORMATS.find((x) => x.id === f)!.extension;
    setFile((path) => path.replace(/\.[^./\\]*$/, `.${next}`));
  };

  const applies = (k: keyof ExportOptions) => k in (entry.options ?? {});
  const effective = useMemo(() => exportOptions(entry, options), [entry, options]);
  const settings = useProject((s) => s.settings);
  const skipped = useMemo(() => skippedColumns(settings), [settings]);
  const preview = useMemo(() => {
    const shown = {
      ...data,
      rows: data.rows.slice(0, PREVIEW_ROWS).map((row) => row.map((v) => (v === null ? null : cellPreview(v)))),
    };
    try {
      return format === "xlsx" ? sheetOf(shown, effective) : exportData(format, shown, effective, skipped);
    } catch (e) {
      return { failure: exportFailure(e) };
    }
  }, [format, data, effective, skipped]);
  const count = data.rows.length - PREVIEW_ROWS;
  const set = (k: keyof ExportOptions) => (v: boolean) => setOptions((o) => ({ ...o, [k]: v }));

  const browse = async () => {
    try {
      const { save } = await import("@/platform/dialog");
      const path = await save({ defaultPath: file, filters: [{ name: entry.label, extensions: [ext] }] });
      if (path) setFile(path);
    } catch {
      // No dialog (tests): keep typing the path.
    }
  };

  const toFile = async () => {
    const path = file.trim();
    if (!path) return;
    const target = /^([a-zA-Z]:)?[\\/]/.test(path) || !dir ? path : joinPath(dir, path);
    await exportOrReport(async () => {
      // The phone has no desktop file writer. Create a new file on the project host without overwriting.
      const contents = format === "xlsx" ? await xlsxFile(data, effective) : exportData(format, data, effective);
      const bytes = () => toBase64(typeof contents === "string" ? new TextEncoder().encode(contents) : contents);
      if (paired) await call(commands.fsCreateFileBytes(target, bytes()));
      else {
        if (typeof contents === "string") await call(commands.dbExportFile(target, contents));
        else await writeDesktopBase64(target, bytes());
        rememberExportDir(target);
      }
      notifications().notify({
        level: "info",
        title: `${data.rows.length} rows exported`,
        body: target,
        key: "db-export",
      });
      closeDialog();
    });
  };

  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Export Data"
      width={860}
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: "Copy to Clipboard",
          disabled: format === "xlsx",
          title: format === "xlsx" ? "An Excel workbook can only be exported to a file" : undefined,
          onClick: () => {
            if (format === "xlsx") return;
            void exportOrReport(() => {
              const written = writeClipboardText(exportData(format, data, effective));
              closeDialog();
              return written;
            });
          },
        },
        { label: "Export to File", role: "default", disabled: !file.trim(), onClick: () => void toFile() },
      ]}
    >
      <div className={styles.exportDialog}>
        <div className={styles.exportOptions}>
          <span className={styles.formLabel}>
            <T>Source:</T>
          </span>
          <Input readOnly value={source} aria-label="Source" />
          <span className={styles.formLabel}>
            <T>Extractor:</T>
          </span>
          <Select
            aria-label="Extractor"
            value={format}
            options={FILE_FORMATS.map((f) => ({ value: f.id, label: f.label }))}
            onChange={(v) => changeFormat(v as FileFormat)}
          />
          <Checkbox
            checked={effective.transpose}
            disabled={!applies("transpose")}
            onChange={set("transpose")}
            label="Transpose"
          />
          <Checkbox
            checked={effective.columnHeader}
            disabled={!applies("columnHeader")}
            onChange={set("columnHeader")}
            label="Add column header"
          />
          <Checkbox
            checked={effective.rowHeader}
            disabled={!applies("rowHeader")}
            onChange={set("rowHeader")}
            label="Add row header"
          />
          {COLUMN_SKIPS.map((s) => (
            <Checkbox
              key={s.setting}
              checked={skipped.includes(s.generation)}
              disabled={!entry.writes}
              onChange={() => void toggleSkippedColumns(s)}
              label={s.label}
            />
          ))}
          <span className={styles.formLabel}>
            <T>Output file:</T>
          </span>
          <div className={styles.formRow}>
            <Input mono aria-label="Output file" value={file} onChange={(e) => setFile(e.target.value)} />
            <IconButton icon="folder" title="Browse…" onClick={() => void browse()} />
          </div>
        </div>
        <div className={styles.exportPreview}>
          <span className={styles.formLabel}>
            <T>Export preview:</T>
          </span>
          {typeof preview === "string" ? (
            <CodePreview
              className={styles.exportPreviewText}
              aria-label="Export preview"
              sql={!!entry.sql}
              text={preview + (count > 0 ? `\n… ${count} more rows` : "")}
            />
          ) : "failure" in preview ? (
            <pre className={styles.error} aria-label={tx("Export preview")}>
              {preview.failure}
            </pre>
          ) : (
            <>
              <SheetPreview className={styles.exportPreviewText} aria-label={tx("Export preview")} sheet={preview} />
              {count > 0 && <span className={styles.formHint}>{tx`${count} more rows`}</span>}
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}
