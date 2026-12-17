import { toBase64 } from "@/platform/base64";
import { call, commands } from "@/platform/ipc";
import { validateLanguages } from "@/platform/languageSettings";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { editorService, notifications } from "@/workbench/contributions";

/** IDEA's "Maven Settings.xml" file template. */
export const SETTINGS_XML_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.0.0 http://maven.apache.org/xsd/settings-1.0.0.xsd">
</settings>
`;

/**
 * The user `settings.xml` Maven runs read, as the backend's `user_settings_file` resolves it: Settings ›
 * Maven › User settings file (`~/` is `home`, a relative path is relative to `root`), else
 * `~/.m2/settings.xml`.
 */
export function mavenUserSettingsFile(configured: string, root: string, home: string): string {
  const path = configured.trim();
  if (!path) return `${home}/.m2/settings.xml`;
  if (path.startsWith("~/")) return `${home}${path.slice(1)}`;
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path) ? path : `${root}/${path}`;
}

/** IDEA's Open settings.xml: opens the user settings file, first creating it from the template when missing. */
export async function openMavenSettingsXml(): Promise<void> {
  const { project, settings } = useProject.getState();
  if (!project) return;
  const { homeDir } = await import("@tauri-apps/api/path");
  const home = ipcPath(await homeDir()).replace(/\/+$/, "");
  const file = ipcPath(
    mavenUserSettingsFile(validateLanguages(settings?.languages).java.maven.userSettings, project.root, home),
  );
  const kind = await call(commands.fsEntryKind(file)).catch(() => null);
  if (!kind) {
    try {
      await call(commands.fsCreateFileBytes(file, toBase64(new TextEncoder().encode(SETTINGS_XML_TEMPLATE))));
    } catch (e) {
      notifications().notify({
        group: "tools",
        level: "error",
        title: "Cannot create settings.xml",
        body: `${file}: ${e instanceof Error ? e.message : String(e)}`,
      });
      return;
    }
  }
  await editorService().openFile(file);
}
