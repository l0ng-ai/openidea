/**
 * Run a T4 template (`.tt`) with `t4` (dotnet-t4) in the Build window, then open the file it wrote:
 * next to the template, named after it, with the extension of its `<#@ output extension="…" #>`
 * directive (`.txt` without one). Errors show in the Build window and as editor diagnostics.
 */
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { basename, dirname } from "@/platform/project";
import { maybeEditorService } from "@/workbench/contributions";

export const T4_TOOL = "t4";
export const T4_RUN = "dotnet.t4.run";

export const isT4Template = (path: string) => /\.tt$/i.test(path);

/** Where `t4` writes the output of the template at `template` whose text is `text`. */
export function t4OutputPath(template: string, text: string): string {
  const directive = /<#@\s*output\b[^#]*?\bextension\s*=\s*(["'])(.*?)\1/i.exec(text);
  let extension = directive?.[2]?.trim() ?? "";
  if (!extension) extension = ".txt";
  else if (!extension.startsWith(".")) extension = `.${extension}`;
  const name = basename(template);
  return `${dirname(template)}/${name.slice(0, name.length - ".tt".length)}${extension}`;
}

/** Whether `t4` still has to be installed; the IDE then offers it (it asks before installing). */
async function missingTool(): Promise<boolean> {
  const tool = (await call(commands.toolsList()).catch(() => [])).find((t) => t.name === T4_TOOL);
  return tool?.status === "missing";
}

export async function runT4(arg?: unknown): Promise<void> {
  const file = typeof arg === "string" && arg ? arg : (maybeEditorService()?.activePath() ?? null);
  if (!file || !isT4Template(file)) return;
  if (await missingTool()) return void (await executeAction("tools.promptInstall", { name: T4_TOOL }));
  await executeAction("build.dotnetT4", {
    file,
    rerun: T4_RUN,
    onDone: async (success: boolean) => {
      if (!success) return;
      const text = await call(commands.fsReadText(file)).catch(() => "");
      await maybeEditorService()?.openFile(t4OutputPath(file, text), { focus: true });
    },
  });
}
