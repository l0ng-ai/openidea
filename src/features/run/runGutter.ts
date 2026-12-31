/**
 * Gutter ▶ icons next to runnable declarations (`fn main`, tests, test suites)
 * with a Run / Debug popup, as in IntelliJ (no code lenses).
 * Targets are detected with cheap per-line regexes, recomputed (debounced) after
 * edits and mapped through changes in between.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { iconAreaSource, mapLineStart, type EditorDocContext } from "@/editor/api";
import { gutterIconsOn } from "@/editor/core/cm/localAppearance";
import { useAndroidModules } from "@/platform/android";
import { useBuildModel } from "@/platform/buildModel";
import type { BuildModel } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { shortcutLabel } from "@/platform/keymap";
import { gutterIconMarkup, showContextMenu, type MenuItem } from "@/ui";
import { notifications, runExecutors } from "@/workbench/contributions";
import {
  canDebugProduced,
  choiceItems,
  directPytestRun,
  executeContext,
  fuzzItems,
  launchProduced,
  modifyContext,
  produceResolved,
  projectContext,
} from "./contextRun";
import { watchCargoTargets } from "./cargoTargets";
import { loadGoModules } from "./goModules";
import { onServerSettled } from "@/editor/lsp/availability";
import { resolveCandidates, retryNegativeInheritedMain, unresolvedCandidates } from "./inheritedMain";
import { fileTargets, OPTIMISTIC, produceContextChoices, type ContextInput } from "./producers";
import { loadConfigs, snapshotFailuresAt, updateSnapshots, useRun } from "./store";
import { MAX_SCAN, targetLanguage, type RunTarget } from "./targets";
import { onTestStatesChanged, testState, testStatesVersion, type StateQuery, type TestState } from "./testing/states";

/** Languages with gutter run targets (C / C++ `main` included). */
const hasGutterTargets = (path: string) => !!targetLanguage(path) || /\.(c|cpp|cc|cxx|zig|swift)$/.test(path);
import styles from "./Run.module.css";
import { tx } from "@/platform/i18n";

interface PlacedTarget extends RunTarget {
  /** Line start offset in the current state. */
  pos: number;
}

const setTargets = StateEffect.define<PlacedTarget[]>();

function place(state: EditorState, targets: RunTarget[]): PlacedTarget[] {
  return targets.filter((t) => t.line < state.doc.lines).map((t) => ({ ...t, pos: state.doc.line(t.line + 1).from }));
}

const targetsField = StateField.define<PlacedTarget[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setTargets)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    const seen = new Set<number>();
    const out: PlacedTarget[] = [];
    let same = true;
    for (const t of value) {
      const line = tr.state.doc.lineAt(mapLineStart(tr, t.pos));
      if (seen.has(line.from)) {
        same = false;
        continue;
      }
      seen.add(line.from);
      if (line.from === t.pos && line.number - 1 === t.line) {
        out.push(t);
      } else {
        same = false;
        out.push({ ...t, pos: line.from, line: line.number - 1 });
      }
    }
    return same ? value : out;
  },
});

function targetInput(path: string, content: string, line: number): ContextInput {
  return { ...projectContext(), path, content, line };
}

async function launch(target: RunTarget, path: string, debug: boolean, content: string) {
  if (!useProject.getState().project?.root) return;
  if (!useRun.getState().loaded) await loadConfigs();
  const produced = await produceResolved(targetInput(path, content.slice(0, 400_000), target.line));
  if (!produced) {
    notifications().notify({
      group: "run",
      level: "info",
      title: "Nothing to run here",
      body: "No run or test configuration of the project matches this file.",
      key: "run-target",
    });
    return;
  }
  // IDEA: running a gutter target creates (or reuses) a temporary configuration and selects it.
  await launchProduced(produced, debug);
}

export function targetTitle(t: RunTarget): string {
  if (t.kind === "generate") return tx`Run Go Generate`;
  if (t.kind === "main") return "Run";
  if (t.doctest) return "Run doctests";
  if (t.bench) return t.kind === "suite" ? tx`Run benchmarks` : tx`Run benchmark`;
  if (t.kind === "suite") return "Run tests";
  return "Run test";
}

export function label(t: RunTarget): string {
  if (t.kind === "main") return t.className ? `${t.name}.main()` : "main";
  return t.name;
}

export function targetMenuItems(target: RunTarget, path: string, content: string): MenuItem[] {
  const input = targetInput(path, content.slice(0, 400_000), target.line);
  const choices = produceContextChoices(input, OPTIMISTIC);
  const p = choices[0] ?? null;
  const name = p?.name ?? label(target);
  const context = { path, line: target.line, content: content.slice(0, 400_000) };
  const pick = (debug: boolean): Partial<MenuItem> => {
    const direct = !debug && directPytestRun(choices);
    if (direct) return { run: () => void launchProduced(direct, false) };
    return choices.length > 1
      ? { submenu: choiceItems(choices, debug).filter((i) => i.kind !== "header") }
      : { run: () => void launch(target, path, debug, content) };
  };
  const debuggable = !p || canDebugProduced(p);
  const snapshots = gutterTestState(target, path) === "failed" ? snapshotFailuresAt(stateQuery(target, path)) : null;
  return [
    {
      label: tx`Run '${name}'`,
      preserveLabelEnd: true,
      icon: "run",
      shortcut: shortcutLabel("run.runContext"),
      ...pick(false),
    } as MenuItem,
    ...(debuggable
      ? [
          {
            label: tx`Debug '${name}'`,
            preserveLabelEnd: true,
            icon: "debug",
            shortcut: shortcutLabel("run.debugContext"),
            ...pick(true),
          } as MenuItem,
        ]
      : []),
    ...runExecutors()
      .filter((e) => !!p?.config && e.supports(p.config))
      .map((e) => ({ label: e.label(name), icon: e.icon, run: () => void executeContext(e.id, context) })),
    ...fuzzItems(input, context),
    ...(snapshots
      ? [
          {
            label: "Update Snapshot",
            icon: "rerun",
            run: () => void updateSnapshots(snapshots.sessionId, snapshots.nodeIds),
          },
        ]
      : []),
    { kind: "separator" },
    { label: "Modify Run Configuration…", icon: "edit", run: () => void modifyContext(context) },
  ];
}

function showTargetMenu(view: EditorView, target: RunTarget, path: string, at: { x: number; y: number }) {
  showContextMenu(at, targetMenuItems(target, path, view.state.doc.toString()));
}

/** Results of frameworks that root their test tree at the file (jest/vitest, pytest, Zig's module) also match by file. */
const fileRootedResults = (path: string) => /\.(py|[cm]?[jt]sx?|zig)$/.test(path);

/** Languages whose tests are named by text: Jest and the like, Zig, Minitest's `test "…"`, Catch2 and doctest. */
const titledTests = (path: string) => /\.([cm]?[jt]sx?|zig|rb|c|cc|cpp|cxx)$/.test(path);

/** Last test result of a gutter target (IDEA: green / red run icons after a test run). */
const stateQuery = (target: RunTarget, path: string): StateQuery => ({
  path: target.path,
  file: fileRootedResults(path) ? path : undefined,
  jvm: targetLanguage(path) === "jvm",
  titles: target.pest || titledTests(path),
  spec: target.rubySpec
    ? { names: new RegExp(target.rubySpec, "u"), file: path }
    : target.rubyTest
      ? { names: new RegExp(target.rubyTest, "u"), several: target.name.includes("#{") }
      : undefined,
  instances: target.cppInstances ? new RegExp(target.cppInstances) : undefined,
});

export function gutterTestState(target: RunTarget, path: string): TestState | null {
  if (target.kind === "main" || target.kind === "generate") return null;
  return testState(stateQuery(target, path));
}

export function markerIcon(kind: RunTarget["kind"], state: TestState | null): string {
  if (state === "failed") return "gutter-run-failed";
  if (state === "passed") return "gutter-run-passed";
  return kind === "suite" ? "gutter-run-all" : "gutter-run";
}

class RunMarker extends GutterMarker {
  constructor(
    readonly target: PlacedTarget,
    readonly path: string,
    readonly state: TestState | null = null,
  ) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof RunMarker &&
      other.target.kind === this.target.kind &&
      other.target.name === this.target.name &&
      other.target.bench === this.target.bench &&
      other.path === this.path &&
      other.state === this.state
    );
  }
  override toDOM(): Node {
    const el = document.createElement("div");
    el.className = styles.runMarker ?? "";
    el.title = `${targetTitle(this.target)} '${label(this.target)}'`;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", el.title);
    el.innerHTML = gutterIconMarkup(markerIcon(this.target.kind, this.state)) ?? "";
    return el;
  }
}

/** Settings › Editor › General › Gutter Icons › Run icons (on with the gutter icons). */
export function runIconsShown(state: EditorState): boolean {
  return gutterIconsOn(state, "run");
}

/** The gutter asks for markers on every update: rebuild only when targets or test results changed. */
const markerCache = new WeakMap<readonly PlacedTarget[], { version: number; set: RangeSet<GutterMarker> }>();

function markers(state: EditorState, path: string): RangeSet<GutterMarker> {
  const targets = state.field(targetsField);
  const version = testStatesVersion();
  const cached = markerCache.get(targets);
  if (cached?.version === version) return cached.set;
  const set = RangeSet.of(
    targets.map((t) => new RunMarker(t, path, gutterTestState(t, path)).range(t.pos)),
    true,
  );
  markerCache.set(targets, { version, set });
  return set;
}

const testStatesChanged = StateEffect.define<null>();

const DEBOUNCE = 350;

const hasAndroidModule = (model: BuildModel | null) => !!model?.gradle?.some((g) => g.projects.some((p) => p.android));

export function runGutter(ctx: EditorDocContext): Extension {
  const path = ctx.path;
  if (!useProject.getState().project?.root || isVirtualUri(path) || !hasGutterTargets(path)) return [];
  if (/\.go$/.test(path))
    void loadGoModules(useProject.getState().project?.root ?? null, useRun.getState().configs).catch(() => {});
  const detect = (text: string) => fileTargets({ ...projectContext(), path }, text);
  // Whether `fn main` of Cargo's `<name>/main.rs` binary or example gets an icon depends on the detected packages.
  const cargoDirMain = /\/(?:src\/bin|examples)\/[^/]+\/main\.rs$/.test(path);
  const hasMain = () => detect("fn main() {}").length > 0;

  const detector = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      // The build model tells which tests of an Android module have a task, and the chosen variant
      // whether the device tests do: others have no Run icon.
      readonly offModel = /\.(java|kt)$/.test(path)
        ? useBuildModel.subscribe((s, prev) => {
            if (s.model !== prev.model && (hasAndroidModule(s.model) || hasAndroidModule(prev.model))) this.schedule(0);
          })
        : () => {};
      readonly offVariants = /\.(java|kt)$/.test(path) ? useAndroidModules.subscribe(() => this.schedule(0)) : () => {};
      readonly unsubscribe: () => void;
      readonly offServers: () => void;
      readonly offConfigs: () => void;
      readonly offCargoTargets: () => void;
      resolving = false;
      destroyed = false;
      constructor(readonly view: EditorView) {
        this.schedule(0);
        this.offServers = onServerSettled(() => {
          retryNegativeInheritedMain();
          this.schedule(0);
        });
        // The packages may load after the editor: rescan once that icon appears or goes.
        let main = cargoDirMain && hasMain();
        this.offConfigs = cargoDirMain
          ? useRun.subscribe((s, prev) => {
              if (s.configs === prev.configs) return;
              const was = main;
              main = hasMain();
              if (main !== was) this.schedule(0);
            })
          : () => {};
        this.offCargoTargets = path.endsWith(".rs") ? watchCargoTargets(path, () => this.schedule(0)) : () => {};
        // Redraw the markers with the new results (the gutter recomputes them on any update).
        this.unsubscribe = onTestStatesChanged(() => {
          if (view.state.field(targetsField).length) view.dispatch({ effects: testStatesChanged.of(null) });
        });
      }
      update(u: ViewUpdate) {
        if (u.docChanged) this.schedule(DEBOUNCE);
      }
      schedule(delay: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          const view = this.view;
          // Python files over MAX_SCAN yield no targets: skip building their full text for detection.
          const largePython = path.endsWith(".py") && view.state.doc.length > MAX_SCAN;
          const text = largePython ? "" : view.state.doc.toString();
          const found = place(view.state, largePython ? [] : detect(text));
          const cur = view.state.field(targetsField);
          const same =
            cur.length === found.length &&
            cur.every(
              (t, i) =>
                t.pos === found[i]!.pos &&
                t.name === found[i]!.name &&
                t.kind === found[i]!.kind &&
                t.bench === found[i]!.bench &&
                t.cppInstances === found[i]!.cppInstances &&
                t.rubyTest === found[i]!.rubyTest,
            );
          if (!same) view.dispatch({ effects: setTargets.of(found) });
          if (path.endsWith(".java")) this.resolveInherited(text);
        }, delay);
      }
      /** Classes that may inherit a `main`: ask the language server, then redraw if one does. */
      resolveInherited(text: string) {
        if (this.resolving || !path.endsWith(".java")) return;
        const pending = unresolvedCandidates(path, text);
        if (!pending.length) return;
        this.resolving = true;
        resolveCandidates(path, pending)
          .then((found) => {
            if (found && !this.destroyed) this.schedule(0);
          })
          .catch(() => {})
          .finally(() => (this.resolving = false));
      }
      destroy() {
        this.offModel();
        this.offVariants();
        clearTimeout(this.timer);
        this.destroyed = true;
        this.offServers();
        this.offConfigs();
        this.offCargoTargets();
        this.unsubscribe();
      }
    },
  );

  return [
    targetsField,
    detector,
    // In the shared icon area, beside the inheritance icons and the rendered-doc toggle.
    iconAreaSource.of({
      order: 10,
      markers: (view) => (runIconsShown(view.state) ? markers(view.state, path) : RangeSet.empty),
      // One icon of width while the file has run targets, so icons don't shift the text as they load.
      reserve: (state) => runIconsShown(state) && state.field(targetsField).length > 0,
      mousedown: (view, block, event) => {
        if (event.button !== 0 || !runIconsShown(view.state)) return false;
        const el = (event.target as HTMLElement).closest?.(`.${styles.runMarker}`) as HTMLElement | null;
        const target = el && view.state.field(targetsField).find((t) => t.pos === block.from);
        if (!el || !target) return false;
        const rect = el.getBoundingClientRect();
        event.preventDefault();
        showTargetMenu(view, target, path, { x: rect.left, y: rect.bottom + 2 });
        return true;
      },
    }),
  ];
}
