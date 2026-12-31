/**
 * `mergeEditor` (API 1.26): a plugin's merge editor, offered in Settings › Version Control ›
 * Confirmation. Only when the user picks it there does resolving a conflict run its command,
 * with the conflicted file's absolute path as the argument and the selected path.
 */
import { evaluateWhen, getContext } from "@/platform/context";
import { registerMergeEditor } from "@/workbench/contributions";
import type { ProjectionContext, UiItem } from "./projection";
import { resourceWhenContext } from "./resourceContext";
import { runPluginCommand } from "./store";

export interface MergeEditorDecl {
  command: string;
  when?: string | null;
}

export function projectMergeEditor(
  { pluginId, decl }: UiItem<MergeEditorDecl>,
  { plugin }: ProjectionContext,
): () => void {
  return registerMergeEditor({
    id: pluginId,
    label: plugin.name,
    accepts: (path) => !decl.when || evaluateWhen(decl.when, { ...getContext(), ...resourceWhenContext([path]) }),
    open: async (path) => {
      await runPluginCommand(pluginId, decl.command, path, [path]);
    },
  });
}
