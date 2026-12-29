/**
 * The features of a Cargo dependency: completion in the strings of its `features = […]`, and Go to
 * Declaration from one of them to the dependency's own Cargo.toml.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { registerNavigationProvider, whenSynced, type EditorDocContext } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { call, commands, isTauri, nextRequestId, type CargoDependencyFeatures } from "@/platform/ipc";

export const isCargoManifest = (path: string) => /(?:^|[\\/])Cargo\.toml$/.test(path);

/** Whether `pos` can be in a string that names a feature: those have no space, unlike most others. */
function inWordString(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  const at = pos - line.from;
  return /["'][^"'\s]*$/.test(line.text.slice(0, at)) && /^[^"'\s]*["']/.test(line.text.slice(at));
}

async function featuresAt(view: EditorView, doc: EditorDocContext, pos: number, id: number) {
  const text = view.state.doc;
  await whenSynced(view);
  if (view.state.doc !== text) return null;
  const found = await call(commands.cargoDependencyFeatures(doc.doc, pos, id));
  return view.state.doc === text ? found : null;
}

export function featureCompletions(found: CargoDependencyFeatures): CompletionResult {
  return {
    from: found.from,
    to: found.to,
    validFor: /^[^"'\s]*$/,
    options: found.features
      .filter(({ name }) => !found.listed.includes(name))
      .map(({ name, enables }) => ({ label: name, type: "constant", detail: enables.join(", ") || undefined })),
  };
}

export function cargoFeatureCompletion(doc: EditorDocContext): Extension {
  const completion = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const { view } = ctx;
    if (!isTauri() || !view || !inWordString(ctx.state, ctx.pos)) return null;
    const id = nextRequestId();
    ctx.addEventListener("abort", () => void commands.cancelRequest(id), { onDocChange: true });
    const found = await featuresAt(view, doc, ctx.pos, id).catch(() => null);
    return found && !ctx.aborted ? featureCompletions(found) : null;
  };
  return EditorState.languageData.of(() => [{ openideaCompletion: completion }]);
}

export function registerCargoFeatureNavigation(): () => void {
  return registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!isTauri() || !doc || doc.virtual || !isCargoManifest(doc.path) || !inWordString(view.state, offset))
      return null;
    const found = await featuresAt(view, doc, offset, nextRequestId()).catch(() => null);
    if (!found) return null;
    const { from, to, manifest } = found;
    const name = view.state.sliceDoc(from, to);
    const targets = found.features.filter((f) => f.name === name).map((f) => ({ path: manifest, range: f.range }));
    return targets.length ? { from, to, targets } : null;
  });
}
