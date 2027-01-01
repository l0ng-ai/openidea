/**
 * `urlHandlers` (API 1.26): lets an enabled plugin with a granted `url.handle:<host>` capability
 * open matching `http:`/`https:` content links inside the IDE (for example a Slack channel, thread,
 * DM, or Canvas tab) instead of launching the external browser. Returning `"unhandled"`, timing
 * out, or throwing falls back cleanly to the browser.
 */
import { evaluateWhen, getContext } from "@/platform/context";
import { matchUrlHandlerHost, registerUrlHandler } from "@/platform/openUrl";
import { pluginsBackend } from "./backend";
import { editorContext } from "./editorContext";
import type { UiItem } from "./projection";
import { refreshPlugins, usePlugins } from "./store";

export interface UrlHandlerDecl {
  hosts: string[];
  pathPrefixes?: string[];
  command: string;
  when?: string | null;
}

const CAP_PREFIX = "url.handle:";

/** Whether `pluginId` is enabled and currently holds a granted `url.handle:<pattern>` covering `hostname`. */
function isHostGranted(pluginId: string, hostname: string, plugins = usePlugins.getState().plugins): boolean {
  const plugin = plugins.find((p) => p.id === pluginId);
  if (!plugin?.enabled) return false;
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return plugin.capabilities.some(
    (cap) =>
      cap.granted && cap.id.startsWith(CAP_PREFIX) && matchUrlHandlerHost(cap.id.slice(CAP_PREFIX.length), host) > 0,
  );
}

export function projectUrlHandler({ pluginId, key, decl }: UiItem<UrlHandlerDecl>): () => void {
  return registerUrlHandler({
    id: `${pluginId}:${key}`,
    external: {
      label: `${pluginId} · ${decl.command}`,
      async revalidate(url) {
        // Another window can change grants while the confirmation is open.
        const { plugins, ui } = await pluginsBackend().list();
        return (
          isHostGranted(pluginId, url.hostname, plugins) &&
          ui.some(
            (item) =>
              item.point === "urlHandlers" &&
              item.pluginId === pluginId &&
              item.key === key &&
              JSON.stringify(item.decl) === JSON.stringify(decl),
          )
        );
      },
    },
    hosts: decl.hosts,
    pathPrefixes: decl.pathPrefixes,
    accepts: (url) => isHostGranted(pluginId, url.hostname) && (!decl.when || evaluateWhen(decl.when, getContext())),
    open: async (url, signal) => {
      try {
        const result = await pluginsBackend().runCommand(
          pluginId,
          decl.command,
          url,
          editorContext(),
          [],
          undefined,
          undefined,
          signal,
        );
        return !signal.aborted && result?.trim().toLowerCase() !== "unhandled";
      } catch {
        if (!signal.aborted) void refreshPlugins();
        return false;
      }
    },
  });
}
