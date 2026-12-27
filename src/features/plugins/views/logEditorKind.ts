import type { EditorInput } from "@/workbench/contributions";
import type { PluginLogEditorData } from "./logTab";

export const PLUGIN_LOG_EDITOR_KIND = "pluginLog";

export function pluginLogEditorTitle(input: EditorInput): string {
  const data = input.data as Partial<PluginLogEditorData> | undefined;
  return data?.title || input.key;
}
