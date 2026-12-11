/**
 * Go to Declaration on a package segment of a Java `package` or `import` line: the language
 * server has no declaration there, and IntelliJ IDEA selects the package in the Project view.
 */
import type { EditorView } from "@codemirror/view";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";

/** The package named up to the segment at `col` of a `package` / `import` line; null on a type. */
export function packageSegmentAt(line: string, col: number): string | null {
  const m = /^\s*(package|import)(\s+static)?\s+([\w.]+)/.exec(line);
  if (!m) return null;
  const name = m[3]!;
  const parts = name.split(".");
  let at = m[0].length - name.length;
  for (let i = 0; i < parts.length; i++) {
    const end = at + parts[i]!.length;
    if (col >= at && col <= end) {
      // An import's last segment, and any capitalised one, name a type: the server's to answer.
      if (/^[A-Z]/.test(parts[i]!) || (m[1] === "import" && i === parts.length - 1)) return null;
      return parts.slice(0, i + 1).join(".");
    }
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

/** Selects the package at `offset` in the Project view; false when it isn't one of the project's. */
export async function revealJavaPackage(view: EditorView, path: string, offset: number): Promise<boolean> {
  const line = view.state.doc.lineAt(offset);
  const pkg = packageSegmentAt(line.text, offset - line.from);
  if (!pkg) return false;
  for (const root of packageRoots(path, view.state.doc.toString())) {
    const dir = `${root}/${pkg.replace(/\./g, "/")}`;
    // oxlint-disable-next-line no-await-in-loop -- the first root that has the package wins
    const kind = await call(commands.fsEntryKind(dir)).catch(() => null);
    if (kind === "dir") {
      void executeAction("navigate.selectInProjectView", dir);
      return true;
    }
  }
  return false;
}
