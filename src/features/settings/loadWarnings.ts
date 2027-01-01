import { tx } from "@/platform/i18n";
import { call, commands, ideEventsReady, isTauri, type SettingsWarning } from "@/platform/ipc";
import { startupLaunchHandled, useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { openFileFromSettings } from "./window/bridge";

function showWarning({ file, scope, invalid }: SettingsWarning) {
  const name = scope === "project" ? ".openidea/settings.toml" : "settings.toml";
  const lines = invalid.map(({ path, message }) => {
    const key = path.map((part) => (part.includes(".") ? JSON.stringify(part) : part)).join(".");
    return key ? `${key} — ${message}` : message;
  });
  if (invalid.some(({ path }) => !path.length)) lines.push(tx("The entire file was ignored."));
  else
    lines.push(
      scope === "project"
        ? tx("Using global settings or defaults for these values.")
        : tx("Using defaults for these values."),
    );
  notifications().notify({
    level: "warning",
    key: `settings.invalid:${file}`,
    sticky: true,
    suppressGroupAction: false,
    title: tx`Invalid settings in ${name}`,
    body: lines.join("\n"),
    actions: [{ label: tx("Open settings.toml"), run: () => openFileFromSettings(file, { focus: true }) }],
  });
}

/** The host claims each file once, including when several windows restore the same project. */
export function startSettingsWarnings(): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  const check = async () => {
    const warnings = await call(commands.settingsTakeWarnings()).catch(() => []);
    if (!disposed) warnings.forEach(showWarning);
  };
  void Promise.allSettled([ideEventsReady(), startupLaunchHandled()]).then(() => {
    if (disposed) return;
    unsubscribe = useProject.subscribe((state, previous) => {
      if (state.project && state.project.root !== previous.project?.root) void check();
    });
    void check();
  });
  return () => {
    disposed = true;
    unsubscribe?.();
  };
}
