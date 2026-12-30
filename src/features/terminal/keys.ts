/**
 * Terminal keyboard handling that must run before the IDE keymap dispatcher
 * (IDEA's "Override IDE shortcuts"): Ctrl+letter goes to the shell (Ctrl+R
 * reverse search, Ctrl+D EOF…), Shift+Enter as Esc+Return, plus the macOS
 * conveniences ⌘C / ⌘V / ⌘K / ⌘W, ⌘F (find) and ⌘/⌥ arrow navigation, and
 * Ctrl+Shift+C / V (copy / paste on Windows and Linux, where Ctrl+C also
 * copies a selection and otherwise interrupts the shell).
 *
 * With "Override IDE shortcuts" on, a Ctrl or Escape stroke still reaches the IDE when the
 * keymap binds it to one of IDEA's terminal-allowed actions (Find Action, Go to
 * File…).
 *
 * Registered on `window` in the capture phase during feature activation, i.e.
 * before `installKeyboardDispatcher`, so `stopImmediatePropagation` keeps the
 * dispatcher from seeing these strokes. Until the terminal runtime has loaded
 * there is no terminal, so there is nothing to handle.
 */
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { effectiveBindings, isMacHost, letterOf, limitKeyActions, registerKeyClaim, strokeOf } from "@/platform/keymap";
import { workflowSettings } from "@/platform/workflowSettings";
import { terminalRuntime } from "./loader";
import { isImeKey } from "@/platform/ime";
import { usePlatform } from "@/platform/platformInfo";

const RUN_COMMAND = "terminal.runHighlightedCommand";
const BASIC_COMPLETION = "code.completion";

export type TerminalKeyResult =
  | { kind: "send"; data: string }
  | { kind: "copy" }
  | { kind: "paste" }
  | { kind: "clear" }
  | { kind: "close" }
  | { kind: "find" }
  | { kind: "clearSelection" }
  | { kind: "pass" };

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * Maps a key event in a terminal to what the terminal should do with it. `mouseTracking`: the
 * program running reports mouse events (Claude Code, vim, htop), so a selection may be its own.
 */
export function terminalKeyAction(e: KeyLike, hasSelection: boolean, mouseTracking = false): TerminalKeyResult {
  const { metaKey: meta, ctrlKey: ctrl, altKey: alt, shiftKey: shift } = e;
  if (meta && !ctrl && !alt) {
    const k = e.key.toLowerCase();
    if (k === "c" && !shift) return hasSelection ? { kind: "copy" } : { kind: "pass" };
    if (k === "v" && !shift) return { kind: "paste" };
    if (k === "k" && !shift) return { kind: "clear" };
    if (k === "w" && !shift) return { kind: "close" };
    if (k === "f" && !shift) return { kind: "find" };
    if (e.key === "ArrowLeft") return { kind: "send", data: "\x01" };
    if (e.key === "ArrowRight") return { kind: "send", data: "\x05" };
    if (e.key === "Backspace") return { kind: "send", data: "\x15" };
    return { kind: "pass" };
  }
  if (alt && !ctrl && !meta && !shift) {
    if (e.key === "ArrowLeft") return { kind: "send", data: "\x1bb" };
    if (e.key === "ArrowRight") return { kind: "send", data: "\x1bf" };
    if (e.key === "Backspace") return { kind: "send", data: "\x17" };
    return { kind: "pass" };
  }
  const letter = letterOf(e);
  if (ctrl && !meta && !alt && letter === "C" && hasSelection && !isMacHost()) return { kind: "copy" };
  // Windows terminals paste on plain Ctrl+V; elsewhere it stays ^V (the shell's quoted-insert).
  if (ctrl && !shift && !meta && !alt && letter === "V" && usePlatform.getState().os === "windows") {
    return { kind: "paste" };
  }
  if (ctrl && shift && !meta && !alt) {
    if (letter === "C") {
      if (hasSelection) return { kind: "copy" };
      // A program tracking the mouse keeps its own selection and copies it on ^C (Claude Code's
      // "ctrl+c to copy"); Konsole likewise hands Ctrl+Shift+C over as ^C when it has none.
      return mouseTracking ? { kind: "send", data: "\x03" } : { kind: "pass" };
    }
    if (letter === "V") return { kind: "paste" };
    // New Tab on Windows / Linux (IDEA keymap); plain Ctrl+T still reaches the shell.
    if (letter === "T") return { kind: "pass" };
  }
  if (ctrl && !meta && !alt) {
    // The letter the key types, so Shift doesn't change the control code and AZERTY's Ctrl+Z is ^Z, not ^W.
    if (letter) return { kind: "send", data: String.fromCharCode(letter.charCodeAt(0) - 64) };
    if (e.code === "BracketLeft") return { kind: "send", data: "\x1b" };
    if (e.code === "Backslash") return { kind: "send", data: "\x1c" };
    if (e.code === "BracketRight") return { kind: "send", data: "\x1d" };
    if (e.code === "Space") return { kind: "send", data: "\x00" };
    return { kind: "pass" };
  }
  // Alt+Enter's Esc+Return, which Claude Code and similar TUIs take as a newline rather than
  // submit; Claude Code's /terminal-setup binds the same in VS Code, Zed and Alacritty.
  if (shift && !meta && !ctrl && !alt && e.key === "Enter") return { kind: "send", data: "\x1b\r" };
  if (!meta && !ctrl && !alt && e.key === "Escape") {
    // IDEA's Terminal.Escape: a selection is cleared first.
    return hasSelection && !shift ? { kind: "clearSelection" } : { kind: "send", data: "\x1b" };
  }
  return { kind: "pass" };
}

/**
 * Actions whose shortcuts the terminal leaves to the IDE (the same set
 * IDEA allows). Next/Previous
 * Tab are left out as on Windows/Linux, where the shell needs those keys.
 */
const ALLOWED_ACTION_IDS = new Set([
  "toolwindow.terminal",
  "toolwindow.project",
  "toolwindow.bookmarks",
  "toolwindow.find",
  "toolwindow.run",
  "toolwindow.debug",
  "toolwindow.problems",
  "toolwindow.structure",
  "toolwindow.services",
  "toolwindow.commit",
  "toolwindow.git",
  "toolwindow.hideActive",
  "toolwindow.hideAll",
  "toolwindow.maximize",
  "window.maximizeActiveView",
  "window.next",
  "window.previous",
  "navigate.showBookmarks",
  "find.inPath",
  "navigate.findAction",
  "navigate.gotoFile",
  "navigate.gotoClass",
  "navigate.gotoSymbol",
  "vcs.push",
  "file.settings",
  "navigate.recentFiles",
  "navigate.switcher",
  "navigate.switcherBack",
  "terminal.new",
  "terminal.newInEditor",
  "terminal.find",
  "tool.pasteFromHistory",
  "terminal.clear",
  "terminal.closeSession",
  "terminal.splitRight",
  "terminal.splitDown",
  "editor.nextTab",
  "editor.prevTab",
]);

/** Next / Previous Tab keys a shell uses to move the cursor by a word (Windows and Linux bind them). */
const SHELL_WORD_KEYS = new Set(["Alt+Left", "Alt+Right"]);

/** Whether action `id` may take `stroke` from the terminal. */
export function isAllowedIdeAction(id: string, stroke: string, inEditorTab = false): boolean {
  if (id === "terminal.newInEditor" && !inEditorTab) return false;
  if (id === "terminal.new" && inEditorTab) return false;
  // Ctrl+E stays with the shell (end of line), as in IDEA.
  if (id === "navigate.recentFiles" && stroke === "Ctrl+E") return false;
  if ((id === "editor.nextTab" || id === "editor.prevTab") && SHELL_WORD_KEYS.has(stroke)) return false;
  return ALLOWED_ACTION_IDS.has(id);
}

/** Whether `stroke` starts a binding of an allowed action. */
export function isAllowedIdeShortcut(
  stroke: string,
  bindings: ReadonlyArray<readonly [string, string]>,
  inEditorTab = false,
): boolean {
  return bindings.some(
    ([binding, id]) =>
      (binding === stroke || binding.startsWith(`${stroke} `)) && isAllowedIdeAction(id, stroke, inEditorTab),
  );
}

export function installTerminalKeys(target: Window = window): () => void {
  // Embedded terminals and sessions with shortcut overrides disabled still own copy/interrupt.
  const releaseCopyClaim = registerKeyClaim(
    (e, stroke) =>
      !!((e.composedPath()[0] ?? e.target) as Element | null)?.closest?.(".xterm") &&
      ["Ctrl+C", "Ctrl+Insert", "Ctrl+Shift+C", "Meta+C"].includes(stroke),
  );
  const onKeyDown = (e: KeyboardEvent) => {
    const rt = terminalRuntime();
    if (isImeKey(e) || !rt) return;
    // The terminal find bar: Escape closes it (instead of "focus editor"), ⌘F reselects the query.
    if ((e.target as Element | null)?.closest?.("[data-terminal-find]")) {
      const plain = !e.ctrlKey && !e.altKey && !e.shiftKey;
      if (plain && !e.metaKey && e.key === "Escape") rt.closeTerminalFind();
      else if (plain && e.metaKey && e.key.toLowerCase() === "f")
        rt.openTerminalFind(rt.useTerminalFind.getState().target);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    // Terminal editor tabs (#2202) are sessions of their own: the same strokes reach their shell.
    const session =
      rt.sessionFromElement(e.target as Element | null) ?? rt.cliSessionFromElement(e.target as Element | null);
    if (!session) return;
    const inEditorTab = rt.isCliSession(session);
    // Run Highlighted Command takes its key (⌘↩) only with a recognised command typed; otherwise
    // the key reaches the shell or program as before. Set here, just before the keymap looks.
    const stroke = strokeOf(e);
    const boundTo = (action: string) => effectiveBindings().some(([b, id]) => id === action && b === stroke);
    if (stroke && boundTo(RUN_COMMAND)) setContext("terminalCommandRecognised", session.hasRecognisedCommand);
    // The completion popup's keys, while it is open; the shell's otherwise.
    const plainKey = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
    if (
      (plainKey && session.completion.key(e.key)) ||
      (stroke && boundTo(BASIC_COMPLETION) && session.completion.open())
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const action = terminalKeyAction(e, session.hasSelection, session.tracksMouse);
    // "Override IDE shortcuts" off: Ctrl+key and Escape reach the IDE keymap first;
    // keys it doesn't bind still get to xterm through its own key handling.
    const t = workflowSettings().terminal;
    if (action.kind === "send" && (e.ctrlKey || e.key === "Escape") && !t.overrideIdeShortcuts) return;
    // With the override on, every key the terminal hands to the IDE limits what runs
    // there: Ctrl/Escape strokes the shell would otherwise take, and passed-through
    // ones alike — New Tab's Ctrl+Shift+T is a pass, and un-limited it would run
    // whatever else shares the key (a user's Reopen Closed Tab) instead (#8651).
    const toIde = action.kind === "pass" || (action.kind === "send" && (e.ctrlKey || e.key === "Escape"));
    if (t.overrideIdeShortcuts && toIde) {
      if (stroke && isAllowedIdeShortcut(stroke, effectiveBindings(), inEditorTab)) {
        // Only the allowed action runs: another one sharing the key (a user's binding of
        // Reopen Closed Tab on New Tab's Ctrl+Shift+T) stays out of the terminal, as in IDEA.
        limitKeyActions(e, (id) => isAllowedIdeAction(id, stroke, inEditorTab));
        return;
      }
    }
    // "Move focus to the Editor with Escape": the IDE keymap's Escape (Focus Editor) runs instead.
    if (action.kind === "send" && e.key === "Escape" && t.escapeToEditor) return;
    // An editor tab's session: its Close and Find go back to the IDE keymap.
    switch (action.kind) {
      case "pass":
        return;
      case "paste":
        // Let the native paste reach xterm's textarea; only keep the IDE keymap out.
        e.stopImmediatePropagation();
        return;
      case "send":
        session.send(action.data);
        break;
      case "copy":
        session.copySelection();
        break;
      case "clearSelection":
        session.clearSelection();
        break;
      case "clear":
        session.clear();
        break;
      case "close":
        if (inEditorTab) return;
        void executeAction("terminal.closeSession");
        break;
      case "find":
        // A terminal editor tab searches its own session, without the tool window.
        if (inEditorTab) rt.openTerminalFind(session);
        else void executeAction("terminal.find");
        break;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => {
    releaseCopyClaim();
    target.removeEventListener("keydown", onKeyDown, true);
  };
}
