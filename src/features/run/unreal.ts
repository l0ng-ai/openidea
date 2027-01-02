/** The argument that names the project an Unreal Engine configuration opens. */
export const isUProject = (arg: string) => !arg.startsWith("-") && /\.uproject$/i.test(arg);

/** The folder of a `.uproject`: building it builds the target chosen for the project. */
export const unrealProjectDir = (project: string) => project.replace(/[\\/][^\\/]*$/, "") || "/";
