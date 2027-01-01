import type { PluginInfo } from "@/bindings";
import { tx } from "@/platform/i18n";
import { confirm } from "@/workbench/messages";
import { setPluginEnabled, setPluginProjectEnabled } from "./store";

/** Asks before disabling a plugin that enabled plugins need: they stop with it. */
export async function confirmDisableDependents(plugin: PluginInfo): Promise<boolean> {
  const needing = plugin.dependents.filter((d) => d.enabled).map((d) => d.name);
  if (needing.length === 0) return true;
  const names = needing.join(", ");
  return confirm({
    title: tx("Disable plugin"),
    message:
      needing.length === 1
        ? tx`${names} needs ${plugin.name} and stops while it is disabled. Disable it anyway?`
        : tx`${names} need ${plugin.name} and stop while it is disabled. Disable it anyway?`,
    ok: tx("Disable"),
    icon: "warning",
  });
}

/** The checkbox action (also used by `/plugins` in Search Everywhere): a project override stays in project scope. */
export async function toggleCheckboxEnabled(plugin: PluginInfo, nextEnabled: boolean): Promise<void> {
  if (!nextEnabled && !(await confirmDisableDependents(plugin))) return;
  if (plugin.projectOverride != null) {
    await setPluginProjectEnabled(plugin.id, nextEnabled);
  } else {
    await setPluginEnabled(plugin.id, nextEnabled);
  }
}
