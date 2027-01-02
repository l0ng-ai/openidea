import { EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import {
  intentionProviders,
  intentionsChanged,
  offsetsToRange,
  quickFixProviders,
  registerEditorContribution,
  whenSynced,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { call, commands, isTauri, nextRequestId, type DependencyVersions } from "@/platform/ipc";
import { backgroundRequestsBlocked, onBackgroundRequestsChange } from "@/platform/backgroundRequests";
import { DEPENDENCY_INSPECTION, DEPENDENCY_PRODUCER } from "@/platform/inspections";
import { gatedGradleCatalogExtension, onGradleSettingsChange } from "@/editor/gradleCatalogGate";
import { isGradleVersionCatalog, isMavenPom } from "@/platform/buildFiles";
import { useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { cargoFeatureCompletion, isCargoManifest, registerCargoFeatureNavigation } from "./cargoDependencyFeatures";
import { registerCargoFeatures } from "./cargoFeatures";
import { cargoSpecificationIntentions } from "./cargoSpecification";
import { checkEnabled, manifestCheck, type ManifestCheck } from "./manifestCheck";
import { isPythonManifest, pythonRequirements, registerPythonRequirements } from "./python";
import { pythonVersionCompletions } from "./pythonVersions";

const setVersions = StateEffect.define<DependencyVersions[]>();
const versionsField = StateField.define<DependencyVersions[]>({
  create: () => [],
  update(value, tr) {
    if (tr.docChanged) return [];
    for (const effect of tr.effects) if (effect.is(setVersions)) return effect.value;
    return value;
  },
});

export function dependencyFixes(
  view: EditorView,
  from: number,
  to: number,
  latestLabel = false,
): ContributedIntention[] {
  if (!checkEnabled(DEPENDENCY_INSPECTION) || view.state.readOnly) return [];
  const text = view.state.doc;
  return (view.state.field(versionsField, false) ?? []).flatMap(({ dependency, update }) => {
    if (!update || from > dependency.to || to < dependency.from) return [];
    const { latest, replacement } = update;
    return [
      {
        id: `dependency.update:${dependency.from}`,
        label: tx`Update to ${latestLabel ? latest : replacement}`,
        quickFix: true,
        run: () => {
          if (view.state.doc !== text) return;
          view.dispatch({
            changes: { from: dependency.from, to: dependency.to, insert: replacement },
            userEvent: "input.dependency",
          });
        },
      },
    ];
  });
}

export function versionCompletions(item: DependencyVersions, ctx: CompletionContext): CompletionResult {
  const { dependency, versions } = item;
  const typed = ctx.state.sliceDoc(dependency.from, ctx.pos);
  const prefix = /^[\s^~<>=]*/.exec(typed)?.[0] ?? "";
  const filter = typed.slice(prefix.length);
  return {
    from: dependency.from,
    to: dependency.to,
    filter: false,
    options: versions
      .filter((v) => ctx.explicit || v.startsWith(filter))
      .map((version) => ({
        label: version,
        type: "constant",
        detail: dependency.package,
        apply: prefix + version,
      })),
  };
}

function makeCheck(source: string, watch = onBackgroundRequestsChange): ManifestCheck<DependencyVersions[]> {
  return {
    inspection: DEPENDENCY_INSPECTION,
    producer: DEPENDENCY_PRODUCER,
    fetch: async (doc, id) => (backgroundRequestsBlocked() ? [] : call(commands.dependencyVersions(doc.doc, null, id))),
    watch,
    apply(view, items, text) {
      view.dispatch({ effects: [setVersions.of(items), intentionsChanged.of(null)] });
      return items.flatMap(({ dependency, update }) => {
        if (!update) return [];
        const { latest } = update;
        return [
          {
            range: offsetsToRange(text, dependency.from, dependency.to),
            severity: "info" as const,
            message: tx`A newer version is available: ${latest}`,
            source,
            code: null,
          },
        ];
      });
    },
  };
}

const cargoCheck = makeCheck("Cargo");
const pythonCheck = makeCheck("Python");
const gradleCheck = makeCheck("Gradle", (recheck) => {
  const offs = [onBackgroundRequestsChange(recheck), onGradleSettingsChange(recheck)];
  return () => offs.forEach((off) => off());
});

function extension(
  doc: EditorDocContext,
  check: ManifestCheck<DependencyVersions[]> = cargoCheck,
  python = false,
): Extension {
  const plugin = manifestCheck(doc, check);
  return [
    versionsField,
    plugin,
    intentionProviders.of((view) => {
      const selection = view.state.selection.main;
      return dependencyFixes(view, selection.from, selection.to, python);
    }),
    quickFixProviders.of((view, from, to) => dependencyFixes(view, from, to, python)),
    versionCompletion(doc, python ? pythonVersionCompletions : versionCompletions),
  ];
}

function gradleCatalogExtension(doc: EditorDocContext): Extension {
  if (isGradleVersionCatalog(doc.path)) return extension(doc, gradleCheck);
  if (!doc.path.toLowerCase().endsWith(".toml")) return [];
  return gatedGradleCatalogExtension(doc.path, () => extension(doc, gradleCheck));
}

function versionCompletion(
  doc: EditorDocContext,
  completions: (item: DependencyVersions, ctx: CompletionContext) => CompletionResult | null = versionCompletions,
): Extension {
  const completion = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (!isTauri() || (!ctx.explicit && backgroundRequestsBlocked())) return null;
    const id = nextRequestId();
    const text = ctx.state.doc;
    const root = useProject.getState().project?.root;
    ctx.addEventListener("abort", () => void commands.cancelRequest(id), { onDocChange: true });
    try {
      // The completion context is immutable; only use it while its document is current.
      const view = ctx.view;
      if (!view) return null;
      await whenSynced(view);
      if (ctx.aborted || view.state.doc !== text) return null;
      const items = await call(commands.dependencyVersions(doc.doc, ctx.pos, id));
      if (ctx.aborted || view.state.doc !== text || useProject.getState().project?.root !== root) return null;
      const item = items.find(({ dependency }) => dependency.from <= ctx.pos && ctx.pos <= dependency.to);
      return item ? completions(item, ctx) : null;
    } catch {
      return null;
    }
  };
  return EditorState.languageData.of(() => [{ openideaCompletion: completion }]);
}

const isPomPath = (path: string) => isMavenPom(path) || /(?:^|[\\/])pom-[^\\/]+\.xml$/i.test(path);

export function activate(): () => void {
  const offPython = registerPythonRequirements();
  const offCargoFeatures = registerCargoFeatures();
  const offCargoFeatureNavigation = registerCargoFeatureNavigation();
  const offEditor = registerEditorContribution({
    id: "dependency-versions",
    extensions: (doc) => {
      if (doc.virtual || doc.readOnly) return [];
      if (isCargoManifest(doc.path))
        return [extension(doc), cargoFeatureCompletion(doc), intentionProviders.of(cargoSpecificationIntentions)];
      if (/(?:^|\/)(?:go\.mod|package\.json)$/.test(doc.path)) return versionCompletion(doc);
      if (isPythonManifest(doc.path)) return [pythonRequirements(doc), extension(doc, pythonCheck, true)];
      if (isPomPath(doc.path)) return extension(doc, makeCheck("Maven"));
      return gradleCatalogExtension(doc);
    },
  });
  return () => {
    offEditor();
    offPython();
    offCargoFeatures();
    offCargoFeatureNavigation();
  };
}
