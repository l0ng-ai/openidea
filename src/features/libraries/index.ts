/**
 * External Libraries: the project's SDK / library source folders (the Python
 * interpreter's standard library and site-packages, the JDK, node_modules
 * packages, Cargo crates and the Rust standard library, GOROOT and Go modules,
 * the Zig standard library and its fetched build.zig.zon packages, Maven /
 * Gradle dependency jars) as a Project view root. Their files open read-only,
 * like IDEA's library sources. Archives (the JDK's `src.zip`, jars, Zig
 * package tarballs) are browsed through the backend's `<archive>!/<entry>` paths.
 */
import { tx } from "@/platform/i18n";
import { Channel } from "@tauri-apps/api/core";
import { commands, type LibraryGroup, type LibrarySourceOrigin, type RequestId } from "@/bindings";
import { mergeLibraryGroups } from "@/platform/libraries";
import { isGradleBuildInput } from "@/platform/buildFiles";
import { registerActions } from "@/platform/actions";
import {
  invalidateNavigationProviders,
  isLibraryPath,
  registerEditorContribution,
  setJavaRuntimeMajor,
  setLibraryRoots,
  useEditorRegistry,
} from "@/editor/api";
import { javaMajorFromVersion } from "@/platform/javaModuleInfo";
import { call, isCancelled, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { libraryClassEntry, normalizeFolder, validateProjectStructure } from "@/platform/languageSettings";
import { relativePath, useProject } from "@/platform/project";
import { listingLibraries, useProjectRoots } from "@/platform/projectRoots";
import {
  isMaterializedJavaCandidate,
  requestLibrarySourceOrigin,
  sourceOriginArchiveName,
  sourceOriginArchiveRoot,
} from "@/platform/libraryOrigin";
import { libraryArchiveRoot } from "@/platform/virtualDocs";
import { registerProjectViewRoot, type ProjectViewRootContribution } from "@/workbench/contributions";
import { goModNavigationExtension } from "./goModNavigation";
import { installJavaRuntimeProvider } from "./javaRuntime";
import { pageGate } from "@/workbench/mobile/pageGate";

export const EXTERNAL_LIBRARIES_LABEL = "External Libraries";

/** A jdtls URI's `maven.*` attributes, as the group label used by build dependencies. */
function archiveGroupName(uri: string, fallback: string): string {
  let query = uri.split("?")[1] ?? "";
  try {
    query = decodeURIComponent(query);
  } catch {
    return fallback;
  }
  const field = (name: string) => new RegExp(`maven\\.${name}=/([^=]+)=`).exec(query)?.[1];
  const [group, artifact, version] = [field("groupId"), field("artifactId"), field("version")];
  if (!group || !artifact || !version) return fallback;
  const classifier = field("classifier");
  return `Maven: ${group}:${artifact}:${version}${classifier ? `:${classifier}` : ""}`;
}

/**
 * A listed root covers its archive: JDK roots are per-module (`src.zip!/java.base`),
 * so compare by archive prefix instead of exact equality with `src.zip!`.
 */
function coversArchive(groups: readonly LibraryGroup[], archive: string): boolean {
  return groups.some((group) =>
    group.roots.some((root) => {
      const path = root.path;
      return path === archive || path.startsWith(`${archive}/`);
    }),
  );
}

/** A class opened from a jar the build model has not listed yet; show its exact archive. */
export function openedLibraryGroup(uri: string, groups: readonly LibraryGroup[]): LibraryGroup | null {
  const archive = libraryArchiveRoot(uri);
  if (!archive || coversArchive(groups, archive)) return null;
  const separator = Math.max(archive.lastIndexOf("/"), archive.lastIndexOf("\\"));
  const name = archive.slice(separator + 1, -1) || archive;
  return { name: archiveGroupName(uri, name), kind: "classpath", roots: [{ name, path: archive }] };
}

/** Same as `openedLibraryGroup`, for a materialized java-analyzer cache file's `sourceOrigin`. */
export function openedOriginLibraryGroup(
  origin: Pick<LibrarySourceOrigin, "archive" | "entry" | "binaryArchive">,
  groups: readonly LibraryGroup[],
): LibraryGroup | null {
  const archive = sourceOriginArchiveRoot(origin);
  if (!archive || coversArchive(groups, archive)) return null;
  const separator = Math.max(archive.lastIndexOf("/"), archive.lastIndexOf("\\"));
  const rootName = archive.slice(separator + 1, -1) || archive;
  return { name: sourceOriginArchiveName(origin), kind: "classpath", roots: [{ name: rootName, path: archive }] };
}

const GROUP_ICONS: Record<string, string> = {
  python: "file-python",
  jdk: "file-java",
  nodeCore: "file-js",
  nodeModules: "file-npm",
  rust: "file-rust",
  cargo: "file-cargo",
  go: "file-go",
  goModules: "file-gomod",
  maven: "folder-library",
  gradle: "file-gradle",
  classpath: "file-java",
  ruby: "file-ruby",
  gems: "file-ruby",
  zig: "file-zig",
  zigPackages: "file-zig",
};

/** SDK groups, which IDEA writes in angle brackets (`< 21 >`); library groups (`Maven: g:a:v`) go without. */
const SDK_KINDS = new Set(["jdk", "python", "ruby", "go", "rust", "zig"]);

/** An archive's root (`/jdk/lib/src.zip!`): its entries live below `<archive>!/`. */
const isArchiveRoot = (path: string) => path.endsWith("!");

/** Files whose change can change the libraries (the backend re-detects only the affected ecosystem). */
const MANIFESTS = new Set([
  "pyvenv.cfg",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "bun.lock",
  "bun.lockb",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain",
  "rust-toolchain.toml",
  "go.mod",
  "go.sum",
  "go.work",
  "build.zig.zon",
  ".classpath",
  "pyproject.toml",
  "setup.py",
  "requirements.txt",
  ".python-version",
  "Gemfile",
  "Gemfile.lock",
  ".ruby-version",
  ".tool-versions",
  "mise.toml",
]);

/** Whether an `fsChanged` event adds or removes a `.jar` inside a configured Project Structure library. */
export function touchesConfiguredLibrary(paths: readonly string[]): boolean {
  const { project, settings } = useProject.getState();
  if (!project || !paths.length) return false;
  const libraries = validateProjectStructure(settings?.projectStructure).libraries;
  if (!libraries.length) return false;
  const jarPaths = paths.filter((p) => /\.jar$/i.test(p));
  if (!jarPaths.length) return false;
  const bases = libraries.flatMap((lib) =>
    lib.classes.map((raw) => libraryClassEntry(raw, project.root)?.path ?? "").filter(Boolean),
  );
  if (!bases.length) return false;
  return jarPaths.some((p) => {
    const rel = normalizeFolder(relativePath(project.root, p));
    return bases.some((b) => rel === b || rel.startsWith(`${b}/`));
  });
}

/** Whether an `fsChanged` event touches a library manifest. */
export function touchesManifest(paths: readonly string[]): boolean {
  return paths.some(
    (p) =>
      !/[\\/]node_modules[\\/]/.test(p) &&
      (isGradleBuildInput(p) || MANIFESTS.has(p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1))),
  );
}

/** IDEA's order, whatever order the ecosystems were detected in: SDKs first, then libraries, each by name. */
function sortedGroups(groups: readonly LibraryGroup[]): LibraryGroup[] {
  const rank = (g: LibraryGroup) => (SDK_KINDS.has(g.kind) ? 0 : 1);
  return [...groups].sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }),
  );
}

/** Last folder name of the directory holding `path` (`/a/.venv/Lib` or `E:\a\.venv\Lib` → `.venv`). */
function parentName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 2] ?? "";
}

/**
 * "library root", or for a folder sharing its name with a sibling (a venv's `Lib` beside the
 * base interpreter's, #7444) also the parent folder (`note`), as IDEA shows a root's location.
 */
export function rootDetail(
  roots: readonly { name: string; path: string }[],
  root: { name: string; path: string },
): { detail: string; note?: string } {
  const same = roots.filter((r) => r.name === root.name);
  if (same.length < 2) return { detail: "library root" };
  const parent = parentName(root.path);
  return parent ? { detail: "library root", note: parent } : { detail: "library root" };
}

/** The "External Libraries" node for `groups` (`< Python 3.12 (.venv) >` › `python3.12`, `site-packages`). */
export function librariesRoot(groups: readonly LibraryGroup[]): ProjectViewRootContribution | null {
  if (!groups.length) return null;
  return {
    id: "externalLibraries",
    label: tx(EXTERNAL_LIBRARIES_LABEL),
    icon: "library",
    // After the project, before Scratches and Consoles (IDEA's order).
    order: 5,
    readOnly: true,
    children: sortedGroups(groups).map((g) => ({
      label: SDK_KINDS.has(g.kind) ? `< ${g.name} >` : g.name,
      // A JDK's full version and home, as `17.0.9+9 · C:\…\jdk-17.0.9+9` (the whole text on hover).
      ...(g.detail ? { detail: g.detail } : {}),
      ...(g.detail && g.note ? { note: g.note } : {}),
      icon: GROUP_ICONS[g.kind] ?? "library",
      children: g.roots.map((r) => ({
        label: r.name,
        icon: isArchiveRoot(r.path) ? "file-archive" : "folder-library",
        path: r.path,
        ...rootDetail(g.roots, r),
      })),
    })),
  };
}

/**
 * The External Libraries folder of Go module `path` in `groups`: `path@version` in the module
 * cache (any version when `version` is null), or `path` when vendored.
 */
export function goModuleRoot(groups: readonly LibraryGroup[], path: string, version: string | null): string | null {
  for (const g of groups) {
    if (g.kind !== "goModules") continue;
    const versioned = version ? `${path}@${version}` : `${path}@`;
    const root = g.roots.find(
      (r) => r.name === path || (version ? r.name === versioned : r.name.startsWith(versioned)),
    );
    if (root) return root.path;
  }
  return null;
}

const JVM_LIBRARY_KINDS = new Set(["maven", "gradle", "classpath", "library"]);

/** The roots of `groups` that hold Java packages: the JDK's sources (not its home folder), then the dependencies. */
export function packageRoots(groups: readonly LibraryGroup[]): string[] {
  const paths = (g: LibraryGroup) => g.roots.map((r) => r.path);
  const isJdkArchive = (p: string) => isArchiveRoot(p) || p.includes("!/") || p.includes("!\\");
  return [
    ...groups.filter((g) => g.kind === "jdk").flatMap((g) => paths(g).filter(isJdkArchive)),
    ...groups.filter((g) => JVM_LIBRARY_KINDS.has(g.kind)).flatMap(paths),
  ];
}

const goModules = (groups: readonly LibraryGroup[]) => JSON.stringify(groups.filter((g) => g.kind === "goModules"));

/** Settings that change which SDKs the project uses, or (`files`) which folders are searched for libraries. */
const sdkKey = (s: ReturnType<typeof useProject.getState>) => {
  const l = s.settings?.languages;
  return JSON.stringify([
    s.project?.root ?? null,
    s.project?.trusted,
    l?.python?.interpreter,
    l?.python?.interpreterPaths,
    l?.ruby?.interpreter,
    l?.java?.jdk,
    l?.node?.interpreter,
    l?.rust?.toolchain,
    l?.rust?.stdlib,
    l?.go?.goroot,
    l?.go?.gopath,
    l?.go?.modules,
    l?.zig?.zig,
    s.settings?.projectStructure?.libraries,
    s.settings?.projectStructure?.sourceRoots,
    s.settings?.files?.exclude,
    s.settings?.files?.ignoredNames,
  ]);
};

const MANIFEST_REFRESH_DELAY = 500;

export function activate(): () => void {
  const disposeRuntime = installJavaRuntimeProvider();
  let disposeRoot = () => {};
  let disposeReadOnly = () => {};
  let seq = 0;
  /** The groups shown now. */
  let shownGroups: LibraryGroup[] = [];
  let shown = "";
  /** The last complete result: what a refresh shows for ecosystems that haven't reported yet. */
  let settled: LibraryGroup[] = [];
  /** The last build/SDK result, before archives opened from the editor are added. */
  let backendGroups: LibraryGroup[] = [];
  /** One group per opened archive, so the build model can replace each archive independently. */
  let openedGroups: LibraryGroup[] = [];
  let request: RequestId | undefined;
  /** The project whose libraries are shown (and `settled`). */
  let shownFor: string | null = null;
  /** The project they were shown for before the last refresh. */
  let previousFor: string | null = null;
  const clear = () => {
    useProjectRoots.setState({ librariesListed: false });
    disposeRoot();
    disposeReadOnly();
    disposeRoot = disposeReadOnly = () => {};
    setJavaRuntimeMajor(null);
    shown = "";
    shownGroups = [];
    settled = [];
    backendGroups = [];
    openedGroups = [];
    shownFor = null;
  };
  const render = (groups: LibraryGroup[]) => {
    backendGroups = groups;
    const covered = new Set(groups.flatMap((g) => g.roots.map((r) => r.path)));
    openedGroups = openedGroups.filter((g) => !g.roots.some((r) => covered.has(r.path)));
    const all = mergeLibraryGroups([...groups, ...openedGroups]);
    const key = JSON.stringify(all);
    if (key === shown) return;
    // The new node replaces the old one in place: removing it first would drop it from the tree
    // until the new one renders, and collapse it.
    const [oldRoot, oldReadOnly] = [disposeRoot, disposeReadOnly];
    disposeRoot = disposeReadOnly = () => {};
    shown = key;
    // ⌘-hover may have probed a go.mod entry or a Java package before its library was listed.
    const packages = packageRoots(all);
    const stale =
      goModules(all) !== goModules(shownGroups) || packages.join("\n") !== packageRoots(shownGroups).join("\n");
    shownGroups = all;
    const jdk = all.find((g) => g.kind === "jdk");
    setJavaRuntimeMajor(jdk ? javaMajorFromVersion(jdk.detail ?? jdk.name) : null);
    const root = librariesRoot(all);
    if (root) {
      disposeReadOnly = setLibraryRoots(
        "externalLibraries",
        all.flatMap((g) => g.roots.map((r) => r.path)),
        packages,
      );
      disposeRoot = registerProjectViewRoot(root);
    }
    oldRoot();
    oldReadOnly();
    if (stale) invalidateNavigationProviders();
  };
  const load = () => {
    const id = seq;
    const project = useProject.getState().project;
    if (!project) return;
    shownFor = project.root;
    if (!previousFor) showOpenedLibrary(useEditorRegistry.getState().active?.ctx.path ?? null);
    let collected: LibraryGroup[] = [];
    const show = (groups: LibraryGroup[]) => {
      if (id !== seq) return;
      render(groups);
    };
    const channel = new Channel<LibraryGroup[]>();
    channel.onmessage = (groups) => {
      collected = mergeLibraryGroups([...collected, ...groups]);
      const reported = new Set(collected.map((g) => g.kind));
      show(mergeLibraryGroups([...collected, ...settled.filter((g) => !reported.has(g.kind))]));
    };
    const listed = listingLibraries();
    const current = (request = nextRequestId());
    call(commands.sdkProjectLibraries(current, channel))
      .then((groups) => {
        if (id !== seq) return;
        collected = settled = groups;
        show(groups);
        listed();
        showOpenedLibrary(useEditorRegistry.getState().active?.ctx.path ?? null);
      })
      .catch((e: unknown) => {
        if (!isCancelled(e)) console.warn("external libraries: cannot list SDK roots", e);
      })
      .finally(() => {
        if (request === current) request = undefined;
      });
  };
  const gate = pageGate("project", load);
  const refresh = () => {
    ++seq;
    if (request !== undefined) void commands.cancelRequest(request).catch(() => {});
    request = undefined;
    const project = useProject.getState().project;
    if (!project || project.trusted === false || !isTauri()) {
      gate.cancel();
      return clear();
    }
    previousFor = shownFor;
    // Another project's libraries must not show (or fill in) while this one's are discovered.
    if (shownFor !== project.root) clear();
    gate.request();
  };
  const showOpenedLibrary = (path: string | null, force = false) => {
    if (!path || !shownFor) return;
    const group = openedLibraryGroup(path, shownGroups);
    if (group) {
      openedGroups.push(group);
      render(backendGroups);
      return;
    }
    if (!isMaterializedJavaCandidate(path)) return;
    const forProject = shownFor;
    const forSeq = seq;
    void requestLibrarySourceOrigin(path, force).then((origin) => {
      if (!origin || shownFor !== forProject || seq !== forSeq) return;
      const originGroup = openedOriginLibraryGroup(origin, shownGroups);
      if (!originGroup) return;
      openedGroups.push(originGroup);
      render(backendGroups);
    });
  };
  refresh();
  const disposeGoMod = registerEditorContribution({
    id: "libraries.goModNavigation",
    extensions: goModNavigationExtension((path, version) => goModuleRoot(shownGroups, path, version), isLibraryPath),
  });
  const disposeActions = registerActions([
    { id: "libraries.reload", title: "Reload External Libraries", category: "Go", hidden: true, run: refresh },
  ]);
  const unsub = useProject.subscribe((s, prev) => {
    if (sdkKey(s) !== sdkKey(prev)) refresh();
  });
  const unsubEditor = useEditorRegistry.subscribe((s, prev) => {
    const path = s.active?.ctx.path ?? null;
    if (path !== (prev.active?.ctx.path ?? null)) showOpenedLibrary(path);
  });
  showOpenedLibrary(useEditorRegistry.getState().active?.ctx.path ?? null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubFs = onIdeEvent("fsChanged", (e) => {
    const changed = [...e.created, ...e.modified, ...e.removed];
    if (!touchesManifest(changed) && !touchesConfiguredLibrary([...e.created, ...e.removed])) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, MANIFEST_REFRESH_DELAY);
  });
  // A Maven / Gradle sync changes the dependency versions without touching a manifest.
  const unsubRoots = onIdeEvent("projectRootsChanged", () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, MANIFEST_REFRESH_DELAY);
  });
  const unsubClasspath = onIdeEvent("lspRefresh", (e) => {
    if (e.kind !== "javaClasspath") return;
    clearTimeout(timer);
    timer = setTimeout(refresh, MANIFEST_REFRESH_DELAY);
  });
  // A restored materialized library tab may open before java-analyzer becomes ready.
  const unsubLsp = onIdeEvent("languageServer", (e) => {
    if (e.status !== "ready") return;
    const active = useEditorRegistry.getState().active?.ctx.path ?? null;
    if (active && isMaterializedJavaCandidate(active)) showOpenedLibrary(active, true);
  });
  return () => {
    seq++;
    if (request !== undefined) void commands.cancelRequest(request).catch(() => {});
    clearTimeout(timer);
    unsub();
    unsubEditor();
    unsubFs();
    unsubRoots();
    unsubClasspath();
    unsubLsp();
    disposeActions();
    disposeGoMod();
    disposeRuntime();
    clear();
  };
}
