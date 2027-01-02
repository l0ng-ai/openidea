/** The choices of Tools › Generate Javadoc… and the source folders they stand for. */
import { create } from "zustand";
import { jvmModuleDir } from "@/platform/javaLaunch";
import type { JvmModule } from "@/platform/jvmModules";
import { effectiveRoots, type RootFolder } from "@/platform/languageSettings";
import { currentRoots, useProjectRoots } from "@/platform/projectRoots";

/** `javadoc`'s options of the same names, from the least to the most documented members. */
export const VISIBILITIES = ["public", "protected", "package", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export interface JavadocOptions {
  output: string;
  visibility: Visibility;
  tests: boolean;
  /** More `javadoc` options, as typed. */
  args: string;
  open: boolean;
}

export interface JavadocRequestState {
  root: string;
  modules: readonly JvmModule[];
  module: JvmModule;
}

export const useJavadocDialog = create<{ request: JavadocRequestState | null }>(() => ({ request: null }));
export const closeJavadocDialog = () => useJavadocDialog.setState({ request: null });

const DEFAULTS: JavadocOptions = { output: "", visibility: "protected", tests: false, args: "", open: true };
const OPTIONS_KEY = "openidea.javadoc.v1:";

/** The options the project's documentation was last generated with. */
export function javadocOptions(root: string): JavadocOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY + root) ?? "null") as Partial<JavadocOptions> | null;
    const known = Object.entries(DEFAULTS).filter(([k, v]) => typeof saved?.[k as keyof JavadocOptions] !== typeof v);
    const options = { ...DEFAULTS, ...saved, ...Object.fromEntries(known) };
    return VISIBILITIES.includes(options.visibility) ? options : { ...options, visibility: DEFAULTS.visibility };
  } catch {
    return DEFAULTS;
  }
}

export function rememberJavadocOptions(root: string, options: JavadocOptions) {
  try {
    localStorage.setItem(OPTIONS_KEY + root, JSON.stringify(options));
  } catch {
    /* storage unavailable */
  }
}

/** The source folders of the open project and, with absolute paths, of the projects attached to it. */
function allRoots(): RootFolder[] {
  const attached = useProjectRoots.getState().attached.flatMap((p) => {
    const absolute = (path: string) => (path ? `${p.root}/${path}` : p.root);
    return effectiveRoots(p.detected, p.structure).map((r) => ({
      ...r,
      path: absolute(r.path),
      detectedFrom: r.detectedFrom && absolute(r.detectedFrom),
    }));
  });
  return [...currentRoots(), ...attached];
}

const inside = (path: string, dir: string) => path !== dir && (!dir || path.startsWith(`${dir}/`));

/** The folders with the sources (and `tests`) of the module at `dir`, and what lies inside them but isn't one. */
export function moduleSources(
  dir: string,
  modules: readonly JvmModule[],
  tests: boolean,
  roots: readonly RootFolder[] = allRoots(),
): { sourceRoots: string[]; excluded: string[] } {
  const dirs = new Set(modules.map((m) => m.dir));
  const owner = (r: RootFolder) => {
    // The folder of the build file that declares it: a module can have sources outside its own folder.
    const declared = r.detectedFrom?.slice(0, Math.max(0, r.detectedFrom.lastIndexOf("/")));
    return declared !== undefined && dirs.has(declared) ? declared : jvmModuleDir(`${r.path}/`, [], dirs);
  };
  const chosen = roots.filter((r) => (r.kind === "source" || (tests && r.kind === "test")) && owner(r) === dir);
  return {
    sourceRoots: chosen.map((r) => r.path),
    excluded: roots.filter((r) => !chosen.includes(r) && chosen.some((c) => inside(r.path, c.path))).map((r) => r.path),
  };
}
