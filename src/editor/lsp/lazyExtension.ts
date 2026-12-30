import { Compartment, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";

/**
 * An extension whose code loads with the first editor that has it, so that a language's features stay out
 * of the start-up bundle. Editors opened before the code is there get the extension once it is; later
 * ones have it from the start.
 */
export function lazyExtension(load: () => Promise<() => Extension>): () => Extension {
  let loaded: (() => Extension) | null = null;
  let pending: Promise<() => Extension> | null = null;
  const get = () =>
    (pending ??= load().then(
      (create) => (loaded = create),
      (e: unknown) => {
        pending = null; // A failed chunk load may succeed later.
        throw e;
      },
    ));
  return () => {
    if (loaded) return loaded();
    const slot = new Compartment();
    const loader = ViewPlugin.define((view) => {
      let live = true;
      get().then(
        (create) => {
          // The editor may have been closed, or its extensions replaced, meanwhile.
          if (live && slot.get(view.state)) view.dispatch({ effects: slot.reconfigure(create()) });
        },
        (e: unknown) => console.error("could not load an editor extension", e),
      );
      return {
        destroy() {
          live = false;
        },
      };
    });
    return [slot.of([]), loader];
  };
}
