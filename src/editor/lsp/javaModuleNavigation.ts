/**
 * Go to Declaration on a module name in a Java `module-info.java`: `requires` (with its
 * `static` / `transitive` modifiers) and the `to` clauses of `exports` / `opens`. Like IDEA,
 * it opens the target module's descriptor: a project module's `module-info.java`, the JDK
 * module's copy in `src.zip`, or a dependency JAR's `module-info.class` / `MANIFEST.MF`.
 */
import type { EditorView } from "@codemirror/view";
import { javaRuntimeMajorForPath, libraryRootPaths, onLibraryRootsChanged, packageLibraryRoots } from "@/editor/api";
import { call, commands, onIdeEvent, type FileEntry, type IpcPath } from "@/platform/ipc";
import {
  automaticModuleNameFromJarName,
  automaticModuleNameFromManifest,
  isMultiReleaseManifest,
  moduleNameFromClass,
} from "@/platform/javaModuleInfo";
import { invalidateNavigationProviders } from "@/editor/navigationProviders";
import { useProject } from "@/platform/project";
import { docOf } from "./lsp";

export interface ModuleNameRef {
  /** The full dotted module name, e.g. `java.base`. */
  name: string;
  /** Document offsets of the whole name (⌘-hover underlines it as one link). */
  from: number;
  to: number;
}

export interface ModuleTarget {
  path: string;
  /** 0-based line of the declaration in `path` (e.g. the `Automatic-Module-Name` header). */
  line?: number;
  /** Select the library node in the Project view rather than opening a file. */
  select?: boolean;
}

const MODULE_INFO = /(?:^|[\\/])module-info\.java$/i;
/** The declaration in any `module-info.java`, allowing annotations and `open`. */
const MODULE_DECL = /^\s*(?:@[\w.]+(?:\s*\([^)]*\))?\s*)*(?:open\s+)?module\s+([\w.]+)\s*\{/m;
const CACHE_MAX_AGE = 30_000;
const DESCRIPTOR_RANGE = 256 * 1024;

/** Blank out line and block comments while keeping every character's offset. */
function maskComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (match) => match.replace(/[^\r\n]/g, " "));
}

const MODULE_HEADER = /^\s*(?:@[\w.]+(?:\s*\([^)]*\))?\s*)*(?:open\s+)?module\s+[\w.]+\s*\{/gm;

/**
 * The logical `module-info.java` directive containing `offset`, with whitespace folded into
 * equal-length spaces so `col` stays aligned with document offsets. Lets the package and module
 * parsers handle multi-line `provides ... with`, `exports ... to`, etc.
 */
export function moduleDirectiveAt(
  view: EditorView,
  offset: number,
): { text: string; col: number; from: number } | null {
  if (!MODULE_INFO.test(docOf(view)?.path ?? "")) return null;
  const doc = view.state.doc;
  const masked = maskComments(doc.toString());
  const before = masked.slice(0, offset);
  const after = masked.slice(offset);
  let fromModule = 0;
  for (const match of before.matchAll(MODULE_HEADER)) fromModule = match.index + match[0].length;
  const from = Math.max(before.lastIndexOf(";") + 1, fromModule);
  const end = after.search(/[;}]/);
  const to = end < 0 ? doc.length : offset + end;
  return { text: masked.slice(from, to).replace(/\s+/g, (m) => " ".repeat(m.length)), col: offset - from, from };
}

/** The module name referenced at `offset`, if the document is a `module-info.java`. */
export function javaModuleNameAt(view: EditorView, offset: number): ModuleNameRef | null {
  const directive = moduleDirectiveAt(view, offset);
  if (!directive) return null;
  const { text, col, from } = directive;
  const ref = (name: string, start: number): ModuleNameRef | null =>
    col >= start && col <= start + name.length ? { name, from: from + start, to: from + start + name.length } : null;
  const requires = /^\s*requires\s+(?:(?:static|transitive)\s+)*([\w.]+)/.exec(text);
  if (requires) {
    const name = requires[1]!;
    return ref(name, requires[0].length - name.length);
  }
  const toClause = /^\s*(?:exports|opens)\s+[\w.]+\s+to\s+([\w.,\s]+)/.exec(text);
  if (toClause) {
    const body = toClause[1]!;
    const base = toClause[0].length - body.length;
    for (const name of body.matchAll(/[\w.]+/g)) {
      const found = ref(name[0], base + name.index);
      if (found) return found;
    }
  }
  return null;
}

interface ProjectCache {
  root: string | null;
  at: number;
  names: Map<string, ModuleTarget>;
}
let projectCache: ProjectCache | null = null;

function freshProjectCache(): Map<string, ModuleTarget> | null {
  const root = useProject.getState().project?.root ?? null;
  if (projectCache && projectCache.root === root && Date.now() - projectCache.at < CACHE_MAX_AGE)
    return projectCache.names;
  return null;
}

async function projectModules(): Promise<Map<string, ModuleTarget>> {
  const fresh = freshProjectCache();
  if (fresh) return fresh;
  const root = useProject.getState().project?.root ?? null;
  const files = await call(commands.findFilesNamed("module-info.java")).catch(() => [] as IpcPath[]);
  const texts = files.length ? await call(commands.fsReadTexts(files)).catch(() => [] as (string | null)[]) : [];
  const names = new Map<string, ModuleTarget>();
  for (let i = 0; i < files.length; i++) {
    const name = MODULE_DECL.exec(texts[i] ?? "")?.[1];
    if (name) names.set(name, { path: files[i]! });
  }
  projectCache = { root, at: Date.now(), names };
  return names;
}

/** The JDK module's `module-info.java` in `src.zip`, if the JDK sources are attached. */
async function jdkModuleTarget(name: string): Promise<ModuleTarget | null> {
  // External Libraries lists one root per JDK module (`src.zip!/java.base`), not the archive root.
  const archives = [
    ...new Set(
      packageLibraryRoots().map((root) => {
        const bang = root.indexOf("!");
        return bang >= 0 ? root.slice(0, bang + 1) : root;
      }),
    ),
  ];
  const candidates = archives.map((archive) => `${archive}/${name}/module-info.java`);
  const found = await Promise.all(
    candidates.map(async (candidate) =>
      (await call(commands.fsProbe(candidate)).then(
        () => true,
        () => false,
      ))
        ? candidate
        : null,
    ),
  );
  const path = found.find((hit) => hit !== null);
  return path ? { path } : null;
}

function decodeBase64(data: string): Uint8Array | null {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Descriptor paths in JEP 238 precedence: highest applicable version first, then root. */
async function descriptorCandidates(root: string, manifest: string | null, runtime: number | null): Promise<string[]> {
  const paths: string[] = [];
  if (manifest && isMultiReleaseManifest(manifest)) {
    const entries = await call(commands.fsReadDir(`${root}/META-INF/versions`)).catch(() => [] as FileEntry[]);
    const versions = entries
      .filter(
        (e) =>
          e.kind === "dir" &&
          /^\d+$/.test(e.name) &&
          Number(e.name) >= 9 &&
          (runtime === null || Number(e.name) <= runtime),
      )
      .map((e) => Number(e.name))
      .sort((a, b) => b - a);
    for (const version of versions) paths.push(`${root}/META-INF/versions/${version}/module-info.class`);
  }
  paths.push(`${root}/module-info.class`);
  return paths;
}

/** The named module described by a JAR's highest applicable `module-info.class`, if any. */
async function namedModuleTarget(
  root: string,
  manifest: string | null,
  runtime: number | null,
): Promise<{ name: string; target: ModuleTarget } | null> {
  const candidates = await descriptorCandidates(root, manifest, runtime);
  const found = await Promise.all(
    candidates.map(async (path) => {
      const range = await call(commands.fsReadRange(path, 0, DESCRIPTOR_RANGE)).catch(() => null);
      const bytes = range && decodeBase64(range.data);
      const name = bytes && moduleNameFromClass(bytes);
      return name ? { name, target: { path } } : null;
    }),
  );
  return found.find((entry) => entry !== null) ?? null;
}

/** The module name of one dependency JAR, preferring its descriptor over automatic naming. */
async function libraryModule(
  root: string,
  runtime: number | null,
): Promise<{ name: string; target: ModuleTarget } | null> {
  const manifestPath = `${root}/META-INF/MANIFEST.MF`;
  const manifest = await call(commands.fsReadText(manifestPath)).catch(() => null);
  // A JAR with a descriptor is no automatic module, whatever its manifest says.
  const named = await namedModuleTarget(root, manifest, runtime);
  if (named) return named;

  const automatic = manifest && automaticModuleNameFromManifest(manifest);
  if (automatic) return { name: automatic.name, target: { path: manifestPath, line: automatic.line } };

  const derived = automaticModuleNameFromJarName(root);
  return derived ? { name: derived, target: { path: root, select: true } } : null;
}

interface LibraryCache {
  signature: string;
  at: number;
  names: Map<string, ModuleTarget>;
}
/** One index per runtime JDK feature version: a JAR's applicable descriptor depends on it. */
const libraryCaches = new Map<string, LibraryCache>();

function freshLibraryCache(runtime: number | null): Map<string, ModuleTarget> | null {
  // JDK roots are covered by `src.zip!/<module>/module-info.java` above; source/javadoc jars
  // carry no module descriptor and must not override the binary jar's module name.
  const roots = libraryRootPaths().filter(
    (root) => /\.jar!$/i.test(root) && !/(?:-sources|-javadoc)\.jar!$/i.test(root),
  );
  const cached = libraryCaches.get(`${runtime ?? ""}\n${roots.join("\n")}`);
  return cached && Date.now() - cached.at < CACHE_MAX_AGE ? cached.names : null;
}

async function libraryModules(runtime: number | null): Promise<Map<string, ModuleTarget>> {
  const fresh = freshLibraryCache(runtime);
  if (fresh) return fresh;
  const roots = libraryRootPaths().filter(
    (root) => /\.jar!$/i.test(root) && !/(?:-sources|-javadoc)\.jar!$/i.test(root),
  );
  const signature = `${runtime ?? ""}\n${roots.join("\n")}`;
  const found = await Promise.all(roots.map((root) => libraryModule(root, runtime)));
  const names = new Map<string, ModuleTarget>();
  for (const entry of found) if (entry) names.set(entry.name, entry.target);
  libraryCaches.set(signature, { signature, at: Date.now(), names });
  return names;
}

export function invalidateJavaModuleNavigation() {
  projectCache = null;
  libraryCaches.clear();
}

/** Drop the module indexes when files, libraries or the project change. */
export function installJavaModuleNavigationEvents(): () => void {
  const off = [
    onIdeEvent("fsChanged", invalidateJavaModuleNavigation),
    onIdeEvent("lspRefresh", invalidateJavaModuleNavigation),
    onLibraryRootsChanged(invalidateJavaModuleNavigation),
    useProject.subscribe((s, previous) => {
      if (s.project?.root !== previous.project?.root) invalidateJavaModuleNavigation();
    }),
  ];
  return () => off.forEach((dispose) => dispose());
}

/** The target describing `name` for `path`, in the project, the JDK's `src.zip`, then dependency JARs. */
export async function javaModuleTarget(name: string, path: string): Promise<ModuleTarget | null> {
  const own = (await projectModules()).get(name);
  if (own) return own;
  const jdk = await jdkModuleTarget(name);
  if (jdk) return jdk;
  return (await libraryModules(javaRuntimeMajorForPath(path))).get(name) ?? null;
}

/**
 * ⌘-hover lookup: reads the already-built indexes only, never scans the dependency JARs.
 * JDK descriptors stay a single `fsProbe` per `src.zip` archive, so `java.base` still resolves.
 */
export async function javaModuleTargetCached(name: string, path: string): Promise<ModuleTarget | null> {
  const own = freshProjectCache()?.get(name);
  if (own) return own;
  const jdk = await jdkModuleTarget(name);
  if (jdk) return jdk;
  return freshLibraryCache(javaRuntimeMajorForPath(path))?.get(name) ?? null;
}

const warming = new Set<string>();

/** Build the module indexes off the hover path, then let probes retry once they are ready. */
export function warmJavaModuleNavigation(path: string): void {
  const runtime = javaRuntimeMajorForPath(path);
  if (freshProjectCache() && freshLibraryCache(runtime)) return;
  const key = `${runtime ?? ""}`;
  if (warming.has(key)) return;
  warming.add(key);
  void Promise.all([projectModules(), libraryModules(runtime)])
    .catch(() => {})
    .finally(() => {
      warming.delete(key);
      invalidateNavigationProviders();
    });
}
