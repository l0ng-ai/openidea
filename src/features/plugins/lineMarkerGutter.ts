/**
 * Gutter icons from plugins' `line-markers` providers. Asked once per document version
 * (debounced), after a related save and when a plugin requests a refresh. Markers follow
 * their lines in between. A click opens the marker's target. They sit in the shared icon
 * area, which takes no width while no source has icons.
 */
import {
  Facet,
  RangeSet,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text,
} from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource, mapLineStart, onEditorEvent, shownAgain, type EditorDocContext } from "@/editor/api";
import { CoalescedRefresh } from "@/editor/coalescedRefresh";
import { navigationButton } from "./navigationButton";
import { tx } from "@/platform/i18n";
import { pluginsBackend } from "./backend";
import { isSameOrInside } from "@/platform/paths";
import { projectFolder, useProject } from "@/platform/project";
import { commands, type LineMarkerInfo, type Location } from "@/platform/ipc";
import { gutterIconMarkup, isIconName } from "@/ui/icons";
import { onMarkerIconsChanged, resolveMarkerIcon } from "./markerIcons";
import styles from "@/editor/navigation/LineMarkers.module.css";

const DEBOUNCE_MS = 400;

const ICONS: Record<string, string> = {
  implemented: "gutter-implemented",
  implementing: "gutter-implementing",
  overridden: "gutter-overridden",
  overriding: "gutter-overriding",
  run: "gutter-run",
  navigate: "gutter-navigate",
};

/** Legacy aliases and ordinary registered icon names; navigate when unknown. */
export function markerIcon(icon: string | null): string {
  const name = icon ?? "navigate";
  return Object.hasOwn(ICONS, name) ? ICONS[name]! : isIconName(name) ? name : ICONS.navigate!;
}

interface Placed {
  markers: LineMarkerInfo[];
  /** Every marker answered here, the ones `markers` drops as duplicates too: a late plugin keeps its own. */
  answered: LineMarkerInfo[];
  icon: string;
  pos: number;
}

function targetKey(marker: LineMarkerInfo): string {
  const target = marker.target;
  return target
    ? JSON.stringify([
        target.path,
        target.range.start.line,
        target.range.start.col,
        target.range.end.line,
        target.range.end.col,
      ])
    : JSON.stringify([marker.pluginId, marker.tooltip]);
}

function markerTooltip(markers: readonly LineMarkerInfo[], extra: number): string {
  const descriptions = [...new Set(markers.map((marker) => marker.tooltip).filter(Boolean))];
  if (markers.length + extra === 1) return descriptions[0] ?? "";
  return [`${tx("Related targets")} (${markers.length + extra})`, ...descriptions.slice(0, 5)].join("\n");
}

const setMarkers = StateEffect.define<Placed[]>();

const markersField = StateField.define<Placed[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMarkers)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((m) => ({ ...m, pos: mapLineStart(tr, m.pos) }));
  },
});

/** One marker per line and resolved icon, retaining all distinct destinations. */
export function placeMarkers(doc: Text, markers: readonly LineMarkerInfo[]): Placed[] {
  const groups = new Map<string, { placed: Placed; seen: Set<string> }>();
  for (const marker of markers) {
    if (!Number.isInteger(marker.line) || marker.line < 0 || marker.line >= doc.lines) continue;
    const icon = markerIcon(marker.icon);
    const key = `${marker.line}:${icon}`;
    let group = groups.get(key);
    if (!group) {
      group = { placed: { markers: [], answered: [], icon, pos: doc.line(marker.line + 1).from }, seen: new Set() };
      groups.set(key, group);
    }
    group.placed.answered.push(marker);
    const target = targetKey(marker);
    if (!group.seen.has(target)) {
      group.seen.add(target);
      group.placed.markers.push(marker);
    }
  }
  return [...groups.values()].map(({ placed }) => placed);
}

/** The shown markers of the `plugins`, on the lines they have moved to. */
function shownMarkers(doc: Text, shown: readonly Placed[], plugins: ReadonlySet<string>): LineMarkerInfo[] {
  return shown.flatMap((placed) =>
    placed.answered
      .filter((marker) => plugins.has(marker.pluginId))
      .map((marker) => ({ ...marker, line: doc.lineAt(placed.pos).number - 1 })),
  );
}

/** The targets a plugin's document index has for the line at a position, which its line marker there takes over. */
export const indexedTargets = Facet.define<(state: EditorState, plugin: string, pos: number) => readonly Location[]>();

/** The plugins with a line marker to click, by the start of its line. */
export function markedLines(state: EditorState): Map<number, Set<string>> {
  const lines = new Map<number, Set<string>>();
  for (const { pos, markers } of state.field(markersField, false) ?? [])
    for (const { pluginId, target } of markers) {
      if (!target) continue;
      const plugins = lines.get(pos);
      if (plugins) plugins.add(pluginId);
      else lines.set(pos, new Set([pluginId]));
    }
  return lines;
}

/** Both name one place: the index points at a statement's id, the line marker at the whole statement. */
const samePlace = (a: Location, b: Location) =>
  a.path === b.path && a.range.start.line <= b.range.end.line && b.range.start.line <= a.range.end.line;

/** The shown markers, the first of each plugin on a line with the indexed targets it doesn't have itself. */
function withIndexedTargets(state: EditorState): PluginMarker[] {
  const taken = new Set<string>();
  return state.field(markersField).map((placed) => {
    const own = placed.markers.flatMap((marker) => marker.target ?? []);
    const extra: Location[] = [];
    for (const plugin of new Set(placed.markers.filter((m) => m.target).map((m) => m.pluginId))) {
      const key = `${placed.pos}:${plugin}`;
      if (taken.has(key)) continue;
      taken.add(key);
      for (const targets of state.facet(indexedTargets))
        for (const target of targets(state, plugin, placed.pos))
          if (![...own, ...extra].some((t) => samePlace(t, target))) extra.push(target);
    }
    return new PluginMarker(placed, extra);
  });
}

class PluginMarker extends GutterMarker {
  constructor(
    readonly placed: Placed,
    readonly extra: readonly Location[],
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof PluginMarker &&
      other.placed.icon === this.placed.icon &&
      other.placed.markers.length === this.placed.markers.length &&
      JSON.stringify(other.extra) === JSON.stringify(this.extra) &&
      other.placed.markers.every((marker, index) => {
        const current = this.placed.markers[index]!;
        return marker.tooltip === current.tooltip && targetKey(marker) === targetKey(current);
      })
    );
  }
  override toDOM(): Node {
    const targets = [...this.placed.markers.flatMap((marker) => marker.target ?? []), ...this.extra];
    const tooltip = markerTooltip(this.placed.markers, this.extra.length);
    const el = targets.length ? navigationButton(targets, this.placed.icon, tooltip) : document.createElement("span");
    el.className = `${styles.marker} cm-plugin-mapping-button`;
    el.title = tooltip;
    el.setAttribute("aria-label", tooltip);
    el.innerHTML = gutterIconMarkup(this.placed.icon) ?? "";
    return el;
  }
}

const live = new Set<MarkersPlugin>();
let unwatch: (() => void) | null = null;

/** The folder of the project `path` is in, if any. */
function rootOf(path: string): string | null {
  const folder = projectFolder(useProject.getState().project, path);
  return folder && isSameOrInside(path, folder.root) ? folder.root : null;
}

/** Whether a plugin's refresh of `languages` in the project folder `root` covers the document. */
export function refreshCovers(root: string, languages: readonly string[], doc: { path: string; language: string }) {
  const folder = rootOf(doc.path);
  const project = useProject.getState().project;
  const group = project?.root === root && !project.workspace?.projects.includes(root);
  if (!folder || (folder !== root && !group)) return false;
  return languages.includes("*") || languages.includes(doc.language);
}

/**
 * Providers read other files too (a MyBatis statement's Java method, #8145): a saved file asks again
 * in the editors of its project root whose language a plugin declares along with the saved one's.
 */
function watchSaves(plugin: MarkersPlugin): () => void {
  live.add(plugin);
  unwatch ??= onEditorEvent((e) => {
    if (e.type !== "docSaved") return;
    const root = rootOf(e.path);
    if (root === null) return;
    // Asked of the host running the plugins, at the save: no list to keep current.
    void commands
      .pluginLineMarkerLanguages(e.path)
      .then((languages) => {
        if (languages.status !== "ok" || !languages.data.length) return;
        for (const each of live) each.refreshFor(root, languages.data);
      })
      .catch((err) => console.debug("[plugin line markers]", err));
  });
  return () => {
    live.delete(plugin);
    if (live.size || !unwatch) return;
    unwatch();
    unwatch = null;
  };
}

class MarkersPlugin {
  private refresh = new CoalescedRefresh((ticket) => void this.run(ticket), DEBOUNCE_MS);
  private skipped = false;
  private off: () => void;

  constructor(
    private view: EditorView,
    private ctx: EditorDocContext,
  ) {
    const offBackend = pluginsBackend().onEvent((event) => {
      if (event.type === "lineMarkersChanged") {
        if (event.path != null && event.path !== this.ctx.path) return;
        if (useProject.getState().project?.trusted) this.refreshFor(event.root, event.languages);
        return;
      }
      if (event.type !== "documentIndexesChanged") return;
      // The shown markers stay (mapped through edits) until the new ones arrive: clearing them
      // collapsed the icon area after every edit and shifted the code sideways (#7422).
      this.refresh.schedule();
    });
    const offIcons = onMarkerIconsChanged(() => this.refresh.schedule());
    const offSaves = watchSaves(this);
    this.off = () => {
      offBackend();
      offIcons();
      offSaves();
    };
    this.refresh.schedule();
  }

  refreshFor(root: string, languages: readonly string[]) {
    if (!refreshCovers(root, languages, this.ctx)) return;
    // A hidden tab asks once shown again.
    if (this.view.dom.isConnected) this.refresh.schedule();
    else this.skipped = true;
  }

  update(u: ViewUpdate) {
    if (u.docChanged || (this.skipped && shownAgain(u))) this.refresh.schedule();
  }

  private async run(ticket: number) {
    const text = this.view.state.doc;
    // Hidden since it was scheduled: ask once shown again.
    if (!this.view.dom.isConnected) {
      this.skipped = true;
      return;
    }
    try {
      const answer = await commands.pluginLineMarkers(this.ctx.doc);
      if (!this.refresh.current(ticket) || this.view.state.doc !== text) return;
      // Hidden meanwhile: ask again once shown (`shownAgain`), not when the next edit comes.
      if (!this.view.dom.isConnected) {
        this.skipped = true;
        return;
      }
      if (answer.status !== "ok") return;
      const resolved = await Promise.all(
        answer.data.markers.map(async (marker) => ({
          ...marker,
          icon: await resolveMarkerIcon(marker.pluginId, marker.icon),
        })),
      );
      if (!this.refresh.current(ticket) || this.view.state.doc !== text) return;
      this.skipped = !this.view.dom.isConnected;
      if (this.skipped) return;
      this.refresh.show(ticket);
      // A call cut by the edit-path budget is no answer: that plugin's shown markers stay until
      // the next edit or plugin event asks it again.
      const late = new Set(answer.data.late);
      const shown = this.view.state.field(markersField);
      const placed = placeMarkers(text, late.size ? [...resolved, ...shownMarkers(text, shown, late)] : resolved);
      if (!placed.length && !shown.length) return;
      this.view.dispatch({ effects: setMarkers.of(placed) });
    } catch (e) {
      console.debug("[plugin line markers]", e);
    }
  }

  destroy() {
    this.off();
    this.refresh.close();
  }
}

/** After the built-in run, request and inheritance icons. */
const markerSource = iconAreaSource.of({
  order: 60,
  markers: (view) =>
    RangeSet.of(
      withIndexedTargets(view.state).map((m) => m.range(m.placed.pos)),
      true,
    ),
});

export function pluginLineMarkerGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0) return [];
  return [markersField, markerSource, ViewPlugin.define((view) => new MarkersPlugin(view, ctx))];
}
