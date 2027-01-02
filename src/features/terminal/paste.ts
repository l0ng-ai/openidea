import { pasteClipboardFiles, readClipboardPlainText, readClipboardPng, readClipboardText } from "@/platform/clipboard";
import { toBase64 } from "@/platform/base64";
import { call, callDesktop, commands, isTauri, type TerminalId } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { usePlatform } from "@/platform/platformInfo";
import { notifications } from "@/workbench/contributions";
import type { Terminal } from "@xterm/xterm";
import { dialectOf, quoteForShell } from "./quote";

export interface TerminalPasteTarget {
  id: TerminalId;
  supported: boolean;
  desktopPty?: boolean;
  remote: boolean;
  shell: string;
  current: () => boolean;
}

type Target = () => TerminalPasteTarget | null;

const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const ESC = "\x1b";

/**
 * xterm.js 6.0 brackets pasted text as it is, so an ESC[201~ inside it ends the bracket early and
 * what follows is typed, Enter included. Shows each ESC as U+241B (␛), as xterm.js 6.1 does,
 * while the shell has bracketed paste on.
 */
export function pasteIntoTerminal(term: Pick<Terminal, "paste" | "modes">, text: string): void {
  term.paste(term.modes.bracketedPasteMode ? text.replaceAll(ESC, "\u241b") : text);
}

function pathsText(paths: readonly string[], target: TerminalPasteTarget): string {
  const dialect = dialectOf(target.shell, false);
  return paths.map((path) => quoteForShell(path, dialect, true)).join(" ");
}

function isMedia(type: string): boolean {
  return /^(image|audio|video)\//.test(type);
}

function pasteError(error: unknown, target: TerminalPasteTarget | null | undefined) {
  if (target?.current())
    notifications().notify({
      level: "error",
      title: tx("Cannot paste clipboard media"),
      body: error instanceof Error ? error.message : String(error),
    });
}

function filePaths(transfer: DataTransfer): string[] {
  const paths: string[] = [];
  for (const line of transfer.getData("text/uri-list").split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    try {
      const url = new URL(line);
      if (url.protocol !== "file:") continue;
      let path = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname !== "localhost") path = `//${url.hostname}${path}`;
      else if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
      paths.push(path);
    } catch {
      continue;
    }
  }
  return paths;
}

const pngBlob = (base64: string) =>
  new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type: "image/png" });

async function pasteMedia(media: Blob, target: TerminalPasteTarget, paste: (text: string) => void) {
  try {
    if (media.size > MAX_MEDIA_BYTES) throw new Error(tx`Clipboard media is too large to paste (limit ${20} MB).`);
    const data = toBase64(new Uint8Array(await media.arrayBuffer()));
    if (!target.current()) return;
    if (!target.supported) throw new Error(tx("Remote server does not support image paste."));
    const path = target.desktopPty
      ? await callDesktop<string>("term_store_image", { id: target.id, data, mime: media.type })
      : await call(commands.termStoreImage(target.id, data, media.type));
    if (target.current()) paste(pathsText([path], target));
  } catch (error) {
    pasteError(error, target);
  }
}

export function installTerminalPaste(host: HTMLElement, paste: (text: string) => void, getTarget?: Target): () => void {
  let alive = true;
  const onPaste = (event: ClipboardEvent) => {
    const transfer = event.clipboardData;
    const target = getTarget?.();
    if (!event.defaultPrevented && target && transfer) {
      const media = Array.from(transfer.files).find((file) => isMedia(file.type));
      const files =
        transfer.files.length ||
        Array.from(transfer.types).some((type) => type === "Files" || type === "text/uri-list");
      if ((!target.remote && files) || (media && !transfer.getData("text/plain"))) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const captured = { ...target, current: () => alive && target.current() };
        void (async () => {
          if (!captured.remote) {
            const paths = filePaths(transfer);
            const text = paths.length
              ? pathsText(paths, captured)
              : await readClipboardText(transfer, (paths) => pathsText(paths, captured));
            if (!captured.current()) return;
            if (text) {
              paste(text);
              return;
            }
          }
          if (media) await pasteMedia(media, captured, paste);
        })().catch((error) => pasteError(error, captured));
        return;
      }
    }
    const pasted = transfer?.getData("text/plain");
    if (!event.defaultPrevented && pasted?.includes(ESC)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (alive) paste(pasted);
      return;
    }
    pasteClipboardFiles(event, (text) => {
      if (alive) paste(text);
    });
  };
  host.addEventListener("paste", onPaste, true);
  return () => {
    alive = false;
    host.removeEventListener("paste", onPaste, true);
  };
}

export async function pasteTerminalClipboard(paste: (text: string) => void, getTarget?: Target) {
  const target = getTarget?.();
  try {
    // WebKitGTK pastes nothing from a menu through either WebView path; the native
    // clipboard has the text or the image. Anything else still takes the paths below.
    const linux = usePlatform.getState().os === "linux";
    if (target && linux) {
      const text = await readClipboardPlainText().catch(() => "");
      if (text) {
        if (target.current()) paste(text);
        return;
      }
      const png = await readClipboardPng().catch(() => null);
      if (!target.current()) return;
      if (png) {
        await pasteMedia(pngBlob(png), target, paste);
        return;
      }
    }
    // WebKit on macOS asks the user to confirm execCommand("paste") and Clipboard.read() from a
    // menu with a "Paste" callout; the backend reads files, text and images without asking.
    if (target && isTauri() && usePlatform.getState().os === "macos") {
      const paths: string[] = await call(commands.clipboardFileList()).catch(() => []);
      const text =
        paths.length && !target.remote ? pathsText(paths, target) : await readClipboardPlainText().catch(() => "");
      if (!target.current()) return;
      if (text) {
        paste(text);
        return;
      }
      const png = await readClipboardPng();
      if (!target.current()) return;
      if (png) await pasteMedia(pngBlob(png), target, paste);
      else if (paths.length) paste(paths.join("\n"));
      return;
    }
    // Native paste preserves clipboard blobs where Clipboard.read() is unavailable.
    if (target && document.queryCommandSupported?.("paste") && document.execCommand("paste")) return;
    const images =
      target && navigator.clipboard?.read
        ? navigator.clipboard.read().then(
            (items) => ({ items }),
            (error: unknown) => ({ error }),
          )
        : null;
    const text = target?.remote
      ? await readClipboardPlainText().catch(() => "")
      : await readClipboardText(undefined, target ? (paths) => pathsText(paths, target) : undefined);
    if (target && !target.current()) return;
    if (text) {
      paste(text);
      return;
    }
    if (!target) return;
    if (images) {
      const result = await images;
      // WebKitGTK refuses this read. What is left is a clipboard the native reads found empty.
      if ("error" in result) throw linux ? new Error(tx("The clipboard has no text or image.")) : result.error;
      if (!target.current()) return;
      for (const item of result.items) {
        const mime = item.types.find(isMedia);
        if (mime) {
          // oxlint-disable-next-line no-await-in-loop -- the first clipboard item with a supported image type wins
          const image = await item.getType(mime);
          // oxlint-disable-next-line no-await-in-loop -- this one image is pasted, then the loop stops; later items are not read
          if (target.current()) await pasteMedia(image, target, paste);
          return;
        }
      }
    }
    const paths = await readClipboardText(undefined, target.remote ? undefined : (paths) => pathsText(paths, target));
    if (!target.current()) return;
    if (paths) paste(paths);
    else if (!images) throw new Error(tx("Clipboard image reading is unavailable."));
  } catch (error) {
    pasteError(error, target);
  }
}
