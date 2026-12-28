import { notifyRenderedDocsChanged } from "@/editor/core/cm/renderedDocPlugins";
import { pluginsBackend } from "./backend";

/** Re-asks rendered doc comment providers when a plugin refreshes its answers. */
export function startPluginRenderedDocs(): () => void {
  return pluginsBackend().onEvent((event) => {
    if (event.type === "renderedDocsChanged") notifyRenderedDocsChanged(event.path, event.languages);
  });
}
