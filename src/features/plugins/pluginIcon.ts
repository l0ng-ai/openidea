import type { PluginIcon } from "@/bindings";
import { markupKey, registerExternalIcons, standaloneSvg } from "@/ui/icons";

// ponytail: never unregistered; bounded by the distinct icons seen this session.
const registered = new Set<string>();

/**
 * The icon name of a plugin's own icon, else the generic one. Names follow the
 * markup, so copies of a plugin with different icons (marketplace, local) keep
 * their own; plugin ids have no `/`, so no id yields another's name or `_dark`.
 */
export function pluginIconName(pluginId: string, icon: PluginIcon | null | undefined): string {
  if (!icon) return "plugin";
  const name = `ext:pluginIcon/${pluginId}/${markupKey(`${icon.light}\n${icon.dark ?? ""}`)}`;
  if (registered.has(name)) return name;
  registered.add(name);
  registerExternalIcons(
    icon.dark
      ? [
          [name, standaloneSvg(icon.light)],
          [`${name}_dark`, standaloneSvg(icon.dark)],
        ]
      : [[name, standaloneSvg(icon.light)]],
  );
  return name;
}
