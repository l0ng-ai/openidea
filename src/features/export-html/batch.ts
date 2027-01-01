/**
 * Export to HTML for files and folders picked in the Project view. Each file
 * becomes one page, coloured like the editor (the same `htmlPage` Copy as Rich
 * Text feeds), in the editor's colours. A folder keeps its name at the top of
 * the output and its files keep their relative paths; excluded and ignored
 * entries are skipped, as in the Project view's own listings.
 */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codePreviewExtensions } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { writeExportedFile } from "@/workbench/exportedFile";
import { confirm } from "@/workbench/messages";
import { htmlPage, parseUpTo } from "./html";
import type { ExportTargets } from "./request";

/** Keys the export's progress, result and error notices share. */
const KEY = "export-html";

const join = (dir: string, ...parts: string[]) => [dir.replace(/[\\/]+$/, ""), ...parts].join("/");

/** A file read from disk and the page written for it. */
export interface HtmlExport {
  source: string;
  target: string;
}

/** One page per file under `targets`; a folder is walked recursively. */
export async function planExport(targets: ExportTargets, outDir: string): Promise<HtmlExport[]> {
  const files: HtmlExport[] = [];
  for (let i = 0; i < targets.paths.length; i++) {
    const root = targets.paths[i]!;
    // oxlint-disable-next-line no-await-in-loop -- folders are walked in order, each adding its files
    if (targets.dirs[i]) await walk(root, outDir, root, files);
    else files.push({ source: root, target: join(outDir, `${basename(root)}.html`) });
  }
  return files;
}

async function walk(dir: string, outDir: string, root: string, files: HtmlExport[]): Promise<void> {
  let entries;
  try {
    entries = await call(commands.fsReadDir(dir));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.ignored || entry.excluded) continue;
    // Pages written by an earlier export into a folder inside this one are not source files.
    if (entry.path === outDir || entry.path.startsWith(`${outDir}/`) || entry.path.startsWith(`${outDir}\\`)) continue;
    if (entry.kind === "dir") {
      // oxlint-disable-next-line no-await-in-loop -- a subfolder is finished before the next entry
      if (entry.name !== ".git") await walk(entry.path, outDir, root, files);
      continue;
    }
    // Symbolic links can loop; a page per regular file is enough.
    if (entry.kind !== "file") continue;
    const under = entry.path.startsWith(root) ? entry.path.slice(root.length).replace(/^[\\/]+/, "") : entry.name;
    files.push({ source: entry.path, target: join(outDir, basename(root), `${under.replace(/\\/g, "/")}.html`) });
  }
}

/**
 * The page of `source` (read from disk), in the editor's colours. Rendered in a
 * read-only view off-screen because the colours come from the theme's computed
 * styles, which need the view in the document. Null when cancelled meanwhile, and for a binary
 * file (an image among the sources), which has no text to show.
 */
async function htmlPageForFile(source: string, lineNumbers: boolean, cancelled: () => boolean): Promise<string | null> {
  const text = await call(commands.fsReadText(source));
  if (cancelled() || text.includes("\0")) return null;
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-100000px;top:0;width:80em;pointer-events:none";
  document.body.appendChild(host);
  let view: EditorView | null = null;
  try {
    view = new EditorView({
      parent: host,
      state: EditorState.create({ doc: text, extensions: await codePreviewExtensions(source) }),
    });
    await parseUpTo(view, view.state.doc.length, cancelled);
    if (cancelled()) return null;
    return htmlPage(view, 0, view.state.doc.length, { title: basename(source), lineNumbers });
  } finally {
    view?.destroy();
    host.remove();
  }
}

export interface ExportOutcome {
  written: number;
  failed: number;
  cancelled: boolean;
}

/**
 * Writes every planned page, a progress notice with a Stop action while it
 * runs. Existing pages are all kept unless the user agrees to overwrite them
 * (null) — then nothing is written and the dialog can offer another directory.
 */
export async function exportPlanned(
  files: HtmlExport[],
  options: { lineNumbers: boolean; onCancel: () => void; cancelled: () => boolean },
): Promise<ExportOutcome | null> {
  const total = files.length;
  if (!total) return { written: 0, failed: 0, cancelled: false };
  const existing = new Set<string>();
  for (const file of files) {
    // oxlint-disable-next-line no-await-in-loop -- one quick check per planned page, to ask a single overwrite question
    if (await exists(file.target)) existing.add(file.target);
  }
  if (
    existing.size &&
    !(await confirm({
      title: "Export to HTML",
      message: tx`The output directory already has ${existing.size} of these files. Overwrite them?`,
      ok: "Overwrite",
    }))
  )
    return null;
  let written = 0;
  let failed = 0;
  for (let i = 0; i < total; i++) {
    if (options.cancelled()) return { written, failed, cancelled: true };
    const file = files[i]!;
    const name = basename(file.source);
    const position = i + 1;
    notifications().notify({
      level: "info",
      key: KEY,
      title: "Exporting to HTML",
      body: tx`${name} (${position}/${total})`,
      actions: [{ label: "Stop", run: options.onCancel }],
      sticky: true,
    });
    let html: string | null = null;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time: progress, order and cancellation between them
      html = await htmlPageForFile(file.source, options.lineNumbers, options.cancelled);
    } catch {
      failed++;
      continue;
    }
    if (html === null) continue;
    // oxlint-disable-next-line no-await-in-loop -- writes follow the list, one notice per file
    const ok = await writeExportedFile(file.target, html, {
      title: "Export to HTML",
      failed: "Cannot export to HTML",
      key: KEY,
      confirmed: existing.has(file.target),
    });
    if (ok) written++;
    else failed++;
    // A turn of the event loop between files: the progress notice repaints and Stop reacts.
    // oxlint-disable-next-line no-await-in-loop -- yields to the UI before the next file
    await new Promise((resolve) => setTimeout(resolve));
  }
  return { written, failed, cancelled: options.cancelled() && written + failed < total };
}

async function exists(path: string): Promise<boolean> {
  try {
    await call(commands.fsEntryKind(path));
    return true;
  } catch {
    return false;
  }
}
