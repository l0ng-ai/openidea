import type { ITerminalOptions, Terminal } from "@xterm/xterm";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";
import { isDarkBackground, readTerminalTheme } from "./theme";

export function windowsPtyOptions(): Pick<ITerminalOptions, "windowsPty" | "reflowCursorLine"> {
  const { os, windowsBuildNumber } = usePlatform.getState();
  // Remote PTYs must not inherit the desktop's Windows build or backend.
  if (os !== "windows" || useRemote.getState().session) return { reflowCursorLine: false };
  return {
    windowsPty: { backend: "conpty", buildNumber: windowsBuildNumber ?? undefined },
    // Modern ConPTY can leave the prompt untouched on resize and echo input with absolute cursor moves.
    reflowCursorLine: windowsBuildNumber !== null && windowsBuildNumber >= 21376,
  };
}

/** Restored terminals can be constructed before appInfo answers. */
export function watchWindowsPty(term: Terminal) {
  const unsubscribe = usePlatform.subscribe((next, previous) => {
    if (next.os !== previous.os || next.windowsBuildNumber !== previous.windowsBuildNumber) {
      const { windowsPty, reflowCursorLine } = windowsPtyOptions();
      term.options.windowsPty = windowsPty ?? {};
      term.options.reflowCursorLine = reflowCursorLine;
      term.options.theme = readTerminalTheme();
    }
  });
  return { dispose: unsubscribe };
}

/** The first Windows 11 build. */
const WINDOWS_11 = 22000;

/**
 * The line editor of Windows 10's PowerShell (PSReadLine before 2.0.3) draws the typed text on an explicit
 * ANSI black, the console's background there: black blocks on a light terminal (#15280). Such output gets
 * the terminal's own background instead. Dark themes draw that black like their background
 * (`blendConsoleBlack`), and a full-screen program keeps the colours it paints with.
 */
export function withoutConsoleBlack(term: Terminal, data: string): string {
  const { os, windowsBuildNumber } = usePlatform.getState();
  if (os !== "windows" || !windowsBuildNumber || windowsBuildNumber >= WINDOWS_11 || useRemote.getState().session)
    return data;
  if (term.buffer.active.type === "alternate" || isDarkBackground(term.options.theme?.background)) return data;
  // eslint-disable-next-line no-control-regex
  return data.replace(/\x1b\[([\d;]*)m/g, (sequence, list: string) => {
    if (!list.includes("40")) return sequence;
    const params = list.split(";");
    for (let i = 0; i < params.length; i++) {
      // `38;5;n` and `38;2;r;g;b`: the numbers after it are a colour.
      if (params[i] === "38" || params[i] === "48") i += params[i + 1] === "5" ? 2 : 4;
      else if (params[i] === "40") params[i] = "49";
    }
    return `\x1b[${params.join(";")}m`;
  });
}
