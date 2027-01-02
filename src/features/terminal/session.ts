/**
 * One terminal session: an xterm.js instance bound to a backend PTY. The xterm
 * lives in a detached host element owned by the session (not by React), so a
 * session survives its tool window being hidden or its pane being re-mounted.
 */
import { writeClipboardText } from "@/platform/clipboard";
import { noteCopySource } from "@/platform/clipboardSource";
import { recordClipboard } from "@/editor/core/clipboardHistory";
import { openToolPasteHistory, registerToolPasteHistory } from "@/editor/core/view/PasteHistoryDialog";
import type { Terminal, IDecoration, IDisposable, ILink, ILinkHandler, IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import screenCss from "./sessionScreen.css?inline";
import { Channel } from "@tauri-apps/api/core";
import {
  call,
  callDesktop,
  commands,
  isTauri,
  type TerminalAttach,
  type TerminalId,
  type TerminalSessionInfo,
} from "@/platform/ipc";
import type { TerminalSuggestion } from "@/bindings";
import { openExternalUrl } from "@/platform/openUrl";
import { tx } from "@/platform/i18n";
import {
  editorService,
  notifications,
  registerFontZoomSurface,
  type TerminalCommandContext,
} from "@/workbench/contributions";
import { OutputActivity } from "./activity";
import { fitScheduler, settledResize } from "./fit";
import { OutputGate, type TerminalMaxFps } from "./outputGate";
import { osc7Directory } from "./osc7";
import { watchWindowsPty, windowsPtyOptions, withoutConsoleBlack } from "./windowsPty";
import { installTerminalDrop } from "./drop";
import { isHomePath, terminalHome } from "./home";
import { installDomRowCache } from "./domRowCache";
import { installLinkHighlights, xtermLinksAt, type LinkHighlightController } from "./linkHighlights";
import { installModifierPathLinks, type ModifierPathLinksController } from "./pathLinks";
import {
  installSmartCommands,
  recognised,
  runRecognised,
  smartCommandsEnabled,
  typedCommand,
  type PromptEnd,
  type SmartCommandController,
} from "./smartCommands";
import { CommandCompletion } from "./commandCompletion";
import {
  parsePowerShellCompletion,
  POWERSHELL_COMPLETION_KEYS,
  POWERSHELL_COMPLETION_MARK,
  type ShellCompletion,
} from "./powershellCompletion";
import type { TypedWord } from "./commandLine";
import { dialectOf } from "./quote";
import { installTerminalPaste, pasteIntoTerminal, pasteTerminalClipboard } from "./paste";
import { ImeCommitGate } from "./imeCommit";
import { installImeAnchor } from "./imeAnchor";
import { ownTerminalInput } from "./imeInput";
import { resolvePath, type TerminalLink } from "./links";
import { parseShellCommand } from "@/platform/commandLine";
import { useProject } from "@/platform/project";
import { commandSession } from "@/platform/hostCommands";
import { hostOs, useRemote } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import { workflowSettings, type CompletionPopupMode, type TerminalSettingsValid } from "@/platform/workflowSettings";
import { editorPrefs } from "@/platform/editorSettings";
import { playTerminalBell } from "@/platform/sound";
import type { CompletionInfo } from "./completion";
import { installOsc52 } from "./osc52";
import {
  readLinkColor,
  readSearchDecorations,
  readTerminalTheme,
  remeasureWhenFontsLoad,
  terminalFont,
  type EditorFont,
  type TerminalFontSettings,
  MIN_CONTRAST_RATIO,
} from "./theme";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { createXterm } from "./xterm";

export const ACTIVE_SEARCH_DECORATION_CLASS = "xterm-find-active-result-decoration";

export interface TerminalSearchOptions {
  caseSensitive: boolean;
  regex: boolean;
  wholeWord: boolean;
}

export interface TerminalSearchResult {
  /** -1 when the active match is unknown (more matches than the highlight limit). */
  index: number;
  count: number;
}

export type SessionStatus = "idle" | "starting" | "running" | "exited" | "error";

export interface SessionSnapshot {
  status: SessionStatus;
  exitCode: number | null;
  /** Live or pending backend PTY id, when one exists. */
  terminalId?: TerminalId | null;
  /** Shell name reported by the backend (`zsh`). */
  title: string;
  /** Window title set by the running program (OSC 0/2), null when unset or blank. */
  appTitle: string | null;
  /** A command is running (shell integration's OSC 133 C … D), or the session runs a non-shell program. */
  commandRunning: boolean;
  /** An SSH connection's shell: its titles come from the remote host. */
  ssh?: boolean;
  /**
   * The running program's own progress report (OSC 9;4, #3831): "active" while it
   * shows itself as working, "cleared" once it reports being done, null while it
   * has said nothing. An interactive CLI is one command from OSC 133's point of
   * view, so only its own report separates working from waiting for input.
   */
  progress: "active" | "cleared" | null;
  /**
   * The running command is at work (#3831): as its progress report says; without
   * one, always for a plain command, and for an interactive program (an agent
   * CLI, a REPL, an editor) only while it keeps producing output, not while it
   * waits for input.
   */
  working: boolean;
  /** Current directory (initial cwd, updated by OSC 7). */
  cwd: string;
  /**
   * A finished command has not been seen yet (#3712): the tab shows a dot
   * until it is focused or opened from its notification.
   */
  unseenDone: boolean;
}

export interface SessionOptions {
  key: string;
  cwd: string;
  onChange: (key: string, snapshot: SessionSnapshot) => void;
  onFocus: (key: string) => void;
  /** The shell exited (after the exit message was printed). */
  onExit?: (key: string) => void;
  /**
   * A shell-integration command finished (OSC 133 D): how long it ran, its
   * exit status, and whether it was stopped with Ctrl-C (#3712).
   */
  onCompletion?: (key: string, info: CompletionInfo) => void;
  /**
   * Run this program instead of the configured shell (e.g. `docker exec -it <id> sh`).
   * `shell`: it is a shell (a predefined session), so shell integration still applies.
   */
  command?: {
    program: string;
    args: string[];
    shell?: boolean;
    /**
     * The tab stays when the program ends, whatever "Close session when it ends" says: a
     * program that prints and exits (`php artisan about`) would otherwise take its output with it.
     */
    keepOpen?: boolean;
    env?: Record<string, string>;
    ssh?: boolean;
    spawn?: (cols: number, rows: number, output: Channel<string>) => Promise<import("@/bindings").TerminalInfo>;
    onExit?: (status: number | null, closed: boolean) => void;
    /**
     * The spawn opened the PTY in the desktop process (an SSH session: `ssh_open_terminal` is
     * a desktop command). Even in a remote window the PTY's input, resize and close then go
     * to the desktop (#9993), not to the remote server's terminal with the same id.
     */
    desktopPty?: boolean;
  };
  /**
   * Restored tabs only: the project root, used when `cwd` no longer exists
   * (deleted since the last run, see `resolveStartCwd`).
   */
  fallbackRoot?: string;
  /** Existing backend PTY id to reattach to before falling back to spawning a fresh shell. */
  attachTerminalId?: TerminalId | null;
  attachDesktopPty?: boolean;
  /** Do not spawn a fresh shell if `attachTerminalId` is no longer running (CLI editor tabs). */
  onlyAttach?: boolean;
}

/** Mouse-tracking DEC private modes (X10, normal, button, any-event, encodings). */
const MOUSE_MODES = new Set([9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016]);
/** Bracketed paste and the alternate screen: DEC private modes of a program that reads the keyboard itself. */
const INPUT_MODES = new Set([47, 1047, 1049, 2004]);
const CLEAR_SCROLLBACK_MARKER = "\x1b]133;OpenIDEA;ClearScrollback\x07";
/** Shell integration binds this key to clearing the command line, in emacs and vi modes alike. */
const CLEAR_LINE_KEY = "\x1b[9999~";
/** `OSC 133;OpenIDEA;Env;NAME=value` at each prompt: the shell's `PATH` and Python environment. */
const ENV_MARK = "OpenIDEA;Env;";
/** `OSC 133;OpenIDEA;History;<shell>;<file>` at each prompt; no file when the shell keeps no history. */
const HISTORY_MARK = "OpenIDEA;History;";
/** `OSC 133;OpenIDEA;Cwd;<folder>` at each prompt of cmd, which cannot write OSC 7's URL. */
const CWD_MARK = "OpenIDEA;Cwd;";
/** Windows PowerShell 5.1 takes most of a second to list its commands the first time. */
const POWERSHELL_REPLY_MS = 3000;
const REPORTED_ENV = new Set(["PATH", "VIRTUAL_ENV", "CONDA_PREFIX"]);

/** The terminal font for `t`, resolved against the current editor font (also used by embedded terminals). */
export function fontFor(t: TerminalFontSettings) {
  const e = useProject.getState().settings?.editor as EditorFont | undefined;
  return terminalFont(t, { ...e, fallbackFont: editorPrefs().fallbackFont });
}

const CURSOR: Record<TerminalSettingsValid["cursorShape"], "block" | "underline" | "bar"> = {
  block: "block",
  underline: "underline",
  bar: "bar",
};

const RESTART_HINT = "\x1b[2mPress Enter to restart\x1b[0m";

export async function openExternal(url: string, allowHandlers = false) {
  try {
    await openExternalUrl(url, allowHandlers ? { allowHandlers: true } : undefined);
  } catch (e) {
    notifications().notify({ level: "error", title: "Cannot open link", body: String(e) });
  }
}

/**
 * OSC 8 hyperlinks (`claude` / `gh` login links…): open in the system browser by default so
 * sign-in links never reach plugin URL handlers.
 * xterm's default confirms with `window.confirm` and then calls `window.open`,
 * which does nothing in the app's webview.
 */
export function createLinkHandler(allowHandlers = false): ILinkHandler {
  return {
    activate: (event, uri) => {
      event.preventDefault();
      if (/^https?:\/\//i.test(uri)) void openExternal(uri, allowHandlers);
    },
  };
}

export const LINK_HANDLER: ILinkHandler = createLinkHandler(false);

export async function openFileLink(link: Extract<TerminalLink, { kind: "file" }>, cwd: string) {
  const selection = link.line ? { line: link.line - 1, col: Math.max(0, (link.col ?? 1) - 1) } : undefined;
  const home = isHomePath(link.path) ? await terminalHome() : null;
  const path = resolvePath(link.path, cwd, home);
  const rel = link.path.replace(/\\/g, "/");
  const name = rel.split("/").pop() ?? rel;
  try {
    const slash = path.lastIndexOf("/");
    const entries = await call(commands.fsReadDir(slash > 0 ? path.slice(0, slash) : "/"));
    if (entries.some((e) => e.name === name && e.kind !== "dir")) {
      await editorService().openFile(path, { selection, focus: true });
      return;
    }
  } catch {
    /* fall back to a project-wide lookup */
  }
  // The basename alone is ambiguous (`a/x.ts` vs `b/x.ts`): rank the link's
  // directory part too and verify the hit actually sits on that path, settling
  // for a basename match only when the link names no directory.
  for (const q of rel === name ? [name] : [rel, name]) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the full path is tried before the basename; a hit here stops the search
      const hits = await call(commands.findFiles(q, 5));
      const hit = hits.find((h) => h.relPath === q || h.relPath.endsWith(`/${q}`));
      if (hit) {
        // oxlint-disable-next-line no-await-in-loop -- opens the first matching hit, then stops; later candidates are not searched
        await editorService().openFile(hit.path, { selection, focus: true });
        return;
      }
    } catch {
      /* ignore */
    }
  }
  notifications().notify({ level: "warning", title: "File not found", body: link.path });
}

/**
 * A tab restored from the last session may remember a directory that has since
 * been deleted. The backend would silently start such a shell in $HOME; when a
 * `fallbackRoot` (the project root) is given, start there instead.
 */
export async function resolveStartCwd(cwd: string, fallbackRoot: string | undefined): Promise<string> {
  if (!fallbackRoot || cwd === fallbackRoot) return cwd;
  try {
    if ((await call(commands.fsEntryKind(cwd))) === "dir") return cwd;
  } catch {
    /* deleted or unreachable */
  }
  return fallbackRoot;
}

/** The parts of xterm's internal decoration service {@link removeDecorationsByReference} relies on. */
interface DecorationService {
  _decorations: { _array: IDecoration[]; delete(decoration: IDecoration): boolean; _flushCleanupDeleted(): void };
  _lineCache: { _decorationsByLine: Map<number, IDecoration[]> };
}

/**
 * Makes xterm find a disposed decoration by reference when its lookup by marker line misses. The list is
 * sorted by that line, but a disposed marker's line turns -1: erasing the screen (`clear`) disposes the
 * markers first, and the search addon disposes one while its decoration's deletion is still pending
 * (#8547). The missed decoration kept colouring whatever was printed on its row next (#12283).
 */
function removeDecorationsByReference(term: Terminal) {
  const service = (term as unknown as { _core?: { _decorationService?: Partial<DecorationService> } })._core
    ?._decorationService;
  const list = service?._decorations;
  const byLine = service?._lineCache?._decorationsByLine;
  if (!list?._flushCleanupDeleted || !list._array || !byLine) return;
  const remove = list.delete.bind(list);
  list.delete = (decoration) => {
    let removed = remove(decoration);
    // Flush each deletion while its marker still has its line.
    list._flushCleanupDeleted();
    const index = removed ? -1 : list._array.indexOf(decoration);
    if (index >= 0) {
      list._array.splice(index, 1);
      removed = true;
    }
    // The row xterm filed it under can be out of date too, after lines were inserted or deleted.
    for (const [line, row] of byLine) {
      const at = row.indexOf(decoration);
      if (at >= 0) row.splice(at, 1);
      if (!row.length) byLine.delete(line);
    }
    return removed;
  };
}

/**
 * What disposing a session does to its PTY: `true` ends it, `false` leaves it running (a remote
 * daemon's, reattached later), `"release"` hands it to the project's other windows when the
 * project stays open in one (a desktop and a paired phone), else ends it.
 */
export type Dispose = boolean | "release";

/** `desktop`: the PTY lives in the desktop process (an SSH session), not the remote server (#9993). */
function endPty(id: number, how: Dispose, desktop = false) {
  if (how === "release") {
    void (desktop ? callDesktop("term_release", { id }).catch(() => {}) : commands.termRelease(id));
  } else if (how) {
    void (desktop ? callDesktop("term_kill", { id }).catch(() => {}) : commands.termKill(id));
  }
}

export interface TerminalFontZoomState {
  size: number;
  offset: number;
}

let activeTerminalZoomIndicator: { session: TerminalSession; dismiss: () => void } | null = null;

export class TerminalSession {
  readonly key: string;
  readonly host: HTMLDivElement;
  readonly term: Terminal;
  private readonly fit = new FitAddon();
  private readonly searchAddon = new SearchAddon({ highlightLimit: 2000 });
  private searchDecorations: ISearchOptions["decorations"] | null = null;
  private readonly searchListeners = new Set<(r: TerminalSearchResult) => void>();
  private readonly fontZoomListeners = new Set<(zoom: TerminalFontZoomState | null) => void>();
  private selectingSearchMatch = false;
  private searchSelection = false;
  private readonly linkHighlights: LinkHighlightController;
  private readonly pathLinks: ModifierPathLinksController;
  private readonly smartCommands: SmartCommandController;
  readonly completion: CommandCompletion;
  /** Where the command being typed starts (OSC 133 B), until it runs (C). */
  private promptEnd: PromptEnd | null = null;
  /** The shell's `PATH`, `VIRTUAL_ENV` and `CONDA_PREFIX`, as shell integration reports them. */
  private shellEnv: Record<string, string> = {};
  private historySource = "";
  private powershellReply: ((data: string) => void) | null = null;
  private opts: SessionOptions;
  /** The PTY was spawned by the desktop process (an SSH session): its controls bypass remote routing. */
  get desktopPty() {
    return this.opts.command?.desktopPty === true || this.opts.attachDesktopPty === true;
  }
  /** The tab stays when the program ends (`command.keepOpen`). */
  get keepOpen() {
    return this.opts.command?.keepOpen === true;
  }
  private snapshot: SessionSnapshot;
  private ptyId: TerminalId | null = null;
  private opened = false;
  /** `focus()` arrived before the textarea existed (the pane is focused while xterm is still closed). */
  private pendingFocus = false;
  /** What had focus when `pendingFocus` was set: a later move elsewhere cancels it. */
  private pendingFocusFrom: Element | null = null;
  /** Bounds retries when the pane has no box yet, or xterm cannot measure a cell. */
  private fitAttempts = 0;
  private disposed = false;
  /** What disposing does to the PTY: end it, leave it running, or release it ([`Dispose`]). */
  private onDispose: Dispose = true;
  private disposables: IDisposable[] = [];
  private resizeObserver: ResizeObserver | null = null;
  private readonly fitter = fitScheduler(() => this.doFit());
  private readonly ptyResize = settledResize((cols, rows) => this.resizePty(cols, rows));
  /** Keystrokes typed while the PTY is still starting; sent as soon as it exists. */
  private pendingInput = "";
  /**
   * Input typed while a write is in flight, sent as one write when it settles: concurrent
   * writes have no order (the web server runs each request as its own task), so a fast burst
   * could reach the shell scrambled and run as another command (#9346).
   */
  private queuedWrite: { pty: TerminalId; data: string } | null = null;
  private writing = false;
  private outputTail = "";
  private readonly outputGate = new OutputGate({
    maxFps: () => workflowSettings().terminal.maxFps as TerminalMaxFps,
    hidden: () => typeof document !== "undefined" && document.hidden,
    write: (data) => this.term.write(withoutConsoleBlack(this.term, data)),
  });
  private lastSize = { cols: 0, rows: 0 };
  /** Per-tab font size offset (px) relative to `workflowSettings().terminal.fontSize`. */
  private fontZoom = 0;
  /** Kept while a shell-integration command runs, for its completion time (#3712). */
  private commandStartedAt: number | null = null;
  /** Ctrl-C was typed while the current command ran: it was stopped, not finished. */
  private commandInterrupted = false;
  private readonly activity = new OutputActivity();
  private activityTimer: ReturnType<typeof setTimeout> | null = null;
  /** Input modes the running command asked for; see `interactive`. */
  private readonly inputModes = new Set<number>();
  /** Bumped on restart so late output from a previous PTY is ignored. */
  private generation = 0;
  /** WebKitGTK delivers one IME commit' worth of text more than once; see `ImeCommitGate`. */
  private readonly ime = new ImeCommitGate(() => {
    if (this.term.textarea) this.term.textarea.value = "";
  });

  /**
   * Hands the session to another owner (a terminal tab moved to the editor): its
   * snapshots, focus and exit go there from now on. The PTY keeps running.
   */
  rebind(owner: Pick<SessionOptions, "onChange" | "onFocus" | "onExit" | "onCompletion">) {
    this.opts = { ...this.opts, ...owner, onExit: owner.onExit };
    this.opts.onChange(this.key, this.snapshot);
  }

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.key = opts.key;
    this.snapshot = {
      status: "idle",
      exitCode: null,
      terminalId: opts.attachTerminalId ?? null,
      title: "Local",
      appTitle: null,
      commandRunning: false,
      progress: null,
      working: false,
      cwd: opts.cwd,
      unseenDone: false,
    };
    this.host = document.createElement("div");
    this.host.className = "openidea-terminal-host";
    this.host.dataset.terminalSession = opts.key;
    this.host.style.width = "100%";
    this.host.style.height = "100%";
    // A focused terminal is this element to the page (its input is in the shadow root), so this is
    // what popups and dialogs focus again when they close.
    this.host.focus = () => this.focus();

    const settings = workflowSettings().terminal;
    const font = fontFor(settings);
    this.term = createXterm({
      ...windowsPtyOptions(),
      fontFamily: font.family,
      fontSize: font.size,
      lineHeight: font.lineHeight,
      letterSpacing: font.letterSpacing,
      fontWeight: font.weight,
      fontWeightBold: font.boldWeight,
      cursorBlink: settings.cursorBlink,
      cursorStyle: CURSOR[settings.cursorShape],
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      scrollback: 10_000,
      macOptionIsMeta: settings.optionAsMeta,
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
      drawBoldTextInBrightColors: false,
      minimumContrastRatio: MIN_CONTRAST_RATIO,
      smoothScrollDuration: 0,
      // Same width as the IDE's scrollbars (global.css); the slider is styled to match in xtermInput.css.
      scrollbar: { width: 10 },
      theme: readTerminalTheme(),
      linkHandler: LINK_HANDLER,
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.searchAddon);
    // Inline images (Sixel, iTerm2 and Kitty graphics), as fastfetch, chafa or imgcat print them.
    this.term.loadAddon(new ImageAddon({ sixelSupport: true, iipSupport: true, kittySupport: true }));
    // Promote active search decorations to the top layer so xterm's DOM renderer
    // keeps activeMatchBackground above `.xterm-selection` when FindBar holds focus.
    const registerDecoration = this.term.registerDecoration.bind(this.term);
    removeDecorationsByReference(this.term);
    this.term.registerDecoration = (options) => {
      const active = this.searchDecorations?.activeMatchBackground;
      const isActive = !!active && options.backgroundColor?.toLowerCase() === active.toLowerCase();
      const d = registerDecoration(isActive ? { ...options, layer: "top" } : options);
      if (d && isActive) d.onRender((el) => el.classList.add(ACTIVE_SEARCH_DECORATION_CLASS));
      return d;
    };
    const runSearch =
      <T extends unknown[]>(fn: (...args: T) => boolean) =>
      (...args: T) => {
        this.selectingSearchMatch = true;
        try {
          const found = fn(...args);
          if (found) {
            this.searchSelection = this.term.hasSelection();
          }
          return found;
        } finally {
          this.selectingSearchMatch = false;
          if (this.term.rows > 0) this.term.refresh(0, this.term.rows - 1);
        }
      };
    this.searchAddon.findNext = runSearch(this.searchAddon.findNext.bind(this.searchAddon));
    this.searchAddon.findPrevious = runSearch(this.searchAddon.findPrevious.bind(this.searchAddon));

    this.disposables.push(
      watchWindowsPty(this.term),
      this.searchAddon.onDidChangeResults((r) => {
        for (const l of this.searchListeners) l({ index: r.resultIndex, count: r.resultCount });
      }),
      this.term.onData((data) => this.fromTerminal(data)),
      this.term.onBinary((data) => this.input(data)),
      this.term.onWriteParsed(() => {
        this.activity.output(Date.now());
        this.syncWorking();
      }),
      this.term.onTitleChange((title) => this.update({ appTitle: title.trim() || null })),
      // OSC 7: `file://host/path` — shells report their cwd so relative links resolve correctly.
      this.term.parser.registerOscHandler(7, (data) => {
        const cwd = osc7Directory(data);
        if (cwd) this.update({ cwd });
        return true;
      }),
      // OSC 133 (shell integration): C = a command starts, D;<status> = it
      // finished (plain D carries no status; both are accepted).
      this.term.parser.registerOscHandler(133, (data) => {
        if (data.startsWith(ENV_MARK)) {
          const assignment = data.slice(ENV_MARK.length);
          const eq = assignment.indexOf("=");
          const name = assignment.slice(0, eq);
          if (eq > 0 && REPORTED_ENV.has(name)) {
            const { [name]: _, ...rest } = this.shellEnv;
            const value = assignment.slice(eq + 1);
            this.shellEnv = value ? { ...rest, [name]: value } : rest;
          }
        } else if (data.startsWith(HISTORY_MARK)) {
          this.historySource = data.slice(HISTORY_MARK.length);
        } else if (data.startsWith(CWD_MARK)) {
          this.update({ cwd: data.slice(CWD_MARK.length).replaceAll("\\", "/") });
        } else if (data.startsWith(POWERSHELL_COMPLETION_MARK)) {
          this.powershellReply?.(data.slice(POWERSHELL_COMPLETION_MARK.length));
        } else if (data === "B") {
          this.setPromptEnd(this.term.registerMarker(0));
        } else if (data === "C") {
          this.setPromptEnd(undefined);
          this.commandStartedAt = Date.now();
          this.commandInterrupted = false;
          // A new command in the tab: the previous completion has been seen, and
          // the new program has not reported progress yet.
          this.resetActivity();
          this.update({ commandRunning: true, unseenDone: false, progress: null });
        } else if (data === "D" || data.startsWith("D;")) {
          const status = data.length > 2 ? Number.parseInt(data.slice(2), 10) : Number.NaN;
          const startedAt = this.commandStartedAt;
          this.commandStartedAt = null;
          const interrupted = this.commandInterrupted;
          this.commandInterrupted = false;
          this.resetActivity();
          this.update({ commandRunning: false, progress: null });
          // A D without a C (shell startup, a restored tab's first prompt) is
          // not a command finishing.
          if (startedAt !== null) {
            this.opts.onCompletion?.(this.key, {
              durationMs: Date.now() - startedAt,
              exitCode: Number.isFinite(status) ? status : null,
              interrupted,
            });
          }
        }
        return true;
      }),
      // OSC 52: a program sets the clipboard (writes only; see osc52.ts).
      installOsc52(this.term, () => this.snapshot.appTitle ?? this.snapshot.title),
      // OSC 9;4 (ConEmu-style progress): agent CLIs (Claude Code, Gemini CLI, …)
      // and long jobs report their own working state — state 0 removes it, 1–4
      // report work in flight. A program that reports progress decides the tab's
      // spinner itself (#3831): it clears the report when it waits for input,
      // while OSC 133 still sees one command running from launch to exit.
      this.term.parser.registerOscHandler(9, (data) => {
        if (!data.startsWith("4;")) return false;
        const state = /^4;([0-4])(?:;|$)/.exec(data)?.[1];
        if (state !== undefined) this.update({ progress: state === "0" ? "cleared" : "active" });
        return true;
      }),
      this.term.registerLinkProvider({
        provideLinks: (y, callback) =>
          callback(workflowSettings().terminal.highlightHyperlinks ? this.linksAt(y) : undefined),
      }),
      this.term.onBell(() => {
        const { audibleBell, bellVolume } = workflowSettings().terminal;
        if (audibleBell) playTerminalBell(bellVolume);
      }),
      this.term.onSelectionChange(() => {
        this.searchSelection = this.selectingSearchMatch && this.term.hasSelection();
        if (!this.searchSelection && workflowSettings().terminal.copyOnSelection && this.term.hasSelection())
          this.copySelection();
      }),
      this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => this.noteInputModes(params, true)),
      this.term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => this.noteInputModes(params, false)),
      // Mouse reporting off: ignore the application's requests to enable mouse tracking.
      this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
        if (workflowSettings().terminal.mouseReporting) return false;
        const modes = params.map((p) => (Array.isArray(p) ? p[0] : p) ?? 0);
        return modes.length > 0 && modes.every((m) => MOUSE_MODES.has(m));
      }),
    );
    this.linkHighlights = installLinkHighlights(this.term, readLinkColor);
    this.pathLinks = installModifierPathLinks(this.term, this.host, {
      cwd: () => this.snapshot.cwd,
      color: readLinkColor,
    });
    this.smartCommands = installSmartCommands(
      this.term,
      () => (this.snapshot.commandRunning || this.powershell || this.cmd ? null : this.promptEnd),
      () => this.commandContext(),
    );
    this.completion = new CommandCompletion(this.term, {
      prompt: () => (this.snapshot.commandRunning ? null : this.promptEnd),
      syntax: () => (this.cmd ? "cmd" : dialectOf(this.snapshot.title, false) === "fish" ? "fish" : "posix"),
      mode: () => workflowSettings().terminal.completionPopup,
      suggest: (word, line) => this.suggestions(word, line),
      ask: (line, mode) => (this.powershell ? this.askPowerShell(line, mode) : null),
      history: (line) => this.pastCommands(line),
      send: (data) => this.send(data),
    });
    this.disposables.push(this.linkHighlights, this.pathLinks, this.smartCommands, this.completion, {
      dispose: () => this.setPromptEnd(undefined),
    });
    this.disposables.push(
      {
        dispose: registerToolPasteHistory(
          this.host,
          () => this.pasteFromHistory(),
          () => !!this.clipboardTarget() && this.host.isConnected,
        ),
      },
      { dispose: installTerminalPaste(this.host, (text) => this.paste(text), this.clipboardTarget) },
      { dispose: installTerminalDrop(this.host, (text) => this.paste(text), this.clipboardTarget) },
    );
    this.host.addEventListener("mousedown", this.onMiddleClick);
    this.host.addEventListener("wheel", this.onWheelZoom, { capture: true, passive: false });
    this.disposables.push({ dispose: registerFontZoomSurface(this.host, (delta) => this.stepFontSize(delta)) });
  }

  private onWheelZoom = (e: WheelEvent) => {
    if (!editorPrefs().general.wheelZoom) return;
    const zoom = wheelZoomStep(e);
    if (zoom === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (zoom) this.stepFontSize(zoom);
  };

  private onMiddleClick = (e: MouseEvent) => {
    if (e.button !== 1 || !workflowSettings().terminal.pasteOnMiddleClick) return;
    e.preventDefault();
    void this.pasteClipboard();
  };

  private clipboardTarget = () => {
    const remote = commandSession();
    const id = this.ptyId;
    if (id === null || this.disposed) return null;
    const generation = this.generation;
    return {
      id,
      desktopPty: this.desktopPty,
      supported: this.desktopPty || !remote || remote.commands.includes("term_store_image"),
      remote: !!remote,
      shell: this.snapshot.title,
      current: () =>
        !this.disposed && this.ptyId === id && this.generation === generation && commandSession() === remote,
    };
  };

  pasteClipboard() {
    if (this.clipboardTarget()) this.focus();
    return pasteTerminalClipboard((text) => this.paste(text), this.clipboardTarget);
  }
  pasteFromHistory() {
    const target = this.clipboardTarget();
    if (!target) return;
    openToolPasteHistory(
      {
        element: this.host,
        canPaste: () => this.host.isConnected && target.current(),
        focus: () => this.focus(),
      },
      (text) => this.paste(text),
    );
  }
  /** Applies Settings › Tools › Terminal changes to a live session. */
  applySettings(t: TerminalSettingsValid) {
    const font = fontFor(t);
    const o = this.term.options;
    if (o.fontFamily !== font.family) {
      o.fontFamily = font.family;
      if (this.opened)
        remeasureWhenFontsLoad(
          this.term,
          font,
          () => !this.disposed,
          () => this.scheduleFit(),
        );
    }
    const targetSize = Math.max(8, Math.min(36, font.size + this.fontZoom));
    if (o.fontSize !== targetSize) o.fontSize = targetSize;
    if (o.lineHeight !== font.lineHeight) o.lineHeight = font.lineHeight;
    if (o.letterSpacing !== font.letterSpacing) o.letterSpacing = font.letterSpacing;
    if (o.fontWeight !== font.weight) o.fontWeight = font.weight;
    if (o.fontWeightBold !== font.boldWeight) o.fontWeightBold = font.boldWeight;
    o.cursorStyle = CURSOR[t.cursorShape];
    o.cursorBlink = t.cursorBlink;
    o.macOptionIsMeta = t.optionAsMeta;
    this.linkHighlights.refresh();
    this.pathLinks.refresh();
    this.smartCommands.refresh();
    this.scheduleFit();
  }

  /** Steps this terminal tab's font size by `delta` px (or resets to 0 when `delta === 0`). */
  stepFontSize(delta: number) {
    const base = fontFor(workflowSettings().terminal).size;
    const beforeSize = this.term.options.fontSize;
    const beforeZoom = this.fontZoom;
    if (delta === 0) {
      this.fontZoom = 0;
    } else {
      const nextSize = Math.max(8, Math.min(36, base + this.fontZoom + delta));
      this.fontZoom = nextSize - base;
    }
    const targetSize = Math.max(8, Math.min(36, base + this.fontZoom));
    if (this.term.options.fontSize !== targetSize) {
      this.term.options.fontSize = targetSize;
      this.refit();
    }
    if (delta === 0) {
      this.emitFontZoom(null);
    } else if (this.term.options.fontSize !== beforeSize || this.fontZoom !== beforeZoom) {
      if (activeTerminalZoomIndicator && activeTerminalZoomIndicator.session !== this) {
        activeTerminalZoomIndicator.dismiss();
      }
      activeTerminalZoomIndicator = { session: this, dismiss: () => this.emitFontZoom(null) };
      this.emitFontZoom({ size: targetSize, offset: this.fontZoom });
    }
  }

  onFontZoom(listener: (zoom: TerminalFontZoomState | null) => void): () => void {
    this.fontZoomListeners.add(listener);
    return () => {
      this.fontZoomListeners.delete(listener);
      if (this.fontZoomListeners.size === 0 && activeTerminalZoomIndicator?.session === this) {
        activeTerminalZoomIndicator = null;
      }
    };
  }

  private emitFontZoom(state: TerminalFontZoomState | null) {
    if (state === null && activeTerminalZoomIndicator?.session === this) {
      activeTerminalZoomIndicator = null;
    }
    for (const listener of this.fontZoomListeners) listener(state);
  }

  get state(): SessionSnapshot {
    return this.snapshot;
  }

  /** Marks the tab: a finished command here has not been seen yet (#3712). */
  markUnseenDone() {
    if (!this.snapshot.unseenDone) this.update({ unseenDone: true });
  }

  /** The completion has been seen (the tab was focused). */
  private clearUnseenDone() {
    if (this.snapshot.unseenDone) this.update({ unseenDone: false });
  }

  get hasSelection(): boolean {
    return this.term.hasSelection();
  }

  /** The program running asked for mouse events. */
  get tracksMouse(): boolean {
    return this.term.modes.mouseTrackingMode !== "none";
  }

  get isSearchSelection(): boolean {
    return this.searchSelection;
  }

  private update(patch: Partial<SessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.snapshot.working = this.isWorking();
    this.opts.onChange(this.key, this.snapshot);
  }

  /**
   * The running program takes input itself: it asked for bracketed paste or the
   * alternate screen. Only its own requests count, not a mode an earlier program
   * left on (one killed inside the alternate screen).
   */
  private get interactive(): boolean {
    return this.inputModes.size > 0;
  }

  private noteInputModes(params: (number | number[])[], on: boolean): boolean {
    for (const p of params) {
      const mode = Array.isArray(p) ? p[0] : p;
      if (mode === undefined || !INPUT_MODES.has(mode)) continue;
      if (on) this.inputModes.add(mode);
      else this.inputModes.delete(mode);
    }
    return false;
  }

  /** A command starts or ends: what the previous one asked for and drew no longer counts. */
  private resetActivity() {
    this.inputModes.clear();
    this.activity.reset();
  }

  private isWorking(): boolean {
    const { status, commandRunning, progress } = this.snapshot;
    if (status === "exited" || status === "error") return false;
    // Programs can report progress even when the shell sends no OSC 133 command markers.
    if (progress) return progress === "active";
    return commandRunning && (!this.interactive || this.activity.active(Date.now()));
  }

  /** Re-judges `working` after output, and again once the output has been quiet long enough. */
  private syncWorking() {
    if (this.disposed) return;
    if (this.activityTimer !== null) clearTimeout(this.activityTimer);
    this.activityTimer = null;
    const working = this.isWorking();
    if (working !== this.snapshot.working) this.update({});
    if (!this.snapshot.commandRunning || !this.interactive) return;
    const wait = this.activity.quietAt - Date.now();
    if (wait >= 0) this.activityTimer = setTimeout(() => this.syncWorking(), wait + 1);
  }

  private linksAt(y: number): ILink[] | undefined {
    // Plain click opens; a click that ends a drag-selection never reaches here.
    return xtermLinksAt(this.term, y, (l, event) => {
      event.preventDefault();
      if (l.kind === "url") void openExternal(l.url);
      else void openFileLink(l, this.snapshot.cwd);
    });
  }

  /** Moves the host into `container` and fits / starts once the pane has a size. */
  attach(container: HTMLElement) {
    if (this.disposed) return;
    if (this.host.parentElement !== container) container.appendChild(this.host);
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.fitAttempts = 0;
      this.scheduleFit();
    });
    this.resizeObserver.observe(container);
    this.scheduleFit();
  }

  /**
   * Opens xterm only after the host has a box. `open()` measures the cell size
   * immediately; doing it while the tool window is still 0×0 (the first layout
   * pass, or a tab under `display: none`) leaves the helper textarea unable to
   * take keys for the rest of the session.
   */
  private openIfReady() {
    if (this.opened || this.disposed) return;
    if (this.host.offsetWidth === 0 || this.host.offsetHeight === 0) return;
    // xterm's DOM renderer: the WebGL one rasterizes glyphs per background, so
    // selected text rendered at a visibly different weight than the rest.
    // Keep xterm's per-session stylesheets from restyling the editor on tab changes.
    const root = this.host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = screenCss;
    const screen = document.createElement("div");
    screen.style.height = "100%";
    root.append(style, screen);
    this.term.open(screen);
    installDomRowCache(this.term);
    this.opened = true;
    remeasureWhenFontsLoad(
      this.term,
      fontFor(workflowSettings().terminal),
      () => !this.disposed,
      () => this.scheduleFit(),
    );
    this.term.textarea?.addEventListener("focus", () => {
      this.clearUnseenDone();
      this.opts.onFocus(this.key);
    });
    this.watchImeCommit();
    this.disposables.push({ dispose: installImeAnchor({ host: screen, term: this.term }) });
    if (this.pendingFocus) {
      this.pendingFocus = false;
      if (this.focusStayedHere()) this.focus();
    }
  }

  /** Whether focus is still where the deferred `focus()` left it, or in this terminal's own window. */
  private focusStayedHere(): boolean {
    const active = document.activeElement;
    if (!active || active === document.body || active === this.pendingFocusFrom) return true;
    return this.host.contains(active) || !!this.host.closest("[data-toolwindow]")?.contains(active);
  }

  detach(container: HTMLElement) {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.host.parentElement === container) container.removeChild(this.host);
  }

  private scheduleFit() {
    this.ptyResize.cancel();
    this.fitter.schedule();
  }

  /**
   * Delivers the IME commits xterm loses on macOS, and routes a WebKitGTK / fcitx5 commit
   * through `ImeCommitGate` elsewhere (that platform reports the commit's own keystroke code
   * 229 and its input event, but reports `compositionstart` only for composed words).
   */
  private watchImeCommit() {
    const textarea = this.term.textarea;
    if (!textarea) return;
    // WKWebView: xterm drops commits IMEs without composition events inject (Doubao) and
    // misses text that lands after its textarea snapshot. Deliver those here.
    const os = usePlatform.getState().os;
    if (os === "macos") {
      this.disposables.push({
        dispose: ownTerminalInput({ host: this.host, textarea, send: (data) => this.send(data) }),
      });
      return;
    }
    // WebKitGTK (Linux) and WebView2 keep the fcitx5 deduplication gate.
    const onKeyDown = (e: KeyboardEvent) => {
      // Doubao sends VK_NONAME before revising its transcript. Keep xterm from committing
      // the draft until xtermjs/xterm.js#6398 is fixed in the bundled version.
      if (os === "windows" && e.isComposing && e.keyCode === 252) return e.stopPropagation();
      // A voice shortcut's Meta would make xterm send the unconverted text.
      if (os === "windows" && this.ime.isComposing && e.key === "Meta") return e.stopPropagation();
      if (e.keyCode === 229) this.ime.begin();
      else this.ime.keystroke();
    };
    // Keep xterm's start offset valid if the next composition begins before its timer runs.
    const takeSuffix = (text: string | null) => {
      if (!text || !textarea.value.endsWith(text)) return false;
      textarea.value = textarea.value.slice(0, -text.length);
      return true;
    };
    const onInput = (e: InputEvent) => {
      if (e.inputType === "insertFromComposition" || e.inputType === "insertCompositionText") this.ime.input();
      // xterm already sent direct input. Leaving it in a later keyCode-229 snapshot
      // makes xterm send DEL when Enter clears the textarea before the diff runs.
      if (os === "windows" && e.inputType === "insertText" && !e.isComposing && !this.ime.hasPendingInput) {
        takeSuffix(e.data);
      }
    };
    const onCompositionStart = () => this.ime.compositionStart();
    // Bubble phase, after xterm queued its read of the textarea.
    const onCompositionEnd = (e: CompositionEvent) => {
      const composed = this.ime.isComposing;
      this.ime.finish();
      // Enter can beat xterm's deferred selection update and flush an empty range.
      // When WebView2 already applied the commit, send it now and leave its timer nothing to read.
      if (os === "windows" && composed && takeSuffix(e.data)) this.term.input(e.data);
    };
    this.host.addEventListener("keydown", onKeyDown, true);
    textarea.addEventListener("input", onInput, true);
    textarea.addEventListener("compositionstart", onCompositionStart, true);
    textarea.addEventListener("compositionend", onCompositionEnd);
    this.disposables.push({
      dispose: () => {
        this.ime.close();
        this.host.removeEventListener("keydown", onKeyDown, true);
        textarea.removeEventListener("input", onInput, true);
        textarea.removeEventListener("compositionstart", onCompositionStart, true);
        textarea.removeEventListener("compositionend", onCompositionEnd);
      },
    });
  }

  /** xterm's data event, with one IME commit's repeated emissions collapsed. */
  private fromTerminal(data: string) {
    const text = this.ime.remaining(data);
    if (text && this.ime.accept(text)) {
      this.completion.input(text);
      this.input(text);
    }
  }

  private writePtyOutput(chunk: string) {
    const data = this.outputTail + chunk;
    let output = data.replaceAll(CLEAR_SCROLLBACK_MARKER, "\x1b[2J\x1b[3J");
    let held = 0;
    for (let n = Math.min(CLEAR_SCROLLBACK_MARKER.length - 1, output.length); n > 0; n--) {
      if (output.endsWith(CLEAR_SCROLLBACK_MARKER.slice(0, n))) {
        held = n;
        break;
      }
    }
    this.outputTail = output.slice(output.length - held);
    output = output.slice(0, output.length - held);
    if (output) this.outputGate.push(output);
  }

  private doFit() {
    if (this.disposed || !this.host.isConnected) return false;
    // The grid row is still 0 on the first layout pass (the track is set by a
    // parent layout effect after this one). Keep asking until it has a box;
    // ResizeObserver also resets the budget when the size actually changes.
    if (this.host.offsetWidth === 0 || this.host.offsetHeight === 0) {
      if (this.fitAttempts++ < 20) this.scheduleFit();
      return false;
    }
    this.openIfReady();
    if (!this.opened) return false;
    const dims = this.fit.proposeDimensions();
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
      if (this.fitAttempts++ < 20) this.scheduleFit();
      return false;
    }
    this.fitAttempts = 0;
    if (dims.cols !== this.term.cols || dims.rows !== this.term.rows) this.term.resize(dims.cols, dims.rows);
    if (this.snapshot.status === "idle") {
      void this.start();
    } else if (this.ptyId !== null) {
      this.ptyResize.resized(dims.cols, dims.rows);
    }
  }

  private resizePty(cols: number, rows: number) {
    if (this.disposed || this.ptyId === null) return;
    if (this.lastSize.cols === cols && this.lastSize.rows === rows) return;
    this.lastSize = { cols, rows };
    void (this.desktopPty
      ? callDesktop("term_resize", { id: this.ptyId, cols, rows }).catch(() => {})
      : commands.termResize(this.ptyId, cols, rows));
  }

  /** Spawns the PTY with the current size. */
  async start() {
    if (this.disposed || this.snapshot.status === "starting" || this.snapshot.status === "running") return;
    const generation = ++this.generation;
    this.outputTail = "";
    this.outputGate.clear();
    this.resetActivity();
    const custom = this.opts.command;
    this.update({
      status: "starting",
      exitCode: null,
      appTitle: null,
      commandRunning: !!custom && !custom.shell,
      ssh: custom?.ssh,
      progress: null,
    });
    if (!isTauri()) {
      this.term.writeln("\x1b[2mTerminal is unavailable outside the desktop app.\x1b[0m");
      this.update({ status: "error", commandRunning: false, progress: null });
      return;
    }
    const cols = Math.max(2, this.term.cols);
    const rows = Math.max(1, this.term.rows);
    this.lastSize = this.opened ? { cols, rows } : { cols: 0, rows: 0 };
    const channel = new Channel<string>();
    channel.onmessage = (chunk) => {
      if (generation === this.generation && !this.disposed) this.writePtyOutput(chunk);
    };
    const attachId = this.opts.attachTerminalId ?? null;
    if (attachId !== null) {
      this.opts.attachTerminalId = null;
      try {
        const attachCols = this.opened ? cols : 0;
        const attachRows = this.opened ? rows : 0;
        const attached = this.desktopPty
          ? await callDesktop<TerminalAttach>("term_attach", {
              id: attachId,
              cols: attachCols,
              rows: attachRows,
              onOutput: channel,
            })
          : await call(commands.termAttach(attachId, attachCols, attachRows, channel));
        if (this.disposed || generation !== this.generation) {
          if (this.disposed && !this.opts.command?.onExit) endPty(attachId, this.onDispose, this.desktopPty);
          return;
        }
        this.ptyId = attached.session.id;
        if (attached.buffered) this.writePtyOutput(attached.buffered);
        this.update({
          terminalId: attached.session.id,
          status: "running",
          title: attached.session.title || "Local",
          cwd: attached.session.cwd || this.snapshot.cwd,
          appTitle: attached.session.appTitle ?? this.snapshot.appTitle,
          // SSH tabs are the desktop PTYs a remote project can reattach.
          ssh: this.opts.attachDesktopPty,
          commandRunning: attached.session.commandRunning,
        });
        if (this.opened && (attachCols === 0 || this.term.cols !== attachCols || this.term.rows !== attachRows)) {
          this.resizePty(Math.max(2, this.term.cols), Math.max(1, this.term.rows));
        }
        this.flushPendingInput();
        return;
      } catch {
        if (this.disposed || generation !== this.generation) return;
        if (this.opts.onlyAttach) {
          this.update({ terminalId: null, status: "exited", commandRunning: false, progress: null });
          return;
        }
      }
    }
    // A fresh shell after a stale attachment or a restart belongs to the project.
    this.opts.attachDesktopPty = false;
    try {
      const t = workflowSettings().terminal;
      const [shellPath, ...shellArgs] = parseShellCommand(t.shellPath, hostOs() === "windows");
      const interactive = !custom || !!custom.shell;
      const shell = custom ? custom.program : shellPath;
      const args = custom ? custom.args : shellArgs;
      const cwd = await resolveStartCwd(this.opts.cwd, this.opts.fallbackRoot);
      if (cwd !== this.opts.cwd) this.update({ cwd });
      const info = custom?.spawn
        ? await custom.spawn(cols, rows, channel)
        : await call(
            commands.termSpawn(
              {
                cwd,
                shell: shell ?? null,
                args,
                env: custom?.onExit ? { ...custom.env } : { ...t.env, ...custom?.env },
                cols,
                rows,
                shellIntegration: interactive && t.shellIntegration,
                useProjectSdks: interactive && t.useProjectSdks,
              },
              channel,
            ),
          );
      if (this.disposed || generation !== this.generation) {
        if (!this.disposed) endPty(info.id, true, this.desktopPty);
        else endPty(info.id, this.onDispose, this.desktopPty);
        return;
      }
      this.ptyId = info.id;
      this.update({ terminalId: info.id, status: "running", title: info.title || "Local" });
      // Send the new size if it changed while the program was starting.
      if (this.term.cols !== cols || this.term.rows !== rows) this.resizePty(this.term.cols, this.term.rows);
      this.flushPendingInput();
    } catch (e) {
      this.pendingInput = "";
      this.term.writeln(`\x1b[31mFailed to start terminal: ${e instanceof Error ? e.message : String(e)}\x1b[0m`);
      if (!custom?.onExit) this.term.writeln(RESTART_HINT);
      // Nothing runs: a non-shell command tab must not keep its running marker.
      this.update({ terminalId: null, status: "error", commandRunning: false, progress: null });
    }
  }

  get terminalId(): TerminalId | null {
    return this.ptyId;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Backend PTY id for session persistence, including tabs waiting to attach. */
  get persistedTerminalId(): TerminalId | null {
    return this.ptyId ?? this.opts.attachTerminalId ?? null;
  }

  /**
   * Whether ending the session would kill something the user started (as IDEA
   * judges it): a program run instead of a shell always counts;
   * a shell counts while a command runs in it.
   */
  async isBusy(): Promise<boolean> {
    if (this.snapshot.status !== "running" || this.ptyId === null) return false;
    const custom = this.opts.command;
    if (custom && !custom.shell) return true;
    try {
      if (this.desktopPty) return await callDesktop<boolean>("term_is_busy", { id: this.ptyId });
      return await call(commands.termIsBusy(this.ptyId));
    } catch {
      return false;
    }
  }

  /** Called when the backend reports the PTY exited. */
  async exited(code: number | null) {
    if (this.disposed) return;
    // Desktop and server exit events share one untagged id space. A sibling may
    // even have been removed from the tab strip before its exit arrives.
    const id = this.ptyId;
    const remote = useRemote.getState().session;
    if (id !== null && remote?.commands.includes("term_list")) {
      try {
        const live = this.desktopPty
          ? await callDesktop<TerminalSessionInfo[]>("term_list", {})
          : await commands.termList();
        if (this.disposed || this.ptyId !== id || live.some((pty) => pty.id === id)) return;
      } catch {
        return;
      }
    }
    this.ptyId = null;
    this.opts.command?.onExit?.(code, false);
    this.pendingInput = "";
    // The process is gone: a non-shell command tab never sees OSC 133's D, so
    // the running marker stops here rather than spinning over the dead tab.
    this.update({ terminalId: null, status: "exited", exitCode: code, commandRunning: false, progress: null });
    // Let output still in flight on the channel land first.
    setTimeout(() => {
      if (this.disposed || this.snapshot.status !== "exited") return;
      const suffix = code !== null && code !== 0 ? ` (exit code ${code})` : "";
      const hint = this.opts.command?.onExit ? "" : `${RESTART_HINT}\r\n`;
      this.term.write(`\r\n\x1b[2m[Process completed${suffix}]\x1b[0m\r\n${hint}`);
      this.opts.onExit?.(this.key);
    }, 60);
  }

  restart() {
    if (this.opts.command?.onExit) return;
    if (this.snapshot.status === "running" || this.snapshot.status === "starting") return;
    this.term.write("\r\n");
    this.pendingInput = "";
    this.update({ status: "idle" });
    void this.start();
  }

  /**
   * Sends input to the PTY. Keystrokes are not coalesced: WebKit delivers at most one key
   * event per frame already, and a frame-based batch only made input wait for rendering.
   */
  input(data: string) {
    if (!data) return;
    const status = this.snapshot.status;
    if (status === "exited" || status === "error") {
      // Shift+Enter sends Esc+Return.
      if (data === "\r" || data === "\x1b\r") this.restart();
      return;
    }
    if (this.ptyId === null) {
      // The shell is still being spawned (tens of ms); keep the keystrokes and send them
      // once the PTY exists instead of dropping them.
      this.pendingInput += data;
      return;
    }
    // Ctrl-C stops the running command: its D mark must not count as a completion (#3712).
    if (this.snapshot.commandRunning && data.includes("\x03")) this.commandInterrupted = true;
    this.activity.input(Date.now());
    this.write(this.ptyId, data);
  }

  /** One write at a time, in typing order; input for a PTY that has since gone is dropped. */
  private write(pty: TerminalId, data: string) {
    if (this.writing) {
      this.queuedWrite = this.queuedWrite?.pty === pty ? { pty, data: this.queuedWrite.data + data } : { pty, data };
      return;
    }
    this.writing = true;
    void (this.desktopPty ? callDesktop("term_write", { id: pty, data }) : call(commands.termWrite(pty, data)))
      .catch((error) => {
        notifications().notify({
          // Every further keystroke fails too: replace this terminal's error instead of stacking them.
          key: `terminal-write-${this.key}`,
          level: "error",
          title: tx("Cannot write to terminal"),
          body: error instanceof Error ? tx(error.message) : String(error),
        });
      })
      .finally(() => {
        this.writing = false;
        const next = this.queuedWrite;
        this.queuedWrite = null;
        if (next && next.pty === this.ptyId) this.write(next.pty, next.data);
      });
  }

  /** Sends keystrokes buffered while the PTY was starting. */
  private flushPendingInput() {
    const queued = this.pendingInput;
    this.pendingInput = "";
    if (queued && this.ptyId !== null) this.input(queued);
  }

  /** Writes input immediately (shortcuts translated outside xterm). */
  send(data: string) {
    this.term.scrollToBottom();
    this.input(data);
  }

  paste(text: string) {
    if (this.disposed) return;
    pasteIntoTerminal(this.term, text);
  }

  clearSelection() {
    this.term.clearSelection();
  }

  /** The last `max` lines down to the cursor (wrapped rows joined), for an agent's context. */
  recentOutput(max = 80): { title: string; text: string } {
    const buffer = this.term.buffer.active;
    const end = buffer.baseY + buffer.cursorY;
    const lines: string[] = [];
    for (let y = Math.max(0, end - max + 1); y <= end; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    while (lines.length && !lines[0]!.trim()) lines.shift();
    return { title: this.snapshot.appTitle ?? this.snapshot.title, text: lines.join("\n") };
  }

  copySelection(): boolean {
    const text = this.term.getSelection();
    if (!text) return false;
    recordClipboard(text);
    noteCopySource(text, { kind: "terminal", title: this.snapshot.appTitle ?? this.snapshot.title });
    void writeClipboardText(text).catch(() => undefined);
    return true;
  }

  clear() {
    // xterm keeps the cursor's row: a prompt there keeps its typed command.
    const buf = this.term.buffer.active;
    const prompt = this.promptEnd?.marker.line === buf.baseY + buf.cursorY ? this.promptEnd : null;
    this.term.clear();
    if (prompt) this.setPromptEnd(this.term.registerMarker(0), prompt.x);
  }

  private setPromptEnd(marker: IMarker | undefined, x = this.term.buffer.active.cursorX) {
    this.promptEnd?.marker.dispose();
    this.promptEnd = marker ? { marker, x } : null;
    if (!marker) this.completion.close();
    this.smartCommands.refresh();
  }

  private commandContext(): TerminalCommandContext {
    return { cwd: this.snapshot.cwd, env: this.shellEnv };
  }

  /** Its integration is running: it answers the completion keys. Smart commands only read POSIX shells and fish. */
  private get powershell(): boolean {
    return this.historySource.startsWith("powershell;");
  }

  private get cmd(): boolean {
    return this.historySource === "cmd;";
  }

  /** Nothing when no reply comes: the profile may have changed PowerShell's key bindings since. */
  private askPowerShell(line: string, mode: CompletionPopupMode | "shortcut"): Promise<ShellCompletion> {
    const nothing = { line, typed: 0, items: [] };
    if (mode === "never") return Promise.resolve(nothing);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(nothing), POWERSHELL_REPLY_MS);
      this.powershellReply = (data) => {
        const answer = parsePowerShellCompletion(data);
        // The answer to a key sent before more was typed.
        if (answer.line !== line) return;
        clearTimeout(timer);
        this.powershellReply = null;
        resolve(answer);
      };
      this.input(POWERSHELL_COMPLETION_KEYS[mode]);
    });
  }

  private async pastCommands(line: string): Promise<string[] | null> {
    const source = this.historySource;
    // cmd keeps no file: only what ran in this terminal.
    if (this.cmd) return [];
    return !source || source.endsWith(";") ? null : call(commands.termHistory(source, line));
  }

  private async suggestions(word: TypedWord, line: string): Promise<TerminalSuggestion[]> {
    const remote = commandSession();
    // An older server.
    if (remote && !remote.commands.includes("term_completions")) return [];
    const { value, command, directoriesOnly } = word;
    const { cwd } = this.snapshot;
    const path = this.shellEnv.PATH ?? null;
    const fish =
      this.ptyId !== null && dialectOf(this.snapshot.title, false) === "fish" ? { terminal: this.ptyId, line } : null;
    return call(commands.termCompletions({ cwd, path, word: value, command, directoriesOnly, fish }));
  }

  /** The command typed at the prompt when the IDE recognises it (Run Highlighted Command). */
  private recognisedCommand(): { prompt: PromptEnd; text: string } | null {
    const prompt = this.snapshot.commandRunning || this.powershell || this.cmd ? null : this.promptEnd;
    const typed = smartCommandsEnabled() && prompt ? typedCommand(this.term, prompt) : null;
    return prompt && typed && recognised(typed.text, this.commandContext()) ? { prompt, text: typed.text } : null;
  }

  /** A command the IDE recognises is typed at the prompt. */
  get hasRecognisedCommand(): boolean {
    return !!this.recognisedCommand();
  }

  /**
   * Run Highlighted Command: runs the recognised command typed at the prompt with the IDE once the
   * shell has emptied its line; false (nothing sent) when no such command is typed.
   */
  async runTypedCommand(): Promise<boolean> {
    const found = this.recognisedCommand();
    if (!found) return false;
    const context = this.commandContext();
    this.send(CLEAR_LINE_KEY);
    // A line the shell kept would run again on the next Enter: then nothing runs here.
    if (!(await this.lineCleared(found.prompt))) {
      notifications().notify({
        level: "warning",
        title: tx("Cannot run the command using the IDE"),
        body: tx("The shell did not clear its command line."),
      });
      return true;
    }
    if (!(await runRecognised(found.text, context))) this.send(found.text);
    return true;
  }

  /** Waits for the shell to redraw its prompt without the typed command (up to 1.5 s). */
  private lineCleared(prompt: PromptEnd): Promise<boolean> {
    const deadline = Date.now() + 1500;
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        const cleared = !this.disposed && !typedCommand(this.term, this.promptEnd ?? prompt);
        if (!cleared && !this.disposed && Date.now() < deadline) return;
        clearInterval(timer);
        resolve(cleared);
      }, 25);
    });
  }

  /** Asks xterm to take the caret. Remembered when the textarea does not exist yet. */
  focus() {
    if (this.disposed) return;
    // The tab is becoming visible either way: its finished command counts as seen.
    this.clearUnseenDone();
    if (!this.opened || !this.term.textarea) {
      this.pendingFocus = true;
      this.pendingFocusFrom = document.activeElement;
      this.scheduleFit();
      return;
    }
    this.pendingFocus = false;
    this.term.focus();
  }

  /** The box on screen of a cell of the visible rows. */
  cellRect(x: number, y: number): DOMRect {
    const screen = this.term.element?.querySelector(".xterm-screen")?.getBoundingClientRect() ?? new DOMRect();
    const [width, height] = [screen.width / this.term.cols, screen.height / this.term.rows];
    return new DOMRect(screen.left + x * width, screen.top + y * height, width, height);
  }

  /** Fits again after the tool window is shown or its box changes. */
  refit() {
    this.fitAttempts = 0;
    this.scheduleFit();
  }

  applyTheme() {
    this.term.options.theme = readTerminalTheme();
    this.searchDecorations = null;
    this.linkHighlights.refresh();
    this.pathLinks.refresh();
  }

  /** Finds `query` (highlighting every match); `incremental` keeps the current match while typing. */
  find(query: string, opts: TerminalSearchOptions, direction: "next" | "previous", incremental = false): boolean {
    if (!query) {
      this.clearSearch();
      return false;
    }
    this.searchDecorations ??= readSearchDecorations();
    const options: ISearchOptions = {
      ...opts,
      incremental: direction === "next" && incremental,
      decorations: this.searchDecorations,
    };
    try {
      return direction === "next"
        ? this.searchAddon.findNext(query, options)
        : this.searchAddon.findPrevious(query, options);
    } catch {
      // Invalid regular expression.
      this.clearSearch();
      return false;
    }
  }

  clearSearch() {
    this.searchAddon.clearDecorations();
    this.term.clearSelection();
    this.searchSelection = false;
    for (const l of this.searchListeners) l({ index: -1, count: 0 });
  }

  onSearchResults(listener: (r: TerminalSearchResult) => void): () => void {
    this.searchListeners.add(listener);
    return () => this.searchListeners.delete(listener);
  }

  dispose(kill: Dispose = true) {
    if (this.disposed) return;
    this.disposed = true;
    // Only the server keeps its PTYs when leaving a remote project.
    if (this.desktopPty && !kill) kill = "release";
    this.onDispose = kill;
    if (kill && (this.snapshot.status === "running" || this.snapshot.status === "starting"))
      this.opts.command?.onExit?.(null, true);
    this.fitter.cancel();
    this.ptyResize.cancel();
    this.outputGate.dispose();
    if (this.activityTimer !== null) clearTimeout(this.activityTimer);
    this.pendingInput = "";
    this.resizeObserver?.disconnect();
    this.host.removeEventListener("mousedown", this.onMiddleClick);
    this.host.removeEventListener("wheel", this.onWheelZoom, { capture: true });
    // A session with an owner (`onExit`) is ended by that owner.
    if (this.ptyId !== null && !this.opts.command?.onExit) endPty(this.ptyId, kill, this.desktopPty);
    this.ptyId = null;
    this.emitFontZoom(null);
    this.fontZoomListeners.clear();
    this.disposables.forEach((d) => d.dispose());
    this.term.dispose();
    this.host.remove();
  }
}
