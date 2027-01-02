/** The argument that names the project an Unreal Engine configuration opens. */
export const isUProject = (arg: string) => !arg.startsWith("-") && /\.uproject$/i.test(arg);
