/**
 * "Automatically detect and analyze thread dumps copied to the clipboard outside of OpenIDEA" in the
 * Analyze Stack Trace dialog. The clipboard is compared between leaving the application and coming
 * back to it, so text copied inside it does not open by itself. Off by default: it reads the clipboard.
 */
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { hasDesktopClipboard } from "@/platform/clipboard";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { workbenchDocuments } from "@/ui/popupDocument";
import { toolWindowService } from "@/workbench/contributions";
import { addStackTrace, useStackTraces } from "./stackTrace";
import { isThreadDump } from "./threadDump/parse";

const ENABLED_KEY = "openidea.run.detectCopiedTraces";
/** Written by the window that looked at the clipboard, so that the other project windows don't. */
const CHECKED_KEY = "openidea.run.copiedTraceChecked";

/** Beyond this it is a log or data rather than a dump, and scanning it would delay the window. */
const MAX_LENGTH = 5_000_000;
/** No header or frame is longer; skipping such lines keeps minified data cheap to check. */
const MAX_LINE = 1000;
/** A shorter run of frames is likely a quote in a message or a comment. */
const MIN_FRAMES = 3;

const JVM_FRAME = /^\s*at [^\s()]+\((?:[^\s():]+\.(?:java|kt|kts|scala|groovy):\d+|Native Method|Unknown Source)\)/;
/** Every HotSpot version writes both; a log line may well have a `tid=` of its own. */
const DUMP_ATTRIBUTES = /\b(?:os_)?prio=.*\b[tn]id=/;

/** Every project window hears the activation; by then the focus has reached the one the user chose. */
const FOCUS_SETTLES_MS = 150;

export function detectsCopiedTraces(): boolean {
  try {
    return globalThis.localStorage?.getItem(ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setDetectsCopiedTraces(on: boolean) {
  try {
    if (on) globalThis.localStorage?.setItem(ENABLED_KEY, "1");
    else globalThis.localStorage?.removeItem(ENABLED_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** Whether `text` holds a JVM thread dump, or a stack trace with several frames in a row. */
export function looksLikeCopiedTrace(text: string): boolean {
  if (text.length > MAX_LENGTH) return false;
  let frames = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (!line) continue;
    if (line.length <= MAX_LINE && DUMP_ATTRIBUTES.test(line) && isThreadDump(line)) return true;
    frames = line.length <= MAX_LINE && JVM_FRAME.test(line) ? frames + 1 : 0;
    if (frames >= MIN_FRAMES) return true;
  }
  return false;
}

/** Only the native clipboard: a WebView asks the user to confirm each read. */
const readClipboard = () => call(commands.clipboardText()).catch(() => null);

/**
 * What tells one clipboard from another. Its text only on Linux, which has no change count: reading
 * the text asks the clipboard's owner, and one that does not answer would freeze the window (#10098).
 */
const clipboardMark = async () =>
  (await call(commands.clipboardChangeCount()).catch(() => null)) ?? (await readClipboard());

type Mark = Awaited<ReturnType<typeof clipboardMark>>;

export function watchCopiedTraces(): () => void {
  if (!hasDesktopClipboard()) return () => {};
  let live = true;
  /** The clipboard when the application was left; null while it is active. */
  let left: Promise<Mark> | null = null;
  /** The clipboard on the way out and on return, until a project window gets the focus. */
  let returned: Promise<[left: Mark, back: Mark]> | null = null;
  /** A clipboard tool can write the same text again, which is no new copy. */
  let opened = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const check = async () => {
    // Another window was activated: a project window looks at the clipboard once it is.
    if (!returned || !useProject.getState().project || !workbenchDocuments().some((doc) => doc.hasFocus())) return;
    const marks = returned;
    returned = null;
    try {
      localStorage.setItem(CHECKED_KEY, String(Date.now()));
    } catch {
      /* storage unavailable */
    }
    // With the dialog open the user is about to paste it there.
    if (!detectsCopiedTraces() || useStackTraces.getState().dialog !== null) return;
    const [before, back] = await marks;
    // The second comparison leaves out text copied inside before a project window got the focus.
    if (back === null || back === before || back !== (await clipboardMark())) return;
    const text = await readClipboard();
    if (!live || !text || text === opened || !looksLikeCopiedTrace(text)) return;
    opened = text;
    if (addStackTrace(text)) toolWindowService().show("run");
  };

  const onLeave = () => {
    clearTimeout(timer);
    returned = null;
    left = detectsCopiedTraces() ? clipboardMark() : null;
  };
  const onActivated = () => {
    if (left) {
      const before = left;
      left = null;
      returned = before.then(async (mark) => [mark, await clipboardMark()]);
    }
    if (!returned) return;
    clearTimeout(timer);
    timer = setTimeout(() => void check(), FOCUS_SETTLES_MS);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === CHECKED_KEY) returned = null;
  };

  const appWindow = getCurrentWebviewWindow();
  const listeners = [
    appWindow.listen("ide://application-deactivated", onLeave),
    appWindow.listen("ide://application-activated", onActivated),
  ];
  window.addEventListener("storage", onStorage);
  return () => {
    live = false;
    clearTimeout(timer);
    window.removeEventListener("storage", onStorage);
    for (const listener of listeners) void listener.then((unlisten) => unlisten());
  };
}
