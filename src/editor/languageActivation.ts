/**
 * Activation by language: a feature part that only serves editors of some languages (a
 * framework's completion, inspections, gutter marks) loads with the first such editor instead of
 * at start-up. It then registers its contributions as usual; the open editors pick them up.
 */
import { trackEditorSupport } from "@/editor/pendingSupport";
import { batchEditorContributions, registerEditorContribution, type EditorDocContext } from "@/editor/api";

type Activate = () => void | (() => void);

/**
 * Loads and activates a feature part once an editor `wants` accepts opens (a tab, a diff pane, a
 * notebook cell or a Find preview). `activate` may run long after start-up, with a project open:
 * it reads the current state itself, not only later changes.
 */
function activateWithEditor(
  id: string,
  wants: (ctx: EditorDocContext) => boolean,
  load: () => Promise<{ activate: Activate }>,
): () => void {
  let disposed = false;
  let loading = false;
  let dispose: void | (() => void);
  let stopWatching = () => {};
  const start = (ctx: EditorDocContext) => {
    if (loading || disposed || !wants(ctx)) return [];
    loading = true;
    const part = load().then(
      ({ activate }) => {
        if (disposed) return;
        batchEditorContributions(() => {
          stopWatching();
          dispose = activate();
        });
      },
      (error: unknown) => {
        loading = false; // The next editor tries again.
        console.error(`could not load ${id}`, error);
      },
    );
    trackEditorSupport(part.catch((error: unknown) => console.error(`could not activate ${id}`, error)));
    return [];
  };
  stopWatching = registerEditorContribution({
    id: `${id}.activation`,
    extensions: start,
    cellExtensions: start,
    diffExtensions: start,
    diffEditExtensions: start,
    findPreviewExtensions: start,
  });
  return () => {
    disposed = true;
    stopWatching();
    batchEditorContributions(() => dispose?.());
  };
}

/** `activateWithEditor` for the backend language ids `languages`. */
export function activateForLanguages(
  id: string,
  languages: readonly string[],
  load: () => Promise<{ activate: Activate }>,
): () => void {
  const served = new Set(languages);
  return activateWithEditor(id, (ctx) => served.has(ctx.language), load);
}
