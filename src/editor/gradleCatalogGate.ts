import { Compartment, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { isGradleVersionCatalog } from "@/platform/buildFiles";
import { isDeclaredCatalogFile } from "@/platform/gradleCatalogs";
import { useProject } from "@/platform/project";

/** Enables `extension` immediately for conventional catalogs, else once the project's settings declare the file. */
export function gatedGradleCatalogExtension(path: string, extension: () => Extension): Extension {
  if (isGradleVersionCatalog(path)) return extension();
  const slot = new Compartment();
  return [
    slot.of([]),
    ViewPlugin.define((view) => {
      let disposed = false;
      const root = useProject.getState().project?.root;
      if (root) {
        void isDeclaredCatalogFile(path, root)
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
