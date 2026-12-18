import { toBase64 } from "@/platform/base64";
import { call, commands } from "@/platform/ipc";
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

/** IDEA's Open settings.xml: opens the user settings file, first creating it from the template when missing. */
export async function openMavenSettingsXml(): Promise<void> {
  if (!useProject.getState().project) return;
  // The backend resolves it as Maven runs do: Settings › Maven › User settings file, else `-s` in
  // `.mvn/maven.config`, else `~/.m2/settings.xml`.
  const resolved = await call(commands.mavenUserSettingsFile()).catch(() => null);
  if (!resolved) return;
  const file = ipcPath(resolved);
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
