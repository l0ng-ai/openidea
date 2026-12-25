import { ipcPath, isSameOrInside } from "./paths";
import { validateProjectStructure, type ProjectStructureValid } from "./languageSettings";
import type { BuildModel } from "./ipc";

export interface MavenParentOption {
  /** Absolute project path to the parent POM, in the UI's slash-separated form. */
  value: string;
  /** Display label, usually the Maven artifact followed by its module directory. */
  label: string;
  groupId: string;
  artifactId: string;
  version: string;
  packaging: string;
}

/** Maven projects that can be selected as the parent in the New Module wizard. */
export function mavenParentOptions(model: BuildModel | null | undefined, root: string): MavenParentOption[] {
  const projects = model?.maven?.projects ?? [];
  const base = ipcPath(root).replace(/\/+$/, "");
  return projects.map((p) => {
    const pom = p.pom.replace(/^\/+/, "");
    const value = `${base}/${pom}`;
    const dir = p.dir || ".";
    const name = p.displayName?.trim() || p.artifactId;
    return {
      value,
      label: dir === "." ? name : `${name} (${dir})`,
      groupId: p.groupId,
      artifactId: p.artifactId,
      version: p.version,
      packaging: p.packaging,
    };
  });
}

/**
 * Adds a generated child POM to an aggregator and returns the updated parent/child texts.
 * This intentionally preserves the generated POM and only inserts Maven's parent block plus
 * one `<module>` entry. It supports the common formatted POMs produced by the generators.
 */
export function linkMavenModule(
  parentText: string,
  childText: string,
  parent: MavenParentOption,
  parentPom: string,
  childPom: string,
): { parentText: string; childText: string } {
  const newline = parentText.includes("\r\n") ? "\r\n" : "\n";
  const parentDir = parentPom.replace(/[/\\][^/\\]+$/, "");
  const childDir = childPom.replace(/[/\\][^/\\]+$/, "");
  const modulePath = relativePath(parentDir || ".", childDir || ".") || ".";
  let updatedParent = parentText;
  if (!/<modules\b[^>]*>/i.test(updatedParent)) {
    const close = updatedParent.match(/<\/project>\s*$/i)?.index ?? updatedParent.length;
    updatedParent = `${updatedParent.slice(0, close)}${newline}    <modules>${newline}        <module>${modulePath}</module>${newline}    </modules>${newline}${updatedParent.slice(close)}`;
  } else if (!new RegExp(`<module>\\s*${escapeRegExp(modulePath)}\\s*</module>`, "i").test(updatedParent)) {
    updatedParent = updatedParent.replace(
      /<modules\b[^>]*>/i,
      (open) => `${open}${newline}        <module>${modulePath}</module>`,
    );
  }
  const relativePom = `${relativePath(childDir || ".", parentDir || ".") || "."}/pom.xml`;
  const parentBlock = `    <parent>${newline}        <groupId>${parent.groupId}</groupId>${newline}        <artifactId>${parent.artifactId}</artifactId>${newline}        <version>${parent.version}</version>${newline}        <relativePath>${relativePom}</relativePath>${newline}    </parent>${newline}${newline}`;
  let updatedChild = childText;
  if (/<parent\b[^>]*>/i.test(updatedChild))
    updatedChild = updatedChild.replace(/<parent\b[\s\S]*?<\/parent>\s*/i, parentBlock);
  else updatedChild = updatedChild.replace(/(<modelVersion>[^<]*<\/modelVersion>\s*)/i, `$1${newline}${parentBlock}`);
  return { parentText: updatedParent, childText: updatedChild };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relativePath(from: string, to: string): string {
  const a = from.split(/[\\/]+/).filter(Boolean);
  const b = to.split(/[\\/]+/).filter(Boolean);
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) common++;
  return [...a.slice(common).map(() => ".."), ...b.slice(common)].join("/");
}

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
