import { tx } from "@/platform/i18n";
import type { Browser } from "@/platform/ipc";
import { browserDisplayName, loadInstalledBrowsers } from "@/platform/webBrowsers";
import { hasIcon, type SelectOption } from "@/ui";
import type { RunConfigTypeField } from "@/workbench/contributions";

const browserIcon = (id: string) => (hasIcon(`browser-${id}`) ? `browser-${id}` : "web");

/** Returns the explicit browser id stored on a run configuration, or `undefined` for Default. */
export function configuredBrowserFor(config: { params?: Record<string, string> }): string | undefined {
  const browser = config.params?.browser?.trim();
  return browser && browser !== "default" ? browser : undefined;
}

/** Select options for a per-configuration browser selector (`Default` + detected browsers). */
export function browserSelectOptions(installed: readonly Browser[], current?: string | null): SelectOption<string>[] {
  const options: SelectOption<string>[] = [{ value: "", label: "Default", icon: "web" }];
  for (const b of installed) {
    options.push({ value: b.id, label: b.name, verbatim: true, icon: browserIcon(b.id) });
  }
  const value = current?.trim();
  if (value && value !== "default" && !installed.some((b) => b.id === value)) {
    options.push({
      value,
      label: `${browserDisplayName(value)} (${tx("not installed")})`,
      verbatim: true,
      icon: browserIcon(value),
    });
  }
  return options;
}

/** Dynamic select options for `RunConfigTypeField.loadOptions` (appended after the static Default item). */
export async function loadBrowserFieldOptions(value: string): Promise<ReadonlyArray<{ value: string; label: string }>> {
  const installed = await loadInstalledBrowsers();
  const options = installed.map((b) => ({ value: b.id, label: b.name }));
  const current = value.trim();
  if (current && current !== "default" && !installed.some((b) => b.id === current)) {
    options.push({ value: current, label: `${browserDisplayName(current)} (${tx("not installed")})` });
  }
  return options;
}

export const browserField: RunConfigTypeField = {
  key: "browser",
  label: "Browser",
  control: "select",
  options: [{ value: "", label: "Default" }],
  loadOptions: loadBrowserFieldOptions,
  hint: "Follows Settings › Tools › Web Browsers and Preview when set to Default.",
};

export const openBrowserAfterLaunchField: RunConfigTypeField = {
  key: "openBrowser",
  label: "Open browser after launch",
  control: "checkbox",
};
