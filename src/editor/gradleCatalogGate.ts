import { Compartment, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { onEditorEvent } from "@/editor/api";
import { isGradleVersionCatalog } from "@/platform/buildFiles";
import { isImportedCatalogFile } from "@/platform/gradleCatalogs";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";

const SETTINGS = /[\\/]settings\.gradle(?:\.kts)?$/;

/** Calls `listener` when a settings script changes, in an editor or on disk; returns the unsubscribe. */
export function onGradleSettingsChange(listener: () => void): () => void {
  const offEditor = onEditorEvent((e) => {
    if ((e.type === "docChanged" || e.type === "docClosed") && SETTINGS.test(e.path)) listener();
  });
  const offFiles = onIdeEvent("fsChanged", (e) => {
    if ([...e.created, ...e.modified, ...e.removed].some((file) => SETTINGS.test(file))) listener();
  });
  return () => {
    offEditor();
    offFiles();
  };
}

/** Enables `extension` immediately for conventional catalogs, else once the project's settings declare the file. */
export function gatedGradleCatalogExtension(
  path: string,
  extension: () => Extension,
  declared = isImportedCatalogFile,
): Extension {
  if (isGradleVersionCatalog(path)) return extension();
  const slot = new Compartment();
  return [
    slot.of([]),
    ViewPlugin.define((view) => {
      let disposed = false;
      const root = useProject.getState().project?.root;
      if (root) {
        void declared(path, root)
          .then((yes) => {
            if (!disposed && yes) view.dispatch({ effects: slot.reconfigure(extension()) });
          })
          .catch(() => {});
      }
      return {
        destroy() {
          disposed = true;
        },
      };
    }),
  ];
}
