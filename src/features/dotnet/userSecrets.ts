/** Manage User Secrets (#8814): opens a project's `secrets.json`, which lives outside the project. */
import { dotnet, jsonOutput } from "@/platform/dotnet";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { basename, dirname, useProject } from "@/platform/project";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { targetProject } from "./ef";

/**
 * The `UserSecretsId` as MSBuild evaluates it, so one set in `Directory.Build.props` counts.
 * A second property makes MSBuild answer with JSON, apart from the run console's own lines.
 */
export const userSecretsIdArgs = (project: string) => [
  "msbuild",
  project,
  "-nologo",
  "-getProperty:UserSecretsId,MSBuildProjectName",
];

export const userSecretsId = (output: string) =>
  jsonOutput<{ Properties: { UserSecretsId?: string } }>(output).Properties.UserSecretsId?.trim() ?? "";

export async function manageUserSecrets(arg?: unknown): Promise<void> {
  const root = useProject.getState().project?.root;
  const stillOpen = () => useProject.getState().project?.root === root;
  const project = await targetProject(arg, new AbortController().signal);
  if (!project || !stillOpen()) return;
  const cwd = dirname(project);
  const name = basename(project);
  try {
    // An edited but unsaved project file or Directory.Build.props counts too, and `init` rewrites it.
    await maybeEditorService()?.saveAll();
    const read = async () => userSecretsId(await dotnet(userSecretsIdArgs(project), cwd));
    let id = await read();
    if (!id) {
      const sure = await confirm({
        title: tx("Initialize User Secrets"),
        message: tx`${name} has no UserSecretsId. dotnet user-secrets init adds one to the project file.`,
        ok: tx("Initialize"),
      });
      if (!sure || !stillOpen()) return;
      await dotnet(["user-secrets", "init", "--project", project], cwd);
      id = await read();
    }
    const file = await call(commands.sdkDotnetUserSecrets(id));
    if (stillOpen()) await maybeEditorService()?.openFile(file, { focus: true });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Could not open the user secrets"),
      body: String(e).trim(),
      group: "tools",
    });
  }
}
