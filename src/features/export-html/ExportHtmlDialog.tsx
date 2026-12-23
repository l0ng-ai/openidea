import { useId, useRef, useState } from "react";
import type { TextEditorHandle } from "@/editor/api";
import { choosePath } from "@/platform/choosePath";
import { tx } from "@/platform/i18n";
import { isAbsolutePath } from "@/platform/paths";
import { basename, dirname, useProject } from "@/platform/project";
import { Checkbox, Dialog, IconButton, Input, RadioGroup, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { openExportedFile, writeExportedFile } from "@/workbench/exportedFile";
import { htmlPage, parseUpTo } from "./html";
import { useExportHtml } from "./request";
import styles from "./ExportHtmlDialog.module.css";

/** The checkboxes, kept across exports. */
const OPTIONS_KEY = "openidea.exportHtml";

interface ExportOptions {
  lineNumbers: boolean;
  openInBrowser: boolean;
}

function loadOptions(): ExportOptions {
  try {
    const v = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "{}") as Partial<ExportOptions>;
    return { lineNumbers: v.lineNumbers !== false, openInBrowser: v.openInBrowser !== false };
  } catch {
    return { lineNumbers: true, openInBrowser: true };
  }
}

function saveOptions(options: ExportOptions) {
  try {
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(options));
  } catch {
    /* storage unavailable */
  }
}

const join = (dir: string, name: string) => `${dir.replace(/[\\/]+$/, "")}/${name}`;

/** The only selected range; several have no single text to export. */
function selectedRange({ view }: TextEditorHandle) {
  const { ranges, main } = view.state.selection;
  return ranges.length === 1 && !main.empty ? main : null;
}

export function ExportHtmlDialogHost() {
  const editor = useExportHtml((s) => s.editor);
  return editor && <ExportHtmlDialog editor={editor} onClose={() => useExportHtml.setState({ editor: null })} />;
}

function ExportHtmlDialog({ editor, onClose }: { editor: TextEditorHandle; onClose: () => void }) {
  const { view } = editor;
  const cancelled = useRef(false);
  const path = editor.tabPath ?? editor.ctx.path;
  const name = basename(path);
  const directoryId = useId();
  const [base] = useState(() => useProject.getState().project?.root ?? dirname(path));
  const [hasSelection] = useState(() => selectedRange(editor) !== null);
  const [what, setWhat] = useState<"file" | "selection">(hasSelection ? "selection" : "file");
  const [directory, setDirectory] = useState(() => (isAbsolutePath(base) ? join(base, "exportToHTML") : ""));
  const [options, setOptions] = useState(loadOptions);
  const [busy, setBusy] = useState(false);
  const typed = directory.trim();
  const folder = !typed || isAbsolutePath(typed) ? typed : join(base, typed);

  const update = (next: Partial<ExportOptions>) => {
    const merged = { ...options, ...next };
    setOptions(merged);
    saveOptions(merged);
  };

  const browse = async () => {
    const chosen = await choosePath({ directory: true, title: "Choose Directory…", defaultPath: base });
    if (chosen) setDirectory(chosen);
  };

  const cancel = () => {
    cancelled.current = true;
    onClose();
  };

  /** What to export now: the text can change while the dialog is open. Null when it is no longer there. */
  const range = () => {
    if (!view.dom.isConnected) return null;
    return what === "file" ? { from: 0, to: view.state.doc.length } : selectedRange(editor);
  };

  const run = async () => {
    setBusy(true);
    await parseUpTo(view, range()?.to ?? 0);
    if (cancelled.current) return;
    const text = range();
    if (!text) {
      setBusy(false);
      notifications().notify({
        level: "error",
        title: "Cannot export to HTML",
        body: "The text to export is no longer in the editor.",
        key: "export-html",
      });
      return;
    }
    const target = join(folder, `${name.replace(/[/\\:*?"<>|]+/g, "_")}.html`);
    const ok = await writeExportedFile(target, htmlPage(view, text.from, text.to, { title: name, ...options }), {
      title: "Export to HTML",
      failed: "Cannot export to HTML",
      key: "export-html",
    });
    setBusy(false);
    if (!ok) return;
    notifications().notify({ level: "info", title: "Exported to HTML", body: target, key: "export-html" });
    if (cancelled.current) return;
    onClose();
    if (options.openInBrowser) void openExportedFile(target);
  };

  return (
    <Dialog
      open
      title="Export to HTML"
      onClose={cancel}
      width={500}
      buttons={[
        { label: "Export", role: "default", disabled: busy || !isAbsolutePath(folder), onClick: () => void run() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <RadioGroup
          aria-label="Export to HTML"
          value={what}
          onChange={setWhat}
          options={[
            { value: "file", label: tx`File '${name}'` },
            { value: "selection", label: "Selected text", disabled: !hasSelection },
          ]}
        />
        <div className={styles.output}>
          <label htmlFor={directoryId}>
            <T>Output directory</T>
          </label>
          <div className={styles.directory}>
            <Input
              id={directoryId}
              data-autofocus=""
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
            />
            <IconButton icon="folder" title="Browse…" onClick={() => void browse()} />
          </div>
        </div>
        <Checkbox
          checked={options.lineNumbers}
          onChange={(lineNumbers) => update({ lineNumbers })}
          label="Show line numbers"
        />
        <Checkbox
          checked={options.openInBrowser}
          onChange={(openInBrowser) => update({ openInBrowser })}
          label="Open exported file in browser"
        />
      </div>
    </Dialog>
  );
}
