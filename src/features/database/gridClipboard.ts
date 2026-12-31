import { writeClipboardText } from "@/platform/clipboard";
import type { Cell } from "./model";

// Keep only the latest grid selection in this workbench. The OS receives the extractor text alone.
let selection: { text: string; rows: Cell[][] } | null = null;

export function clearGridClipboard() {
  selection = null;
}

/** Keep raw NULLs and cell boundaries even for lossy extractors such as TSV or One-Row. */
export async function writeGridClipboard(text: string, rows: Cell[][]) {
  const snapshot = { text: text.replace(/\r\n/g, "\n"), rows };
  selection = snapshot;
  try {
    await writeClipboardText(text);
  } catch (error) {
    if (selection === snapshot) clearGridClipboard();
    throw error;
  }
}

/** Windows may change line endings between a native copy and the browser paste event. */
export function gridClipboardRows(text: string): Cell[][] | null {
  return selection && selection.text === text.replace(/\r\n/g, "\n") ? selection.rows : null;
}
