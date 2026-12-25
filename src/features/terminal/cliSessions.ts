/**
 * The PTY side of the terminal editor tabs (#2202): one `TerminalSession` per tab
 * key. A tab moved from the Terminal tool window brings its running session along;
 * a restored tab starts a login shell (so PATH, nvm and aliases apply) when asked.
 * Sessions outlive React: they belong to the tab, which reattaches the same xterm
 * host when it is shown again.
 */
import { editorService, maybeEditorService, notifyTabTitlesChanged } from "@/workbench/contributions";
import { workflowSettings } from "@/platform/workflowSettings";
import { APP_TITLE_MAX, CLI_KIND, programTitle, trimMiddle, useClis } from "./cli";
import { completionAlert, completionPrefs, raiseCompletionNotification, type CompletionInfo } from "./completion";
import { TerminalSession, type SessionSnapshot } from "./session";

const sessions = new Map<string, TerminalSession>();
const disposeListeners = new Set<(sessionKey: string) => void>();

/** Notifies listeners whenever a CLI editor session is disposed (including `kill = false`). */
export function onCliDisposed(listener: (sessionKey: string) => void): () => void {
  disposeListeners.add(listener);
  return () => disposeListeners.delete(listener);
}

export function cliSession(key: string): TerminalSession | undefined {
  return sessions.get(key);
}

/** Finds the editor tab key and session matching a session's own `session.key` (invariant across moves). */
export function cliEntryBySessionKey(sessionKey: string): { key: string; session: TerminalSession } | undefined {
  for (const [key, session] of sessions) {
    if (session.key === sessionKey) return { key, session };
  }
  return undefined;
}

function allCliSessions(): TerminalSession[] {
  return [...sessions.values()];
}

export function cliSessionForTerminalId(id: number, desktop = false): TerminalSession | undefined {
  return allCliSessions().find((s) => s.terminalId === id && !!s.desktopPty === desktop);
}

/** Session whose DOM contains `el` (the focused xterm of an editor tab). */
export function cliSessionFromElement(el: Element | null): TerminalSession | undefined {
  const host = el?.closest?.<HTMLElement>("[data-terminal-session]");
  const key = host?.dataset.terminalSession;
  // A moved session keeps the key it had in the tool window, so match the session's own.
  return key ? allCliSessions().find((s) => s.key === key) : undefined;
}

/** Whether `session` belongs to an editor tab (not to the Terminal tool window). */
export function isCliSession(session: TerminalSession): boolean {
  return allCliSessions().includes(session);
}

/** The part of the editor tab's label that the session decides. */
const shownTitle = (s: SessionSnapshot | undefined) => {
  const app = programTitle(s);
  return app && trimMiddle(app, APP_TITLE_MAX);
};

function onChange(key: string, snapshot: SessionSnapshot) {
  const shown = shownTitle(useClis.getState().sessions[key]);
  useClis.setState((s) => ({ sessions: { ...s.sessions, [key]: snapshot } }));
  if (shownTitle(snapshot) !== shown) notifyTabTitlesChanged();
}

/**
 * A shell-integration command finished in an editor tab (#3712): like a tool
 * window tab, it notifies when the tab cannot be seen — here, when it is not
 * the active editor tab of a focused window — and marks it until seen.
 */
function noteCliCompletion(key: string, info: CompletionInfo) {
  let watched = false;
  try {
    watched = document.hasFocus() && editorService().activeInput?.()?.key === key;
  } catch {
    /* no workbench */
  }
  const alert = completionAlert(completionPrefs(), info, watched);
  if (!alert) return;
  const snapshot = useClis.getState().sessions[key];
  sessions.get(key)?.markUnseenDone();
  raiseCompletionNotification(key, snapshot?.appTitle ?? snapshot?.title ?? "Terminal", alert, () => {
    void editorService().openInput(
      { kind: CLI_KIND, key, data: { name: snapshot?.appTitle ?? snapshot?.title ?? "Terminal" } },
      { focus: true },
    );
  });
}

/** The session of tab `key` ended: like a tool window tab, it closes unless its settings keep it (#12528). */
function closeEnded(key: string) {
  const session = sessions.get(key);
  if (!session || session.keepOpen || !workflowSettings().terminal.closeOnExit) return;
  void maybeEditorService()?.closeInput?.(key);
}

/** Tab `key` takes over `session`, a running tool window session (Move to Editor). */
export function adoptCli(key: string, session: TerminalSession) {
  sessions.set(key, session);
  session.rebind({
    onChange: (_, snapshot) => onChange(key, snapshot),
    onFocus() {},
    onExit: () => closeEnded(key),
    onCompletion: (_, info) => noteCliCompletion(key, info),
  });
}

/**
 * Starts tab `key`'s session in `cwd` (else `fallbackRoot`): a login shell that runs
 * `command` first (an empty command is a plain shell). Started tabs are returned as they are.
 */
export function startCli(key: string, cwd: string, command: string, fallbackRoot?: string): TerminalSession {
  const existing = sessions.get(key);
  if (existing) return existing;
  const session = new TerminalSession({
    key,
    cwd,
    fallbackRoot,
    onChange,
    onFocus() {},
    onExit: closeEnded,
    onCompletion: (_, info) => noteCliCompletion(key, info),
  });
  sessions.set(key, session);
  useClis.setState((s) => ({ sessions: { ...s.sessions, [key]: session.state } }));
  // Typed while the PTY is still starting: sent as the shell's first input.
  if (command) session.input(`${command}\r`);
  return session;
}

/** Reattaches a restored CLI editor tab to `terminalId` if it is still running on the remote server. */
export async function reattachCli(
  key: string,
  terminalId: number,
  cwd: string,
  fallbackRoot?: string,
  attachDesktopPty = false,
): Promise<boolean> {
  if (sessions.has(key)) return true;
  const session = new TerminalSession({
    key,
    cwd,
    fallbackRoot,
    attachTerminalId: terminalId,
    attachDesktopPty,
    onlyAttach: true,
    onChange,
    onFocus() {},
    onExit: closeEnded,
    onCompletion: (_, info) => noteCliCompletion(key, info),
  });
  sessions.set(key, session);
  useClis.setState((s) => ({ sessions: { ...s.sessions, [key]: session.state } }));
  await session.start();
  if (session.state.status !== "running") {
    disposeCli(key, false);
    return false;
  }
  return true;
}

/** Hands back tab `key`'s live session without ending its PTY (Move to Terminal). */
export function detachCli(key: string): TerminalSession | undefined {
  const session = sessions.get(key);
  if (!session) return undefined;
  sessions.delete(key);
  useClis.setState((s) => {
    const next = { ...s.sessions };
    delete next[key];
    return { sessions: next };
  });
  return session;
}

/** Ends the session of a closed tab. */
export function disposeCli(key: string, kill = true) {
  const session = sessions.get(key);
  session?.dispose(kill);
  sessions.delete(key);
  if (session) for (const fn of disposeListeners) fn(session.key);
  useClis.setState((s) => {
    const sessions = { ...s.sessions };
    delete sessions[key];
    return { sessions };
  });
}

/** The project switched: the tabs are closed by the editor without `onClose`, so end the sessions here. */
export function disposeAllClis(kill = true) {
  const disposed = [...sessions.values()];
  sessions.clear();
  for (const session of disposed) {
    session.dispose(kill);
    for (const fn of disposeListeners) fn(session.key);
  }
  useClis.setState({ sessions: {} });
}

/**
 * Whether tab `key` is busy (closing it would end a running CLI). A shell-integration
 * report is known without asking; otherwise the backend judges the PTY, which may wait.
 */
export function cliBusy(key: string): boolean | Promise<boolean> {
  const session = sessions.get(key);
  if (!session || session.state.status !== "running") return false;
  return session.state.commandRunning || session.isBusy();
}

export function applySettingsToClis() {
  const t = workflowSettings().terminal;
  for (const session of sessions.values()) session.applySettings(t);
}

export function applyThemeToClis() {
  for (const session of sessions.values()) session.applyTheme();
}
