/**
 * RustRover's checkboxes beside the `[features]` of a Cargo.toml: which ones the code is analysed
 * with. The choice is a project setting the backend hands to rust-analyzer; builds don't use it.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { GutterMarker, ViewPlugin, type EditorView } from "@codemirror/view";
import {
  iconAreaSource,
  intentionProviders,
  intentionsChanged,
  registerEditorContribution,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { gutterIconsOn } from "@/editor/core/cm/localAppearance";
import { showHint } from "@/editor/lsp/hint";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { projectRelative } from "@/platform/projectRoots";
import { gutterIconMarkup } from "@/ui";
import styles from "./Dependencies.module.css";

export interface CargoFeature {
  name: string;
  /** Offset of its key. */
  pos: number;
  /** The features and dependencies it lists. */
  enables: string[];
}

export interface CargoFeatures {
  package: string;
  features: CargoFeature[];
}

const TOKEN =
  /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[^\S\n]+|\n|[[\]{}=,]|[^\s[\]{}=,#"']+|["']/g;

const unquote = (token: string) => token.replace(/^(["'])(.*)\1$/, "$2");

/** The package's name and `[features]`; `null` for a manifest without both. */
export function parseCargoFeatures(text: string): CargoFeatures | null {
  let table = "";
  let name: string | null = null;
  const features: CargoFeature[] = [];
  let line: { token: string; pos: number }[] = [];
  let depth = 0;
  const endLine = () => {
    const [first, second, value] = line;
    if (first?.token === "[") {
      table = line.map((t) => unquote(t.token)).join("");
    } else if (first && second?.token === "=" && value) {
      const key = unquote(first.token);
      if (table === "[package]" && key === "name") name = unquote(value.token);
      if (table === "[features]" && value.token === "[") {
        const enables = line.slice(3).filter((t) => /^["']/.test(t.token));
        features.push({ name: key, pos: first.pos, enables: enables.map((t) => unquote(t.token)) });
      }
    }
    line = [];
  };
  for (const { 0: token, index: pos } of text.matchAll(TOKEN)) {
    if (token === "\n") {
      if (depth <= 0) endLine();
    } else if (!/^(?:#|\s)/.test(token)) {
      if (token === "[" || token === "{") depth++;
      else if (token === "]" || token === "}") depth--;
      line.push({ token, pos });
    }
  }
  endLine();
  return name && features.length ? { package: name, features } : null;
}

/** `names` and every feature they turn on. */
export function withImplied(features: readonly CargoFeature[], names: Iterable<string>): Set<string> {
  const byName = new Map(features.map((f) => [f.name, f]));
  const on = new Set<string>();
  const visit = (name: string) => {
    const feature = byName.get(name);
    if (!feature || on.has(name)) return;
    on.add(name);
    feature.enables.forEach(visit);
  };
  for (const name of names) visit(name);
  return on;
}

const DEFAULT = ["default"];

/**
 * The choice after a click on the checkbox of `name`: turning a feature off also turns off those that
 * need it, `default` included, and keeps the others on. `undefined` when only `default` is left on.
 */
export function toggleFeature(
  features: readonly CargoFeature[],
  chosen: readonly string[] | undefined,
  name: string,
): string[] | undefined {
  const known = new Set(features.map((f) => f.name));
  const on = withImplied(features, chosen ?? DEFAULT);
  if (on.has(name)) {
    for (const f of [...on]) if (withImplied(features, [f]).has(name)) on.delete(f);
  } else for (const f of withImplied(features, [name])) on.add(f);

  // Features of optional dependencies have no checkbox; one named in the settings by hand stays.
  const kept = (chosen ?? []).filter((f) => f !== "default" && !known.has(f));
  const defaults = withImplied(features, DEFAULT);
  if (!kept.length && on.size === defaults.size && [...on].every((f) => defaults.has(f))) return undefined;

  // Only what no other chosen feature turns on, so a later edit of the manifest applies to it.
  const roots: string[] = [];
  const covered = new Set<string>();
  const implied = [...on].map((f) => [f, withImplied(features, [f])] as const).sort((a, b) => b[1].size - a[1].size);
  for (const [f, more] of implied) {
    if (covered.has(f)) continue;
    roots.push(f);
    for (const m of more) covered.add(m);
  }
  return [...roots.sort(), ...kept];
}

const chosenFeatures = () => useProject.getState().settings?.languages?.rust?.cargoFeatures ?? {};

let saving: Promise<unknown> = Promise.resolve();

/** Clicks save one after another, each from the choice the one before saved. */
function toggle(view: EditorView, name: string): Promise<void> {
  const project = useProject.getState().project;
  const save = saving.then(async () => {
    const manifest = view.state.field(manifestField);
    if (!project || useProject.getState().project !== project || !manifest) return;
    const { [manifest.package]: chosen, ...others } = chosenFeatures();
    const next = toggleFeature(manifest.features, chosen, name);
    const value = next ? { ...others, [manifest.package]: next } : others;
    const settings = await call(commands.settingsSet("project", "languages.rust.cargoFeatures", JSON.stringify(value)));
    if (useProject.getState().project === project) useProject.setState({ settings });
  });
  saving = save.catch((e: unknown) => {
    showHint(view, e instanceof Error ? e.message : String(e), { tone: "error" });
  });
  return save.catch(() => undefined);
}

const manifestField = StateField.define<CargoFeatures | null>({
  create: (state) => parseCargoFeatures(state.doc.toString()),
  update: (value, tr) => (tr.docChanged ? parseCargoFeatures(tr.newDoc.toString()) : value),
});

const label = (name: string, on: boolean) =>
  on ? tx`Disable feature ${name} in code analysis` : tx`Enable feature ${name} in code analysis`;

class FeatureMarker extends GutterMarker {
  constructor(
    readonly name: string,
    readonly on: boolean,
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof FeatureMarker && other.name === this.name && other.on === this.on;
  }
  override toDOM(view: EditorView): Node {
    const el = document.createElement("button");
    el.type = "button";
    el.className = styles.feature ?? "";
    el.title = label(this.name, this.on);
    el.setAttribute("role", "checkbox");
    el.setAttribute("aria-checked", String(this.on));
    el.setAttribute("aria-label", this.name);
    el.innerHTML = gutterIconMarkup(this.on ? "diff-checkbox-selected" : "diff-checkbox") ?? "";
    // The editor keeps its caret and focus.
    el.onmousedown = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    el.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Pressed from the keyboard: the button is redrawn with its new state and would lose the focus.
      if (!event.detail) view.focus();
      void toggle(view, this.name);
    };
    return el;
  }
}

const choiceChanged = StateEffect.define<null>();

function markersOf(state: EditorState): RangeSet<GutterMarker> {
  const manifest = state.field(manifestField);
  if (!manifest) return RangeSet.empty;
  const on = withImplied(manifest.features, chosenFeatures()[manifest.package] ?? DEFAULT);
  return RangeSet.of(
    manifest.features.map((f) => new FeatureMarker(f.name, on.has(f.name)).range(state.doc.lineAt(f.pos).from)),
  );
}

const markersField = StateField.define<RangeSet<GutterMarker>>({
  create: markersOf,
  update: (value, tr) => (tr.docChanged || tr.effects.some((e) => e.is(choiceChanged)) ? markersOf(tr.state) : value),
});

function featureIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const manifest = state.field(manifestField);
  const line = state.doc.lineAt(state.selection.main.head);
  const feature = manifest?.features.find((f) => f.pos >= line.from && f.pos <= line.to);
  if (!manifest || !feature) return [];
  const on = withImplied(manifest.features, chosenFeatures()[manifest.package] ?? DEFAULT).has(feature.name);
  return [{ id: "cargo.toggleFeature", label: label(feature.name, on), run: () => toggle(view, feature.name) }];
}

function cargoFeatures(doc: EditorDocContext): Extension {
  if (!isTauri() || doc.virtual || !/(?:^|[\\/])Cargo\.toml$/.test(doc.path)) return [];
  // A workspace's projects keep their own settings, which can't be written from here.
  if (useProject.getState().project?.workspace || projectRelative(doc.path) === null) return [];
  return [
    manifestField,
    markersField,
    ViewPlugin.define((view) => ({
      destroy: useProject.subscribe((state, previous) => {
        if (state.settings?.languages?.rust?.cargoFeatures !== previous.settings?.languages?.rust?.cargoFeatures)
          view.dispatch({ effects: [choiceChanged.of(null), intentionsChanged.of(null)] });
      }),
    })),
    iconAreaSource.of({
      order: 25,
      markers: (view) => (gutterIconsOn(view.state) ? view.state.field(markersField) : RangeSet.empty),
    }),
    intentionProviders.of(featureIntentions),
  ];
}

export function registerCargoFeatures(): () => void {
  return registerEditorContribution({ id: "cargo-features", extensions: cargoFeatures });
}
