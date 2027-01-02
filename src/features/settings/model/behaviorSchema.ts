/**
 * Appearance & Behavior settings beyond the basics in `schema.ts`: extra
 * Appearance / System Settings fields and the Notifications page. Mirrors the
 * `ide-core::settings` defaults; validation never throws.
 */

import { isThemeChoiceId, type ThemeChoiceId } from "@/platform/themes";
import type { FileIconThemeOptions, ThemeBackgroundImage, ThemeGlass } from "@/bindings";
import { usePlatform } from "@/platform/platformInfo";
import { isSoundId, type SoundId } from "@/platform/sound";
import { ZOOM_LIMITS } from "@/platform/zoom";
import { validateIconThemeOptionsMap } from "@/platform/iconThemeOptions";
import { version as appVersion } from "../../../../package.json";

export type Antialiasing = "subpixel" | "greyscale" | "none";

/** IDEA's antialiasing default: Subpixel (ClearType) on Windows, Greyscale elsewhere. */
function defaultAntialiasing(): Antialiasing {
  return usePlatform.getState().os === "windows" ? "subpixel" : "greyscale";
}
export type OpenProjectIn = "ask" | "new" | "same" | "tab";
export type CloseRemoteWindow = "ask" | "keep" | "stop";
export type NotificationDisplay = "balloon" | "sticky" | "none";
export type NavigationBarPosition = "top" | "statusBar" | "hidden";
export type BackgroundImageFill = "scale" | "plain" | "tile";
export const BACKGROUND_IMAGE_ANCHORS = [
  "top-left",
  "top",
  "top-right",
  "left",
  "center",
  "right",
  "bottom-left",
  "bottom",
  "bottom-right",
] as const;
export type BackgroundImageAnchor = (typeof BACKGROUND_IMAGE_ANCHORS)[number];

export type BackgroundImageScope = "surfaces" | "window";

/** Appearance › Background Image; an empty `path` shows no image. */
export interface BackgroundImageValid {
  path: string;
  /** Percent, 0–100. */
  opacity: number;
  fill: BackgroundImageFill;
  anchor: BackgroundImageAnchor;
  scope: BackgroundImageScope;
}

/** Appearance › Glass. Solidity is percent; 100 is opaque. */
export interface GlassSettingsValid {
  enabled: boolean;
  uiSolidity: number;
  popupSolidity: number;
  blur: number;
  saturation: number;
}

export const DEFAULT_GLASS: GlassSettingsValid = {
  enabled: false,
  uiSolidity: 30,
  popupSolidity: 50,
  blur: 24,
  saturation: 180,
};
export type PresentationAssistantSize = "small" | "medium" | "large";
export const PRESENTATION_ASSISTANT_POSITIONS = [
  "top-left",
  "top",
  "top-right",
  "bottom-left",
  "bottom",
  "bottom-right",
] as const;
export type PresentationAssistantPosition = (typeof PRESENTATION_ASSISTANT_POSITIONS)[number];
export const PRESENTATION_ASSISTANT_DURATION = { min: 1, max: 60 } as const;

/** Appearance › Presentation Assistant: the name and shortcut of each action the user runs. */
export interface PresentationAssistantValid {
  enabled: boolean;
  size: PresentationAssistantSize;
  durationSeconds: number;
  position: PresentationAssistantPosition;
  /** Also show the other platform's shortcut (macOS ⇄ Windows/Linux). */
  alternateKeymap: boolean;
}
/** Themes selectable as "preferred" when syncing with the OS. */
export type ConcreteTheme = ThemeChoiceId;

export interface AppearanceExtras {
  syncWithOs: boolean;
  preferredLightTheme: ConcreteTheme;
  preferredDarkTheme: ConcreteTheme;
  /** A plugin's file icon theme (`<pluginId>/<themeId>`); empty for the built-in icons. */
  fileIconTheme: string;
  fileIconThemeOptions: Record<string, FileIconThemeOptions>;
  zoom: number;
  useCustomFont: boolean;
  uiFontFamily: string;
  uiFontFallback: string;
  contrastScrollbars: boolean;
  redGreenVision: boolean;
  reduceMotion: boolean;
  differentToolWindowBackground: boolean;
  compactMode: boolean;
  /** IDEA "Use smaller indents in trees": tool window trees indent less per level. */
  smallTreeIndents: boolean;
  /**
   * Trees that opt in (the Project view) keep the folders containing the top row pinned while scrolling.
   */
  treeStickyScroll: boolean;
  /**
   * Most folders the sticky stack holds, within `TREE_STICKY_MAX_ROWS`.
   */
  treeStickyScrollMaxRows: number;
  /** IDEA "Smooth scrolling" (Linux: WebKitGTK animates each mouse wheel step). */
  smoothScrolling: boolean;
  /** macOS: distance of a mouse wheel step, in percent of the system's; the backend applies it. */
  mouseWheelSpeed: number;
  fullPathInTitle: boolean;
  /** Project tabs of a window group take the width of their names instead of sharing the row. */
  projectTabsFitNames: boolean;
  projectColorsInToolbar: boolean;
  projectColorFullWidth: boolean;
  projectColorStrength: number;
  dndWithAltOnly: boolean;
  menuIcons: boolean;
  mainMenuStyle: "hamburger" | "merged" | "toolbar";
  /** A lone Alt press focuses or opens the main menu (IDEA `ide.windows.main.menu.focus.on.alt`). */
  mainMenuAlt: boolean;
  menuMnemonics: boolean;
  /** Settings open in a native window of their own; off opens the in-page dialog (#3797). */
  settingsInSeparateWindow: boolean;
  ideAntialiasing: Antialiasing;
  editorAntialiasing: Antialiasing;
  showToolWindowBars: boolean;
  showToolWindowNames: boolean;
  showToolWindowBadges: boolean;
  widescreenToolWindows: boolean;
  rememberToolWindowSizes: boolean;
  toggleToolWindowsOnShortcut: boolean;
  toolWindowOpenIn: boolean;
  /** View › Appearance › Toolbar; hidden leaves IDEA's compact window header. */
  showMainToolbar: boolean;
  showStatusBar: boolean;
  /** The tab bar switching between open project windows. */
  showProjectTabs: boolean;
  /** The project window switcher in the left sidebar; opt-in, off by default. */
  showProjectWindowRail: boolean;
  /** View › Appearance › Navigation Bar: the file path breadcrumbs, shown above
   * the editor, in the status bar, or not at all. */
  navigationBar: NavigationBarPosition;
  backgroundImage: BackgroundImageValid;
  /** `null` follows the selected theme (`effectiveGlass`). */
  glass: GlassSettingsValid | null;
  presentationAssistant: PresentationAssistantValid;
}

export interface DateFormatValid {
  overrideSystem: boolean;
  pattern: string;
  use24Hour: boolean;
  pretty: boolean;
}

export type UpdateSourceSetting = "auto" | "github" | "cnb";
export type UpdateChannelSetting = "stable" | "nightly";

/** The channel this build updates from by default, as the backend's `UpdateChannel::of_version`. */
export const BUILD_UPDATE_CHANNEL: UpdateChannelSetting = appVersion.includes("-nightly.") ? "nightly" : "stable";

export interface GeneralExtras {
  openProjectIn: OpenProjectIn;
  /** macOS: Next / Previous Window skip windows on other desktops (Spaces). */
  cycleWindowsOnCurrentDesktop: boolean;
  /** Remote Development › When closing a remote window: ask, or always keep / stop the backend. */
  closeRemoteWindow: CloseRemoteWindow;
  updateSource: UpdateSourceSetting;
  /** System Settings › Updates › Update channel; defaults to the running build's channel. */
  updateChannel: UpdateChannelSetting;
  autoCheckUpdates: boolean;
  autoDownloadUpdates: boolean;
  /** System Settings › Updates › Plugins: announce newer versions of installed plugins. */
  autoCheckPluginUpdates: boolean;
  /** Download them without asking; they are installed the next time OpenIDEA starts. */
  autoDownloadPluginUpdates: boolean;
  /** System Settings: no network requests the user did not ask for. */
  blockBackgroundRequests: boolean;
  /** System Settings › Updates: show the What's New page after the app starts a new version. */
  showWhatsNewAfterUpdate: boolean;
  /** Version the app last started with; empty on the first run. */
  lastRunVersion: string;
  defaultProjectDirectory: string;
  saveOnIdle: boolean;
  idleSeconds: number;
  /** General › Project: keep at most this many recent projects; 0 uses the default cap of 30. */
  recentProjectsLimit: number;
  /** Hibernate background project tabs after `hibernateInactiveTabsMinutes` without focus. */
  hibernateInactiveTabs: boolean;
  hibernateInactiveTabsMinutes: number;
  /** Stop web language servers after `stopIdleLanguageServersMinutes` without an open file. */
  stopIdleLanguageServers: boolean;
  stopIdleLanguageServersMinutes: number;
  dateFormat: DateFormatValid;
}

export interface NotificationGroupValid {
  display: NotificationDisplay;
  log: boolean;
}

/** When a finished terminal command notifies (#3712, Settings › Notifications › Terminal). */
export type TerminalCompletionMode = "off" | "longRunning" | "all";

export type AgentSound = SoundId | "none";
export type AgentSoundsValid = Record<"finished" | "input" | "failed", AgentSound>;

export interface NotificationsValid {
  balloons: boolean;
  sound: boolean;
  /** Volume of the IDE chime and the agent sounds, in percent (0–100). */
  volume: number;
  /** Sound of each agent event, whatever `sound` says; `none` leaves it to `sound`. */
  agentSounds: AgentSoundsValid;
  /** Mirror balloon notifications to the OS when no OpenIDEA window is focused. */
  systemNotifications: boolean;
  /** Flash the taskbar or Dock icon when an agent waits for an answer and no OpenIDEA window is focused. */
  flashTaskbarOnAgentRequest: boolean;
  /** Show the number of agent tasks waiting for the user on the app's icon. */
  showAgentTasksOnAppIcon: boolean;
  /** Terminal command completions: off, long-running ones only (default), or every one. */
  terminalCompletion: TerminalCompletionMode;
  /** Mode `longRunning`: the run time a command must reach, in seconds. */
  terminalThresholdSeconds: number;
  groups: Record<string, NotificationGroupValid>;
  muted: MutedNotificationValid[];
}

/** A notification muted with Don't Show Again: matched by `id`, listed by `title`. */
export interface MutedNotificationValid {
  id: string;
  title: string;
  verbatim: boolean;
}

function validateMuted(raw: unknown): MutedNotificationValid[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): MutedNotificationValid[] => {
    if (!entry || typeof entry !== "object") return [];
    const { id, title, verbatim } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id.trim()) return [];
    return [{ id, title: typeof title === "string" && title.trim() ? title : id, verbatim: verbatim === true }];
  });
}

export const IDLE_LIMITS = { min: 1, max: 3600 } as const;
export const RECENT_PROJECTS_LIMIT = { min: 0, max: 200 } as const;
export const HIBERNATE_TAB_MINUTES_LIMITS = { min: 1, max: 1440 } as const;
export const MOUSE_WHEEL_SPEED = { min: 10, max: 400 } as const;
export const PROJECT_COLOR_STRENGTH = { min: 10, max: 70 } as const;
/**
 * Range of the "Maximum number of folders" setting for sticky folders in trees.
 */
export const TREE_STICKY_MAX_ROWS = { min: 1, max: 20 } as const;

export const DEFAULT_APPEARANCE_EXTRAS: AppearanceExtras = {
  syncWithOs: false,
  preferredLightTheme: "light",
  preferredDarkTheme: "dark",
  fileIconTheme: "",
  fileIconThemeOptions: {},
  zoom: 100,
  useCustomFont: false,
  uiFontFamily: "Inter",
  uiFontFallback: "",
  contrastScrollbars: false,
  redGreenVision: false,
  reduceMotion: false,
  differentToolWindowBackground: false,
  compactMode: false,
  smallTreeIndents: false,
  treeStickyScroll: false,
  treeStickyScrollMaxRows: 5,
  smoothScrolling: true,
  mouseWheelSpeed: 100,
  fullPathInTitle: false,
  projectTabsFitNames: false,
  projectColorsInToolbar: true,
  projectColorFullWidth: false,
  projectColorStrength: 22,
  dndWithAltOnly: false,
  menuIcons: true,
  mainMenuStyle: "hamburger",
  mainMenuAlt: true,
  menuMnemonics: true,
  settingsInSeparateWindow: true,
  ideAntialiasing: defaultAntialiasing(),
  editorAntialiasing: defaultAntialiasing(),
  showToolWindowBars: true,
  showToolWindowNames: false,
  showToolWindowBadges: true,
  widescreenToolWindows: false,
  rememberToolWindowSizes: false,
  toggleToolWindowsOnShortcut: false,
  toolWindowOpenIn: false,
  showMainToolbar: true,
  showStatusBar: true,
  showProjectTabs: true,
  showProjectWindowRail: false,
  navigationBar: "statusBar",
  backgroundImage: { path: "", opacity: 15, fill: "scale", anchor: "center", scope: "surfaces" },
  glass: null,
  presentationAssistant: {
    enabled: false,
    size: "medium",
    durationSeconds: 4,
    position: "bottom",
    alternateKeymap: false,
  },
};

const NAV_BAR_POSITIONS: readonly NavigationBarPosition[] = ["top", "statusBar", "hidden"];

export const DEFAULT_GENERAL_EXTRAS: GeneralExtras = {
  openProjectIn: "ask",
  cycleWindowsOnCurrentDesktop: false,
  closeRemoteWindow: "ask",
  updateSource: "auto",
  updateChannel: BUILD_UPDATE_CHANNEL,
  autoCheckUpdates: true,
  autoDownloadUpdates: false,
  autoCheckPluginUpdates: true,
  autoDownloadPluginUpdates: false,
  blockBackgroundRequests: false,
  showWhatsNewAfterUpdate: true,
  lastRunVersion: "",
  defaultProjectDirectory: "",
  saveOnIdle: false,
  idleSeconds: 15,
  recentProjectsLimit: 0,
  hibernateInactiveTabs: false,
  hibernateInactiveTabsMinutes: 30,
  stopIdleLanguageServers: true,
  stopIdleLanguageServersMinutes: 30,
  dateFormat: { overrideSystem: false, pattern: "dd.MM.yyyy", use24Hour: true, pretty: true },
};

export const DEFAULT_NOTIFICATIONS: NotificationsValid = {
  balloons: true,
  sound: false,
  volume: 50,
  agentSounds: { finished: "none", input: "none", failed: "none" },
  systemNotifications: true,
  flashTaskbarOnAgentRequest: true,
  showAgentTasksOnAppIcon: true,
  terminalCompletion: "longRunning",
  terminalThresholdSeconds: 10,
  groups: {},
  muted: [],
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const int = (v: unknown, d: number, { min, max }: { min: number; max: number }) =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : d;

const AA: readonly Antialiasing[] = ["subpixel", "greyscale", "none"];
const concrete = (v: unknown, d: ConcreteTheme): ConcreteTheme => (isThemeChoiceId(v) ? v : d);
const DISPLAYS: readonly NotificationDisplay[] = ["balloon", "sticky", "none"];
const TERMINAL_COMPLETIONS: readonly TerminalCompletionMode[] = ["off", "longRunning", "all"];

export function validateAppearanceExtras(raw: unknown): AppearanceExtras {
  const a = obj(raw);
  const d = DEFAULT_APPEARANCE_EXTRAS;
  const b = (k: keyof AppearanceExtras) => bool(a[k], d[k] as boolean);
  return {
    // A legacy `theme = "system"` means syncing too.
    syncWithOs: bool(a.syncWithOs, d.syncWithOs) || a.theme === "system",
    preferredLightTheme: concrete(a.preferredLightTheme, d.preferredLightTheme),
    preferredDarkTheme: concrete(a.preferredDarkTheme, d.preferredDarkTheme),
    fileIconTheme:
      typeof a.fileIconTheme === "string" && /^[^/\s]+\/[^/\s]+$/.test(a.fileIconTheme) ? a.fileIconTheme : "",
    fileIconThemeOptions: validateIconThemeOptionsMap(a.fileIconThemeOptions),
    zoom: int(a.zoom, d.zoom, ZOOM_LIMITS),
    useCustomFont: b("useCustomFont"),
    uiFontFamily: typeof a.uiFontFamily === "string" && a.uiFontFamily.trim() ? a.uiFontFamily.trim() : d.uiFontFamily,
    uiFontFallback: typeof a.uiFontFallback === "string" ? a.uiFontFallback.trim() : d.uiFontFallback,
    contrastScrollbars: b("contrastScrollbars"),
    redGreenVision: b("redGreenVision"),
    reduceMotion: b("reduceMotion"),
    differentToolWindowBackground: b("differentToolWindowBackground"),
    compactMode: b("compactMode"),
    smallTreeIndents: b("smallTreeIndents"),
    treeStickyScroll: b("treeStickyScroll"),
    treeStickyScrollMaxRows: int(a.treeStickyScrollMaxRows, d.treeStickyScrollMaxRows, TREE_STICKY_MAX_ROWS),
    smoothScrolling: b("smoothScrolling"),
    mouseWheelSpeed: int(a.mouseWheelSpeed, d.mouseWheelSpeed, MOUSE_WHEEL_SPEED),
    fullPathInTitle: b("fullPathInTitle"),
    projectTabsFitNames: b("projectTabsFitNames"),
    projectColorsInToolbar: b("projectColorsInToolbar"),
    projectColorFullWidth: b("projectColorFullWidth"),
    projectColorStrength: int(a.projectColorStrength, d.projectColorStrength, PROJECT_COLOR_STRENGTH),
    dndWithAltOnly: b("dndWithAltOnly"),
    menuIcons: b("menuIcons"),
    mainMenuStyle: oneOf(a.mainMenuStyle, ["hamburger", "merged", "toolbar"], d.mainMenuStyle),
    mainMenuAlt: b("mainMenuAlt"),
    menuMnemonics: b("menuMnemonics"),
    settingsInSeparateWindow: b("settingsInSeparateWindow"),
    ideAntialiasing: oneOf(a.ideAntialiasing, AA, defaultAntialiasing()),
    editorAntialiasing: oneOf(a.editorAntialiasing, AA, defaultAntialiasing()),
    showToolWindowBars: b("showToolWindowBars"),
    showToolWindowNames: b("showToolWindowNames"),
    showToolWindowBadges: b("showToolWindowBadges"),
    widescreenToolWindows: b("widescreenToolWindows"),
    rememberToolWindowSizes: b("rememberToolWindowSizes"),
    toggleToolWindowsOnShortcut: b("toggleToolWindowsOnShortcut"),
    toolWindowOpenIn: b("toolWindowOpenIn"),
    showMainToolbar: b("showMainToolbar"),
    showStatusBar: b("showStatusBar"),
    showProjectTabs: b("showProjectTabs"),
    showProjectWindowRail: b("showProjectWindowRail"),
    // Legacy settings stored this as `showNavigationBar: bool` (`true` = shown,
    // which was the status bar); `navigationBar` is the three-state key.
    navigationBar: (() => {
      const legacy = a.showNavigationBar;
      if (!("navigationBar" in a) && typeof legacy === "boolean") return legacy ? "statusBar" : "hidden";
      return oneOf(a.navigationBar, NAV_BAR_POSITIONS, d.navigationBar);
    })(),
    backgroundImage: validateBackgroundImage(a.backgroundImage),
    glass: validateGlass(a.glass),
    presentationAssistant: validatePresentationAssistant(a.presentationAssistant),
  };
}

function validatePresentationAssistant(raw: unknown): PresentationAssistantValid {
  const p = obj(raw);
  const d = DEFAULT_APPEARANCE_EXTRAS.presentationAssistant;
  return {
    enabled: bool(p.enabled, d.enabled),
    size: oneOf(p.size, ["small", "medium", "large"], d.size),
    durationSeconds: int(p.durationSeconds, d.durationSeconds, PRESENTATION_ASSISTANT_DURATION),
    position: oneOf(p.position, PRESENTATION_ASSISTANT_POSITIONS, d.position),
    alternateKeymap: bool(p.alternateKeymap, d.alternateKeymap),
  };
}

/** The glass in effect: the user's own, else the theme's over the defaults, else off. */
export function effectiveGlass(own: GlassSettingsValid | null, theme: ThemeGlass | undefined): GlassSettingsValid {
  if (own) return own;
  return theme ? (validateGlass({ ...DEFAULT_GLASS, ...theme }) ?? DEFAULT_GLASS) : DEFAULT_GLASS;
}

function validateGlass(raw: unknown): GlassSettingsValid | null {
  if (raw === null || typeof raw !== "object") return null;
  const value = obj(raw);
  const d = DEFAULT_GLASS;
  return {
    enabled: value.enabled === true,
    uiSolidity: int(value.uiSolidity, d.uiSolidity, { min: 0, max: 100 }),
    popupSolidity: int(value.popupSolidity, d.popupSolidity, { min: 0, max: 100 }),
    blur: int(value.blur, d.blur, { min: 0, max: 40 }),
    saturation: int(value.saturation, d.saturation, { min: 100, max: 300 }),
  };
}

/** The background image in effect: the user's own, else the theme's (with the user's "Apply to"). */
export function effectiveBackgroundImage(
  own: BackgroundImageValid,
  theme: ThemeBackgroundImage | undefined,
): BackgroundImageValid {
  if (own.path || !theme) return own;
  const set = Object.fromEntries(Object.entries(theme).filter(([, v]) => v !== null && v !== undefined));
  return validateBackgroundImage({ ...DEFAULT_APPEARANCE_EXTRAS.backgroundImage, ...set, scope: own.scope });
}

function validateBackgroundImage(raw: unknown): BackgroundImageValid {
  const b = obj(raw);
  const d = DEFAULT_APPEARANCE_EXTRAS.backgroundImage;
  return {
    path: typeof b.path === "string" ? b.path.trim() : d.path,
    opacity: int(b.opacity, d.opacity, { min: 0, max: 100 }),
    fill: oneOf(b.fill, ["scale", "plain", "tile"], d.fill),
    anchor: oneOf(b.anchor, BACKGROUND_IMAGE_ANCHORS, d.anchor),
    scope: oneOf(b.scope, ["surfaces", "window"] as const, d.scope),
  };
}

export function validateGeneralExtras(raw: unknown): GeneralExtras {
  const g = obj(raw);
  const d = DEFAULT_GENERAL_EXTRAS;
  const df = obj(g.dateFormat);
  return {
    openProjectIn: oneOf(g.openProjectIn, ["ask", "new", "same", "tab"] as const, d.openProjectIn),
    cycleWindowsOnCurrentDesktop: bool(g.cycleWindowsOnCurrentDesktop, d.cycleWindowsOnCurrentDesktop),
    closeRemoteWindow: oneOf(g.closeRemoteWindow, ["ask", "keep", "stop"] as const, d.closeRemoteWindow),
    updateSource: oneOf(g.updateSource, ["auto", "github", "cnb"] as const, d.updateSource),
    updateChannel: oneOf(g.updateChannel, ["stable", "nightly"] as const, d.updateChannel),
    autoCheckUpdates: bool(g.autoCheckUpdates, d.autoCheckUpdates),
    autoDownloadUpdates: bool(g.autoDownloadUpdates, d.autoDownloadUpdates),
    autoCheckPluginUpdates: bool(g.autoCheckPluginUpdates, d.autoCheckPluginUpdates),
    autoDownloadPluginUpdates: bool(g.autoDownloadPluginUpdates, d.autoDownloadPluginUpdates),
    blockBackgroundRequests: bool(g.blockBackgroundRequests, d.blockBackgroundRequests),
    showWhatsNewAfterUpdate: bool(g.showWhatsNewAfterUpdate, d.showWhatsNewAfterUpdate),
    lastRunVersion: typeof g.lastRunVersion === "string" ? g.lastRunVersion : d.lastRunVersion,
    defaultProjectDirectory: typeof g.defaultProjectDirectory === "string" ? g.defaultProjectDirectory : "",
    saveOnIdle: bool(g.saveOnIdle, d.saveOnIdle),
    idleSeconds: int(g.idleSeconds, d.idleSeconds, IDLE_LIMITS),
    recentProjectsLimit: int(g.recentProjectsLimit, d.recentProjectsLimit, RECENT_PROJECTS_LIMIT),
    hibernateInactiveTabs: bool(g.hibernateInactiveTabs, d.hibernateInactiveTabs),
    hibernateInactiveTabsMinutes: int(
      g.hibernateInactiveTabsMinutes,
      d.hibernateInactiveTabsMinutes,
      HIBERNATE_TAB_MINUTES_LIMITS,
    ),
    stopIdleLanguageServers: bool(g.stopIdleLanguageServers, d.stopIdleLanguageServers),
    stopIdleLanguageServersMinutes: int(
      g.stopIdleLanguageServersMinutes,
      d.stopIdleLanguageServersMinutes,
      HIBERNATE_TAB_MINUTES_LIMITS,
    ),
    dateFormat: {
      overrideSystem: bool(df.overrideSystem, d.dateFormat.overrideSystem),
      pattern: typeof df.pattern === "string" && df.pattern.trim() ? df.pattern : d.dateFormat.pattern,
      use24Hour: bool(df.use24Hour, d.dateFormat.use24Hour),
      pretty: bool(df.pretty, d.dateFormat.pretty),
    },
  };
}

export function validateNotifications(raw: unknown): NotificationsValid {
  const n = obj(raw);
  const sounds = obj(n.agentSounds);
  const sound = (v: unknown): AgentSound => (isSoundId(v) ? v : "none");
  const groups: Record<string, NotificationGroupValid> = {};
  for (const [id, v] of Object.entries(obj(n.groups))) {
    const g = obj(v);
    groups[id] = { display: oneOf(g.display, DISPLAYS, "balloon"), log: bool(g.log, true) };
  }
  return {
    balloons: bool(n.balloons, DEFAULT_NOTIFICATIONS.balloons),
    sound: bool(n.sound, DEFAULT_NOTIFICATIONS.sound),
    volume: int(n.volume, DEFAULT_NOTIFICATIONS.volume, { min: 0, max: 100 }),
    agentSounds: { finished: sound(sounds.finished), input: sound(sounds.input), failed: sound(sounds.failed) },
    systemNotifications: bool(n.systemNotifications, DEFAULT_NOTIFICATIONS.systemNotifications),
    flashTaskbarOnAgentRequest: bool(n.flashTaskbarOnAgentRequest, DEFAULT_NOTIFICATIONS.flashTaskbarOnAgentRequest),
    showAgentTasksOnAppIcon: bool(n.showAgentTasksOnAppIcon, DEFAULT_NOTIFICATIONS.showAgentTasksOnAppIcon),
    terminalCompletion: oneOf(n.terminalCompletion, TERMINAL_COMPLETIONS, DEFAULT_NOTIFICATIONS.terminalCompletion),
    terminalThresholdSeconds: int(n.terminalThresholdSeconds, DEFAULT_NOTIFICATIONS.terminalThresholdSeconds, {
      min: 1,
      max: 86_400,
    }),
    groups,
    muted: validateMuted(n.muted),
  };
}
