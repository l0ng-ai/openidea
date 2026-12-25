/**
 * Gutter markers from plugins' document indexers, resolved by the host from
 * its cached graph. A click goes to the marker's targets (a chooser when there
 * are several); an edit keeps them on their lines until the edited text is indexed,
 * so the icon area keeps its width while typing.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource, rangeToOffsets, registerEditorContribution } from "@/editor/api";
import { gutterIconsOn, localAppearanceField } from "@/editor/core/cm/localAppearance";
import { useProject } from "@/platform/project";
import type { FileMarkers, IndexedMarker, Location } from "@/platform/ipc";
import { indexedTargets, markedLines, markerIcon } from "./lineMarkerGutter";
import { onMarkerIconsChanged, resolveIndexedMarkerIcon, type IndexedMarkerIcon } from "./markerIcons";
import { usePluginMarkers, watchPluginMarkers } from "./markerStore";
import { navigationButton } from "./navigationButton";

/** One plugin's share of a line's marker. */
interface Share {
  targets: Location[];
  icon?: IndexedMarkerIcon;
}

class MappingMarker extends GutterMarker {
  readonly targets: Location[] = [];
  readonly icon: IndexedMarkerIcon | undefined;
  constructor(readonly shares: ReadonlyMap<string, Share>) {
    super();
    for (const share of shares.values()) {
      addTargets(this.targets, share.targets);
      this.icon ??= share.icon;
    }
  }
  override eq(other: GutterMarker) {
    return (
      other instanceof MappingMarker &&
      other.icon?.icon === this.icon?.icon &&
      other.icon?.tooltip === this.icon?.tooltip &&
      JSON.stringify(other.targets) === JSON.stringify(this.targets)
    );
  }
  override toDOM() {
    return navigationButton(this.targets, markerIcon(this.icon?.icon ?? null), this.icon?.tooltip);
  }
}

function addTargets(to: Location[], targets: readonly Location[]) {
  for (const target of targets)
    if (!to.some((t) => t.path === target.path && JSON.stringify(t.range) === JSON.stringify(target.range)))
      to.push(target);
}

const iconKey = (marker: IndexedMarker) => `${marker.pluginId}:${marker.icon}`;

/** The declared icons of the entry's markers, by plugin and declaration id. */
async function resolveIcons(entry: FileMarkers | undefined): Promise<Map<string, IndexedMarkerIcon>> {
  const declared = new Map<string, [pluginId: string, id: string]>();
  for (const marker of entry?.markers ?? [])
    if (marker.icon !== null) declared.set(iconKey(marker), [marker.pluginId, marker.icon]);
  const resolved = await Promise.all(
    [...declared].map(async ([key, [pluginId, id]]) => [key, await resolveIndexedMarkerIcon(pluginId, id)] as const),
  );
  return new Map(resolved.filter((r): r is readonly [string, IndexedMarkerIcon] => r[1] !== undefined));
}

const setMarkers = StateEffect.define<RangeSet<GutterMarker>>();
const markersField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    // Markers move with the text; a deleted line drops its own.
    if (tr.docChanged) value = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(setMarkers)) value = effect.value;
    return value;
  },
});

/** One marker per line, with the targets of every marker on it and the first declared icon among them. */
export function markersOf(
  view: EditorView,
  entry: FileMarkers | undefined,
  icons: ReadonlyMap<string, IndexedMarkerIcon> = new Map(),
): RangeSet<GutterMarker> {
  if (!entry || !gutterIconsOn(view.state)) return RangeSet.empty;
  const doc = view.state.doc;
  const rows = new Map<number, Map<string, Share>>();
  for (const marker of entry.markers) {
    const line = doc.lineAt(rangeToOffsets(doc, marker.range).from).from;
    const row = rows.get(line) ?? new Map<string, Share>();
    const share = row.get(marker.pluginId) ?? { targets: [] };
    addTargets(share.targets, marker.targets);
    share.icon ??= marker.icon === null ? undefined : icons.get(iconKey(marker));
    row.set(marker.pluginId, share);
    rows.set(line, row);
  }
  return RangeSet.of(
    [...rows].map(([pos, row]) => new MappingMarker(row).range(pos)),
    true,
  );
}

/** The markers without the plugins that have a line marker on the same line: that one has their targets too. */
function besideLineMarkers(state: EditorState): RangeSet<GutterMarker> {
  const markers = state.field(markersField);
  const lines = markers.size ? markedLines(state) : null;
  if (!lines?.size) return markers;
  const shown = [];
  for (const it = markers.iter(); it.value; it.next()) {
    const { shares } = it.value as MappingMarker;
    const plugins = lines.get(state.doc.lineAt(it.from).from);
    const rest = plugins ? new Map([...shares].filter(([plugin]) => !plugins.has(plugin))) : shares;
    if (rest.size) shown.push((rest.size === shares.size ? it.value : new MappingMarker(rest)).range(it.from));
  }
  return RangeSet.of(shown);
}

/** What `plugin`'s index has for the line at `pos`. */
function targetsAt(state: EditorState, plugin: string, pos: number): readonly Location[] {
  if (!gutterIconsOn(state)) return [];
  const line = state.doc.lineAt(pos);
  const targets: Location[] = [];
  state.field(markersField).between(line.from, line.to, (_from, _to, marker) => {
    addTargets(targets, (marker as MappingMarker).shares.get(plugin)?.targets ?? []);
  });
  return targets;
}

/** Created once: every `EditorView.baseTheme` call mounts new CSS rules into the document. */
const INDEXED_MARKERS_THEME = EditorView.baseTheme({
  ".cm-plugin-mapping-button": {
    border: "none",
    padding: "0 2px",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    height: "100%",
    display: "flex",
    alignItems: "center",
  },
  ".cm-plugin-mapping-button:focus-visible": { outline: "1px solid var(--accent)" },
});

export function indexedMarkers(path: string): Extension {
  return [
    markersField,
    indexedTargets.of(targetsAt),
    // In the shared icon area, after the plugins' line markers and gutter actions.
    iconAreaSource.of({
      order: 70,
      markers: (view) => (gutterIconsOn(view.state) ? besideLineMarkers(view.state) : RangeSet.empty),
      reserve: (state) => gutterIconsOn(state) && state.field(markersField).size > 0,
    }),
    INDEXED_MARKERS_THEME,
    ViewPlugin.fromClass(
      class {
        /** The entry the field shows (null: none yet, or icons or settings changed). The field maps
         * its markers through edits, so the same entry is never placed again on an edited text. */
        applied: FileMarkers | undefined | null = null;
        queued = false;
        disposed = false;
        generation = 0;
        readonly off: () => void;
        readonly offIcons: () => void;
        readonly unwatch: () => void;
        readonly prefs: () => void;
        constructor(readonly view: EditorView) {
          this.off = usePluginMarkers.subscribe(() => this.schedule());
          this.offIcons = onMarkerIconsChanged(() => {
            this.applied = null;
            this.schedule();
          });
          this.unwatch = watchPluginMarkers(path);
          this.prefs = useProject.subscribe((s, prev) => {
            if (s.settings !== prev.settings) {
              this.applied = null;
              this.schedule();
            }
          });
          this.schedule();
        }
        update(update: ViewUpdate) {
          const appearanceChanged =
            update.startState.field(localAppearanceField, false) !== update.state.field(localAppearanceField, false);
          if (appearanceChanged) {
            this.applied = null;
            this.schedule();
          }
        }
        schedule() {
          if (this.queued || this.disposed) return;
          this.queued = true;
          queueMicrotask(() => {
            this.queued = false;
            if (!this.disposed) this.refresh();
          });
        }
        refresh() {
          const entry = usePluginMarkers.getState().entries.get(path);
          if (entry === this.applied) return;
          const doc = this.view.state.doc;
          const generation = ++this.generation;
          void resolveIcons(entry).then((icons) => {
            if (this.disposed || generation !== this.generation || this.view.state.doc !== doc) return;
            this.applied = entry;
            this.view.dispatch({ effects: setMarkers.of(markersOf(this.view, entry, icons)) });
          });
        }
        destroy() {
          this.disposed = true;
          this.off();
          this.offIcons();
          this.unwatch();
          this.prefs();
        }
      },
    ),
  ];
}

export function startIndexedMarkers() {
  return registerEditorContribution({
    id: "plugins.indexedMarkers",
    order: 65,
    extensions: (ctx) => (ctx.virtual || ctx.doc < 0 ? [] : indexedMarkers(ctx.path)),
  });
}
