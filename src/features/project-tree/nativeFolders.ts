/**
 * "Open In ▸ OpenIDEA" on the native folders of a multiplatform project (`android/`, `ios/`, ...
 * of a Flutter, React Native or Capacitor app): each is a project of its own.
 */
import { call, commands } from "@/platform/ipc";
import { registerMenuGroup } from "@/workbench/contributions";
import { nameOf, parentOf } from "./paths";

const MARKERS = [
  {
    // `.metadata` tells an app from a plain Dart package.
    files: ["pubspec.yaml", ".metadata"],
    folders: ["android", "ios", "macos", "linux", "windows", "web"],
  },
  {
    files: ["package.json", /^metro\.config\.[cm]?js$/],
    folders: ["android", "ios"],
  },
  {
    files: ["package.json", /^capacitor\.config\.(?:ts|json|[cm]?js)$/],
    folders: ["android", "ios"],
  },
] as const;

/** Whether a folder called `name` is a native folder of the project whose root holds `siblings`. */
export function isNativeFolder(name: string, siblings: ReadonlySet<string>): boolean {
  const has = (marker: string | RegExp) =>
    typeof marker === "string" ? siblings.has(marker) : [...siblings].some((s) => marker.test(s));
  return MARKERS.some((m) => (m.folders as readonly string[]).includes(name) && m.files.every(has));
}

const NATIVE_NAMES: ReadonlySet<string> = new Set(MARKERS.flatMap((m) => m.folders));

/** The folder `prepare` found to be native, so the synchronous menu build can read it. */
let native: string | null = null;

async function probe(path: string): Promise<void> {
  native = null;
  // Only folders with a native project's name are worth reading the parent for.
  if (!NATIVE_NAMES.has(nameOf(path))) return;
  const entries = await call(commands.fsReadDir(parentOf(path))).catch(() => []);
  const files = entries.filter((e) => (e.kind === "symlink" ? e.targetKind : e.kind) === "file").map((e) => e.name);
  if (isNativeFolder(nameOf(path), new Set(files))) native = path;
}

export function registerNativeFolderMenu(): () => void {
  const single = (paths: string[], dirs?: boolean[]) => (paths.length === 1 && dirs?.[0] ? paths[0]! : null);
  return registerMenuGroup({
    id: "projectTree.nativeFolder",
    // The Project view only prepares the groups of its own menu; `openIn` is built from the same context.
    menus: ["projectView", "openIn"],
    prepare: async (_menu, { paths, dirs }) => {
      const path = single(paths, dirs);
      if (path) await probe(path);
    },
    items: (menu, { paths, dirs }) => {
      if (menu !== "openIn") return [];
      const path = single(paths, dirs);
      if (!path || native !== path) return [];
      // Asks how to open it (this window, a new one, a tab), as File › Open does.
      return [{ kind: "action", action: "file.openProjectPath", arg: path, label: "OpenIDEA", icon: "openidea" }];
    },
  });
}
