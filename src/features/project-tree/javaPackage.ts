import { rootFor, type RootFolder } from "@/platform/languageSettings";
import { isJvmSourcePackage } from "@/ui/folderPresentation";

/**
 * The package of the project-relative folder `rel`: its path below the Java source or test root
 * it is in; null outside one, where a pasted file keeps the package it declares.
 */
export function javaPackageAt(rel: string, roots: readonly RootFolder[]): string | null {
  if (!isJvmSourcePackage(rel, roots)) return null;
  const root = rootFor(roots, rel)!;
  const below = root.path ? rel.slice(root.path.length).replace(/^\/+/, "") : rel;
  return below.split("/").filter(Boolean).join(".");
}
