/** Which "New › Package" flavour a folder offers, from the project's roots. */
import { rootFor, type RootFolder } from "@/platform/languageSettings";
import { isAbsolutePath } from "@/platform/paths";
import { useBuildPresentation, type BuildPresentation } from "@/platform/projectPresentation";
import { isJvmSourcePackage, JVM_BUILD } from "@/ui/folderPresentation";
import type { PackageKind } from "./paths";

const PY_BUILD = /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|Pipfile|requirements\.txt)$/;

const moduleDir = (buildFile: string) =>
  buildFile.includes("/") ? buildFile.slice(0, buildFile.lastIndexOf("/")) : "";
const within = (rel: string, dir: string) => !dir || rel === dir || rel.startsWith(`${dir}/`);

/**
 * `jvm` inside a Java / Kotlin source or test root (IDEA shows "Package" there
 * instead of "Directory"); `python` inside a Python module (PyCharm's "Python Package").
 */
export function packageKindAt(
  rel: string,
  roots: readonly RootFolder[],
  detected: readonly RootFolder[] = [],
  modules: BuildPresentation["modules"] = useBuildPresentation.getState().modules,
): PackageKind | null {
  if (rootFor(roots, rel)?.kind === "excluded") return null;
  if (isJvmSourcePackage(rel, roots, modules)) return "jvm";
  // A root `pyproject.toml` must not claim `frontend/src`, a root that
  // `frontend/package.json` detected, nor any folder of a nested Maven / Gradle module,
  // unless a deeper Python module holds the folder.
  let python = -1;
  let other = -1;
  let jvmModule = -1;
  for (const r of [...roots, ...detected]) {
    if (!r.detectedFrom) continue;
    if (PY_BUILD.test(r.detectedFrom)) {
      const dir = moduleDir(r.detectedFrom);
      if (within(rel, dir)) python = Math.max(python, dir.length);
    } else if (within(rel, r.path)) other = Math.max(other, r.path.length);
    else if (JVM_BUILD.test(r.detectedFrom) && within(rel, moduleDir(r.detectedFrom)))
      jvmModule = Math.max(jvmModule, moduleDir(r.detectedFrom).length);
  }
  // Absolute keys are workspace members; `rel` is relative to the open project.
  for (const dir of modules.keys())
    if (!isAbsolutePath(dir) && within(rel, dir)) jvmModule = Math.max(jvmModule, dir.length);
  if (python >= 0 && python >= Math.max(other, jvmModule)) return "python";
  const source = rootFor(roots, rel);
  // A source root in an empty project has no build file to identify its language yet.
  if (source?.detectedFrom === null && (source.kind === "source" || source.kind === "test") && other < 0) return "jvm";
  return null;
}
