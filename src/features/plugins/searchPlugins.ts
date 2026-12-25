/** `/plugins` in Search Everywhere lists the installed plugins and toggles them in place. */
import type { PluginInfo } from "@/bindings";
import { provideSearchPlugins, type SearchablePlugin } from "@/workbench/contributions";
import { usePlugins } from "./store";
import { toggleCheckboxEnabled } from "./toggle";

/** Extra searchable text for a plugin: id, descriptions, authors and contribution labels. */
function searchTextOf(plugin: PluginInfo): string {
  return [
    plugin.id,
    plugin.description,
    ...Object.values(plugin.descriptionLocales ?? {}),
    ...plugin.authors,
    ...plugin.contributions.map((c) => c.label),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

/** Maps an installed plugin (enabled or disabled, global or project-overridden) to its search row. */
export function searchablePlugin(plugin: PluginInfo, busy: Readonly<Record<string, boolean>> = {}): SearchablePlugin {
  return {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    searchText: searchTextOf(plugin),
    description: plugin.description,
    enabled: plugin.enabled,
    busy: !!busy[plugin.id],
  };
}

/** Contributes the plugins store to Search Everywhere's `/plugins` command. */
export function startSearchPlugins(): () => void {
  return provideSearchPlugins({
    list: () => {
      const { plugins, busy } = usePlugins.getState();
      return plugins.map((p) => searchablePlugin(p, busy));
    },
    ready: () => usePlugins.getState().loaded,
    toggle: async (id, enabled) => {
      const { plugins, busy } = usePlugins.getState();
      if (busy[id]) return;
      const plugin = plugins.find((p) => p.id === id);
      if (!plugin) return;
      await toggleCheckboxEnabled(plugin, enabled);
    },
    subscribe: (listener) =>
      usePlugins.subscribe((state, previous) => {
        if (state.plugins !== previous.plugins || state.busy !== previous.busy || state.loaded !== previous.loaded) {
          listener();
        }
      }),
  });
}
