import { refreshInlayHints } from "@/editor/lsp/inlay";
import { useProject } from "@/platform/project";
import { pluginsBackend } from "./backend";
import { refreshCovers } from "./lineMarkerGutter";

/** Re-asks for the inlay hints of open editors when a plugin's data for them changed. */
export function startPluginInlayHints(): () => void {
  return pluginsBackend().onEvent((event) => {
    if (event.type !== "inlayHintsChanged" || !useProject.getState().project?.trusted) return;
    const { path, root, languages } = event;
    refreshInlayHints((doc) => (path == null || path === doc.path) && refreshCovers(root, languages, doc));
  });
}
