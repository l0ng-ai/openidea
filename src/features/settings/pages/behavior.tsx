/**
 * Appearance & Behavior pages, laid out like IntelliJ IDEA / PyCharm:
 * Appearance, System Settings (+ Language and Region, Date Formats, HTTP Proxy) and
 * Notifications. Every option is wired (see `appearanceRuntime`, workbench
 * theme / tool windows / notifications, app title / windows, `platform/dateFormat`).
 */

import { FontPicker } from "../components/FontPicker";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import clsx from "clsx";
import { useFormFactor } from "@/platform/formFactor";
import { shortcutLabel } from "@/platform/keymap";
import { usePlatform, webkitGtkAtLeast } from "@/platform/platformInfo";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import type { LocalDataInfo } from "@/bindings";
import { notifications } from "@/workbench/contributions";
import {
  applyPhoneZoom,
  isPhoneZoomClient,
  loadPhoneZoom,
  PHONE_ZOOM_STEPS,
  savePhoneZoom,
  ZOOM_LIMITS,
} from "@/platform/zoom";
import { customSchemes } from "@/platform/colorScheme";
import { formatTimestamp } from "@/platform/dateFormat";
import { isSoundId, playSound } from "@/platform/sound";
import { Button, Checkbox, IconButton, Input, List, Popup, type SelectOption, Slider, T } from "@/ui";
import { NOTIFICATION_GROUPS, projectMutedNotifications, restoreInProject } from "@/workbench/notificationStore";
import {
  ColorSwatches,
  FormGroup,
  NumberInput,
  Row,
  SearchLabel,
  Select,
  SettingToggle,
  Toggle,
} from "../components/Form";
import { useLabelMatch, usePageContext, useSearchQuery, useSetting, useSettingsFormFor } from "../components/context";
import {
  type AgentSound,
  type AgentSoundsValid,
  HIBERNATE_TAB_MINUTES_LIMITS,
  IDLE_LIMITS,
  MOUSE_WHEEL_SPEED,
  PROJECT_COLOR_STRENGTH,
  RECENT_PROJECTS_LIMIT,
  TREE_STICKY_MAX_ROWS,
  type Antialiasing,
  type BackgroundImageAnchor,
  type BackgroundImageFill,
  type BackgroundImageValid,
  type ConcreteTheme,
  DEFAULT_APPEARANCE_EXTRAS,
  type DateFormatValid,
  type NotificationDisplay,
  type NotificationGroupValid,
  type NavigationBarPosition,
  type OpenProjectIn,
  PRESENTATION_ASSISTANT_DURATION,
  type PresentationAssistantPosition,
  type PresentationAssistantSize,
} from "../model/behaviorSchema";
import { readAppIcon } from "../appIcon";
import { appIconChanged, bundledLogo, useCustomAppIcon } from "@/platform/appIcon";
import { labelMatches } from "../model/pages";
import { ACCENT_PRESETS, LIMITS, type ThemeId } from "../model/schema";
import type { OptionSpec, PageSpec } from "./spec";
import { HTTP_PROXY_PAGE } from "./httpProxy";
import styles from "./Behavior.module.css";
import { LOCALES, SUPPORTED_LOCALES, tx, txPart, useT, useTx } from "@/platform/i18n";
import {
  BUILTIN_THEMES,
  useContributedIconThemes,
  useContributedSchemes,
  useContributedThemes,
} from "@/platform/themes";
import {
  currentThemeChoice,
  originDetail,
  prefersLight,
  previewTheme,
  resolveThemeChoice,
  schemeSelectOptions,
  subscribeScheme,
  themeSelectOptions,
  useThemeChoices,
} from "@/workbench/theme";
import { themePreview } from "@/workbench/quickSwitch";
import { selectPage, setQuery, stagedOnly, stageInProject, useSettingsDialog } from "../model/staging";
import {
  effectiveBackgroundImage,
  effectiveGlass,
  type GlassSettingsValid,
  type MutedNotificationValid,
} from "../model/behaviorSchema";

const BUILTIN_THEME_LABELS = BUILTIN_THEMES.map((t) => t.label);

export const APPEARANCE_GROUP = "Appearance & Behavior";

/** Checkbox bound to a key, optionally disabled. */
function BoundToggle({ k, label, hint, disabled }: { k: string; label: string; hint?: ReactNode; disabled?: boolean }) {
  const [value, set] = useSetting<boolean>(k);
  return <Toggle label={label} checked={!!value} onChange={set} hint={hint} disabled={disabled} />;
}

function Indented({ children }: { children: ReactNode }) {
  return <FormGroup indented>{children}</FormGroup>;
}

// ---------------------------------------------------------------------------
// Appearance

/** Shows the theme picked in Settings in this window until Apply, or the selected one again. */
const showPicked = (id: ConcreteTheme) => previewTheme(id !== currentThemeChoice() ? id : null);

function AppearanceTheme() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  return (
    <>
      {phone && isPhoneZoomClient() && <PhoneZoomRow />}
      <ThemeRow />
    </>
  );
}

function ThemeRow() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [theme, setTheme] = useSetting<ThemeId>("appearance.theme");
  const [sync, setSync] = useSetting<boolean>("appearance.syncWithOs");
  const [light, setLight] = useSetting<ConcreteTheme>("appearance.preferredLightTheme");
  const [dark, setDark] = useSetting<ConcreteTheme>("appearance.preferredDarkTheme");
  const [open, setOpen] = useState(false);
  const gear = useRef<HTMLButtonElement>(null);
  const matched = useLabelMatch("Sync with OS");
  const choices = useThemeChoices();
  const shown: ConcreteTheme = theme === "system" ? "light" : theme;
  // The theme under the pointer shows as in Quick Switch; the one picked here shows until Apply or Cancel.
  const picker = useMemo(() => themePreview(), []);
  const previewed = useRef(false);
  useEffect(
    () => () => {
      if (previewed.current) previewTheme(null);
    },
    [],
  );
  // The staged theme can also change without the list, e.g. by Reset.
  useEffect(() => {
    if (previewed.current) showPicked(shown);
  }, [shown]);
  const preview = (id: ConcreteTheme | null) => {
    previewed.current = true;
    if (id !== null) return picker.preview(id);
    // The picker takes back only its own hover preview, not a theme picked here earlier.
    picker.restore();
    showPicked(shown);
  };
  return (
    <Row
      label="Theme"
      hint={
        <button type="button" className={styles.link} onClick={() => selectPage("plugins#themes")}>
          <T>Get more themes</T>
        </button>
      }
    >
      <Select<ConcreteTheme>
        value={shown}
        options={themeSelectOptions(choices, shown)}
        onChange={setTheme}
        onPreview={phone ? undefined : preview}
        aria-label="Theme"
        className={styles.themeSelect}
        disabled={sync}
      />
      <span className={clsx(styles.themeSync, matched && styles.matched)}>
        <Checkbox
          checked={sync}
          onChange={(on) => {
            setSync(on);
            // Legacy "system" theme: make the explicit choice concrete.
            if (!on && theme === "system") setTheme("light");
          }}
          label={<SearchLabel text="Sync with OS" />}
        />
        <IconButton
          ref={gear}
          icon="settings"
          size="small"
          title="Preferred themes for light and dark OS mode"
          aria-label="Preferred themes"
          disabled={!sync}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        />
      </span>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={gear}
        placement="bottom-start"
        offset={4}
        aria-label="Preferred themes"
      >
        <FormGroup className={styles.preferredThemes}>
          <Row label="Preferred theme for light OS mode">
            <Select<ConcreteTheme>
              value={light}
              options={themeSelectOptions(choices, light)}
              onChange={setLight}
              aria-label="Preferred light theme"
            />
          </Row>
          <Row label="Preferred theme for dark OS mode">
            <Select<ConcreteTheme>
              value={dark}
              options={themeSelectOptions(choices, dark)}
              onChange={setDark}
              aria-label="Preferred dark theme"
            />
          </Row>
        </FormGroup>
      </Popup>
    </Row>
  );
}

function ColorSchemeRow() {
  const [scheme, setScheme] = useSetting<string>("editor.colorScheme");
  const [customs] = useSetting<unknown>("editor.customSchemes", "global");
  // Theme plugins contribute schemes too; subscribe so they appear as soon as their plugin loads.
  const contributed = useContributedSchemes((s) => s.schemes);
  const options = schemeSelectOptions(customSchemes(customs), scheme, contributed);
  return (
    <Indented>
      <Row label="Editor color scheme">
        <Select value={scheme} options={options} onChange={setScheme} aria-label="Editor color scheme" />
      </Row>
    </Indented>
  );
}

/** Plugins' file icon themes; the row shows once one is installed (or still selected). */
function FileIconThemeRow() {
  const [value, setValue] = useSetting<string>("appearance.fileIconTheme");
  const themes = useContributedIconThemes((s) => s.themes);
  if (!themes.length && !value) return null;
  const options: SelectOption[] = [
    { value: "", label: "Default" },
    ...[...themes]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((t) => ({ value: t.id, label: t.label, detail: originDetail(t) })),
  ];
  if (value && !themes.some((t) => t.id === value))
    options.push({ value, label: value.slice(value.indexOf("/") + 1), detail: "Plugin not enabled" });
  return (
    <Indented>
      <Row label="File icon theme">
        <Select value={value ?? ""} options={options} onChange={setValue} aria-label="File icon theme" />
      </Row>
    </Indented>
  );
}

function AccentRow() {
  const [accent, setAccent] = useSetting<string>("appearance.accent");
  return (
    <Indented>
      <Row label="Accent color">
        <ColorSwatches
          value={accent}
          presets={ACCENT_PRESETS}
          onChange={setAccent}
          aria-label="Accent color"
          useColorPicker
        />
      </Row>
    </Indented>
  );
}

function ToolWindowBackgroundRow() {
  return (
    <Indented>
      <BoundToggle
        k="appearance.differentToolWindowBackground"
        label="Different tool window background"
        hint="Use lighter color in the dark theme and darker color in the light theme as a background"
      />
    </Indented>
  );
}

const ZOOMS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300].filter(
  (z) => z >= ZOOM_LIMITS.min && z <= ZOOM_LIMITS.max,
);

function PhoneZoomRow() {
  const { pageId, scope } = usePageContext();
  const phoneZoom = useSettingsFormFor(pageId, scope).useExternal<number>(
    "phone.zoom",
    loadPhoneZoom(),
    async (value) => applyPhoneZoom(savePhoneZoom(value)),
  );
  const zoom = phoneZoom.value;
  const options = (
    PHONE_ZOOM_STEPS.includes(zoom as (typeof PHONE_ZOOM_STEPS)[number])
      ? [...PHONE_ZOOM_STEPS]
      : [...PHONE_ZOOM_STEPS, zoom].sort((a, b) => a - b)
  ).map((z) => ({
    value: String(z),
    label: `${z}%`,
  }));
  return (
    <Row label="Zoom" hint="Applies to this device only.">
      <Select value={String(zoom)} options={options} onChange={(v) => phoneZoom.set(Number(v))} aria-label="Zoom" />
    </Row>
  );
}

function ZoomRow() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  if (isPhoneZoomClient()) return phone ? null : <PhoneZoomRow />;
  return <DesktopZoomRow />;
}

function DesktopZoomRow() {
  const [zoom, setZoom] = useSetting<number>("appearance.zoom");
  const options = (ZOOMS.includes(zoom) ? ZOOMS : [...ZOOMS, zoom].sort((a, b) => a - b)).map((z) => ({
    value: String(z),
    label: `${z}%`,
  }));
  const t = useT();
  const key = (id: string, fallback: string) => shortcutLabel(id) ?? fallback;
  return (
    <Row label="Zoom">
      <Select value={String(zoom)} options={options} onChange={(v) => setZoom(Number(v))} aria-label="Zoom" />
      <span className={styles.note}>
        {t("settings.zoom.hint", {
          zoomIn: key("view.zoomIn", "⌃⌥="),
          zoomOut: key("view.zoomOut", "⌃⌥-"),
          reset: key("view.resetZoom", "⌃⌥0"),
        })}
      </span>
    </Row>
  );
}

function CustomFontRow() {
  const [on, setOn] = useSetting<boolean>("appearance.useCustomFont");
  const [family, setFamily] = useSetting<string>("appearance.uiFontFamily");
  const [fallback, setFallback] = useSetting<string>("appearance.uiFontFallback");
  const [size, setSize] = useSetting<number>("appearance.uiFontSize");
  const id = useId();
  const matched = useLabelMatch("Use custom font");
  return (
    <div className={clsx(styles.customFontRow, matched && styles.matched)} data-search-match={matched || undefined}>
      <span className={styles.fontCheck}>
        <Checkbox checked={on} onChange={setOn} label={<SearchLabel text="Use custom font:" />} />
      </span>
      <FontPicker
        label="UI font"
        disabled={!on}
        value={family}
        onChange={setFamily}
        defaultFamily={DEFAULT_APPEARANCE_EXTRAS.uiFontFamily}
      />
      <div className={clsx(styles.fontSize, !on && styles.disabled)}>
        <label htmlFor={`${id}-size`}>
          <SearchLabel text="Size:" />
        </label>
        <NumberInput
          id={`${id}-size`}
          value={size}
          onChange={setSize}
          {...LIMITS.uiFontSize}
          integer
          disabled={!on}
          aria-label="UI font size"
        />
      </div>
      <label className={clsx(styles.fontLabel, !on && styles.disabled)} htmlFor={`${id}-fallback`}>
        <SearchLabel text="Fallback font:" />
      </label>
      <FontPicker
        id={`${id}-fallback`}
        label="UI fallback font"
        disabled={!on}
        value={fallback}
        onChange={setFallback}
        allowEmpty
      />
    </div>
  );
}

/** Two-column checkbox grid (IDEA "UI Options"). */
function Grid({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className={styles.grid}>
      <div className={styles.column}>{left}</div>
      <div className={styles.column}>{right}</div>
    </div>
  );
}

function MainMenuStyleRow() {
  const frameless = usePlatform((s) => s.framelessTitleBar);
  const [mainMenuStyle, setMainMenuStyle] = useSetting<"hamburger" | "merged" | "toolbar">("appearance.mainMenuStyle");
  if (!frameless) return null;
  return (
    <Row label="Main menu">
      <Select
        value={mainMenuStyle ?? "hamburger"}
        options={[
          { value: "hamburger", label: "Hamburger button" },
          { value: "merged", label: "Merged with main toolbar" },
          { value: "toolbar", label: "Separate toolbar" },
        ]}
        onChange={setMainMenuStyle}
        aria-label="Main menu"
      />
    </Row>
  );
}

function ProjectColorsOption() {
  const [on, setOn] = useSetting<boolean>("appearance.projectColorsInToolbar");
  const [strength, setStrength] = useSetting<number>("appearance.projectColorStrength");
  const id = useId();
  return (
    <>
      <Toggle
        label="Use project colors in main toolbar"
        hint="Distinguish projects with different colors in the main toolbar"
        checked={on}
        onChange={setOn}
      />
      <Indented>
        <Row label="Project color strength" htmlFor={id} disabled={!on}>
          <input
            id={id}
            type="range"
            className={styles.strengthSlider}
            min={PROJECT_COLOR_STRENGTH.min}
            max={PROJECT_COLOR_STRENGTH.max}
            step={1}
            value={strength}
            disabled={!on}
            onChange={(e) => setStrength(Number(e.target.value))}
          />
          <NumberInput
            value={strength}
            min={PROJECT_COLOR_STRENGTH.min}
            max={PROJECT_COLOR_STRENGTH.max}
            integer
            unit="%"
            disabled={!on}
            aria-label="Project color strength"
            onChange={setStrength}
          />
        </Row>
        <BoundToggle k="appearance.projectColorFullWidth" label="Use full-width project color" disabled={!on} />
      </Indented>
    </>
  );
}

/**
 * The sticky folders switch and the most folders the stack holds.
 */
function TreeStickyOption() {
  const [on, setOn] = useSetting<boolean>("appearance.treeStickyScroll");
  const [maxRows, setMaxRows] = useSetting<number>("appearance.treeStickyScrollMaxRows");
  const id = useId();
  return (
    <>
      <Toggle
        label="Show sticky folders while scrolling"
        hint="Folders that contain the top row stay pinned in the Project view"
        checked={on}
        onChange={setOn}
      />
      <Indented>
        <Row label="Maximum number of folders" htmlFor={id} disabled={!on}>
          <NumberInput
            id={id}
            value={maxRows}
            min={TREE_STICKY_MAX_ROWS.min}
            max={TREE_STICKY_MAX_ROWS.max}
            integer
            disabled={!on}
            aria-label="Maximum number of folders"
            onChange={setMaxRows}
          />
        </Row>
      </Indented>
    </>
  );
}

/** The project window switchers side by side: the top tab row and the left sidebar rail. */
function ProjectWindowToggles() {
  return (
    <Grid
      left={<BoundToggle k="appearance.showProjectTabs" label="Show project window tabs" />}
      right={<BoundToggle k="appearance.showProjectWindowRail" label="Show open project windows in the sidebar" />}
    />
  );
}

/** Only macOS returns the last window to Welcome; on Windows and Linux closing it exits the app. */
function CloseWithoutWelcomeOption() {
  const mac = usePlatform((s) => s.os === "macos");
  if (!mac) return null;
  return (
    <SettingToggle
      k="general.closeWithoutWelcome"
      label="Close the window instead of showing the Welcome screen"
      hint="When this is the only window, closing a project or a file closes the window. On macOS, the app stays in the Dock."
    />
  );
}

function UiOptionsGrid() {
  const supportsMnemonics = usePlatform((s) => s.os === "windows" || s.os === "linux");
  return (
    <Grid
      left={
        <>
          <BoundToggle k="appearance.compactMode" label="Compact mode" hint="UI elements take up less screen space" />
          <BoundToggle k="appearance.fullPathInTitle" label="Always show full path in window header" />
          <BoundToggle
            k="appearance.projectTabsFitNames"
            label="Size project tabs to their names"
            hint="Project tabs of a window group no longer share the row equally"
          />
          <ProjectColorsOption />
        </>
      }
      right={
        <>
          <BoundToggle
            k="appearance.dndWithAltOnly"
            label="Drag-and-drop with Alt pressed only"
            hint="Applies to editor tabs and tool window buttons"
          />
          <BoundToggle
            k="appearance.smallTreeIndents"
            label="Use smaller indents in trees"
            hint="Project, Structure, Commit and other tool window trees indent less per level"
          />
          <TreeStickyOption />
          <BoundToggle k="appearance.menuIcons" label="Display icons in menu items" />
          {supportsMnemonics && <BoundToggle k="appearance.menuMnemonics" label="Enable mnemonics in menu" />}
          <BoundToggle
            k="appearance.mainMenuAlt"
            label="Open main menu with a lone Alt press"
            hint="When off, Alt key combinations still work but pressing Alt alone does not focus the main menu"
          />
        </>
      }
    />
  );
}

/** Smooth scrolling's hint; on Wayland WebKitGTK 2.54+ animates wheel scrolling itself and ignores the setting. */
export function smoothScrollingHint(wayland: boolean, webkitVersion: string | null): string {
  if (wayland && webkitGtkAtLeast(webkitVersion, 2, 54))
    return "Animates each mouse wheel step. On Wayland with WebKitGTK 2.54 and newer, WebKit animates wheel scrolling itself and ignores this setting.";
  return "Animates each mouse wheel step. Turn it off if scrolling stutters";
}

/** Linux (with desktop) only: WebKitGTK's wheel animation */
function SmoothScrollingRow() {
  const linux = usePlatform((s) => s.os === "linux");
  const wayland = usePlatform((s) => s.wayland);
  const webkitVersion = usePlatform((s) => s.webkitVersion);
  if (!isTauri() || !linux) return null;
  return (
    <BoundToggle
      k="appearance.smoothScrolling"
      label="Smooth scrolling"
      hint={smoothScrollingHint(wayland, webkitVersion)}
    />
  );
}

const APP_BADGE_LABEL = "Show the number of agent tasks waiting for you on the taskbar or Dock icon";

/** Only where the app's icon can show the number. */
function AppBadgeRow() {
  const supported = usePlatform((s) => s.appBadge);
  if (!supported) return null;
  return <BoundToggle k="notifications.showAgentTasksOnAppIcon" label={APP_BADGE_LABEL} />;
}

/** macOS desktop only: the native side scales the wheel steps before the page sees them. */
export function MouseWheelSpeedRow() {
  const macos = usePlatform((s) => s.os === "macos");
  const [speed, setSpeed] = useSetting<number>("appearance.mouseWheelSpeed");
  const id = useId();
  if (!isTauri() || !macos) return null;
  return (
    <Row
      label="Mouse wheel scrolling speed"
      hint="How far each wheel step scrolls. Trackpad and Magic Mouse scrolling doesn't change"
      htmlFor={id}
    >
      <NumberInput
        id={id}
        value={speed}
        min={MOUSE_WHEEL_SPEED.min}
        max={MOUSE_WHEEL_SPEED.max}
        integer
        unit="%"
        aria-label="Mouse wheel scrolling speed"
        onChange={setSpeed}
      />
    </Row>
  );
}

/** Desktop only: the browser build always shows Settings in the page. */
function SettingsWindowRow() {
  if (!isTauri()) return null;
  return (
    <BoundToggle
      k="appearance.settingsInSeparateWindow"
      label="Open Settings in a separate window"
      hint="When off, Settings opens as a dialog in the project window, which is faster"
    />
  );
}

const AA_OPTIONS: SelectOption<Antialiasing>[] = [
  { value: "subpixel", label: "Subpixel" },
  { value: "greyscale", label: "Greyscale" },
  { value: "none", label: "No antialiasing" },
];

const PRESENTATION_SIZE_OPTIONS: SelectOption<PresentationAssistantSize>[] = [
  { value: "small", label: "Small" },
  { value: "medium", label: "Medium" },
  { value: "large", label: "Large" },
];

const PRESENTATION_POSITION_OPTIONS: SelectOption<PresentationAssistantPosition>[] = [
  { value: "top-left", label: "Top left" },
  { value: "top", label: "Top center" },
  { value: "top-right", label: "Top right" },
  { value: "bottom-left", label: "Bottom left" },
  { value: "bottom", label: "Bottom center" },
  { value: "bottom-right", label: "Bottom right" },
];

const NAV_BAR_OPTIONS: SelectOption<NavigationBarPosition>[] = [
  { value: "top", label: "Top" },
  { value: "statusBar", label: "Status Bar" },
  { value: "hidden", label: "Don't show" },
];

const FILL_OPTIONS: SelectOption<BackgroundImageFill>[] = [
  { value: "scale", label: "Scale" },
  { value: "plain", label: "Original size" },
  { value: "tile", label: "Tile" },
];

const ANCHOR_OPTIONS: SelectOption<BackgroundImageAnchor>[] = [
  { value: "center", label: "Center" },
  { value: "top-left", label: "Top left" },
  { value: "top", label: "Top" },
  { value: "top-right", label: "Top right" },
  { value: "left", label: "Left" },
  { value: "right", label: "Right" },
  { value: "bottom-left", label: "Bottom left" },
  { value: "bottom", label: "Bottom" },
  { value: "bottom-right", label: "Bottom right" },
];

const SCOPE_OPTIONS: readonly { value: BackgroundImageValid["scope"]; label: string }[] = [
  { value: "surfaces", label: "Editor and tool windows" },
  { value: "window", label: "Entire window" },
];

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];

const BACKGROUND_IMAGE = "appearance.backgroundImage";

/** Whether the project's settings file has its own background image: `null` if it can't be read, `undefined` until then. */
function useProjectHasImage(enabled: boolean): boolean | null | undefined {
  // Replaced when another window writes settings.
  const base = useSettingsDialog((s) => s.base);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const know = (has: boolean | null) =>
      live && useSettingsDialog.setState((s) => ({ projectHas: { ...s.projectHas, [BACKGROUND_IMAGE]: has } }));
    call(commands.settingsProjectHas(BACKGROUND_IMAGE)).then(know, (e: unknown) => {
      console.warn("cannot read the project's settings", e);
      know(null);
    });
    return () => {
      live = false;
    };
  }, [enabled, base]);
  return useSettingsDialog((s) => s.projectHas[BACKGROUND_IMAGE]);
}

/** The background image being edited: this project's own while "This project only" is on, else the global one. */
function useBackgroundImageSetting() {
  const { pageId } = usePageContext();
  const [global, setGlobal] = useSetting<BackgroundImageValid>(BACKGROUND_IMAGE, "global");
  const [project, setProject] = useSetting<BackgroundImageValid>(BACKGROUND_IMAGE, "project");
  const staged = useSettingsDialog((s) => stagedOnly(s, "project", BACKGROUND_IMAGE));
  const newProjects = useSettingsDialog((s) => s.newProjects);
  const hasProject = useProject((s) => !!s.project);
  // A remote window keeps Appearance in this computer's global settings (CLIENT_SETTINGS_KEYS).
  const remote = useRemote((s) => s.session !== null);
  const available = hasProject && !newProjects && !remote && isTauri();
  const saved = useProjectHasImage(available);
  const loading = available && saved === undefined;
  const projectOnly = available && (staged === undefined ? saved === true : staged !== null);
  const bg = projectOnly || loading ? project : global;
  return {
    bg,
    set: (patch: Partial<BackgroundImageValid>) => {
      // Not known yet which of the two an edit belongs to.
      if (!loading) (projectOnly ? setProject : setGlobal)({ ...bg, ...patch });
    },
    projectOnly,
    /** `undefined` where a project can't have its own image; `null` while its settings aren't known. */
    setProjectOnly: !available
      ? undefined
      : saved == null
        ? null
        : (on: boolean) => stageInProject(pageId, BACKGROUND_IMAGE, on, saved),
  };
}

/** Appearance › Background Image: an image shown through the project window. */
function BackgroundImageRows() {
  const { bg, set, projectOnly, setProjectOnly } = useBackgroundImageSetting();
  // Without an image of the user's own, the selected theme's shows, with its own opacity, fill and anchor.
  const themeId = useStagedThemeChoice();
  const theme = useContributedThemes((s) => s.themes.find((t) => t.id === themeId));
  const fromTheme = !bg.path && !!theme?.backgroundImage;
  const image = effectiveBackgroundImage(bg, theme?.backgroundImage);
  const id = useId();
  const tr = useTx();
  const [preview, setPreview] = useState<{ path: string; url?: string; error?: string } | null>(null);
  useEffect(() => {
    const path = image.path;
    if (!path || !isTauri()) return;
    let live = true;
    call(commands.fsReadImage(path)).then(
      (url) => live && setPreview({ path, url }),
      (e: unknown) => live && setPreview({ path, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [image.path]);
  const shown = preview?.path === image.path ? preview : null;
  const name = theme?.label ?? "";
  const browse = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      multiple: false,
      title: tr("Background Image"),
      defaultPath: bg.path || undefined,
      filters: [{ name: tr("Image files"), extensions: IMAGE_EXTENSIONS }],
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) set({ path });
  };
  const off = !image.path;
  const hint = shown?.error
    ? tr`Cannot load the image: ${shown.error}`
    : fromTheme
      ? tr("Choose an image to use your own instead")
      : undefined;
  return (
    <>
      <Row label="Image" htmlFor={id} hint={hint}>
        <Input
          id={id}
          className={styles.pathInput}
          value={bg.path}
          placeholder={fromTheme ? tr`From the theme ${name}` : tr("None")}
          onChange={(e) => set({ path: e.target.value })}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Browse"
          disabled={!isTauri()}
          onClick={() => void browse()}
        />
        {shown?.url && <img className={styles.backgroundPreview} src={shown.url} alt="" />}
      </Row>
      {setProjectOnly !== undefined && (
        <Toggle
          label="This project only"
          hint="Kept in the project's .openidea/settings.toml. Other projects show the global image."
          checked={projectOnly}
          disabled={setProjectOnly === null}
          onChange={(on) => setProjectOnly?.(on)}
        />
      )}
      <Indented>
        <Row label="Opacity">
          <NumberInput
            value={image.opacity}
            min={0}
            max={100}
            integer
            unit="%"
            disabled={off || fromTheme}
            aria-label="Opacity"
            onChange={(opacity) => set({ opacity })}
          />
        </Row>
        <Row label="Fill">
          <Select
            value={image.fill}
            options={FILL_OPTIONS}
            disabled={off || fromTheme}
            onChange={(fill) => set({ fill })}
            aria-label="Fill"
          />
        </Row>
        <Row label="Anchor">
          <Select
            value={image.anchor}
            options={ANCHOR_OPTIONS}
            disabled={off || fromTheme}
            onChange={(anchor) => set({ anchor })}
            aria-label="Anchor"
          />
        </Row>
        <Row label="Apply to">
          <Select
            value={bg.scope}
            options={SCOPE_OPTIONS}
            disabled={off}
            onChange={(scope) => set({ scope })}
            aria-label="Apply to"
          />
        </Row>
      </Indented>
      <GlassRows disabled={off} />
    </>
  );
}

/** Appearance › App icon: the user's own SVG instead of the installed icon. Applies at once. */
function AppIconRow() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const wayland = usePlatform((s) => s.wayland);
  const input = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const custom = useCustomAppIcon();
  const [error, setError] = useState<string>();
  const tr = useTx();
  const change = async (file: File | null) => {
    try {
      const icon = file && (await readAppIcon(file));
      if (isTauri()) await call(commands.appIconSet(icon && icon.images));
      appIconChanged(icon && icon.preview);
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  if (phone)
    return (
      <Row label="App icon">
        <span className={styles.note}>
          <T>Change the app icon in the desktop IDE.</T>
        </span>
      </Row>
    );
  const hint =
    error ??
    (wayland
      ? "Also changes the launcher's icon, which Wayland desktops show for the window. AppImage and Flatpak installs keep the installed icon"
      : "Shown in the Dock or taskbar instead of the installed icon, also while OpenIDEA is closed");
  return (
    <div className={styles.appIconGroup}>
      <Row label="App icon" hint={hint}>
        <img className={styles.appIconPreview} src={custom ?? bundledLogo} alt="" draggable={false} />
        <Button ref={choose} size="small" onClick={() => input.current?.click()}>
          Choose SVG…
        </Button>
        {custom && (
          <Button
            size="small"
            onClick={() => {
              choose.current?.focus();
              void change(null);
            }}
          >
            Reset
          </Button>
        )}
        <input
          ref={input}
          type="file"
          accept=".svg,image/svg+xml"
          aria-label={tr("App icon")}
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void change(file);
          }}
        />
      </Row>
    </div>
  );
}

/** The theme the staged settings select, as `currentThemeChoice` resolves the applied ones. */
function useStagedThemeChoice() {
  const [theme] = useSetting<string>("appearance.theme");
  const [syncWithOs] = useSetting<boolean>("appearance.syncWithOs");
  const [preferredLightTheme] = useSetting<string>("appearance.preferredLightTheme");
  const [preferredDarkTheme] = useSetting<string>("appearance.preferredDarkTheme");
  const systemLight = useSyncExternalStore(subscribeScheme, prefersLight, () => false);
  return resolveThemeChoice({ theme, syncWithOs, preferredLightTheme, preferredDarkTheme }, systemLight);
}

/** Appearance › Background Image › Glass: translucent, blurred surfaces over the image. */
function GlassRows({ disabled }: { disabled: boolean }) {
  // Unset (`null`), the selected theme's glass applies; the first edit makes it the user's own.
  const [own, setGlass] = useSetting<GlassSettingsValid | null>("appearance.glass");
  const themeId = useStagedThemeChoice();
  const themeGlass = useContributedThemes((s) => s.themes.find((t) => t.id === themeId)?.glass);
  const glass = effectiveGlass(own, themeGlass);
  const set = (patch: Partial<GlassSettingsValid>) => setGlass({ ...glass, ...patch });
  const off = disabled || !glass.enabled;
  const percent = (label: string, value: number, min: number, max: number, apply: (v: number) => void) => (
    <Row label={label}>
      <NumberInput
        value={value}
        min={min}
        max={max}
        integer
        unit="%"
        disabled={off}
        aria-label={label}
        onChange={apply}
      />
    </Row>
  );
  return (
    <>
      <Toggle
        label="Glass surfaces"
        hint={
          disabled && themeGlass?.enabled
            ? "The theme uses glass surfaces: choose an image to show them"
            : "Tool windows, the editor, menus and dialogs let the image show through, blurred"
        }
        checked={glass.enabled}
        disabled={disabled}
        onChange={(enabled) => set({ enabled })}
      />
      <Indented>
        {percent("Surface opacity", glass.uiSolidity, 0, 100, (uiSolidity) => set({ uiSolidity }))}
        {percent("Popup opacity", glass.popupSolidity, 0, 100, (popupSolidity) => set({ popupSolidity }))}
        <Row label="Blur">
          <NumberInput
            value={glass.blur}
            min={0}
            max={40}
            integer
            unit="px"
            disabled={off}
            aria-label="Blur"
            onChange={(blur) => set({ blur })}
          />
        </Row>
        {percent("Saturation", glass.saturation, 100, 300, (saturation) => set({ saturation }))}
        {themeGlass && own && (
          <div>
            <Button
              size="small"
              onClick={(e) => {
                // The button goes away: keep focus in the group, on the Glass surfaces checkbox above it.
                const group = e.currentTarget.parentElement?.parentElement;
                group?.previousElementSibling?.querySelector<HTMLInputElement>("input")?.focus();
                setGlass(null);
              }}
            >
              Use theme defaults
            </Button>
          </div>
        )}
      </Indented>
    </>
  );
}

function ToolWindowsGrid() {
  return (
    <Grid
      left={
        <>
          <BoundToggle k="appearance.showToolWindowBars" label="Show tool window bars" />
          <BoundToggle k="appearance.showToolWindowNames" label="Show tool window names" />
          <BoundToggle
            k="appearance.showToolWindowBadges"
            label="Show tool window badges"
            hint="Counts on the stripe icons, e.g. changed files or agent tasks needing input"
          />
        </>
      }
      right={
        <>
          <BoundToggle
            k="appearance.widescreenToolWindows"
            label="Widescreen tool window layout"
            hint="Side tool windows take the full height; the bottom ones fit between them"
          />
          <BoundToggle
            k="appearance.rememberToolWindowSizes"
            label="Remember size for each tool window"
            hint="Off, the tool windows of one side share its size"
          />
          <BoundToggle
            k="appearance.toggleToolWindowsOnShortcut"
            label="Hide open tool windows on shortcut"
            hint="Off, a shortcut focuses an unfocused tool window before hiding it"
          />
          <BoundToggle
            k="appearance.toolWindowOpenIn"
            label="Choose where tool windows open"
            hint="Adds Open In to a stripe button's menu; off, a tool window opens where its button is"
          />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// System Settings

const OPEN_IN: Array<{ value: OpenProjectIn; label: string }> = [
  { value: "new", label: "New window" },
  { value: "same", label: "Current window" },
  { value: "tab", label: "New tab in current window" },
  { value: "ask", label: "Ask" },
];

function OpenProjectInRow() {
  const [value, set] = useSetting<OpenProjectIn>("general.openProjectIn");
  const name = useId();
  return (
    <Row label="Open project in">
      <div className={styles.radios} role="radiogroup" aria-label={tx("Open project in")}>
        {OPEN_IN.map((o) => (
          <label key={o.value} className={styles.radio}>
            <input type="radio" name={name} checked={value === o.value} onChange={() => set(o.value)} />
            <SearchLabel text={o.label} />
          </label>
        ))}
      </div>
    </Row>
  );
}

/** Desktops (Spaces) are a macOS feature; the backend ignores the setting elsewhere. */
function CycleWindowsOption() {
  const mac = usePlatform((s) => s.os === "macos");
  if (!mac) return null;
  return (
    <SettingToggle
      k="general.cycleWindowsOnCurrentDesktop"
      label="Switch only between windows on the current desktop"
      hint="Next Project Window and Previous Project Window skip minimized windows and windows on other desktops. A full-screen window is a desktop of its own."
    />
  );
}

function DefaultDirectoryRow() {
  const [dir, setDir] = useSetting<string>("general.defaultProjectDirectory");
  const id = useId();
  const browse = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Default Directory",
      defaultPath: dir || undefined,
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) setDir(path);
  };
  return (
    <Row
      label="Default directory"
      htmlFor={id}
      hint={'This directory is preselected in "Open…" and "New Window" dialogs.'}
    >
      <div className={styles.directoryBrowse}>
        <Input
          id={id}
          className={styles.pathInput}
          value={dir}
          placeholder="System default"
          onChange={(e) => setDir(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Browse"
          disabled={!isTauri()}
          onClick={() => void browse()}
        />
      </div>
    </Row>
  );
}

/**
 * Settings › System Settings › Caches: where tools, language servers, indexes
 * and caches live (the C: problem of #1722). A custom directory takes effect
 * after a restart; the previous tree moves along when asked.
 */
function LocalDataDirRow() {
  const [info, setInfo] = useState<LocalDataInfo | null>(null);
  const [root, setRoot] = useState("");
  const [move, setMove] = useState(true);
  const [busy, setBusy] = useState(false);
  const id = useId();
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    void call(commands.cachesLocalDataInfo()).then(
      (v) => {
        if (!live) return;
        setInfo(v);
        setRoot(v.customRoot ?? "");
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const browse = async () => {
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: "Local data directory",
      defaultPath: root || undefined,
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (path) setRoot(path);
  };
  const apply = async (next: string | null) => {
    setBusy(true);
    try {
      await call(commands.cachesSetLocalDataDir(next, move));
      await commands.appRestart();
    } catch (e) {
      notifications().notify({
        level: "error",
        title: "Could not change the local data directory",
        body: e instanceof Error ? e.message : String(e),
        key: "app.localDataDir",
      });
    } finally {
      setBusy(false);
    }
  };
  if (!isTauri()) {
    return (
      <p className={styles.note}>
        <T>Restart is only available in the desktop app</T>
      </p>
    );
  }
  const locked = busy || info?.envOverride === true;
  return (
    <>
      <Row label="Current location">
        <Input className={styles.pathInput} value={info?.current ?? ""} readOnly />
      </Row>
      <Row
        label="Custom directory"
        htmlFor={id}
        hint="Tools, language servers, indexes and caches live here. Empty means the OS default. Changing it restarts the IDE."
      >
        <Input
          id={id}
          className={styles.pathInput}
          value={root}
          placeholder="System default"
          disabled={locked}
          onChange={(e) => setRoot(e.target.value)}
        />
        <IconButton
          icon="folder-open"
          size="small"
          title="Browse…"
          aria-label="Browse"
          disabled={locked}
          onClick={() => void browse()}
        />
      </Row>
      {info?.envOverride === true && (
        <p role="note" className={styles.note}>
          <T>The OPENIDEA_LOCAL_DATA_DIR environment variable is set and takes precedence.</T>
        </p>
      )}
      <div className={styles.fontRow}>
        <Button
          variant="primary"
          size="small"
          disabled={locked}
          onClick={() => void apply(root.trim() ? root.trim() : null)}
        >
          Apply and Restart
        </Button>
        <Button
          size="small"
          disabled={locked || (!root && !info?.customRoot)}
          onClick={() => {
            setRoot("");
            void apply(null);
          }}
        >
          Reset to default
        </Button>
        <Checkbox label="Move existing data to the new location" checked={move} onChange={setMove} disabled={locked} />
      </div>
    </>
  );
}

function IdleSaveRow() {
  const [on, setOn] = useSetting<boolean>("general.saveOnIdle");
  const [seconds, setSeconds] = useSetting<number>("general.idleSeconds");
  const matched = useLabelMatch("Save files if the IDE is idle for");
  return (
    <div className={clsx(styles.fontRow, matched && styles.matched)} data-search-match={matched || undefined}>
      <Checkbox checked={on} onChange={setOn} label={<SearchLabel text="Save files if the IDE is idle for" />} />
      <span className={styles.idleDuration}>
        <NumberInput value={seconds} onChange={setSeconds} {...IDLE_LIMITS} integer aria-label="Idle seconds" />
        <span className={clsx(!on && styles.disabled)}>
          <T>seconds</T>
        </span>
      </span>
    </div>
  );
}

function RecentProjectsLimitRow() {
  const [limit, setLimit] = useSetting<number>("general.recentProjectsLimit");
  const matched = useLabelMatch("Keep recent projects");
  return (
    <div className={clsx(styles.fontRow, matched && styles.matched)} data-search-match={matched || undefined}>
      <SearchLabel text="Keep recent projects" />
      <span className={styles.idleDuration}>
        <NumberInput
          value={limit}
          onChange={setLimit}
          {...RECENT_PROJECTS_LIMIT}
          integer
          aria-label="Recent projects limit"
        />
        <span className={clsx(limit !== 0 && styles.disabled)}>
          <T>0 = the default of 30</T>
        </span>
      </span>
    </div>
  );
}

function FileSynchronizationRow() {
  const labelId = useId();
  return (
    <div className={styles.fileSynchronization} role="group" aria-labelledby={labelId}>
      <div id={labelId}>
        <SearchLabel text="Synchronization" />
      </div>
      <Indented>
        <BoundToggle k="files.syncOnFocus" label="Synchronize external changes when switching to the IDE window" />
      </Indented>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Date Formats

function DateFormatRows() {
  const [f, setF] = useSetting<DateFormatValid>("general.dateFormat");
  const set = (patch: Partial<DateFormatValid>) => setF({ ...f, ...patch });
  const id = useId();
  const [now] = useState(() => Date.now());
  return (
    <>
      <Toggle
        label="Override system date and time format"
        checked={f.overrideSystem}
        onChange={(v) => set({ overrideSystem: v })}
      />
      <Indented>
        <Row label="Date format" htmlFor={id} disabled={!f.overrideSystem}>
          <Input
            id={id}
            className={styles.patternInput}
            aria-describedby={`${id}-help`}
            mono
            disabled={!f.overrideSystem}
            value={f.pattern}
            onChange={(e) => e.target.value.trim() && set({ pattern: e.target.value })}
          />
          <span id={`${id}-help`} className={styles.patternHint}>
            <T>Placeholders: yyyy, yy, MMMM, MMM, MM, M, dd, d</T>
          </span>
        </Row>
        <Toggle
          label="Use 24-hour time format"
          checked={f.use24Hour}
          disabled={!f.overrideSystem}
          onChange={(v) => set({ use24Hour: v })}
        />
        <Row label="Preview" htmlFor={`${id}-preview`}>
          <output id={`${id}-preview`} className={styles.preview}>
            {formatTimestamp(now - 2 * 3_600_000, now, f)} · {formatTimestamp(now - 3 * 86_400_000, now, f)}
          </output>
        </Row>
      </Indented>
      <Toggle
        label="Use pretty formatting"
        hint={'Show "Today", "Yesterday" and "N min ago" for recent dates'}
        checked={f.pretty}
        onChange={(v) => set({ pretty: v })}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Notifications

const DISPLAY_OPTIONS: SelectOption<NotificationDisplay>[] = [
  { value: "balloon", label: "Balloon" },
  { value: "sticky", label: "Sticky balloon" },
  { value: "none", label: "No popup" },
];

const AGENT_SOUNDS: readonly SelectOption<AgentSound>[] = [
  { value: "none", label: "None" },
  { value: "chime", label: "Chime" },
  { value: "doubleChime", label: "Double chime" },
  { value: "rising", label: "Rising" },
  { value: "falling", label: "Falling" },
];

/** An agent event's tone; picking one previews it at the notification volume being edited. */
function AgentSoundRow({ event, label }: { event: keyof AgentSoundsValid; label: string }) {
  const [sound, setSound] = useSetting<AgentSound>(`notifications.agentSounds.${event}`);
  const [volume] = useSetting<number>("notifications.volume");
  return (
    <Row label={label}>
      <Select<AgentSound>
        value={sound}
        options={AGENT_SOUNDS}
        onChange={(next) => {
          setSound(next);
          if (isSoundId(next)) playSound(next, volume);
        }}
        aria-label={label}
      />
    </Row>
  );
}

const agentSound = (event: keyof AgentSoundsValid, label: string): OptionSpec => {
  const SoundRow = () => <AgentSoundRow event={event} label={label} />;
  return { kind: "custom", label, keywords: AGENT_SOUNDS.map((o) => o.label), component: SoundRow };
};

/** "Play sound" with the notification volume slider and its preview. */
function NotificationSoundOption() {
  const [sound, setSound] = useSetting<boolean>("notifications.sound");
  const [volume, setVolume] = useSetting<number>("notifications.volume");
  const soundMatch = useLabelMatch("Play sound");
  const volumeMatch = useLabelMatch("Notification volume");
  const previewMatch = useLabelMatch("Preview notification sound");
  const matched = soundMatch || volumeMatch || previewMatch;
  return (
    <div className={clsx(styles.inlineRow, matched && styles.matched)} data-search-match={matched || undefined}>
      <Checkbox checked={!!sound} onChange={setSound} label={<SearchLabel text="Play sound" />} />
      <span className={styles.soundControls}>
        <Slider aria-label="Notification volume" min={0} max={100} value={volume} unit="%" onChange={setVolume} />
        <IconButton
          icon="speaker"
          title="Preview notification sound"
          disabled={volume === 0}
          onClick={() => playSound("chime", volume)}
        />
      </span>
    </div>
  );
}

/** The terminal bell keeps its own volume in Tools › Terminal. */
function AudibleBellLink() {
  return (
    <button
      type="button"
      className={styles.link}
      onClick={() => {
        selectPage("tools.terminal");
        setQuery("Audible bell");
      }}
    >
      <T>Audible bell in Tools › Terminal</T>
    </button>
  );
}

/** Notifications muted in the open project: kept outside the settings files, restored on Apply like the rest. */
function useProjectMuted() {
  const { pageId, scope } = usePageContext();
  const root = useProject((s) => s.project?.root);
  const saved = projectMutedNotifications(root);
  return useSettingsFormFor(pageId, scope).useExternal("mutedInProject", saved, async (kept) => {
    if (!root) return kept;
    const ids = new Set(kept.map((m) => m.id));
    return restoreInProject(root, new Set(saved.filter((m) => !ids.has(m.id)).map((m) => m.id)));
  });
}

function NotificationGroups() {
  const [groups, setGroups] = useSetting<Record<string, NotificationGroupValid>>("notifications.groups");
  const [muted, setMuted] = useSetting<MutedNotificationValid[]>("notifications.muted");
  const projectMuted = useProjectMuted();
  const mutedRows = [
    ...muted.map((entry) => ({
      entry,
      scope: "Global",
      restore: () => setMuted(muted.filter((x) => x.id !== entry.id)),
    })),
    ...projectMuted.value.map((entry) => ({
      entry,
      scope: "This project",
      restore: () => projectMuted.set(projectMuted.value.filter((x) => x.id !== entry.id)),
    })),
  ];
  const query = useSearchQuery();
  const [selection, setSelection] = useState({ query: "", index: 0 });
  const matched = NOTIFICATION_GROUPS.findIndex((group) => labelMatches(group.title, query));
  const index = matched >= 0 && query !== selection.query ? matched : selection.index;
  const { id, title } = NOTIFICATION_GROUPS[index]!;
  const value = groups[id] ?? { display: "balloon", log: true };
  const update = (patch: Partial<NotificationGroupValid>) => {
    const next = { ...value, ...patch };
    const all = { ...groups };
    if (next.display === "balloon" && next.log) delete all[id];
    else all[id] = next;
    setGroups(all);
  };

  return (
    <>
      <div className={styles.notificationGroups}>
        <List
          className={styles.notificationList}
          aria-label={tx("Notification groups")}
          items={NOTIFICATION_GROUPS}
          getKey={(group) => group.id}
          activeIndex={index}
          onActiveChange={(index) => setSelection({ query, index })}
          renderItem={(group) => (
            <span title={tx(group.title)} className={styles.notificationGroupLabel}>
              <SearchLabel text={group.title} />
            </span>
          )}
        />
        <section className={styles.notificationDetails} aria-label={tx(title)}>
          <h3 className={styles.notificationTitle}>
            <SearchLabel text={title} />
          </h3>
          <Row label="Popup type" className={styles.notificationPopupRow}>
            <Select<NotificationDisplay>
              value={value.display}
              options={DISPLAY_OPTIONS}
              onChange={(display) => update({ display })}
              aria-label={tx`${txPart(title)} popup type`}
            />
          </Row>
          <Checkbox
            checked={value.log}
            onChange={(log) => update({ log })}
            label={<SearchLabel text="Show in tool window" />}
            aria-label={tx`Show ${txPart(title)} in tool window`}
          />
        </section>
      </div>
      {mutedRows.length > 0 && (
        <section className={styles.mutedNotifications} aria-label={tx("Muted notifications")}>
          <h4 className={styles.notificationTitle}>
            <T>Muted notifications</T>
          </h4>
          <ul className={styles.mutedNotificationList}>
            {mutedRows.map(({ entry, scope, restore }) => (
              <li key={`${scope}:${entry.id}`} className={styles.mutedNotificationRow}>
                <span className={styles.mutedNotificationId} title={entry.id}>
                  {entry.verbatim ? entry.title : tx(entry.title)}
                </span>
                <span className={styles.mutedNotificationScope}>{tx(scope)}</span>
                <Button size="small" onClick={restore}>
                  <T>Restore</T>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------

export const BEHAVIOR_PAGES: PageSpec[] = [
  {
    id: "appearance",
    title: "Appearance",
    group: APPEARANCE_GROUP,
    order: 0,
    keywords: ["theme", "colour", "color", "dark", "light", "zoom", "font", "compact"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "Theme",
            keywords: [
              "Sync with OS",
              ...BUILTIN_THEME_LABELS,
              "preferred theme",
              "Get more themes",
              "marketplace",
              "plugins",
            ],
            component: AppearanceTheme,
          },
          {
            kind: "custom",
            label: "Editor color scheme",
            keywords: ["Theme default", "scheme"],
            component: ColorSchemeRow,
          },
          {
            kind: "custom",
            label: "File icon theme",
            keywords: ["icons", "file icons", "icon theme"],
            component: FileIconThemeRow,
          },
          { kind: "custom", label: "Accent color", keywords: ["accent colour", "highlight"], component: AccentRow },
          { kind: "custom", label: "Different tool window background", component: ToolWindowBackgroundRow },
          {
            kind: "custom",
            label: "Use custom font",
            keywords: ["UI font size", "Size", "font family", "fallback font"],
            component: CustomFontRow,
          },
          {
            kind: "custom",
            label: "App icon",
            keywords: ["logo", "Dock icon", "taskbar icon", "custom icon", "SVG"],
            component: AppIconRow,
          },
        ],
      },
      {
        title: "Background Image",
        options: [
          {
            kind: "custom",
            label: "Image",
            keywords: [
              "Background image",
              "wallpaper",
              "This project only",
              "Opacity",
              "Fill",
              "Anchor",
              "Scale",
              "Tile",
              "Glass surfaces",
              "translucent",
              "blur",
              "Saturation",
            ],
            component: BackgroundImageRows,
          },
        ],
      },
      {
        title: "Accessibility",
        options: [
          { kind: "custom", label: "Zoom", keywords: ["scale", "zoom ide"], component: ZoomRow },
          { kind: "toggle", key: "appearance.contrastScrollbars", label: "Use contrast scrollbars" },
          {
            kind: "toggle",
            key: "appearance.redGreenVision",
            label: "Adjust colors for red-green vision deficiency",
            hint: "For protanopia and deuteranopia.",
          },
          {
            kind: "toggle",
            key: "appearance.reduceMotion",
            label: "Reduce motion",
            hint: "Turns off animations and transitions, such as spinners and popup fades. Always on when the system asks for reduced motion.",
          },
        ],
      },
      {
        title: "UI Options",
        options: [
          { kind: "toggle", key: "appearance.showMainToolbar", label: "Show main toolbar" },
          { kind: "toggle", key: "appearance.showStatusBar", label: "Show status bar" },
          {
            kind: "custom",
            label: "Show project window tabs",
            keywords: ["Show open project windows in the sidebar"],
            component: ProjectWindowToggles,
          },
          { kind: "select", key: "appearance.navigationBar", label: "Navigation bar", options: NAV_BAR_OPTIONS },
          {
            kind: "custom",
            label: "Main menu",
            keywords: ["Hamburger button", "Merged with main toolbar"],
            component: MainMenuStyleRow,
          },
          {
            kind: "custom",
            label: "Compact mode",
            keywords: [
              "Always show full path in window header",
              "Use project colors in main toolbar",
              "Project color strength",
              "Use full-width project color",
              "Drag-and-drop with Alt pressed only",
              "Display icons in menu items",
              "Enable mnemonics in menu",
              "Use smaller indents in trees",
              "tree indent",
              "Show sticky folders while scrolling",
              "Maximum number of folders",
            ],
            component: UiOptionsGrid,
          },
          {
            kind: "custom",
            label: "Smooth scrolling",
            keywords: ["mouse wheel", "scroll animation"],
            component: SmoothScrollingRow,
          },
          {
            kind: "custom",
            label: "Mouse wheel scrolling speed",
            keywords: ["scroll speed", "scroll sensitivity"],
            component: MouseWheelSpeedRow,
          },
          {
            kind: "custom",
            label: "Open Settings in a separate window",
            keywords: ["settings window", "settings dialog"],
            component: SettingsWindowRow,
          },
        ],
      },
      {
        title: "Antialiasing",
        options: [
          { kind: "select", key: "appearance.ideAntialiasing", label: "IDE", options: AA_OPTIONS },
          { kind: "select", key: "appearance.editorAntialiasing", label: "Editor", options: AA_OPTIONS },
        ],
      },
      {
        title: "Tool Windows",
        options: [
          {
            kind: "custom",
            label: "Show tool window bars",
            keywords: [
              "Show tool window names",
              "Widescreen tool window layout",
              "Remember size for each tool window",
              "Hide open tool windows on shortcut",
              "Choose where tool windows open",
              "stripes",
            ],
            component: ToolWindowsGrid,
          },
        ],
      },
    ],
  },
  {
    id: "appearance.presentationAssistant",
    title: "Presentation Assistant",
    order: 0,
    keywords: ["action names", "shortcuts", "screencast", "demo", "presentation"],
    sections: [
      {
        options: [
          {
            kind: "toggle",
            key: "appearance.presentationAssistant.enabled",
            label: "Show action names and shortcuts",
            hint: "Each action you run shows its name and shortcut in a popup, for screencasts and demos.",
          },
          {
            kind: "select",
            key: "appearance.presentationAssistant.size",
            label: "Popup size",
            options: PRESENTATION_SIZE_OPTIONS,
          },
          {
            kind: "number",
            key: "appearance.presentationAssistant.durationSeconds",
            label: "Duration",
            ...PRESENTATION_ASSISTANT_DURATION,
            integer: true,
            unit: "seconds",
          },
          {
            kind: "select",
            key: "appearance.presentationAssistant.position",
            label: "Popup position",
            options: PRESENTATION_POSITION_OPTIONS,
          },
          {
            kind: "toggle",
            key: "appearance.presentationAssistant.alternateKeymap",
            label: "Also show the other platform's shortcut",
            hint: "macOS shortcuts on Windows and Linux, Windows/Linux shortcuts on macOS.",
          },
        ],
      },
    ],
  },
  {
    id: "general",
    title: "System Settings",
    group: APPEARANCE_GROUP,
    order: 1,
    keywords: [
      "general",
      "startup",
      "exit",
      "quit",
      "save",
      "local history",
      "welcome",
      "editor tabs",
      "hibernate",
      "memory",
      "network",
      "privacy",
      "offline",
    ],
    sections: [
      {
        options: [{ kind: "toggle", key: "general.confirmExit", label: "Confirm before exiting the IDE" }],
      },
      {
        title: "Project",
        options: [
          { kind: "toggle", key: "general.reopenLastProject", label: "Reopen projects on startup" },
          {
            kind: "custom",
            label: "Keep recent projects",
            keywords: ["recent projects", "limit", "welcome"],
            component: RecentProjectsLimitRow,
          },
          {
            kind: "custom",
            label: "Open project in",
            keywords: ["New window", "Current window", "Ask"],
            component: OpenProjectInRow,
          },
          {
            kind: "custom",
            label: "Switch only between windows on the current desktop",
            component: CycleWindowsOption,
          },
          { kind: "custom", label: "Default directory", component: DefaultDirectoryRow },
        ],
      },
      {
        title: "Files",
        options: [
          {
            kind: "custom",
            label: "Save files if the IDE is idle for",
            keywords: ["Autosave", "idle", "seconds"],
            component: IdleSaveRow,
          },
          {
            kind: "toggle",
            key: "files.autoSave",
            label: "Save files when switching to a different application or a built-in terminal",
          },
          {
            kind: "custom",
            label: "Synchronization",
            keywords: ["Synchronize external changes when switching to the IDE window"],
            component: FileSynchronizationRow,
          },
        ],
      },
      {
        title: "Network",
        options: [
          {
            kind: "toggle",
            key: "general.blockBackgroundRequests",
            label: "Block background network requests",
            hint: "OpenIDEA stops looking on its own for new versions of the IDE, language servers, plugins, agents and dependencies, and for incoming commits and pull requests. What you open or start still connects. Agents, language servers, build tools, plugins, Settings Sync and paired devices connect as before.",
          },
        ],
      },
      {
        title: "Caches",
        options: [
          {
            kind: "custom",
            label: "Local data directory",
            keywords: ["cache", "local data", "data directory", "C盘", "缓存", "目录"],
            component: LocalDataDirRow,
          },
        ],
      },
      {
        title: "Local History",
        options: [
          {
            kind: "number",
            key: "files.localHistoryDays",
            label: "Keep local history for",
            ...LIMITS.localHistoryDays,
            integer: true,
            unit: "working days",
            hint: "Days on which files changed; older revisions are removed when a project opens.",
          },
          {
            kind: "number",
            key: "files.localHistoryMaxMb",
            label: "Maximum local history size per project",
            ...LIMITS.localHistoryMaxMb,
            integer: true,
            step: 64,
            unit: "MB",
          },
        ],
      },
      {
        title: "Exit",
        options: [
          {
            kind: "custom",
            label: "Close the window instead of showing the Welcome screen",
            component: CloseWithoutWelcomeOption,
          },
          {
            kind: "toggle",
            key: "general.closeTabsWithWindow",
            label: "Close all editor tabs when the window closes",
            hint: "Files left open are not restored the next time that project or a standalone file is opened.",
          },
        ],
      },
      {
        title: "Memory",
        options: [
          {
            kind: "toggle",
            key: "general.hibernateInactiveTabs",
            label: "Hibernate inactive project tabs",
            hint: "Closes idle background project tabs and their backend services to free memory. Waking a sleeping tab reopens the project and reloads language servers (such as Java LSP), which can take a moment. Tabs with unsaved changes, open dialogs, database sessions, open terminals, or running tasks stay awake.",
            children: [
              {
                kind: "number",
                key: "general.hibernateInactiveTabsMinutes",
                label: "After not being focused for",
                ...HIBERNATE_TAB_MINUTES_LIMITS,
                integer: true,
                unit: "minutes",
              },
            ],
          },
          {
            kind: "toggle",
            key: "general.stopIdleLanguageServers",
            label: "Stop unused web language servers",
            hint: "Stops the TypeScript, Angular, Vue, ESLint, HTML, CSS and similar servers of a project after its last file they serve is closed. Opening a file starts them again, which can take a moment.",
            children: [
              {
                kind: "number",
                key: "general.stopIdleLanguageServersMinutes",
                label: "After no file was open for",
                ...HIBERNATE_TAB_MINUTES_LIMITS,
                integer: true,
                unit: "minutes",
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "general.language",
    title: "Language and Region",
    order: 0,
    keywords: ["locale", "translation", ...SUPPORTED_LOCALES.map((locale) => LOCALES[locale].name)],
    sections: [
      {
        options: [
          {
            kind: "select",
            key: "appearance.locale",
            label: "Language",
            hint: "Language of menus and dialogs; untranslated text stays in English.",
            options: SUPPORTED_LOCALES.map((locale) => ({ value: locale, label: LOCALES[locale].name })),
          },
        ],
      },
    ],
  },
  {
    id: "general.dateFormats",
    title: "Date Formats",
    order: 1,
    keywords: ["date", "time", "pretty", "24-hour"],
    sections: [
      {
        options: [
          {
            kind: "custom",
            label: "Override system date and time format",
            keywords: ["Date format", "Use 24-hour time format", "Use pretty formatting"],
            component: DateFormatRows,
          },
        ],
      },
    ],
  },
  HTTP_PROXY_PAGE,
  {
    id: "notifications",
    title: "Notifications",
    group: APPEARANCE_GROUP,
    order: 2,
    keywords: ["balloon", "popup", "sound", "volume", "alerts", "system", "os", "terminal", "command"],
    sections: [
      {
        options: [
          { kind: "toggle", key: "notifications.balloons", label: "Display balloon notifications" },
          {
            kind: "custom",
            label: "Play sound",
            keywords: ["Notification volume", "Preview notification sound"],
            component: NotificationSoundOption,
          },
          agentSound("finished", "Sound when an agent finishes"),
          agentSound("input", "Sound when an agent waits for an answer"),
          agentSound("failed", "Sound when an agent stops with an error"),
          {
            kind: "toggle",
            key: "notifications.systemNotifications",
            label: "Enable system notifications",
          },
          {
            kind: "toggle",
            key: "notifications.flashTaskbarOnAgentRequest",
            label: "Flash the taskbar or Dock icon when an agent waits for an answer",
          },
          {
            kind: "custom",
            label: APP_BADGE_LABEL,
            keywords: ["badge", "unread", "agents"],
            component: AppBadgeRow,
          },
        ],
      },
      {
        title: "Groups",
        options: [
          {
            kind: "custom",
            label: "Popup type",
            keywords: [...NOTIFICATION_GROUPS.map((g) => g.title), "Sticky balloon", "No popup", "Show in tool window"],
            component: NotificationGroups,
          },
        ],
      },
      {
        title: "Terminal",
        options: [
          {
            kind: "select",
            key: "notifications.terminalCompletion",
            label: "Notify when a terminal command finishes",
            hint: "Only while the tab cannot be seen. A command stopped with Ctrl-C, shell startup and short commands stay quiet; a non-zero exit always reports its code.",
            options: [
              { value: "off", label: "Off" },
              { value: "longRunning", label: "Long-running commands" },
              { value: "all", label: "All commands" },
            ],
          },
          {
            kind: "number",
            key: "notifications.terminalThresholdSeconds",
            label: "Minimum run time of a long-running command",
            min: 1,
            max: 86_400,
            integer: true,
            unit: "seconds",
          },
          {
            kind: "custom",
            label: "Audible bell",
            keywords: ["Bell volume", "Preview bell", "Terminal bell", "Tools Terminal"],
            component: AudibleBellLink,
          },
        ],
      },
    ],
  },
];
