/**
 * Create Patch… and Copy as Patch to Clipboard for Local History: the difference between two of its
 * texts as a Git patch. Git knows nothing of these revisions, so the patch is written here.
 */
import type { LineEnding } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { baseName } from "./model";
import { diff3, splitLines } from "./mergeDiff3";

export interface LocalHistoryChange {
  path: string;
  /** Snapshot id of the older text. */
  before: string;
  /** Snapshot id of the newer text; null for the file as it is now. */
  after: string | null;
  /** The file is gone: there is no text now. */
  deleted: boolean;
}

const CONTEXT = 3;
const EOL: Record<LineEnding, string> = { lf: "\n", crLf: "\r\n", cr: "\r" };

/** `path` as Git writes it in a patch header (`quote_path` in `ide-vcs`). */
function quotePath(path: string): string {
  // oxlint-disable-next-line no-control-regex -- control characters are what Git escapes
  if (!/["\\ \u0000-\u001f\u007f]/.test(path)) return path;
  const escaped = path.replace(/["\\]/g, "\\$&").replace(
    // oxlint-disable-next-line no-control-regex -- as above
    /[\u0000-\u001f\u007f]/g,
    (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`,
  );
  return `"${escaped}"`;
}

const patchLine = (sign: string, line: string) =>
  sign + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");

/** The line numbers of a hunk side: an empty side is after the line before it. */
const hunkRange = (from: number, to: number) => `${to > from ? from + 1 : from},${to - from}`;

/** The Git patch turning `before` into `after`; null for a side where the file does not exist. */
export function filePatch(name: string, before: string | null, after: string | null): string {
  if (before === after) return "";
  const a = splitLines(before ?? "");
  const b = splitLines(after ?? "");
  const changes = (diff3(b, a, b, undefined, 3000, true) ?? [{ base: [0, a.length], left: [0, b.length] }]).map(
    ({ base, left }) => ({ fromA: base[0]!, toA: base[1]!, fromB: left[0]!, toB: left[1]! }),
  );
  const oldName = quotePath(`a/${name}`);
  const newName = quotePath(`b/${name}`);
  let out = `diff --git ${oldName} ${newName}\n`;
  if (before === null) out += "new file mode 100644\n";
  if (after === null) out += "deleted file mode 100644\n";
  if (!changes.length) return out;
  out += `--- ${before === null ? "/dev/null" : oldName}\n+++ ${after === null ? "/dev/null" : newName}\n`;
  for (let i = 0; i < changes.length;) {
    let end = i + 1;
    while (end < changes.length && changes[end]!.fromA - changes[end - 1]!.toA <= 2 * CONTEXT) end++;
    const first = changes[i]!;
    const last = changes[end - 1]!;
    const lead = Math.min(CONTEXT, first.fromA);
    const trail = Math.min(CONTEXT, a.length - last.toA);
    const old = hunkRange(first.fromA - lead, last.toA + trail);
    out += `@@ -${old} +${hunkRange(first.fromB - lead, last.toB + trail)} @@\n`;
    let at = first.fromA - lead;
    for (const change of changes.slice(i, end)) {
      for (const line of a.slice(at, change.fromA)) out += patchLine(" ", line);
      for (const line of a.slice(change.fromA, change.toA)) out += patchLine("-", line);
      for (const line of b.slice(change.fromB, change.toB)) out += patchLine("+", line);
      at = change.toA;
    }
    for (const line of a.slice(at, at + trail)) out += patchLine(" ", line);
    i = end;
  }
  return out;
}

/** The file as it is now: its text, and what the snapshots leave out (line endings, BOM). */
async function currentFile(path: string) {
  const doc = await call(commands.docOpen(path));
  void commands.docClose(doc.id);
  if (doc.tooLarge) throw new Error(tx("file is too large"));
  return { text: doc.text, eol: EOL[doc.lineEnding], bom: doc.hasBom ? "\ufeff" : "" };
}

/** The patch of `change` with paths relative to `base`, from the newer text to the older one if `reverse`. */
export async function localHistoryPatch(change: LocalHistoryChange, base: string, reverse = false): Promise<string> {
  const { path } = change;
  if (path === base || !isSameOrInside(path, base))
    throw new Error(tx("The base directory must contain every selected path"));
  const current = change.deleted ? null : await currentFile(path);
  const read = async (id: string | null) => {
    const text = id === null ? current?.text : await call(commands.historyContent(id));
    if (text === undefined) return null;
    // A snapshot's bytes that are not UTF-8 are read as U+FFFD: a patch would write those into the file.
    if (/[\0\ufffd]/.test(text)) throw new Error(tx`${baseName(path)} is not a UTF-8 text file`);
    // An empty file has no line to put the BOM on.
    return text && current ? current.bom + text.replaceAll("\n", current.eol) : text;
  };
  const [older, newer] = await Promise.all([read(change.before), read(change.after)]);
  const root = ipcPath(base);
  const name = ipcPath(path).slice(root.endsWith("/") ? root.length : root.length + 1);
  return reverse ? filePatch(name, newer, older) : filePatch(name, older, newer);
}
