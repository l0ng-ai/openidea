/**
 * Go to Declaration on a package segment of a Java `package` / `import` line or a
 * `module-info.java` directive: the language server has no declaration there, and IntelliJ IDEA
 * selects the package in the Project view, among the project's sources or under External Libraries.
 */
import type { EditorView } from "@codemirror/view";
import { packageLibraryRoots } from "@/editor/api";
import { call, commands, type RootKind } from "@/platform/ipc";
import type { RootFolder } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { attachedProjectOf, currentRoots, projectRelative } from "@/platform/projectRoots";
import { moduleDirectiveAt } from "./javaModuleNavigation";

export interface PackageSegment {
  /** The package named up to the segment: `java` on the first one of `java.util.List`. */
  name: string;
  /** The whole package of the line: `java.util`. */
  within: string;
}

/**
 * The index of the first segment of a dotted Java name that names a type (an empty one, as in
 * `a.b.*`, ends the package too): the first capitalised one, else the last when `lastIsType`
 * (an import, a class name), else none (-1).
 */
export function firstTypeSegment(segments: readonly string[], lastIsType: boolean): number {
  const type = segments.findIndex((part) => !part || /^[A-Z]/.test(part));
  return type >= 0 ? type : lastIsType ? segments.length - 1 : -1;
}

/** The package segment of the dotted name starting at `at` in `line`, or null on a type. */
function dottedPackageSegment(name: string, at: number, col: number, lastIsType: boolean): PackageSegment | null {
  const all = name.split(".");
  // A capitalised segment (or an import's last one) starts a type: the server's to answer.
  // `a.b.*` and an unfinished `a.b.` end with an empty segment.
  const type = firstTypeSegment(all, lastIsType);
  const parts = all.slice(0, type >= 0 ? type : undefined);
  for (let i = 0, cursor = at; i < parts.length; i++) {
    const end = cursor + parts[i]!.length;
    if (col >= cursor && col <= end) return { name: parts.slice(0, i + 1).join("."), within: parts.join(".") };
    cursor = end + 1;
  }
  return null;
}

/**
 * The package segment at `col` of a `package` / `import` line or a `module-info.java` directive;
 * null on a type, module name or any other line. `exports ... to` module names are not packages.
 */
export function packageSegmentAt(line: string, col: number): PackageSegment | null {
  const simple = /^\s*(package|import)(\s+static)?\s+([\p{ID_Continue}\p{Sc}.]+)/u.exec(line);
  if (simple) {
    return dottedPackageSegment(simple[3]!, simple[0].length - simple[3]!.length, col, simple[1] === "import");
  }
  const directive = /^\s*(exports|opens|uses|provides)\s+([\p{ID_Continue}\p{Sc}.]+)/u.exec(line);
  if (!directive) return null;
  const kind = directive[1]!;
  const first = directive[2]!;
  const segment = dottedPackageSegment(
    first,
    directive[0].length - first.length,
    col,
    kind === "uses" || kind === "provides",
  );
  if (segment || kind !== "provides") return segment;
  // `provides Service with Impl1, Impl2`: every implementation has its own package path.
  const rest = line.slice(directive[0].length);
  const withClause = /^\s*with\s+/.exec(rest);
  if (!withClause) return null;
  const start = directive[0].length + withClause[0].length;
  for (const name of rest.slice(withClause[0].length).matchAll(/[\p{ID_Continue}\p{Sc}.]+/gu)) {
    const found = dottedPackageSegment(name[0], start + name.index, col, true);
    if (found) return found;
  }
  return null;
}

/**
 * Source roots to look for a package in: the file's own (from its `package` line), then main ↔
 * test. A `module-info.java` sits at its source root, so its directory is the own root.
 */
export function packageRoots(path: string, text: string): string[] {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const own = /^\s*package\s+([\p{ID_Continue}\p{Sc}.]+)\s*;/mu.exec(text)?.[1];
  const rel = own?.replace(/\./g, "/");
  const root = !rel ? dir : dir.endsWith(`/${rel}`) ? dir.slice(0, -rel.length - 1) : null;
  if (!root) return [];
  const other = root.includes("/src/test/")
    ? root.replace("/src/test/", "/src/main/")
    : root.includes("/src/main/")
      ? root.replace("/src/main/", "/src/test/")
      : null;
  return other ? [root, other] : [root];
}

/**
 * The roots of `kinds` (by default source and test) of every module of the project, or of
 * `roots` relative to `base` (an attached project's own), as absolute paths.
 */
export function projectSourceRoots(
  kinds: readonly RootKind[] = ["source", "test"],
  base: string | null = useProject.getState().project?.root ?? null,
  roots: readonly RootFolder[] = currentRoots(),
): string[] {
  if (!base) return [];
  return roots
    .filter((r) => kinds.includes(r.kind))
    .map((r) => (/^(?:[A-Za-z]:)?\//.test(r.path) ? r.path : r.path ? `${base}/${r.path}` : base));
}

/** The package segment of a Java file at `offset`, if any. */
export function javaPackageAt(view: EditorView, offset: number): PackageSegment | null {
  const directive = moduleDirectiveAt(view, offset);
  if (directive) return packageSegmentAt(directive.text, directive.col);
  const line = view.state.doc.lineAt(offset);
  return packageSegmentAt(line.text, offset - line.from);
}

/**
 * The folder of `segment`'s package for the file at `path`: in its own module, then in the
 * project's other ones, then in the libraries and the JDK. Null when none of them has it.
 */
export async function javaPackageDir(view: EditorView, path: string, segment: PackageSegment): Promise<string | null> {
  // A library class the language server unpacked lies in its cache, which the Project view doesn't show.
  const shown = projectRelative(path) !== null || !!attachedProjectOf(path) || path.includes("!/");
  const own = shown ? packageRoots(path, view.state.doc.toString()) : [];
  const find = (roots: readonly string[], within: string | null) =>
    roots.length
      ? call(commands.fsFindPackageDir([...new Set(roots)], segment.name, within)).catch(() => null)
      : Promise.resolve(null);
  return (await find([...own, ...projectSourceRoots()], null)) ?? find(packageLibraryRoots(), segment.within);
}
