import { ContributedToolbar } from "./ContributedToolbar";
import { useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useActions } from "@/platform/actions";
import { isWebMode } from "@/platform/webBridge";
import { useTx } from "@/platform/i18n";
import { shortcutLabel, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { openingDisplayName, openingDisplayPath } from "@/platform/remote";
import { BarButton, Icon, IconButton, Menu, type MenuItem, showContextMenu, T } from "@/ui";
import { useChromeIconSize } from "@/ui/density";
import { useContributions, useWorkbenchSlots, type TitleItemContribution } from "./contributions";
import { ErrorBoundary, Slot } from "./ErrorBoundary";
import { MainMenu } from "./MainMenu";
import {
  editableToolbar,
  entryAction,
  isActionEntry,
  PROJECT_WIDGET,
  resolveToolbar,
  saveToolbar,
  SEARCH_ENTRY,
  toggleWidget,
  useMainToolbarSettings,
  VCS_WIDGET,
  widgetTitle,
} from "./mainToolbar";
import { WindowControls } from "./WindowControls";
import { captionButtons } from "./windowButtons";
import { usePlatform } from "@/platform/platformInfo";
import { ProjectAvatar } from "./ProjectBadge";
import { keymapItems, themeItems, themePreview, type ThemePreview, VIEW_MODE_ITEMS } from "./quickSwitch";
import { useContributedThemes } from "@/platform/themes";
import { currentThemeChoice, useThemeOverride } from "./theme";
import styles from "./TitleBar.module.css";
import { useNativeTitlebar } from "./nativeTitlebar";
import { useDocumentTitle } from "./documentTitle";
import { keepFocusOnPress } from "./focus";
import { windowDragRegion } from "./window-drag";
import { useToolbarCenter } from "./toolbarCenter";
import { useProjectGradientAnchor } from "./projectGradient";
import { useToolbarLabelWidth } from "./toolbarLabelWidth";
import { useGitEnabled } from "@/platform/gitEnabled";

export function orderTitleItems(items: Iterable<TitleItemContribution>) {
  const all = [...items];
  return {
    left: all.filter((i) => i.align === "left").sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)),
    right: all.filter((i) => i.align === "right").sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)),
  };
}

function TitleItem({ item }: { item: TitleItemContribution }) {
  const C = item.component;
  return (
    <div className={styles.item} data-title-item={item.id}>
      <ErrorBoundary name={`title item ${item.id}`}>
        <C />
      </ErrorBoundary>
    </div>
  );
}

function ProjectButton() {
  const name = useProject((s) =>
    s.openingPath ? openingDisplayName(s.openingPath) : s.project?.displayName || s.project?.name,
  );
  const root = useProject((s) => s.openingPath ?? s.project?.root);
  const tooltip = root ? openingDisplayPath(root) : undefined;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const actions = useActions((s) => s.actions);
  const Popup = useWorkbenchSlots((s) => s.projectPopup);
  const items = useMemo<MenuItem[]>(() => {
    const list: MenuItem[] = [];
    if (actions.has("file.newProject")) list.push({ kind: "action", action: "file.newProject", label: "New Project…" });
    list.push({ kind: "action", action: "file.openProject", label: "Open…" });
    if (actions.has("welcome.recentProjects")) list.push({ kind: "action", action: "welcome.recentProjects" });
    list.push({ kind: "separator" }, { kind: "action", action: "file.closeProject" });
    return list;
  }, [actions]);
  const label = name ?? "OpenIDEA";
  return (
    <>
      <BarButton
        ref={ref}
        variant="title"
        className={styles.widget}
        tooltip={tooltip}
        data-toolbar-icon-dropdown=""
        aria-label={label}
        aria-haspopup={Popup ? "dialog" : "menu"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.avatar} aria-hidden="true" data-project-widget-icon="">
          <ProjectAvatar name={label} root={root} />
        </span>
        <span className={styles.widgetText} data-toolbar-label="">
          {label}
        </span>
        <Icon name="chevron-down" size={16} className={styles.chevron} />
      </BarButton>
      {Popup ? (
        open && <Slot component={Popup} anchor={ref} onClose={() => setOpen(false)} />
      ) : (
        <Menu open={open} onClose={() => setOpen(false)} anchor={ref} items={items} aria-label="Project" />
      )}
    </>
  );
}

/** Top-left switcher in the Home window ("OpenIDEA Home ▾"), opening the project switcher. */
function HomeButton() {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const actions = useActions((s) => s.actions);
  const Popup = useWorkbenchSlots((s) => s.projectPopup);
  const items = useMemo<MenuItem[]>(() => {
    const list: MenuItem[] = [];
    if (actions.has("file.newProject")) list.push({ kind: "action", action: "file.newProject", label: "New Project…" });
    list.push({ kind: "action", action: "file.openProject", label: "Open…" });
    if (actions.has("vcs.clone")) list.push({ kind: "action", action: "vcs.clone", label: "Clone Repository…" });
    if (actions.has("remote.connect"))
      list.push({ kind: "action", action: "remote.connect", label: "Remote Development…" });
    return list;
  }, [actions]);
  return (
    <>
      <BarButton
        ref={ref}
        variant="title"
        className={styles.widget}
        data-toolbar-icon-dropdown=""
        aria-label={tx("OpenIDEA Home")}
        aria-haspopup={Popup ? "dialog" : "menu"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="home" size={16} className={styles.homeIcon} />
        <span className={styles.widgetText} data-toolbar-label="">
          <T>OpenIDEA Home</T>
        </span>
        <Icon name="chevron-down" size={12} className={styles.chevron} />
      </BarButton>
      {Popup ? (
        open && <Slot component={Popup} anchor={ref} onClose={() => setOpen(false)} />
      ) : (
        <Menu open={open} onClose={() => setOpen(false)} anchor={ref} items={items} aria-label={tx("OpenIDEA Home")} />
      )}
    </>
  );
}

const VCS_FALLBACK_ACTIONS = ["vcs.createRepository", "vcs.clone", "vcs.localHistory", "vcs.showLog"];

/** "Version Control ▾" shown while no VCS widget is contributed (project without a repository). */
function VcsFallback() {
  const gitOn = useGitEnabled();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const actions = useActions((s) => s.actions);
  const items = useMemo<MenuItem[]>(
    () => VCS_FALLBACK_ACTIONS.filter((id) => actions.has(id)).map((action) => ({ kind: "action", action })),
    [actions],
  );
  // Git integration off: no Version Control widget at all (Local History stays in Find Action).
  if (!gitOn || !items.length) return null;
  return (
    <>
      <BarButton
        ref={ref}
        variant="title"
        className={styles.widget}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.widgetText} data-toolbar-label="">
          <T>Version Control</T>
        </span>
        <Icon name="chevron-down" size={16} className={styles.chevron} />
      </BarButton>
      <Menu open={open} onClose={() => setOpen(false)} anchor={ref} items={items} aria-label="Version Control" />
    </>
  );
}

/**
 * Customize Main Toolbar ›: a checkbox per widget (and added action), then the
 * dialog and Restore Default. Also the title bar's context menu.
 */
export function customizeToolbarItems(
  shown: { left: string[]; center?: string[]; right: string[] },
  hidden: readonly string[],
  items: ReadonlyMap<string, TitleItemContribution>,
  toggle: (id: string) => void,
  reset: () => void,
): MenuItem[] {
  const entries = [
    ...shown.left,
    ...(shown.center ?? []),
    ...shown.right,
    ...hidden.filter((id) => !isActionEntry(id)),
  ];
  return [
    ...entries.map<MenuItem>((id) => ({
      id: `toolbar.${id}`,
      label: widgetTitle(id, items),
      checked: !hidden.includes(id),
      run: () => toggle(id),
    })),
    { kind: "separator" },
    { kind: "action", action: "toolbar.customize", label: "Customize Toolbar…" },
    { id: "toolbar.reset", label: "Restore Default Toolbar", run: reset },
  ];
}

/**
 * IDEA's main toolbar gear: Run Anything, Project Structure, Settings, Plugins, quick switches,
 * toolbar customization, updates. With `preview`, a theme under the pointer shows as in Quick Switch.
 */
export function gearMenuItems(
  themeId: string,
  keymapId: string,
  customKeymaps: string[],
  customize: MenuItem[] = [{ kind: "action", action: "toolbar.customize", label: "Customize Toolbar…" }],
  preview?: ThemePreview,
): MenuItem[] {
  const restore = preview && (() => preview.restore());
  return [
    { kind: "action", action: "runAnything.show" },
    { kind: "separator" },
    { kind: "action", action: "file.projectStructure" },
    { kind: "action", action: "file.settings" },
    { kind: "action", action: "plugins.settings" },
    { kind: "separator" },
    {
      id: "gear.theme",
      label: "Theme",
      submenu: [
        ...themeItems(themeId, preview),
        { kind: "separator" },
        { kind: "action", action: "settings.appearance" },
      ],
    },
    {
      id: "gear.keymap",
      label: "Keymap",
      onActive: restore,
      submenu: [
        ...keymapItems(keymapId, customKeymaps),
        { kind: "separator" },
        { kind: "action", action: "settings.keymap", label: "Configure Keymap…" },
      ],
    },
    { id: "gear.viewMode", label: "View Mode", onActive: restore, submenu: VIEW_MODE_ITEMS },
    { kind: "separator" },
    { id: "gear.customizeToolbar", label: "Customize Main Toolbar", onActive: restore, submenu: customize },
    { kind: "separator" },
    { kind: "action", action: "app.checkForUpdates" },
  ];
}

export function homeGearMenuItems(
  themeId: string,
  keymapId: string,
  customKeymaps: string[],
  preview?: ThemePreview,
): MenuItem[] {
  const restore = preview && (() => preview.restore());
  return [
    { kind: "action", action: "file.settings" },
    { kind: "action", action: "settings.keymap" },
    { kind: "action", action: "plugins.settings" },
    { kind: "action", action: "plugins.installFromDisk" },
    { kind: "separator" },
    {
      id: "gear.theme",
      label: "Theme",
      submenu: [
        ...themeItems(themeId, preview),
        { kind: "separator" },
        { kind: "action", action: "settings.appearance" },
      ],
    },
    {
      id: "gear.keymap",
      label: "Keymap",
      onActive: restore,
      submenu: [
        ...keymapItems(keymapId, customKeymaps),
        { kind: "separator" },
        { kind: "action", action: "settings.keymap", label: "Configure Keymap…" },
      ],
    },
    { kind: "separator" },
    { kind: "action", action: "help.keymapReference" },
    { kind: "action", action: "help.showLog" },
    { kind: "action", action: "app.checkForUpdates" },
    { kind: "separator" },
    { kind: "action", action: "app.about" },
  ];
}

/** Toolbar entries and the customization menu, from the saved layout. */
function useToolbar() {
  const map = useContributions((s) => s.titleItems);
  const saved = useMainToolbarSettings();
  const shown = useMemo(() => resolveToolbar(saved, map.values()), [saved, map]);
  const toggle = (id: string) => {
    const layout = editableToolbar(saved, map.values());
    const side = map.get(id)?.align ?? (id === SEARCH_ENTRY ? "right" : "left");
    void saveToolbar(toggleWidget(layout, id, side));
  };
  const menu = customizeToolbarItems(shown, saved?.hidden ?? [], map, toggle, () => void saveToolbar(null));
  return { map, shown, menu };
}

function GearButton({ customize, home = false }: { customize: MenuItem[]; home?: boolean }) {
  const tx = useTx();
  const iconSize = useChromeIconSize();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const settings = useProject((s) => s.settings);
  useThemeOverride((s) => s.theme);
  useActions((s) => s.actions);
  const preset = useKeymap((s) => s.preset);
  const customs = settings?.customKeymaps;
  useContributedThemes((s) => s.themes);
  // One preview per opening: a theme shown from it goes away with the menu unless chosen.
  const preview = useMemo(() => (open ? themePreview() : undefined), [open]);
  const themeId = currentThemeChoice();
  const keymapId = typeof settings?.keymap === "string" ? settings.keymap : preset;
  const customKeymaps = customs && typeof customs === "object" ? Object.keys(customs) : [];
  const items = home
    ? homeGearMenuItems(themeId, keymapId, customKeymaps, preview)
    : gearMenuItems(themeId, keymapId, customKeymaps, customize, preview);
  const close = () => {
    setOpen(false);
    // A chosen theme runs right after the menu closes: let it choose first.
    queueMicrotask(() => preview?.end());
  };
  const label = home ? "Manage" : "IDE and Project Settings";
  return (
    <>
      <IconButton
        ref={ref}
        icon="settings"
        title={label}
        iconSize={iconSize}
        className={styles.tool}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      />
      <Menu open={open} onClose={close} anchor={ref} items={items} aria-label={tx(label)} />
    </>
  );
}

/** One main toolbar entry: a built-in widget, a contributed one or an added action. */
function ToolbarEntry({ id, items }: { id: string; items: ReadonlyMap<string, TitleItemContribution> }) {
  const actions = useActions((s) => s.actions);
  const iconSize = useChromeIconSize();
  if (id === PROJECT_WIDGET) return <ProjectButton />;
  const item = items.get(id);
  if (item) return <TitleItem item={item} />;
  if (id === VCS_WIDGET) return <VcsFallback />;
  if (!isActionEntry(id)) return null;
  const action = actions.get(entryAction(id));
  if (!action) return null;
  return (
    <div className={styles.tools}>
      <IconButton
        icon={action.icon ?? "run"}
        action={action.id}
        title={action.title}
        shortcut={shortcutLabel(action.id) ?? (action.id === "navigate.searchEverywhere" ? "⇧⇧" : undefined)}
        iconSize={iconSize}
        className={styles.tool}
        onMouseDown={keepFocusOnPress}
      />
    </div>
  );
}

/** IDEA's compact header: the window title in the middle of a 30px bar. */
function CompactTitle({ title }: { title?: string }) {
  const documentTitle = useDocumentTitle();
  return (
    <span className={styles.compactTitle} {...windowDragRegion}>
      {title ?? documentTitle}
    </span>
  );
}

/**
 * 40px main toolbar. macOS: native traffic lights overlay its left edge.
 * Windows and Linux: the window is frameless, so the bar carries IDEA's main menu (☰) and
 * the caption buttons. `dialog`: a dialog window's bar (Settings), close button only; with
 * `maximize` (the diff window) also the maximize button.
 * `lightEdit`: a LightEdit window's bar, its title and the menu but no toolbar widgets.
 * `compact`: IDEA's compact header (Distraction Free, View › Appearance › Toolbar off).
 * `bare`: the window frame only.
 */
export function TitleBar({
  minimal = false,
  bare = false,
  compact = false,
  dialog = false,
  maximize = false,
  lightEdit = false,
  home = false,
  title,
}: {
  minimal?: boolean;
  bare?: boolean;
  compact?: boolean;
  dialog?: boolean;
  /** A dialog window that can maximize (the diff window): its caption row gains the maximize button. */
  maximize?: boolean;
  lightEdit?: boolean;
  home?: boolean;
  title?: string;
}) {
  const overlay = usePlatform((s) => s.overlayTitleBar);
  const frameless = usePlatform((s) => s.framelessTitleBar);
  const showMainMenu = frameless || isWebMode();
  const windowButtons = usePlatform((s) => s.windowButtons);
  const actions = useActions((s) => s.actions);
  const iconSize = useChromeIconSize();
  const { map, shown, menu } = useToolbar();
  const [menuExpanded, setMenuExpanded] = useState(false);
  const separateMenu = useProject((s) => s.settings?.appearance?.mainMenuStyle === "toolbar");
  const [bar, setBar] = useState<HTMLElement | null>(null);
  useNativeTitlebar(bar);
  const toolbar = !minimal && !lightEdit && !compact && !bare && !home;
  useToolbarLabelWidth(toolbar ? bar : null);
  const centered = toolbar && !menuExpanded && !minimal && shown.center.length > 0;
  useToolbarCenter(bar, centered);
  useProjectGradientAnchor(bar, toolbar);
  const className = clsx(
    styles.bar,
    overlay && styles.overlay,
    frameless && styles.frameless,
    frameless && captionButtons(windowButtons, "left", dialog).length > 0 && styles.captionsAtLeft,
    frameless && captionButtons(windowButtons, "right", dialog).length === 0 && styles.noCaptionsAtRight,
  );
  // Where the title bar carries the main menu (Windows, Linux, web) it stays, or nothing
  // would lead back out of Distraction Free Mode or bring the toolbar back.
  if (bare || compact)
    return (
      <header
        ref={setBar}
        className={clsx(className, compact && styles.compactHeader)}
        {...windowDragRegion}
        data-titlebar={compact ? "compact" : "bare"}
      >
        {frameless && <WindowControls side="left" />}
        {showMainMenu && <MainMenu />}
        {compact ? <CompactTitle title={title} /> : frameless && <div className={styles.drag} {...windowDragRegion} />}
        {frameless && <WindowControls side="right" />}
      </header>
    );
  const entry = (id: string) => <ToolbarEntry key={id} id={id} items={map} />;
  const menuRow = showMainMenu && !minimal && separateMenu;
  const header = (
    <header
      ref={setBar}
      className={clsx(className, minimal && styles.minimal, dialog && styles.dialogBar)}
      {...windowDragRegion}
      onContextMenu={(e) => {
        if (!toolbar || e.defaultPrevented) return;
        e.preventDefault();
        showContextMenu(e, menu);
      }}
    >
      {frameless && <WindowControls side="left" dialog={dialog} maximize={maximize} />}
      {showMainMenu && !minimal && !separateMenu && <MainMenu onExpandedChange={setMenuExpanded} />}
      {home && <HomeButton />}
      {title && (
        <span className={styles.windowTitle} {...windowDragRegion}>
          {typeof title === "string" ? <T>{title}</T> : title}
        </span>
      )}
      {toolbar && !menuExpanded && shown.left.map(entry)}
      <div
        className={styles.drag}
        {...windowDragRegion}
        data-toolbar-spacer=""
        data-toolbar-center-spacer={centered ? "" : undefined}
      />
      {centered && (
        <>
          <div className={styles.centerGroup} data-toolbar-center="">
            {shown.center.map(entry)}
          </div>
          <div className={styles.drag} {...windowDragRegion} data-toolbar-spacer="" />
        </>
      )}
      {!minimal && (
        <>
          {toolbar && !menuExpanded && shown.right.map(entry)}
          {toolbar && !menuExpanded && <ContributedToolbar slot="mainToolbar" />}
          {!menuExpanded && (
            <div className={styles.tools}>
              {home && actions.has("navigate.searchEverywhere") && (
                <IconButton
                  icon="search"
                  action="navigate.searchEverywhere"
                  title="Search Everywhere"
                  shortcut={shortcutLabel("navigate.searchEverywhere") ?? "⇧⇧"}
                  iconSize={iconSize}
                  className={styles.tool}
                />
              )}
              <GearButton customize={menu} home={home} />
            </div>
          )}
        </>
      )}
      {frameless && <WindowControls side="right" dialog={dialog} maximize={maximize} />}
    </header>
  );
  if (!menuRow) return header;
  return (
    <>
      {header}
      <div className={styles.menuRow}>
        <MainMenu row />
      </div>
    </>
  );
}
