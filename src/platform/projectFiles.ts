/** Folders whose build files are output, dependencies or tool data, not projects to load. */
const NOT_PROJECT_DIRS = new Set(["target", "build", "out", "dist", "vendor", "node_modules"]);

/** Whether a build file in `dir` (project-relative) can be a project of its own, worth offering to load. */
export function canHoldProject(dir: string): boolean {
  if (dir.split("/").some((d) => d.startsWith(".") || NOT_PROJECT_DIRS.has(d))) return false;
  return !/(^|\/)src\/(test|\w+Test)(\/|$)/.test(dir);
}

/** Like {@link canHoldProject} for Maven and Gradle: build files in a source set are templates or samples. */
export function canHoldJvmBuild(dir: string): boolean {
  return canHoldProject(dir) && !/(^|\/)src\/main(\/|$)/.test(dir);
}

/** Whether `dir` is one of the skipped folders or below one. */
export function isSkippedProject(dir: string, skipped: readonly string[]): boolean {
  return skipped.some((s) => s === "" || dir === s || dir.startsWith(`${s}/`));
}
