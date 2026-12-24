/** `resource*` context keys of the files a plugin contribution acts on, for its `when` clause. */
export function resourceWhenContext(
  paths: readonly string[],
  dirs?: readonly boolean[],
): Record<string, string | boolean | number> | undefined {
  const path = paths[0];
  if (!path) return undefined;
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const resourceFilename = slash >= 0 ? path.slice(slash + 1) : path;
  const resourceDir = slash > 0 ? path.slice(0, slash) : slash === 0 ? path.slice(0, 1) : "";
  const resourceIsDir = Boolean(dirs?.[0]);
  const dot = resourceIsDir ? -1 : resourceFilename.lastIndexOf(".");
  const resourceExtname = dot > 0 ? resourceFilename.slice(dot) : "";
  return {
    resourcePath: path,
    resourceFilename,
    resourceExtname,
    resourceDir,
    resourceIsDir,
    resourceSelectionCount: paths.length,
  };
}
