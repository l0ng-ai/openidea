/** IDEA's "Flatten Packages": every package below a Java / Kotlin source root as one row with its qualified name. */
import {
  effectiveRoots,
  normalizeFolder,
  validateProjectStructure,
  type RootFolder,
} from "@/platform/languageSettings";
import { useBuildPresentation, type BuildPresentation } from "@/platform/projectPresentation";
import { currentRoots, useProjectRoots } from "@/platform/projectRoots";
import { useProject } from "@/platform/project";
import { isAbsolutePath } from "@/platform/paths";
import { isJvmSourcePackage } from "@/ui/folderPresentation";
import { compareNodes, type ProjectNode, type TreeModel, type TreeOptions } from "./model";
import { isSameOrInside, joinPath, nameOf, parentOf } from "./paths";

export interface PackageRoots {
  /** Source and test roots whose folders are packages. */
  packages: ReadonlySet<string>;
  /** Every marked or detected root: none of them is a package of the root around it. */
  all: ReadonlySet<string>;
}

let cached: { inputs: readonly unknown[]; roots: PackageRoots } | undefined;

/** The source roots of the open project and the projects attached to it, as absolute paths. */
export function packageRoots(projectRoot: string): PackageRoots {
  const { root, detected, attached, linkedModules } = useProjectRoots.getState();
  const structure = useProject.getState().settings?.projectStructure;
  const { modules } = useBuildPresentation.getState();
  const inputs = [projectRoot, root, detected, attached, linkedModules, structure, modules];
  if (cached?.inputs.every((input, i) => input === inputs[i])) return cached.roots;
  const packages = new Set<string>();
  const all = new Set<string>();
  // Roots of modules outside the project folder are absolute paths without the leading slash; `detectedFrom` keeps it.
  const absolute = (base: string, { path: rel, detectedFrom }: RootFolder) => {
    // One marked by hand has no `detectedFrom`: a build module says where it is.
    const owners =
      detectedFrom === null
        ? [...linkedModules, ...[...modules.keys()].filter(isAbsolutePath)]
        : isAbsolutePath(detectedFrom)
          ? [parentOf(detectedFrom)]
          : [];
    for (const dir of owners) {
      const stored = normalizeFolder(dir);
      if (isSameOrInside(rel, stored)) return dir + rel.slice(stored.length);
    }
    return rel ? joinPath(base, rel) : base;
  };
  const add = (base: string, roots: readonly RootFolder[], own: BuildPresentation["modules"]) => {
    for (const r of roots) {
      const path = absolute(base, r);
      all.add(path);
      if (isJvmSourcePackage(r.path, roots, own)) packages.add(path);
    }
  };
  if (root === projectRoot) {
    add(projectRoot, currentRoots(), modules);
    for (const p of attached) {
      // Modules of an attached project are keyed by absolute path.
      const own = new Map(
        [...modules].flatMap(([dir, tool]) =>
          isSameOrInside(dir, p.root) ? [[dir.slice(p.root.length + 1), tool] as const] : [],
        ),
      );
      add(p.root, effectiveRoots(p.detected, validateProjectStructure(p.structure)), own);
    }
  }
  cached = { inputs, roots: { packages, all } };
  return cached.roots;
}

const PACKAGE_NAME = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;

/** Whether the folder `path` is a package below a flattened source root, by its location. */
export function isFlattened(path: string, roots: PackageRoots): boolean {
  if (roots.all.has(path)) return false;
  for (let dir = path; PACKAGE_NAME.test(nameOf(dir));) {
    dir = parentOf(dir);
    if (roots.packages.has(dir)) return true;
    if (roots.all.has(dir)) return false;
  }
  return false;
}

/**
 * Lists the packages below each source root as its children. With `compact` on ("Hide Empty Middle
 * Packages"), a package that holds only other packages has no row. Folders that cannot be packages
 * (`META-INF`) stay below the package holding them.
 */
export function withFlatPackages(model: TreeModel, roots: PackageRoots, opts: TreeOptions): TreeModel {
  const children = new Map(model.children);
  const byKey = new Map(model.byKey);
  const keyOfPath = new Map(model.keyOfPath);
  const unreadPackages = new Map<string, string[]>();
  for (const root of model.byKey.values()) {
    const top = model.children.get(root.key);
    if (!top || !root.dir || root.group || root.readOnly || !roots.packages.has(root.path)) continue;
    // Everything in a generated source root below `target` or `build` is excluded with it.
    const isPackage = (n: ProjectNode) =>
      n.dir &&
      !n.placeholder &&
      !n.symlink &&
      (!n.excluded || root.excluded) &&
      PACKAGE_NAME.test(n.label) &&
      !roots.all.has(n.path);
    const packages: ProjectNode[] = [];
    const unread: string[] = [];
    const collect = (nodes: readonly ProjectNode[], prefix: string) => {
      for (const node of nodes) {
        if (!isPackage(node)) continue;
        const kids = model.children.get(node.key);
        const own = kids?.filter((n) => !isPackage(n));
        const label = prefix + node.label;
        const row: ProjectNode = { ...node, label };
        if (kids && own!.length < kids.length) row.subpackages = true;
        if (own) children.set(node.key, own);
        else unread.push(node.path);
        if (opts.compact && (own ? row.subpackages && !own.length : true)) {
          byKey.delete(node.key);
          if (keyOfPath.get(node.path) === node.key) keyOfPath.delete(node.path);
        } else {
          byKey.set(node.key, row);
          packages.push(row);
        }
        if (kids) collect(kids, `${label}.`);
      }
    };
    collect(top, "");
    if (unread.length) unreadPackages.set(root.key, unread);
    const rest = top.filter((n) => !isPackage(n));
    // Nothing to list until the first package is read: not the same as an empty source root.
    if (!packages.length && !rest.length && unread.length) children.delete(root.key);
    else {
      const placeholders = rest.filter((n) => n.placeholder);
      const rows = [...packages, ...rest.filter((n) => !n.placeholder)];
      children.set(root.key, [...placeholders, ...rows.sort(compareNodes(opts))]);
    }
  }
  return { ...model, children, byKey, keyOfPath, unreadPackages };
}
