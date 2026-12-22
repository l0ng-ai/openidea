/**
 * `urlHandlers` (API 1.26): lets an enabled plugin open matching `http:`/`https:` URLs
 * inside the IDE (for example a Slack channel, thread, DM, or Canvas tab) instead of
 * launching the external browser. Returning `"unhandled"` (or throwing) falls back cleanly.
 */
import { evaluateWhen, getContext } from "@/platform/context";
import { registerUrlHandler } from "@/platform/openUrl";
import { pluginsBackend } from "./backend";
import { editorContext } from "./editorContext";
import type { UiItem } from "./projection";
import { refreshPlugins } from "./store";

export interface UrlHandlerDecl {
  hosts: string[];
  pathPrefixes?: string[];
  command: string;
  when?: string | null;
}

export function projectUrlHandler({ pluginId, key, decl }: UiItem<UrlHandlerDecl>): () => void {
  return registerUrlHandler({
    id: `${pluginId}:${key}`,
    hosts: decl.hosts,
    pathPrefixes: decl.pathPrefixes,
    accepts: () => !decl.when || evaluateWhen(decl.when, getContext()),
    open: async (url) => {
      try {
        const result = await pluginsBackend().runCommand(pluginId, decl.command, url, editorContext(), []);
        return result?.trim().toLowerCase() !== "unhandled";
      } catch {
        void refreshPlugins();
        return false;
      }
    },
  });
}
