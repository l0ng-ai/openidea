import type { RunConfig } from "@/platform/ipc";

/** A game, client or server program that an Unreal Engine project builds. */
export const UNREAL_PROGRAM = "unreal-program";

/** The argument that names the project an Unreal Engine configuration opens. */
export const isUProject = (arg: string) => !arg.startsWith("-") && /\.uproject$/i.test(arg);

/** The folder of a `.uproject`: building it builds the target chosen for the project. */
export const unrealProjectDir = (project: string) => project.replace(/[\\/][^\\/]*$/, "") || "/";

/** The `.uproject` of an Unreal Engine configuration. */
export const unrealProject = (config: RunConfig): string | undefined =>
  config.kind === UNREAL_PROGRAM ? config.params?.project || undefined : config.args.find(isUProject);

/** What to build before `config` starts: the file of `target`, or the `.uproject` the editor opens. */
export function unrealBuildFile(config: RunConfig, target: string): string | null {
  const project = unrealProject(config);
  if (!project) return null;
  return target ? `${unrealProjectDir(project).replace(/\\/g, "/")}/Source/${target}.Target.cs` : project;
}
