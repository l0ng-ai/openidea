/**
 * Go to Declaration on a package segment of a Java `package` or `import` line: the language
 * server has no declaration there, and IntelliJ IDEA selects the package in the Project view,
 * among the project's sources or under External Libraries.
 */
import type { EditorView } from "@codemirror/view";
import { packageLibraryRoots } from "@/editor/api";
import { call, commands, type RootKind } from "@/platform/ipc";
import type { RootFolder } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { attachedProjectOf, currentRoots, projectRelative } from "@/platform/projectRoots";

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

/** The package segment at `col` of a `package` / `import` line; null on a type. */
export function packageSegmentAt(line: string, col: number): PackageSegment | null {
  const m = /^\s*(package|import)(\s+static)?\s+([\w.]+)/.exec(line);
  if (!m) return null;
  const name = m[3]!;
  const all = name.split(".");
  // An import's last segment, and everything from a capitalised one on, name a type or its
  // member: the server's to answer. `a.b.*` and an unfinished `a.b.` end with an empty segment.
  const type = firstTypeSegment(all, m[1] === "import");
  const parts = all.slice(0, type >= 0 ? type : undefined);
  let at = m[0].length - name.length;
  for (let i = 0; i < parts.length; i++) {
    const end = at + parts[i]!.length;
    if (col >= at && col <= end) return { name: parts.slice(0, i + 1).join("."), within: parts.join(".") };
    at = end + 1;
  }
  return null;
}

/** Source roots to look for a package in: the file's own (from its `package` line), then main ↔ test. */
export function packageRoots(path: string, text: string): string[] {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const own = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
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
