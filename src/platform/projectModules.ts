import { ipcPath, isSameOrInside } from "./paths";
import { validateProjectStructure, type ProjectStructureValid } from "./languageSettings";

/** New modules belong to the current project, never to a sibling or an ancestor. */
export function isModuleLocation(root: string, path: string): boolean {
  const base = ipcPath(root).replace(/\/+$/, "");
  const target = ipcPath(path).replace(/\/+$/, "");
  return target !== base && isSameOrInside(target, base) && !target.split("/").some((s) => s === "." || s === "..");
}

export function withNewModule(raw: unknown, root: string, path: string, jdk = ""): ProjectStructureValid {
  if (!isModuleLocation(root, path)) throw new Error("Create the module inside the opened project");
  const ps = validateProjectStructure(raw);
  const key = ipcPath(path).slice(ipcPath(root).replace(/\/+$/, "").length + 1);
  return {
    ...ps,
    modules: {
      ...ps.modules,
      [key]: ps.modules[key] ?? {
        jdk,
        languageLevel: "",
        compilerOutput: "",
        testCompilerOutput: "",
        dependencies: [],
      },
    },
  };
}

/** Link a generated build so code intelligence and the build tools load the child too. */
export function moduleBuildFiles(root: string, path: string, files: readonly string[]) {
  if (!isModuleLocation(root, path)) throw new Error("Create the module inside the opened project");
  const dir = ipcPath(path);
  return {
    maven: files.includes("pom.xml") ? `${dir}/pom.xml` : null,
    gradle: files.some((f) =>
      ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].includes(f),
    )
      ? dir
      : null,
  };
}
