/**
 * Pre-open guard for text files containing extremely long single lines (e.g.
 * minified JS/CSS bundles, single-line JSON dumps, or HTML reports with inline
 * base64 images). Samples bounded byte windows before opening the document in
 * the editor and asks the user whether to open it anyway, launch it in its
 * associated system application, or cancel.
 */
import { call, commands } from "@/platform/ipc";
import { canOpenWithSystemApp, openWithSystemApp } from "@/platform/fileManager";
import { basename } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { ask } from "@/workbench/messages";

/** Only files at least this large are sampled for extremely long lines. */
export const LONG_LINE_PROMPT_MIN_BYTES = 128 * 1024;
/** Byte window size per sample read (keeps pre-open IPC tiny). */
export const LONG_LINE_SAMPLE_BYTES = 128 * 1024;
/** A single contiguous run without line breaks at or above this triggers the prompt. */
export const LONG_LINE_PROMPT_LINE_BYTES = 50_000;

export interface LongLineProbeHit {
  size: number;
  sampledLineBytes: number;
}

export type LongLinePromptChoice = "open" | "external" | "cancel";

/** Decodes base64 returned by `fs_read_range` into raw bytes. */
function decodeBase64(data: string): Uint8Array | null {
  try {
    const bin = atob(data);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Longest run of bytes in `bytes` containing neither LF (0x0A) nor CR (0x0D). */
export function maxBytesWithoutNewline(bytes: Uint8Array): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x0a || b === 0x0d) {
      if (run > best) best = run;
      run = 0;
    } else {
      run++;
    }
  }
  return run > best ? run : best;
}

/** Sample offsets chosen to catch long single lines near the start or body of the file. */
export function sampleOffsetsForSize(size: number): number[] {
  if (size < LONG_LINE_PROMPT_MIN_BYTES) return [];
  const offsets = [0];
  const half = Math.floor(size / 2);
  if (half >= LONG_LINE_SAMPLE_BYTES) offsets.push(half);
  const quarter = Math.floor(size / 4);
  if (size >= 512 * 1024 && quarter >= LONG_LINE_SAMPLE_BYTES && quarter !== half) offsets.push(quarter);
  return offsets;
}

/** Formats a byte size for human-readable display in the confirmation dialog. */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * Probes `path` using bounded byte reads to detect multi-tens-of-kilobytes
 * single lines without loading the entire file into the frontend.
 */
export async function probeLongSingleLine(path: string): Promise<LongLineProbeHit | null> {
  const probe = await call(commands.fsProbe(path)).catch(() => null);
  if (!probe || probe.binary || probe.tooLarge || probe.size < LONG_LINE_PROMPT_MIN_BYTES) return null;

  for (const offset of sampleOffsetsForSize(probe.size)) {
    const len = Math.min(LONG_LINE_SAMPLE_BYTES, probe.size - offset);
    if (len < LONG_LINE_PROMPT_LINE_BYTES) continue;
    // oxlint-disable-next-line no-await-in-loop -- short-circuit on the first hit so most files do one read
    const range = await call(commands.fsReadRange(path, offset, len)).catch(() => null);
    if (!range?.data) continue;
    const bytes = decodeBase64(range.data);
    if (!bytes) continue;
    const run = maxBytesWithoutNewline(bytes);
    if (run >= LONG_LINE_PROMPT_LINE_BYTES) return { size: probe.size, sampledLineBytes: run };
  }
  return null;
}

/**
 * Prompts the user before opening a file with extremely long single lines.
 * Returns `"open"` if the file is normal or the user confirmed opening it,
 * `"external"` if launched in its associated system app, or `"cancel"`.
 */
export async function confirmOpenLongLineFile(path: string, approved: Set<string>): Promise<LongLinePromptChoice> {
  if (approved.has(path)) return "open";
  const hit = await probeLongSingleLine(path);
  if (!hit) return "open";

  const name = basename(path) || path;
  const sizeText = formatFileSize(hit.size);
  const buttons = [{ id: "open", label: "Open Anyway" }];
  if (canOpenWithSystemApp()) buttons.push({ id: "external", label: "Open in Associated Application" });

  const { button } = await ask({
    icon: "warning",
    title: "Open file with very long lines?",
    body: tx`${name} (${sizeText}) contains very long single lines, which may slow down the editor. Very long lines will be collapsed automatically if you open it.`,
    buttons,
    cancel: true,
    focusCancel: true,
  });

  if (button === "open") {
    approved.add(path);
    return "open";
  }
  if (button === "external") {
    await openWithSystemApp(path);
    return "external";
  }
  return "cancel";
}
