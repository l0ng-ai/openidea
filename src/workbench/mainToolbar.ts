/**
 * Customize Main Toolbar: which widgets (project, VCS, run…) and actions the
 * title bar shows on each side, in which order. Stored in
 * `appearance.mainToolbar` (global settings); unset = the default toolbar.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { MainToolbarSettings } from "@/bindings";
import { getAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, callDesktop, commands, isTauri } from "@/platform/ipc";
import { isAbsolutePath } from "@/platform/paths";
import { isRemoteWindow } from "@/platform/remote";
import { useProject } from "@/platform/project";
import { hasIcon, isImageIcon, markupKey, registerExternalIcons, standaloneSvg } from "@/ui";
import type { TitleItemContribution } from "./contributions";

export const PROJECT_WIDGET = "project";
/** Shown as "Version Control ▾" while the project has no repository. */
export const VCS_WIDGET = "vcs.branch";
export const ACTION_PREFIX = "action:";
/** What an action without an icon of its own shows (IDEA's `Toolbar.Unknown`). */
export const NO_ICON = "toolbar-unknown";
export const SEARCH_ENTRY = `${ACTION_PREFIX}navigate.searchEverywhere`;

export interface ToolbarLayout {
  left: string[];
  /** Centred in the toolbar, as IDEA's Center group; empty by default. */
  center: string[];
  right: string[];
  hidden: string[];
}

export type ToolbarSide = "left" | "center" | "right";
export const TOOLBAR_SIDES: readonly ToolbarSide[] = ["left", "center", "right"];

/** The entries shown, per group. */
export type ShownToolbar = Omit<ToolbarLayout, "hidden">;

/** `separator:1`, `separator:2`…: a line between two entries. */
const SEPARATOR_PREFIX = "separator:";
export const isSeparatorEntry = (id: string) => id.startsWith(SEPARATOR_PREFIX);

export const isActionEntry = (id: string) => id.startsWith(ACTION_PREFIX);
export const entryAction = (id: string) => id.slice(ACTION_PREFIX.length);

/** A separator entry `layout` doesn't have yet. */
export function newSeparator(layout: ToolbarLayout): string {
  const used = new Set(TOOLBAR_SIDES.flatMap((side) => layout[side]));
  let n = 1;
  while (used.has(`${SEPARATOR_PREFIX}${n}`)) n++;
  return `${SEPARATOR_PREFIX}${n}`;
}

/** The entries of a side without separators that separate nothing: at its ends and next to another one. */
export function withoutLooseSeparators(entries: readonly string[], shows: (id: string) => boolean): string[] {
  const out: string[] = [];
  let pending: string | undefined;
  for (const id of entries) {
    if (isSeparatorEntry(id)) {
      if (out.length) pending ??= id;
    } else if (shows(id)) {
      if (pending !== undefined) out.push(pending);
      pending = undefined;
      out.push(id);
    }
  }
  return out;
}

const byPriority = (a: TitleItemContribution, b: TitleItemContribution) =>
  a.priority - b.priority || a.id.localeCompare(b.id);

/** The agents menu widget, placed before the project selector when it sits on the left. */
export const AGENTS_WIDGET = "agents.newTask";

/** Widgets in their default place (built-ins included), by side. */
function defaultWidgets(items: Iterable<TitleItemContribution>): { left: string[]; right: string[] } {
  const all = [...items].filter((i) => i.defaultVisible !== false);
  const left = all
    .filter((i) => i.align === "left")
    .sort(byPriority)
    .map((i) => i.id);
  const right = all
    .filter((i) => i.align === "right")
    .sort(byPriority)
    .map((i) => i.id);
  // The agents menu's left default sits before the project selector (Agents › Placement).
  const agents = left.includes(AGENTS_WIDGET) ? [AGENTS_WIDGET] : [];
  return {
    left: [
      ...agents,
      PROJECT_WIDGET,
      ...(left.includes(VCS_WIDGET) ? [] : [VCS_WIDGET]),
      ...left.filter((id) => id !== AGENTS_WIDGET),
    ],
    right,
  };
}

export function defaultToolbar(items: Iterable<TitleItemContribution>): ToolbarLayout {
  const list = [...items];
  const { left, right } = defaultWidgets(list);
  return { left, center: [], right: [...right, SEARCH_ENTRY], hidden: defaultHidden(list) };
}

/** Widgets that are only added by hand (`defaultVisible: false`). */
const defaultHidden = (items: readonly TitleItemContribution[]) =>
  items
    .filter((i) => i.defaultVisible === false)
    .sort(byPriority)
    .map((i) => i.id);

/**
 * The entries to show per side: the saved order, plus widgets registered since
 * (not listed, not removed) next to their default neighbours.
 */
export function resolveToolbar(
  saved: MainToolbarSettings | null | undefined,
  items: Iterable<TitleItemContribution>,
): ShownToolbar {
  const list = [...items];
  if (!saved) {
    const d = defaultToolbar(list);
    return { left: d.left, center: d.center, right: d.right };
  }
  const left = [...(saved.left ?? [])];
  const center = [...(saved.center ?? [])];
  const right = [...(saved.right ?? [])];
  const known = new Set([...left, ...center, ...right, ...(saved.hidden ?? [])]);
  const d = defaultToolbar(list);
  for (const id of d.left) if (!known.has(id)) insertAtDefault(left, id, d.left);
  for (const id of d.right) if (!known.has(id) && !isActionEntry(id)) insertAtDefault(right, id, d.right);
  return { left, center, right };
}

/** Puts a new widget after its default predecessor on the side, else before its default successor, else at the end. */
function insertAtDefault(side: string[], id: string, defaults: readonly string[]) {
  const at = defaults.indexOf(id);
  const before = defaults
    .slice(0, at)
    .reverse()
    .find((e) => side.includes(e));
  if (before !== undefined) return side.splice(side.indexOf(before) + 1, 0, id);
  const after = defaults.slice(at + 1).find((e) => side.includes(e));
  if (after !== undefined) return side.splice(side.indexOf(after), 0, id);
  side.push(id);
}

/** The full editable layout (Customize Main Toolbar dialog). */
export function editableToolbar(
  saved: MainToolbarSettings | null | undefined,
  items: Iterable<TitleItemContribution>,
): ToolbarLayout {
  const list = [...items];
  const shown = resolveToolbar(saved, list);
  if (!saved) return { ...shown, hidden: defaultHidden(list) };
  const hidden = [...(saved.hidden ?? [])];
  // Hand-added widgets registered since the layout was saved are not shown, so they are hidden.
  const placed = new Set([...TOOLBAR_SIDES.flatMap((side) => shown[side]), ...hidden]);
  for (const id of defaultHidden(list)) if (!placed.has(id)) hidden.push(id);
  return { ...shown, hidden };
}

export function widgetTitle(id: string, items: ReadonlyMap<string, TitleItemContribution>): string {
  if (id === PROJECT_WIDGET) return "Project Widget";
  if (isSeparatorEntry(id)) return "Separator";
  if (id === VCS_WIDGET && !items.has(id)) return "VCS Widget";
  if (isActionEntry(id)) return getAction(entryAction(id))?.title ?? entryAction(id);
  return items.get(id)?.title ?? id;
}

/** Localised display label of a toolbar entry; action titles are already localised (or verbatim). */
export function widgetLabel(
  id: string,
  items: ReadonlyMap<string, TitleItemContribution>,
  translate: (text: string) => string = tx,
): string {
  const title = widgetTitle(id, items);
  return isActionEntry(id) ? title : translate(title);
}

/** A widget's icon in Customize Main Toolbar. */
export function widgetIcon(id: string, items: ReadonlyMap<string, TitleItemContribution>): string {
  if (id === PROJECT_WIDGET) return "toolwindow-project";
  if (id === VCS_WIDGET && !items.has(id)) return "branch";
  return items.get(id)?.icon ?? "main-menu";
}

/** Shows or removes a widget, keeping the rest of the layout. */
export function toggleWidget(layout: ToolbarLayout, id: string, defaultSide: "left" | "right"): ToolbarLayout {
  const shown = TOOLBAR_SIDES.some((side) => layout[side].includes(id));
  if (shown)
    return {
      left: layout.left.filter((x) => x !== id),
      center: layout.center.filter((x) => x !== id),
      right: layout.right.filter((x) => x !== id),
      hidden: [...layout.hidden.filter((x) => x !== id), ...(isActionEntry(id) ? [] : [id])],
    };
  return { ...layout, [defaultSide]: [...layout[defaultSide], id], hidden: layout.hidden.filter((x) => x !== id) };
}

export function useMainToolbarSettings(): MainToolbarSettings | null | undefined {
  return useProject((s) => s.settings?.appearance?.mainToolbar);
}

export type ToolbarIcons = Record<string, string>;

const savedIcons = (): ToolbarIcons => ({ ...useProject.getState().settings?.appearance?.mainToolbar?.icons });

/** Saves `layout` with the entries' chosen icons (the saved ones unless given); `null` restores the default toolbar. */
export async function saveToolbar(layout: ToolbarLayout | null, icons: ToolbarIcons = savedIcons()): Promise<void> {
  if (!isTauri()) return;
  const value = layout && { ...layout, icons };
  const settings = await call(commands.settingsSet("global", "appearance.mainToolbar", JSON.stringify(value)));
  useProject.setState({ settings });
}

/** SVG and PNG files chosen as icons, by path: their icon name, or null when they can't be shown. */
const iconFiles = new Map<string, string | null>();
const reading = new Map<string, Promise<string | null>>();
const iconListeners = new Set<() => void>();
let iconVersion = 0;

const subscribeIcons = (listener: () => void) => {
  iconListeners.add(listener);
  return () => iconListeners.delete(listener);
};

// The file dialog is the desktop's, so a remote window reads the file there too.
const readDesktop = <T>(command: "fs_read_svg_icon" | "fs_read_image", path: string): Promise<T> =>
  isRemoteWindow()
    ? callDesktop<T>(command, { path })
    : (call(command === "fs_read_svg_icon" ? commands.fsReadSvgIcon(path) : commands.fsReadImage(path)) as Promise<T>);

async function iconOfFile(path: string): Promise<string | null> {
  try {
    if (/\.svg$/i.test(path)) {
      // As in IDEA, `<name>_dark.svg` beside the file is the icon in dark themes.
      const [svg, dark] = await Promise.all([
        readDesktop<string>("fs_read_svg_icon", path),
        readDesktop<string>("fs_read_svg_icon", path.replace(/\.svg$/i, "_dark.svg")).catch(() => null),
      ]);
      const name = `ext:mainToolbar/${markupKey(`${svg}\n${dark ?? ""}`)}`;
      if (!hasIcon(name))
        registerExternalIcons([
          [name, standaloneSvg(svg)],
          ...(dark === null ? [] : [[`${name}_dark`, standaloneSvg(dark)] as const]),
        ]);
      return name;
    }
    const url = await readDesktop<string>("fs_read_image", path);
    if (!isImageIcon(url)) return null;
    const image = new Image();
    image.src = url;
    await image.decode();
    return url;
  } catch {
    return null;
  }
}

/**
 * An SVG or PNG file as an icon name; null when it can't be read, is too large, isn't a safe SVG
 * or doesn't decode. `fresh` reads the file again (a file picked anew may have changed).
 */
export function readIconFile(path: string, fresh = false): Promise<string | null> {
  if (!fresh) {
    if (iconFiles.has(path)) return Promise.resolve(iconFiles.get(path) ?? null);
    const pending = reading.get(path);
    if (pending) return pending;
  }
  const read = iconOfFile(path);
  reading.set(path, read);
  void read.then((name) => {
    if (reading.get(path) !== read) return;
    reading.delete(path);
    iconFiles.set(path, name);
    iconVersion++;
    for (const listener of iconListeners) listener();
  });
  return read;
}

/** The icon an entry shows: `choice` (a built-in icon name or a file path), else `fallback`, also while a file loads or when it can't be shown. */
export function useEntryIcon(choice: string | undefined, fallback: string): string {
  const file = choice !== undefined && isAbsolutePath(choice) ? choice : undefined;
  useSyncExternalStore(subscribeIcons, () => iconVersion);
  useEffect(() => {
    if (file !== undefined && !iconFiles.has(file)) void readIconFile(file);
  }, [file]);
  // A built-in name can be gone too, e.g. a disabled plugin's.
  if (file === undefined) return choice !== undefined && hasIcon(choice) ? choice : fallback;
  return iconFiles.get(file) ?? fallback;
}
