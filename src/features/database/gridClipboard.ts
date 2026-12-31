import { hasDesktopClipboard, writeClipboardText } from "@/platform/clipboard";
import { call, commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import type { Cell } from "./model";

// A text match alone cannot distinguish NULL from an empty string or two identical copies.
let selection: { text: string; rows: Cell[][]; mark: string | number } | null = null;
let generation = 0;

export function clearGridClipboard() {
  generation++;
  selection = null;
}

const changeCount = () => call(commands.clipboardChangeCount()).catch(() => null);

/** Keep raw cells in memory only. The OS clipboard carries the extractor's rendered text. */
export async function writeGridClipboard(text: string, rows: Cell[][]) {
  clearGridClipboard();
  const current = generation;
  const native = hasDesktopClipboard() && usePlatform.getState().os !== "linux";
  let mark: string | number | null = null;
  if (!native && navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    // Browsers and Linux have no native change count. Tag the rich-text representation only.
    const id = "openidea-grid-" + crypto.randomUUID();
    const pre = document.createElement("pre");
    pre.id = id;
    pre.textContent = text;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": text, "text/html": pre.outerHTML })]);
      mark = id;
    } catch {
      if (current === generation) await writeClipboardText(text);
    }
  } else {
    await writeClipboardText(text);
    if (native) mark = (await changeCount()) || null;
  }
  if (current === generation && mark != null) selection = { text: text.replace(/\r\n/g, "\n"), rows, mark };
}

/** Menu pastes have no DataTransfer. Read the marker only for a matching grid copy. */
async function htmlMarker() {
  const items = await navigator.clipboard.read();
  const html = items.find((item) => item.types.includes("text/html"));
  return html ? (await html.getType("text/html")).text() : "";
}

export function gridClipboardRows(text: string, transfer?: DataTransfer): Promise<Cell[][] | null> | Cell[][] | null {
  const copy = selection;
  if (!copy || copy.text !== text.replace(/\r\n/g, "\n")) return null;
  const { mark, rows } = copy;
  if (typeof mark === "number")
    return changeCount().then((count) => (selection === copy && count === mark ? rows : null));
  if (transfer) return transfer.getData("text/html").includes(mark) ? rows : null;
  return htmlMarker().then(
    (html) => (selection === copy && html.includes(mark) ? rows : null),
    () => null,
  );
}
