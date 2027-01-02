/**
 * Version Control, Build/Execution/Deployment and Tools settings as features
 * consume them: every field present and in range (mirrors
 * `ide-core::workflow_settings` defaults). Normalisation never throws.
 */
import type {
  AiModel,
  EmptyCherryPickAction,
  FetchTagsMode,
  GitAnnotateMovement,
  GitSaveChangesPolicy,
  HotSwapPolicy,
  StashDiffTarget,
} from "@/bindings";
import { call, commands } from "./ipc";
import { usePlatform } from "./platformInfo";
import { useProject } from "./project";
import { DEFAULT_REMOTE, validateRemote, type RemoteSettings } from "./remoteSettings";

export type UpdateMethod = "merge" | "rebase";
export type IncomingCheck = "auto" | "always" | "check" | "never";
export type BuildToolWindowWhen = "always" | "onError" | "never";
export type VcsConfirm = "ask" | "silently" | "never";
export type PatchCreated = "ask" | "no" | "reveal";
/** When the terminal's completion popup opens by itself. */
export type CompletionPopupMode = "parameters" | "always" | "never";
export type CursorShape = "block" | "underline" | "bar";

export interface IssueLinkValid {
  pattern: string;
  link: string;
}

export interface GitSettingsValid {
  /** Git integration on; off, no repository is found, no git runs and the Git UI is hidden. */
  enabled: boolean;
  annotate: { ignoreWhitespace: boolean; movement: GitAnnotateMovement };
  inlineBlame: boolean;
  inlineBlameClickable: boolean;
  showBranchInProjectView: boolean;
  /** Also show incoming/outgoing commit counts and the working-tree marker beside the branch. */
  showSyncDetailsInProjectView: boolean;
  /** Count untracked files in the Project view's working-tree marker. */
  includeUntrackedInProjectView: boolean;
  syncBranchOperations: boolean;
  executable: string;
  cloneSubmodules: boolean;
  updateMethod: UpdateMethod;
  saveChangesPolicy: GitSaveChangesPolicy;
  autoUpdateOnPushRejected: boolean;
  warnCrlf: boolean;
  warnDetachedHead: boolean;
  incomingCheck: IncomingCheck;
  /** Minutes between background checks for incoming commits. */
  incomingCheckInterval: number;
  fetchTagsMode: FetchTagsMode;
  protectedBranches: string;
  signOff: boolean;
  addCherryPickOrigin: boolean;
  emptyCherryPick: EmptyCherryPickAction;
  warnLargeFiles: boolean;
  largeFileMb: number;
  warnBadFileNames: boolean;
  showPushDialog: boolean;
  pushDialogOnlyProtected: boolean;
  combineStashAndShelf: boolean;
  stashDiffTarget: StashDiffTarget;
  stagingArea: boolean;
  cliStatus: boolean;
  shareWithContainers: boolean;
}

export interface CommitSettingsValid {
  nonModal: boolean;
  includeChangesByDefault: boolean;
  commitAllWhenNothingStaged: boolean;
  clearInitialMessage: boolean;
  analyzeCode: boolean;
  postponeSlowChecks: boolean;
  checkTodo: boolean;
  reformat: boolean;
  optimizeImports: boolean;
  cleanup: boolean;
  /** Apply Ruff's safe lint fixes before composing the commit, independently of formatting. */
  fixOnCommit: boolean;
  /** Apply the fixes `go fix` suggests to Go files before composing the commit. */
  goFix: boolean;
  blankLineAfterSubject: boolean;
  limitSubject: boolean;
  subjectLimit: number;
  limitBody: boolean;
  bodyLimit: number;
  showRightMargin: boolean;
  wrapAtMargin: boolean;
  /** Plugin before-commit checks turned off (`<plugin id>/<check id>`). */
  disabledPluginChecks: string[];
  /** Double-click opens the diff (`true`), the source file (`false`), or follows the interface (`null`). */
  doubleClickOpensDiff: boolean | null;
  /** Team conventions for Generate Commit Message with Agent, added to its prompt. */
  agentInstructions: string;
  /**
   * The agent Generate Commit Message with Agent uses; empty follows the latest task's agent.
   * `service:<id>` asks a model of that provider directly, without an agent (`commitProviderOf`).
   */
  agent: string;
  /** That agent's model for commit messages; empty keeps the model the agent would use. `<protocol>:<model>` for a provider. */
  agentModel: string;
  /** That model's thinking level for commit messages; empty keeps the agent's. */
  agentEffort: string;
  /** Show the Generate Commit Message with Agent button above the commit message. */
  agentButton: boolean;
}

export interface VcsSettingsValid {
  showDirtyDirectories: boolean;
  createChangelistsAutomatically: boolean;
  /** Off: diffs the user opens show in a separate window. */
  diffAsEditorTab: boolean;
  /** The plugin whose merge editor resolves conflicts; empty for the built-in one. */
  mergeEditor: string;
  limitHistory: boolean;
  historyLimit: number;
  git: GitSettingsValid;
  commit: CommitSettingsValid;
  confirmation: {
    onCreate: VcsConfirm;
    applyToExternalFiles: boolean;
    onDelete: VcsConfirm;
    showUpdateOptions: boolean;
    confirmDropCommits: boolean;
    onPatchCreated: PatchCreated;
  };
  shelf: { removeApplied: boolean };
  issueNavigation: IssueLinkValid[];
  /** Directory Mappings: repository roots excluded from / added to the detected ones. */
  mappings: { excluded: string[]; added: string[] };
  /** Settings › Version Control › Subversion (`ide-core::workflow_settings::SvnSettings`). */
  svn: {
    executable: string;
    interactive: boolean;
    useCustomConfigDir: boolean;
    configDir: string;
    branchConfigurations: Record<string, SvnBranchConfigValid>;
  };
}

export interface SvnBranchConfigValid {
  trunkUrl: string;
  branchLocations: string[];
}

/** Mirrors `ide-core::workflow_settings::LogLevelColors` defaults. */
export interface LogLevelColorsValid {
  enabled: boolean;
  error: string;
  warn: string;
  info: string;
  debug: string;
  trace: string;
}

export interface BuildSettingsValid {
  openToolWindow: BuildToolWindowWhen;
  focusToolWindow: BuildToolWindowWhen;
  javacHeapMb?: number;
  /** JVM options for the IDE's resident javac server. */
  javacVmOptions: string;
  /** Build an Xcode project in the background until it has a build log for code insight. */
  xcodeIndexBuild: boolean;
  /** Extra javac arguments for projects built from their Project Structure. */
  javacOptions: string;
}

export interface ConsoleSettingsValid {
  softWrap: boolean;
  overrideBuffer: boolean;
  bufferKb: number;
  encoding: string;
  foldPatterns: string[];
  logColors: LogLevelColorsValid;
}

export interface DebuggerSettingsValid {
  showOnBreakpoint: boolean;
  focusAppOnBreakpoint: boolean;
  hideOnTermination: boolean;
  unmuteOnFinish: boolean;
  variablesOnBreakpoint: boolean;
  breakpointsAnyFile: boolean;
  runToCursorInlay: boolean;
  inlineValues: boolean;
  sortValues: boolean;
  hideNullElements: boolean;
  liveWatches: boolean;
  valueTooltip: boolean;
  valueTooltipOnSelection: boolean;
  valueTooltipDelay: number;
  skipLibraryCode: boolean;
  debugServerPage: boolean;
  flutterHotReloadOnSave: boolean;
  hotSwapAfterCompile: HotSwapPolicy;
  allowExternalLinks: boolean;
  builtInServerEnabled: boolean;
  builtInServerPort: number;
  python: { attachSubprocess: boolean; gevent: boolean; showReturnValues: boolean };
  cpp: { gdbExecutable: string; lldbDapExecutable: string };
}

export interface RunSettingsValid {
  defaultTarget: string;
  autoDetectConfigurations: boolean;
  excludedConfigurationTypes: string[];
  confirmRerun: boolean;
  confirmTerminate: boolean;
  showOnStart: boolean;
  /** New Run/Debug tabs start pinned, so a later run doesn't take their place (IDEA's advanced setting). */
  pinTabs: boolean;
  terminationTimeoutMs: number;
}

/** Tools › External Diff Tools: the program Show Diff in External Tool starts. */
export interface ExternalDiffValid {
  enabled: boolean;
  path: string;
  /** `%1` the left file, `%2` the right file, `%3` the title. */
  parameters: string;
}

export type TerminalMaxFps = "unlimited" | "60" | "30" | "15" | "10" | "5";
/** When a title the program sets (OSC 0/2) names the terminal tab, as IDEA's option. */
export type TerminalAppTitle = "running" | "always" | "off";

export const TERMINAL_MAX_FPS_OPTIONS: readonly { value: TerminalMaxFps; label: string }[] = [
  { value: "unlimited", label: "Unlimited" },
  { value: "60", label: "60 FPS" },
  { value: "30", label: "30 FPS" },
  { value: "15", label: "15 FPS" },
  { value: "10", label: "10 FPS" },
  { value: "5", label: "5 FPS" },
];

export interface TerminalSettingsValid {
  startDirectory: string;
  env: Record<string, string>;
  shellPath: string;
  /** Empty = "Local", or the host's name in a remote window. */
  tabName: string;
  appTitleAsTabName: TerminalAppTitle;
  keepSshTabName: boolean;
  audibleBell: boolean;
  bellVolume: number;
  closeOnExit: boolean;
  mouseReporting: boolean;
  copyOnSelection: boolean;
  /** Programs may set the clipboard with OSC 52 (tmux, Neovim, TUIs over SSH); never read it. */
  osc52Clipboard: boolean;
  pasteOnMiddleClick: boolean;
  /** Right-click pastes instead of opening the context menu (Ctrl or Shift + right-click still opens it). */
  rightClickPaste: boolean;
  overrideIdeShortcuts: boolean;
  shellIntegration: boolean;
  useProjectSdks: boolean;
  highlightHyperlinks: boolean;
  runCommandsUsingIde: boolean;
  completionPopup: CompletionPopupMode;
  optionAsMeta: boolean;
  escapeToEditor: boolean;
  cursorShape: CursorShape;
  cursorBlink: boolean;
  /**
   * Cap how often PTY output is painted. `unlimited` writes every chunk;
   * while the document is hidden a slower floor always applies (#4216).
   */
  maxFps: TerminalMaxFps;
  useEditorFont: boolean;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fallbackFontFamily: string;
  columnWidth: number;
}

export interface ActionsOnSaveValid {
  optimizeImports: boolean;
  /** Rearrange Code on save (languages that have it). */
  rearrange: boolean;
  cleanup: boolean;
}

export interface ExternalToolValid {
  id: string;
  name: string;
  description: string;
  group: string;
  enabled: boolean;
  program: string;
  arguments: string;
  workingDirectory: string;
  synchronizeAfter: boolean;
  openConsole: boolean;
  /** Regular expressions with `$FILE_PATH$`, `$LINE$` and `$COLUMN$` (`outputFilters.ts`). */
  outputFilters: string[];
}

export interface AgentSecurityValid {
  allowedCommands: string[];
  blockedCommands: string[];
}

/** Agents › IDE MCP Server: the Run tool window's agent tabs (`run_command`). */
export interface AgentRunSettingsValid {
  /** Finished agent tabs shown; older ones go to the archive. */
  tabLimit: number;
  /** Archived agent tabs kept; older ones are closed. */
  archiveLimit: number;
}

export interface WorkflowSettings extends RemoteSettings {
  vcs: VcsSettingsValid;
  build: BuildSettingsValid;
  console: ConsoleSettingsValid;
  debugger: DebuggerSettingsValid;
  run: RunSettingsValid;
  terminal: TerminalSettingsValid;
  actionsOnSave: ActionsOnSaveValid;
  externalTools: ExternalToolValid[];
  externalDiff: ExternalDiffValid;
  agentSecurity: AgentSecurityValid;
}

export const WORKFLOW_LIMITS = {
  historyLimit: { min: 10, max: 100_000 },
  messageLimit: { min: 20, max: 500 },
  largeFileMb: { min: 1, max: 100_000 },
  incomingCheckInterval: { min: 1, max: 1440 },
  bufferKb: { min: 16, max: 1_048_576 },
  tooltipDelay: { min: 0, max: 10_000 },
  terminationTimeoutMs: { min: 0, max: 600_000 },
  agentTabLimit: { min: 0, max: 1000 },
  agentArchiveLimit: { min: 0, max: 100_000 },
  terminalBellVolume: { min: 0, max: 100 },
  terminalFontSize: { min: 6, max: 72 },
  terminalLineHeight: { min: 0.5, max: 3 },
  terminalColumnWidth: { min: 0.5, max: 2 },
  agentChatFontSize: { min: 6, max: 72 },
  agentCodeFontSize: { min: 6, max: 72 },
} as const;

export const DEFAULT_EXTERNAL_TOOL: ExternalToolValid = {
  id: "",
  name: "",
  description: "",
  group: "External Tools",
  enabled: true,
  program: "",
  arguments: "",
  workingDirectory: "$ProjectFileDir$",
  synchronizeAfter: true,
  openConsole: true,
  outputFilters: [],
};

export const DEFAULT_WORKFLOW: WorkflowSettings = {
  vcs: {
    // IDEA's VcsConfiguration.SHOW_DIRTY_RECURSIVELY is off by default.
    showDirtyDirectories: false,
    createChangelistsAutomatically: false,
    diffAsEditorTab: true,
    mergeEditor: "",
    limitHistory: true,
    historyLimit: 1000,
    git: {
      enabled: true,
      annotate: { ignoreWhitespace: true, movement: "none" },
      inlineBlame: false,
      inlineBlameClickable: true,
      showBranchInProjectView: true,
      showSyncDetailsInProjectView: false,
      includeUntrackedInProjectView: true,
      syncBranchOperations: true,
      executable: "",
      cloneSubmodules: true,
      updateMethod: "merge",
      saveChangesPolicy: "shelve",
      autoUpdateOnPushRejected: false,
      warnCrlf: true,
      warnDetachedHead: true,
      incomingCheck: "check",
      incomingCheckInterval: 15,
      fetchTagsMode: "auto",
      protectedBranches: "master; main",
      signOff: false,
      addCherryPickOrigin: true,
      emptyCherryPick: "skip",
      warnLargeFiles: true,
      largeFileMb: 50,
      warnBadFileNames: true,
      showPushDialog: true,
      pushDialogOnlyProtected: false,
      combineStashAndShelf: false,
      stashDiffTarget: "local",
      stagingArea: false,
      cliStatus: false,
      shareWithContainers: true,
    },
    commit: {
      nonModal: true,
      includeChangesByDefault: true,
      commitAllWhenNothingStaged: true,
      clearInitialMessage: false,
      analyzeCode: true,
      postponeSlowChecks: true,
      checkTodo: true,
      reformat: false,
      optimizeImports: false,
      cleanup: false,
      fixOnCommit: false,
      goFix: false,
      blankLineAfterSubject: true,
      limitSubject: true,
      subjectLimit: 72,
      limitBody: false,
      bodyLimit: 72,
      showRightMargin: true,
      wrapAtMargin: false,
      disabledPluginChecks: [],
      doubleClickOpensDiff: null,
      agentInstructions: "",
      agent: "",
      agentModel: "",
      agentEffort: "",
      agentButton: true,
    },
    confirmation: {
      onCreate: "ask",
      applyToExternalFiles: false,
      onDelete: "ask",
      showUpdateOptions: true,
      confirmDropCommits: true,
      onPatchCreated: "ask",
    },
    shelf: { removeApplied: false },
    issueNavigation: [],
    mappings: { excluded: [], added: [] },
    svn: { executable: "", interactive: true, useCustomConfigDir: false, configDir: "", branchConfigurations: {} },
  },
  build: {
    openToolWindow: "onError",
    focusToolWindow: "never",
    xcodeIndexBuild: true,
    javacVmOptions: "",
    javacOptions: "",
  },
  console: {
    softWrap: false,
    overrideBuffer: true,
    bufferKb: 1024,
    encoding: "UTF-8",
    foldPatterns: [
      "at java.base/jdk.internal.reflect.",
      "at java.base/java.lang.reflect.Method.invoke",
      "at org.junit.",
      "at node:internal/",
      "<frozen importlib._bootstrap",
    ],
    logColors: {
      enabled: false,
      error: "var(--ansi-red)",
      warn: "var(--ansi-yellow)",
      info: "var(--ansi-green)",
      debug: "var(--ansi-cyan)",
      trace: "var(--ansi-magenta)",
    },
  },
  debugger: {
    showOnBreakpoint: true,
    focusAppOnBreakpoint: false,
    hideOnTermination: false,
    unmuteOnFinish: false,
    variablesOnBreakpoint: true,
    breakpointsAnyFile: false,
    runToCursorInlay: true,
    inlineValues: true,
    sortValues: false,
    hideNullElements: false,
    liveWatches: false,
    valueTooltip: true,
    valueTooltipOnSelection: true,
    valueTooltipDelay: 700,
    skipLibraryCode: true,
    debugServerPage: false,
    flutterHotReloadOnSave: true,
    hotSwapAfterCompile: "ask",
    allowExternalLinks: true,
    builtInServerEnabled: true,
    builtInServerPort: 63342,
    cpp: { gdbExecutable: "", lldbDapExecutable: "" },
    python: { attachSubprocess: true, gevent: false, showReturnValues: false },
  },
  run: {
    defaultTarget: "",
    autoDetectConfigurations: true,
    excludedConfigurationTypes: [],
    confirmRerun: true,
    confirmTerminate: true,
    showOnStart: true,
    pinTabs: false,
    terminationTimeoutMs: 3000,
  },
  terminal: {
    startDirectory: "",
    env: {},
    shellPath: "",
    tabName: "",
    appTitleAsTabName: "running",
    keepSshTabName: false,
    audibleBell: true,
    bellVolume: 50,
    closeOnExit: true,
    mouseReporting: true,
    copyOnSelection: false,
    osc52Clipboard: true,
    pasteOnMiddleClick: true,
    rightClickPaste: false,
    overrideIdeShortcuts: true,
    shellIntegration: true,
    useProjectSdks: false,
    highlightHyperlinks: true,
    runCommandsUsingIde: true,
    completionPopup: "parameters",
    optionAsMeta: false,
    escapeToEditor: false,
    cursorShape: "block",
    cursorBlink: true,
    maxFps: "unlimited",
    useEditorFont: true,
    fontFamily: "JetBrains Mono",
    fontSize: 13,
    lineHeight: 1,
    fallbackFontFamily: "",
    columnWidth: 1,
  },
  actionsOnSave: { optimizeImports: false, rearrange: false, cleanup: false },
  externalTools: [],
  externalDiff: { enabled: false, path: "", parameters: "%1 %2 %3" },
  agentSecurity: {
    allowedCommands: [],
    blockedCommands: ["rm -rf *", "rm -rf /", "mkfs*", "dd *", ":(){ :|:& };:", "shutdown*", "reboot*"],
  },
  ...DEFAULT_REMOTE,
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
/** A boolean the user may leave unset. */
const tri = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const text = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const nonEmpty = (v: unknown, d: string) => (typeof v === "string" && v.trim() ? v : d);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const num = (v: unknown, d: number, { min, max }: { min: number; max: number }, int = false) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return d;
  const n = Math.min(max, Math.max(min, v));
  return int ? Math.round(n) : n;
};
const strings = (v: unknown, d: readonly string[]) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [...d];

export function validateVcs(raw: unknown): VcsSettingsValid {
  const d = DEFAULT_WORKFLOW.vcs;
  const v = obj(raw);
  const g = obj(v.git);
  const annotate = obj(g.annotate);
  const c = obj(v.commit);
  const conf = obj(v.confirmation);
  const L = WORKFLOW_LIMITS;
  const confirm = ["ask", "silently", "never"] as const;
  return {
    showDirtyDirectories: bool(v.showDirtyDirectories, d.showDirtyDirectories),
    createChangelistsAutomatically: bool(v.createChangelistsAutomatically, d.createChangelistsAutomatically),
    diffAsEditorTab: bool(v.diffAsEditorTab, d.diffAsEditorTab),
    mergeEditor: text(v.mergeEditor, d.mergeEditor).trim(),
    limitHistory: bool(v.limitHistory, d.limitHistory),
    historyLimit: num(v.historyLimit, d.historyLimit, L.historyLimit, true),
    git: {
      enabled: bool(g.enabled, d.git.enabled),
      annotate: {
        ignoreWhitespace: bool(annotate.ignoreWhitespace, d.git.annotate.ignoreWhitespace),
        movement: oneOf(annotate.movement, ["none", "withinFile", "acrossFiles"], d.git.annotate.movement),
      },
      inlineBlame: bool(g.inlineBlame, d.git.inlineBlame),
      inlineBlameClickable: bool(g.inlineBlameClickable, d.git.inlineBlameClickable),
      showBranchInProjectView: bool(g.showBranchInProjectView, d.git.showBranchInProjectView),
      showSyncDetailsInProjectView: bool(g.showSyncDetailsInProjectView, d.git.showSyncDetailsInProjectView),
      includeUntrackedInProjectView: bool(g.includeUntrackedInProjectView, d.git.includeUntrackedInProjectView),
      syncBranchOperations: bool(g.syncBranchOperations, d.git.syncBranchOperations),
      executable: text(g.executable, d.git.executable).trim(),
      cloneSubmodules: bool(g.cloneSubmodules, d.git.cloneSubmodules),
      updateMethod: oneOf(g.updateMethod, ["merge", "rebase"] as const, d.git.updateMethod),
      saveChangesPolicy: oneOf(g.saveChangesPolicy, ["shelve", "stash"] as const, d.git.saveChangesPolicy),
      autoUpdateOnPushRejected: bool(g.autoUpdateOnPushRejected, d.git.autoUpdateOnPushRejected),
      warnCrlf: bool(g.warnCrlf, d.git.warnCrlf),
      warnDetachedHead: bool(g.warnDetachedHead, d.git.warnDetachedHead),
      incomingCheck: oneOf(g.incomingCheck, ["auto", "always", "check", "never"] as const, d.git.incomingCheck),
      incomingCheckInterval: num(g.incomingCheckInterval, d.git.incomingCheckInterval, L.incomingCheckInterval, true),
      fetchTagsMode: oneOf(g.fetchTagsMode, ["auto", "sync", "always", "never"] as const, d.git.fetchTagsMode),
      protectedBranches: text(g.protectedBranches, d.git.protectedBranches),
      signOff: bool(g.signOff, d.git.signOff),
      addCherryPickOrigin: bool(g.addCherryPickOrigin, d.git.addCherryPickOrigin),
      emptyCherryPick: oneOf(g.emptyCherryPick, ["skip", "createEmpty"] as const, d.git.emptyCherryPick),
      warnLargeFiles: bool(g.warnLargeFiles, d.git.warnLargeFiles),
      largeFileMb: num(g.largeFileMb, d.git.largeFileMb, L.largeFileMb, true),
      warnBadFileNames: bool(g.warnBadFileNames, d.git.warnBadFileNames),
      showPushDialog: bool(g.showPushDialog, d.git.showPushDialog),
      pushDialogOnlyProtected: bool(g.pushDialogOnlyProtected, d.git.pushDialogOnlyProtected),
      combineStashAndShelf: bool(g.combineStashAndShelf, d.git.combineStashAndShelf),
      stashDiffTarget: oneOf(g.stashDiffTarget, ["local", "parent"] as const, d.git.stashDiffTarget),
      stagingArea: bool(g.stagingArea, d.git.stagingArea),
      cliStatus: bool(g.cliStatus, d.git.cliStatus),
      shareWithContainers: bool(g.shareWithContainers, d.git.shareWithContainers),
    },
    commit: {
      nonModal: bool(c.nonModal, d.commit.nonModal),
      includeChangesByDefault: bool(c.includeChangesByDefault, d.commit.includeChangesByDefault),
      commitAllWhenNothingStaged: bool(c.commitAllWhenNothingStaged, d.commit.commitAllWhenNothingStaged),
      clearInitialMessage: bool(c.clearInitialMessage, d.commit.clearInitialMessage),
      analyzeCode: bool(c.analyzeCode, d.commit.analyzeCode),
      postponeSlowChecks: bool(c.postponeSlowChecks, d.commit.postponeSlowChecks),
      checkTodo: bool(c.checkTodo, d.commit.checkTodo),
      reformat: bool(c.reformat, d.commit.reformat),
      optimizeImports: bool(c.optimizeImports, d.commit.optimizeImports),
      cleanup: bool(c.cleanup, d.commit.cleanup),
      fixOnCommit: bool(c.fixOnCommit, d.commit.fixOnCommit),
      goFix: bool(c.goFix, d.commit.goFix),
      blankLineAfterSubject: bool(c.blankLineAfterSubject, d.commit.blankLineAfterSubject),
      limitSubject: bool(c.limitSubject, d.commit.limitSubject),
      subjectLimit: num(c.subjectLimit, d.commit.subjectLimit, L.messageLimit, true),
      limitBody: bool(c.limitBody, d.commit.limitBody),
      bodyLimit: num(c.bodyLimit, d.commit.bodyLimit, L.messageLimit, true),
      showRightMargin: bool(c.showRightMargin, d.commit.showRightMargin),
      wrapAtMargin: bool(c.wrapAtMargin, d.commit.wrapAtMargin),
      disabledPluginChecks: strings(c.disabledPluginChecks, d.commit.disabledPluginChecks),
      doubleClickOpensDiff: tri(c.doubleClickOpensDiff),
      agentInstructions: text(c.agentInstructions, d.commit.agentInstructions),
      agent: text(c.agent, d.commit.agent),
      agentModel: text(c.agentModel, d.commit.agentModel),
      agentEffort: text(c.agentEffort, d.commit.agentEffort),
      agentButton: bool(c.agentButton, d.commit.agentButton),
    },
    confirmation: {
      onCreate: oneOf(conf.onCreate, confirm, d.confirmation.onCreate),
      applyToExternalFiles: bool(conf.applyToExternalFiles, d.confirmation.applyToExternalFiles),
      onDelete: oneOf(conf.onDelete, confirm, d.confirmation.onDelete),
      showUpdateOptions: bool(conf.showUpdateOptions, d.confirmation.showUpdateOptions),
      confirmDropCommits: bool(conf.confirmDropCommits, d.confirmation.confirmDropCommits),
      onPatchCreated: oneOf(conf.onPatchCreated, ["ask", "no", "reveal"] as const, d.confirmation.onPatchCreated),
    },
    shelf: { removeApplied: bool(obj(v.shelf).removeApplied, d.shelf.removeApplied) },
    issueNavigation: Array.isArray(v.issueNavigation)
      ? v.issueNavigation
          .map((x) => obj(x))
          .map((x) => ({ pattern: text(x.pattern, ""), link: text(x.link, "") }))
          .filter((x) => x.pattern.trim())
      : [],
    mappings: {
      excluded: strings(obj(v.mappings).excluded, d.mappings.excluded),
      added: strings(obj(v.mappings).added, d.mappings.added),
    },
    svn: {
      executable: text(obj(v.svn).executable, d.svn.executable),
      // Off by default on Windows, as the backend's default (svn asks on a hidden console there).
      interactive: bool(obj(v.svn).interactive, usePlatform.getState().os !== "windows" && d.svn.interactive),
      useCustomConfigDir: bool(obj(v.svn).useCustomConfigDir, d.svn.useCustomConfigDir),
      configDir: text(obj(v.svn).configDir, d.svn.configDir),
      branchConfigurations: Object.fromEntries(
        Object.entries(obj(obj(v.svn).branchConfigurations))
          .map(([k, cfg]) => {
            const c = obj(cfg);
            return [
              k.trim(),
              {
                trunkUrl: text(c.trunkUrl, "").trim(),
                branchLocations: strings(c.branchLocations, []).filter((s) => s.trim().length > 0),
              },
            ] as const;
          })
          .filter(([k]) => k.length > 0),
      ),
    },
  };
}

/** The optional size is stored as a positive u32, never as free-form JVM arguments. */
export function javacHeapMb(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffff_ffff ? value : null;
}

export function validateBuild(raw: unknown): BuildSettingsValid {
  const d = DEFAULT_WORKFLOW.build;
  const v = obj(raw);
  const when = ["always", "onError", "never"] as const;
  return {
    openToolWindow: oneOf(v.openToolWindow, when, d.openToolWindow),
    focusToolWindow: oneOf(v.focusToolWindow, when, d.focusToolWindow),
    javacHeapMb: javacHeapMb(v.javacHeapMb) ?? undefined,
    xcodeIndexBuild: bool(v.xcodeIndexBuild, d.xcodeIndexBuild),
    javacVmOptions: text(v.javacVmOptions, d.javacVmOptions),
    javacOptions: text(v.javacOptions, d.javacOptions),
  };
}

export function validateConsole(raw: unknown): ConsoleSettingsValid {
  const d = DEFAULT_WORKFLOW.console;
  const v = obj(raw);
  const lc = obj(v.logColors);
  const dl = d.logColors;
  return {
    softWrap: bool(v.softWrap, d.softWrap),
    overrideBuffer: bool(v.overrideBuffer, d.overrideBuffer),
    bufferKb: num(v.bufferKb, d.bufferKb, WORKFLOW_LIMITS.bufferKb, true),
    encoding: nonEmpty(v.encoding, d.encoding),
    foldPatterns: strings(v.foldPatterns, d.foldPatterns),
    logColors: {
      enabled: bool(lc.enabled, dl.enabled),
      error: nonEmpty(lc.error, dl.error),
      warn: nonEmpty(lc.warn, dl.warn),
      info: nonEmpty(lc.info, dl.info),
      debug: nonEmpty(lc.debug, dl.debug),
      trace: nonEmpty(lc.trace, dl.trace),
    },
  };
}

export function validateDebugger(raw: unknown): DebuggerSettingsValid {
  const d = DEFAULT_WORKFLOW.debugger;
  const v = obj(raw);
  const py = obj(v.python);
  const cpp = obj(v.cpp);
  return {
    showOnBreakpoint: bool(v.showOnBreakpoint, d.showOnBreakpoint),
    focusAppOnBreakpoint: bool(v.focusAppOnBreakpoint, d.focusAppOnBreakpoint),
    hideOnTermination: bool(v.hideOnTermination, d.hideOnTermination),
    unmuteOnFinish: bool(v.unmuteOnFinish, d.unmuteOnFinish),
    variablesOnBreakpoint: bool(v.variablesOnBreakpoint, d.variablesOnBreakpoint),
    breakpointsAnyFile: bool(v.breakpointsAnyFile, d.breakpointsAnyFile),
    runToCursorInlay: bool(v.runToCursorInlay, d.runToCursorInlay),
    inlineValues: bool(v.inlineValues, d.inlineValues),
    sortValues: bool(v.sortValues, d.sortValues),
    hideNullElements: bool(v.hideNullElements, d.hideNullElements),
    liveWatches: bool(v.liveWatches, d.liveWatches),
    valueTooltip: bool(v.valueTooltip, d.valueTooltip),
    valueTooltipOnSelection: bool(v.valueTooltipOnSelection, d.valueTooltipOnSelection),
    valueTooltipDelay: num(v.valueTooltipDelay, d.valueTooltipDelay, WORKFLOW_LIMITS.tooltipDelay, true),
    skipLibraryCode: bool(v.skipLibraryCode, d.skipLibraryCode),
    debugServerPage: bool(v.debugServerPage, d.debugServerPage),
    flutterHotReloadOnSave: bool(v.flutterHotReloadOnSave, d.flutterHotReloadOnSave),
    hotSwapAfterCompile: oneOf(v.hotSwapAfterCompile, ["ask", "always", "never"] as const, d.hotSwapAfterCompile),
    allowExternalLinks: bool(v.allowExternalLinks, d.allowExternalLinks),
    builtInServerEnabled: bool(v.builtInServerEnabled, d.builtInServerEnabled),
    builtInServerPort: num(v.builtInServerPort, d.builtInServerPort, { min: 1024, max: 65535 }, true),
    python: {
      attachSubprocess: bool(py.attachSubprocess, d.python.attachSubprocess),
      gevent: bool(py.gevent, d.python.gevent),
      showReturnValues: bool(py.showReturnValues, d.python.showReturnValues),
    },
    cpp: {
      gdbExecutable: text(cpp.gdbExecutable, d.cpp.gdbExecutable),
      lldbDapExecutable: text(cpp.lldbDapExecutable, d.cpp.lldbDapExecutable),
    },
  };
}

export function validateRun(raw: unknown): RunSettingsValid {
  const d = DEFAULT_WORKFLOW.run;
  const v = obj(raw);
  return {
    defaultTarget: text(v.defaultTarget, ""),
    autoDetectConfigurations: bool(v.autoDetectConfigurations, d.autoDetectConfigurations),
    excludedConfigurationTypes: strings(v.excludedConfigurationTypes, d.excludedConfigurationTypes),
    confirmRerun: bool(v.confirmRerun, d.confirmRerun),
    confirmTerminate: bool(v.confirmTerminate, d.confirmTerminate),
    showOnStart: bool(v.showOnStart, d.showOnStart),
    pinTabs: bool(v.pinTabs, d.pinTabs),
    terminationTimeoutMs: num(
      v.terminationTimeoutMs,
      d.terminationTimeoutMs,
      WORKFLOW_LIMITS.terminationTimeoutMs,
      true,
    ),
  };
}

export function validateExternalDiff(raw: unknown): ExternalDiffValid {
  const d = DEFAULT_WORKFLOW.externalDiff;
  const v = obj(raw);
  return {
    enabled: bool(v.enabled, d.enabled),
    path: text(v.path, d.path).trim(),
    parameters: text(v.parameters, d.parameters),
  };
}

export function validateTerminal(raw: unknown): TerminalSettingsValid {
  const d = DEFAULT_WORKFLOW.terminal;
  const v = obj(raw);
  const env: Record<string, string> = {};
  for (const [k, val] of Object.entries(obj(v.env))) if (k.trim() && typeof val === "string") env[k] = val;
  return {
    startDirectory: text(v.startDirectory, d.startDirectory).trim(),
    env,
    shellPath: text(v.shellPath, d.shellPath).trim(),
    tabName: nonEmpty(v.tabName, d.tabName),
    appTitleAsTabName: oneOf(v.appTitleAsTabName, ["running", "always", "off"] as const, d.appTitleAsTabName),
    keepSshTabName: bool(v.keepSshTabName, d.keepSshTabName),
    audibleBell: bool(v.audibleBell, d.audibleBell),
    bellVolume: num(v.bellVolume, d.bellVolume, WORKFLOW_LIMITS.terminalBellVolume, true),
    closeOnExit: bool(v.closeOnExit, d.closeOnExit),
    mouseReporting: bool(v.mouseReporting, d.mouseReporting),
    copyOnSelection: bool(v.copyOnSelection, d.copyOnSelection),
    osc52Clipboard: bool(v.osc52Clipboard, d.osc52Clipboard),
    pasteOnMiddleClick: bool(v.pasteOnMiddleClick, d.pasteOnMiddleClick),
    rightClickPaste: bool(v.rightClickPaste, d.rightClickPaste),
    overrideIdeShortcuts: bool(v.overrideIdeShortcuts, d.overrideIdeShortcuts),
    shellIntegration: bool(v.shellIntegration, d.shellIntegration),
    useProjectSdks: bool(v.useProjectSdks, d.useProjectSdks),
    highlightHyperlinks: bool(v.highlightHyperlinks, d.highlightHyperlinks),
    runCommandsUsingIde: bool(v.runCommandsUsingIde, d.runCommandsUsingIde),
    completionPopup: oneOf(v.completionPopup, ["parameters", "always", "never"] as const, d.completionPopup),
    optionAsMeta: bool(v.optionAsMeta, d.optionAsMeta),
    escapeToEditor: bool(v.escapeToEditor, d.escapeToEditor),
    cursorShape: oneOf(v.cursorShape, ["block", "underline", "bar"] as const, d.cursorShape),
    cursorBlink: bool(v.cursorBlink, d.cursorBlink),
    maxFps: oneOf(v.maxFps, ["unlimited", "60", "30", "15", "10", "5"] as const, d.maxFps),
    useEditorFont: bool(v.useEditorFont, d.useEditorFont),
    fontFamily: nonEmpty(v.fontFamily, d.fontFamily),
    fontSize: num(v.fontSize, d.fontSize, WORKFLOW_LIMITS.terminalFontSize),
    lineHeight: num(v.lineHeight, d.lineHeight, WORKFLOW_LIMITS.terminalLineHeight),
    fallbackFontFamily: text(v.fallbackFontFamily, d.fallbackFontFamily).trim(),
    columnWidth: num(v.columnWidth, d.columnWidth, WORKFLOW_LIMITS.terminalColumnWidth),
  };
}

export function validateActionsOnSave(raw: unknown): ActionsOnSaveValid {
  const v = obj(raw);
  const d = DEFAULT_WORKFLOW.actionsOnSave;
  return {
    optimizeImports: bool(v.optimizeImports, d.optimizeImports),
    rearrange: bool(v.rearrange, d.rearrange),
    cleanup: bool(v.cleanup, d.cleanup),
  };
}

export function validateExternalTools(raw: unknown): ExternalToolValid[] {
  if (!Array.isArray(raw)) return [];
  const d = DEFAULT_EXTERNAL_TOOL;
  const seen = new Set<string>();
  const out: ExternalToolValid[] = [];
  raw.forEach((item, i) => {
    const t = obj(item);
    const name = text(t.name, "").trim();
    if (!name) return;
    let id = text(t.id, "").trim() || `tool${i + 1}`;
    while (seen.has(id)) id += "_";
    seen.add(id);
    out.push({
      id,
      name,
      description: text(t.description, d.description),
      group: nonEmpty(t.group, d.group),
      enabled: bool(t.enabled, d.enabled),
      program: text(t.program, d.program),
      arguments: text(t.arguments, d.arguments),
      workingDirectory: text(t.workingDirectory, d.workingDirectory),
      synchronizeAfter: bool(t.synchronizeAfter, d.synchronizeAfter),
      openConsole: bool(t.openConsole, d.openConsole),
      outputFilters: strings(t.outputFilters, d.outputFilters),
    });
  });
  return out;
}

export function validateAgentSecurity(raw: unknown): AgentSecurityValid {
  const v = obj(raw);
  const d = DEFAULT_WORKFLOW.agentSecurity;
  return {
    allowedCommands: strings(v.allowedCommands, d.allowedCommands),
    blockedCommands: strings(v.blockedCommands, d.blockedCommands),
  };
}

export const DEFAULT_AGENT_RUNS: AgentRunSettingsValid = { tabLimit: 1, archiveLimit: 999 };

/** From `mcpServer` (Agents › IDE MCP Server). */
export function validateAgentRuns(raw: unknown): AgentRunSettingsValid {
  const v = obj(raw);
  const d = DEFAULT_AGENT_RUNS;
  return {
    tabLimit: num(v.agentTabLimit, d.tabLimit, WORKFLOW_LIMITS.agentTabLimit, true),
    archiveLimit: num(v.agentArchiveLimit, d.archiveLimit, WORKFLOW_LIMITS.agentArchiveLimit, true),
  };
}

export function validateWorkflow(raw: unknown): WorkflowSettings {
  const root = obj(raw);
  return {
    vcs: validateVcs(root.vcs),
    build: validateBuild(root.build),
    console: validateConsole(root.console),
    debugger: validateDebugger(root.debugger),
    run: validateRun(root.run),
    terminal: validateTerminal(root.terminal),
    actionsOnSave: validateActionsOnSave(root.actionsOnSave),
    externalTools: validateExternalTools(root.externalTools),
    externalDiff: validateExternalDiff(root.externalDiff),
    agentSecurity: validateAgentSecurity(root.agentSecurity),
    ...validateRemote(root),
  };
}

// ---------------------------------------------------------------------------
// Live, normalised view of the effective settings.

let cachedRaw: unknown = Symbol("unset");
let cached: WorkflowSettings = DEFAULT_WORKFLOW;

/** Normalised settings of the open project (defaults without one). Cached per settings object. */
export function workflowSettings(): WorkflowSettings {
  const raw = useProject.getState().settings;
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cached = validateWorkflow(raw);
  }
  return cached;
}

/** Settings › Console › Use soft wraps in console, written by the consoles' toolbar toggle. */
export async function setConsoleSoftWrap(softWrap: boolean): Promise<void> {
  useProject.setState({
    settings: await call(commands.settingsSet("global", "console.softWrap", JSON.stringify(softWrap))),
  });
}

/**
 * Writes the global client layer and updates a conflicting project override so the choice takes
 * effect at once.
 */
async function writeToggle(key: string, value: boolean, read: (s: WorkflowSettings) => boolean): Promise<void> {
  let settings = await call(commands.settingsSet("global", key, JSON.stringify(value)));
  if (read(validateWorkflow(settings)) !== value) {
    settings = await call(commands.settingsSet("project", key, JSON.stringify(value)));
  }
  useProject.setState({ settings });
}

/**
 * Settings › Version Control › Confirmation › Open diff as editor tab, written by the diff
 * viewer's settings menu for the main and diff windows.
 */
export function setDiffAsEditorTab(asEditorTab: boolean): Promise<void> {
  return writeToggle("vcs.diffAsEditorTab", asEditorTab, (s) => s.vcs.diffAsEditorTab);
}

/** Settings › Debugger › Unmute breakpoints on session finish, written by the debugger's More menu. */
export function setUnmuteOnFinish(unmute: boolean): Promise<void> {
  return writeToggle("debugger.unmuteOnFinish", unmute, (s) => s.debugger.unmuteOnFinish);
}

/** React hook over one section, e.g. `useWorkflowSettings((s) => s.terminal)`. */
export function useWorkflowSettings<T>(select: (s: WorkflowSettings) => T): T {
  return useProject((p) => {
    if (p.settings !== cachedRaw) {
      cachedRaw = p.settings;
      cached = validateWorkflow(p.settings);
    }
    return select(cached);
  });
}

/**
 * Main menu entries (submenu and action ids) left out while Settings › Git › Enable Git integration
 * is off. A project with a working copy of another system (`otherVcs`) keeps the version control menu.
 */
export function hiddenMenuEntries(settings: WorkflowSettings = workflowSettings(), otherVcs = false): string[] {
  if (settings.vcs.git.enabled) return [];
  return otherVcs ? ["vcs.cloneProject"] : ["git", "vcs.cloneProject"];
}

/** Calls `listener` whenever a section changes (deep-compared by JSON), not initially. */
export function onWorkflowSettingsChange<T>(
  select: (s: WorkflowSettings) => T,
  listener: (value: T, prev: T) => void,
): () => void {
  let prev = select(workflowSettings());
  let prevJson = JSON.stringify(prev);
  return useProject.subscribe((s, old) => {
    if (s.settings === old.settings) return;
    const next = select(workflowSettings());
    const json = JSON.stringify(next);
    if (json === prevJson) return;
    const before = prev;
    prev = next;
    prevJson = json;
    listener(next, before);
  });
}

/** Macros usable in External Tools arguments / working directory (IDEA names). */
export const EXTERNAL_TOOL_MACROS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "$FilePath$", description: "Absolute path of the current file" },
  { name: "$FileDir$", description: "Directory of the current file" },
  { name: "$FileName$", description: "Name of the current file" },
  { name: "$FileNameWithoutExtension$", description: "File name without extension" },
  { name: "$FileExt$", description: "Extension of the current file" },
  { name: "$FileFQPackage$", description: "Package name" },
  { name: "$ModuleFileDir$", description: "Module file directory" },
  { name: "$FileRelativePath$", description: "Path of the current file relative to the project" },
  { name: "$FileDirRelativeToProjectRoot$", description: "Directory of the current file relative to the project" },
  { name: "$ProjectFileDir$", description: "Project root directory" },
  { name: "$ProjectName$", description: "Project name" },
  { name: "$LineNumber$", description: "Caret line number (1-based)" },
  { name: "$ColumnNumber$", description: "Caret column number (1-based)" },
  { name: "$SelectedText$", description: "Text selected in the editor" },
  { name: "$Prompt$", description: "Asks for a value when the tool runs" },
  { name: "$WORKSPACE_DIR$", description: "" },
  { name: "$PROJECT_DIR$", description: "" },
  { name: "$USER_HOME$", description: "" },
  { name: "$FILE$", description: "" },
  { name: "$AffectedModuleNames$", description: "" },
  { name: "$Classpath$", description: "" },
  { name: "$ClasspathEntry$", description: "" },
  { name: "$ClipboardContent$", description: "" },
  { name: "$ContentRoot$", description: "" },
  { name: "$FileClass$", description: "" },
  { name: "$FileDirName$", description: "" },
  { name: "$FileDirPathFromParent(dir)$", description: "" },
  { name: "$FileDirRelativeToSourcepath$", description: "" },
  { name: "$FileEncoding$", description: "" },
  { name: "$FileNameWithoutAllExtensions$", description: "" },
  { name: "$FilePackage$", description: "" },
  { name: "$FileParentDir$", description: "" },
  { name: "$FilePathRelativeToProjectRoot$", description: "" },
  { name: "$FilePathRelativeToSourcepath$", description: "" },
  { name: "$FilePrompt$", description: "" },
  { name: "$FileRelativeDir$", description: "" },
  { name: "$IsMake$", description: "" },
  { name: "$JavaDocPath$", description: "" },
  { name: "$JDKPath$", description: "" },
  { name: "$ModuleFilePath$", description: "" },
  { name: "$ModuleName$", description: "" },
  { name: "$ModuleSdkPath$", description: "" },
  { name: "$ModuleSourcePath$", description: "" },
  { name: "$OSName$", description: "" },
  { name: "$OutputPath$", description: "" },
  { name: "$Password$", description: "" },
  { name: "$Projectpath$", description: "" },
  { name: "$RemoteProjectFileDir$", description: "" },
  { name: "$SelectionEndColumn$", description: "" },
  { name: "$SelectionEndLine$", description: "" },
  { name: "$SelectionStartColumn$", description: "" },
  { name: "$SelectionStartLine$", description: "" },
  { name: "$Sourcepath$", description: "" },
  { name: "$SourcepathEntry$", description: "" },
  { name: "$TempDir$", description: "" },
  { name: "$UnixSeparators(path)$", description: "" },
  { name: "$MODULE_DIR$", description: "" },
  { name: "$MODULE_WORKING_DIR$", description: "" },
];

/** Agents › IDE MCP Server limits on the Run tool window's agent tabs. */
export function agentRunSettings(): AgentRunSettingsValid {
  return validateAgentRuns(obj(useProject.getState().settings).mcpServer);
}

/** React hook over {@link agentRunSettings}. */
export function useAgentRunSettings(): AgentRunSettingsValid {
  const raw = useProject((p) => obj(p.settings).mcpServer);
  return validateAgentRuns(raw);
}

const PROVIDER_PREFIX = "service:";

/** The `vcs.commit.agent` value that asks the provider `service` directly. */
export const commitProviderValue = (service: string) => `${PROVIDER_PREFIX}${service}`;

/** The provider a `vcs.commit.agent` value names; `null` for an agent. */
export const commitProviderOf = (agent: string): string | null =>
  agent.startsWith(PROVIDER_PREFIX) ? agent.slice(PROVIDER_PREFIX.length) : null;

/** The `vcs.commit.agentModel` value of a provider's model: the same name can be offered over several protocols. */
export const commitModelValue = (model: Pick<AiModel, "id" | "protocol">) => `${model.protocol}:${model.id}`;

export function commitModelOf(value: string): Pick<AiModel, "id" | "protocol"> {
  const colon = value.indexOf(":");
  return { protocol: value.slice(0, colon) as AiModel["protocol"], id: value.slice(colon + 1) };
}
