/**
 * Dependency entries in a `package.json` as references for Go to Declaration and ⌘-click,
 * where no language server answers a manifest: a dependency name opens the installed
 * package's `package.json`, its version string reveals the installed package folder in the
 * project view (#7665, #7734). The package is looked up under `node_modules` at or above
 * the manifest (hoisted monorepo installs). Entries are recognized with the same top-level
 * sections and name rules as the backend's `npm::dependency_at` (version completion), so
 * navigation and completion never disagree about what a dependency entry is.
 */
import type { Text } from "@codemirror/state";
import { call, commands, isTauri } from "@/platform/ipc";
import type { Reference } from "./links";

const MANIFEST = /(?:^|\/)package\.json$/i;

/** Top-level objects whose string values are version ranges, as in the backend. */
const SECTIONS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]);

export interface NpmDependency {
  package: string;
  /** Which string the offset is on: the entry key (the name) or its value (the range). */
  part: "name" | "version";
  /** The string's content bounds (inside the quotes), as in `ManifestDependency`. */
  from: number;
  to: number;
}

const namePart = (part: string) =>
  part.length > 0 && !part.startsWith(".") && !part.startsWith("_") && /^[a-z0-9._~-]*$/.test(part);

/** npm package names: lowercase, optionally scoped (`@scope/name`), as in the backend. */
const isPackageName = (name: string): boolean => {
  if (name.length > 214) return false;
  if (!name.startsWith("@")) return namePart(name);
  const slash = name.indexOf("/");
  return slash > 0 && namePart(name.slice(1, slash)) && namePart(name.slice(slash + 1));
};

/** Alias (`npm:x`), workspace, path and URL ranges are not versions to navigate. */
const isVersionRange = (value: string): boolean => !/[:/]/.test(value);

interface Frame {
  object: boolean;
  /** The last key read in this object, awaiting its value. */
  pendingKey: string | null;
  /** A `:` followed: the next string is a value, not a key. */
  expectingValue: boolean;
  /** The key whose value this container is (`dependencies` for a section object). */
  owner: string | null;
}

/**
 * The dependency entry at a UTF-16 `offset`, also in a document being edited (an unclosed
 * string ends at the line end); null off a dependency name or version.
 */
export function npmDependencyAt(text: Text, offset: number): NpmDependency | null {
  const source = text.sliceString(0, text.length);
  const stack: Frame[] = [];
  let pos = 0;
  let i = 0;
  // Only the manifest's own sections count: `overrides` or `scripts` objects with a
  // `dependencies` key of their own are one level deeper and never match.
  const inSection = () => stack.length === 2 && stack[1]!.object && SECTIONS.has(stack[1]!.owner ?? "");
  while (i < source.length) {
    const ch = source[i]!;
    const here = pos;
    const width = ch.codePointAt(0)! >= 0x10000 ? 2 : 1;
    pos += width;
    i += width;
    if (ch === "{" || ch === "[") {
      const parent = stack[stack.length - 1];
      const owner = parent?.object && parent.expectingValue ? parent.pendingKey : null;
      if (parent?.object && parent.expectingValue) {
        parent.expectingValue = false;
        parent.pendingKey = null;
      }
      stack.push({ object: ch === "{", pendingKey: null, expectingValue: false, owner });
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ":") {
      const frame = stack[stack.length - 1];
      if (frame?.object) frame.expectingValue = true;
    } else if (ch === ",") {
      const frame = stack[stack.length - 1];
      if (frame?.object) {
        frame.pendingKey = null;
        frame.expectingValue = false;
      }
    } else if (ch === '"') {
      const from = here + 1;
      let content = "";
      let to = from;
      while (i < source.length) {
        const next = source[i]!;
        if (next === '"' || next === "\n" || next === "\r") break;
        const w = next.codePointAt(0)! >= 0x10000 ? 2 : 1;
        i += w;
        pos += w;
        if (next === "\\" && i < source.length) {
          const escaped = source[i]!;
          const w = escaped.codePointAt(0)! >= 0x10000 ? 2 : 1;
          i += w;
          pos += w;
          content += escaped;
        } else {
          content += next;
        }
        to = pos;
      }
      if (source[i] === '"') {
        i++;
        pos++;
      }
      const frame = stack[stack.length - 1];
      if (!frame?.object) continue;
      if (frame.expectingValue) {
        if (
          inSection() &&
          from <= offset &&
          offset <= to &&
          isPackageName(frame.pendingKey ?? "") &&
          isVersionRange(content)
        )
          return { package: frame.pendingKey!, part: "version", from, to };
        frame.expectingValue = false;
      } else if (inSection() && from <= offset && offset <= to && isPackageName(content)) {
        return { package: content, part: "name", from, to };
      } else {
        frame.pendingKey = content;
      }
    }
  }
  return null;
}

const dirname = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : slash === 0 ? "/" : path.slice(0, slash);
};

/** null when the path does not exist (the probe rejects for directories' absence). */
const entryKind = (path: string): Promise<"file" | "dir" | "symlink" | null> =>
  call(commands.fsEntryKind(path)).catch(() => null);

/**
 * The reference at `offset` in a `package.json` manifest: the installed package the entry
 * names — its own `package.json` for a name, its folder for a version — or a missing
 * reference when it is not installed. Null outside a manifest, off a dependency entry, or
 * without a desktop file system.
 */
export async function npmDependencyReference(text: Text, offset: number, path: string): Promise<Reference | null> {
  if (!isTauri() || !MANIFEST.test(path)) return null;
  const entry = npmDependencyAt(text, offset);
  if (!entry) return null;
  const { package: pkg, part, from, to } = entry;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const installed = `${dir}/node_modules/${pkg}`;
    // oxlint-disable-next-line no-await-in-loop -- each level is probed only when the level below has no package
    if (await entryKind(installed)) {
      // The name is the declaration: the package's own manifest opens. A version points
      // at the entry as a whole: the package folder is revealed in the project view.
      const manifest = `${installed}/package.json`;
      return part === "name" &&
        // oxlint-disable-next-line no-await-in-loop -- only reached once the package is found
        (await entryKind(manifest)) === "file"
        ? { kind: "file", from, to, path: manifest }
        : { kind: "folder", from, to, path: installed };
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: "missing", from, to, value: pkg };
  }
}
