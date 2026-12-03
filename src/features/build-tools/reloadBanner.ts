/**
 * IDEA's "Load Maven Changes": a `pom.xml` of a loaded Maven project whose saved change left
 * the imported model stale offers Reload above the editor. The action runs the same model
 * reload as the Maven tool window's "Reload All Maven Projects".
 */
import { executeAction } from "@/platform/actions";
import { registerEditorBanner, type EditorBanner } from "@/workbench/contributions";
import { mavenPomAtPath } from "./model";
import { useBuild } from "./store";

function isPomPath(path: string): boolean {
  return /(^|[\\/])pom\.xml$/.test(path);
}

/** The reload notice for `path`, or null when it is not a POM of a loaded, stale Maven project. */
export function useMavenReloadBanner(path: string): EditorBanner | null {
  const loaded = useBuild((s) => !!s.model?.maven && mavenPomAtPath(s.model.maven.projects, s.root, path) !== null);
  // `stale` is set once the model was imported (`syncedAt`) and a build file changed since.
  const stale = useBuild((s) => !!s.model?.maven && s.model.maven.syncedAt !== null && s.model.maven.stale);
  const syncing = useBuild((s) => !!s.syncing.maven);
  if (!isPomPath(path) || !loaded || syncing || !stale) return null;
  return {
    text: "Maven project needs to be reloaded",
    level: "info",
    actions: [{ label: "Reload Maven Project", run: () => void executeAction("maven.reload") }],
  };
}

/** Adds the reload banner above a stale Maven project's `pom.xml` documents. */
export function registerMavenReload(): () => void {
  return registerEditorBanner({ id: "maven.reloadPom", order: 25, useBanner: useMavenReloadBanner });
}
