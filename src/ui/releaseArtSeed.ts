/** The release identity: the CI build id when there is one, else the dev version. */
export function releaseArtSeed(build: { build?: string; version: string } | null): string {
  if (!build) return "openidea";
  const id = build.build && build.build !== "dev" && build.build !== "web" ? build.build : "dev";
  return `${id}:${build.version}`;
}
