/**
 * Virtual documents: read-only contents a language server provides for a
 * non-`file:` URI (library classes from jdtls' `jdt://contents/…`, decompiled
 * code). Locations into them carry the URI as their `path`; the editor opens
 * them as `virtual` editor inputs instead of files.
 */
import { isClassFile } from "./classFiles";
import { call, commands, type VirtualDocument } from "./ipc";
import { ipcPath } from "./paths";

/** Server document URIs, including decompiled disk classes; drive letters remain paths. */
export function isVirtualUri(s: string | null | undefined): boolean {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(s ?? "");
  return !!m && (m[1]!.toLowerCase() !== "file" || isClassFile(s!));
}

/** Scheme of an unsaved new-file buffer (File › New File), keyed like a virtual document. */
export const UNTITLED_SCHEME = "untitled:";

export function isUntitledUri(s: string | null | undefined): boolean {
  return !!s && s.startsWith(UNTITLED_SCHEME);
}

/** Display name of an untitled buffer's URI (`untitled:Untitled-1` → `Untitled-1`); passthrough otherwise. */
export function untitledTitle(uri: string): string {
  return isUntitledUri(uri) ? uri.slice(UNTITLED_SCHEME.length) : uri;
}

/** A file at a Git revision, as the VCS views open it: `git-revision:<hex of its JSON>/<name>`. */
export function gitRevisionOf(uri: string): { repo: string; revision: string; path: string } | null {
  const hex = /^git-revision:([0-9a-fA-F]+)\//.exec(uri)?.[1];
  if (!hex || hex.length % 2) return null;
  try {
    const bytes = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
    const v = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    return typeof v.repo === "string" && typeof v.revision === "string" && typeof v.path === "string"
      ? { repo: v.repo, revision: v.revision, path: v.path }
      : null;
  } catch {
    return null;
  }
}

/** Last path segment of a URI (without query / fragment), e.g. `SpringApplication.class`. */
export function virtualName(uri: string): string {
  const rest = uri.replace(/^[^:]+:(\/\/)?/, "").split(/[?#]/)[0]!;
  const seg = rest.split("/").filter(Boolean).pop() ?? uri;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** The URI's path without its last segment, e.g. `jdt://contents/x.jar/org.example`. */
export function virtualParent(uri: string): string {
  const base = uri.split(/[?#]/)[0]!;
  const i = base.lastIndexOf("/");
  return i > base.indexOf("://") + 2 ? base.slice(0, i) : base;
}

/**
 * Short human location of a virtual document, e.g. `spring-boot-4.1.1.jar › org.springframework.boot`
 * for `jdt://contents/spring-boot-4.1.1.jar/org.springframework.boot/SpringApplication.class?=…`.
 */
export function virtualContainer(uri: string): string {
  // `c74989a1 › web › src`: the revision, then the file's folders.
  const revision = gitRevisionOf(uri);
  if (revision) return [revision.revision.slice(0, 8), ...revision.path.split("/").slice(0, -1)].join(" › ");
  const scheme = uri.slice(0, uri.indexOf(":"));
  // `jar:///…/spring-boot-3.5.16.jar!/org/springframework/boot/X.class` → `spring-boot-3.5.16.jar › org.springframework.boot`
  const jar = scheme === "jar" ? /^jar:(?:file:)?(?:\/\/)?(.*?)!\/(.*)$/.exec(uri.split(/[?#]/)[0]!) : null;
  if (jar) {
    const decode = (s: string) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    const archive = decode(jar[1]!.split("/").pop() ?? jar[1]!);
    const pkg = jar[2]!.split("/").slice(0, -1).map(decode).join(".");
    return pkg ? `${archive} › ${pkg}` : archive;
  }
  const rest = uri.replace(/^[^:]+:(\/\/)?/, "").split(/[?#]/)[0]!;
  const segs = rest
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  segs.pop();
  if (scheme === "jdt" && segs[0] === "contents") segs.shift();
  return segs.join(" › ");
}

/** Cached documents beyond this many are dropped, least recently used first. */
const MAX_CACHED = 32;
const cache = new Map<string, Promise<VirtualDocument>>();

export function invalidateVirtualDocument(uri: string): void {
  cache.delete(uri);
}

/** Forgets every cached document: a build tool reload may have replaced library jars in place. */
export function invalidateVirtualDocuments(): void {
  cache.clear();
}

/** Contents of a virtual document (cached; failures are retried on the next call). */
export function virtualDocument(uri: string): Promise<VirtualDocument> {
  let p = cache.get(uri);
  if (p) {
    cache.delete(uri);
  } else {
    const fetched = (p = call(commands.lspVirtualDocument(uri)));
    p.catch(() => cache.get(uri) === fetched && cache.delete(uri));
  }
  cache.set(uri, p);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return p;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** `/C:/x` (a drive path inside a URI) → `C:/x`. */
const uriFsPath = (p: string) => (/^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p);

const parentDir = (p: string, levels = 1) => p.split("/").slice(0, -levels).join("/");

/** `(jar, entry without extension)` → the class in its jar (the binary jar for a `-sources.jar`). */
const jarCandidates = (jar: string, stem: string, archives: readonly string[]) => {
  const binary = jar.replace(/-sources\.jar$/, ".jar");
  const candidates = [`${binary}!/${stem}.class`];
  // Gradle caches binary and sources jars in separate hash directories of one version.
  const gradle = /^(.*\/files-2\.1\/[^/]+\/[^/]+\/[^/]+)\/[^/]+\/[^/]+$/.exec(jar);
  if (jar !== binary && gradle && !archives.includes(`${binary}!`)) {
    const name = binary.slice(binary.lastIndexOf("/") + 1);
    for (const root of archives)
      if (root.endsWith(`/${name}!`) && parentDir(root, 2) === gradle[1]) candidates.push(`${root}/${stem}.class`);
  }
  // JDK 8: `<home>/jre/lib/rt.jar` with its sources in `<home>/src.zip`.
  if (jar.endsWith("/rt.jar")) candidates.push(`${parentDir(jar, 3)}/src.zip!/${stem}.java`);
  return candidates;
};

/**
 * Where a file in java-analyzer's cache lies in External Libraries, from its `sourceOrigin`.
 * Like jdtls, a class with a binary jar (`rt.jar` on JDK 8) is its `.class` there, before the
 * sources entry; the JDK 9+ image (`lib/modules`, `ct.sym`) is no listed root, so its module
 * entry in `src.zip` is used.
 */
export function sourceOriginEntryPaths(origin: { archive: string; entry: string; binaryArchive: string | null }) {
  const archive = ipcPath(origin.archive).replace(/\/+$/, "");
  const entry = origin.entry.replace(/^\/+/, "");
  // A stub of a class directory library names the directory, which the tree lists as a folder.
  const exact = /\.(jar|zip)$/i.test(archive) ? `${archive}!/${entry}` : `${archive}/${entry}`;
  const binary = origin.binaryArchive && ipcPath(origin.binaryArchive);
  if (!binary || !/\.jar$/i.test(binary)) return [exact];
  return [`${binary}!/${entry.replace(/\.[^./]*$/, "")}.class`, exact];
}

/**
 * Where a library document URI lies in the Project view's External Libraries,
 * as `<archive>!/<entry>` paths, most specific first: jdtls' `jdt://contents/…`
 * classes (dependency jars, the JDK's modules in `lib/src.zip`), `jar:` entries
 * (classes and sources jars) and decompiled `file:` classes. Empty for anything
 * else; a missing entry still leads to its package folder.
 */
export function libraryEntryPaths(uri: string, archives: readonly string[] = []): string[] {
  const base = uri.split(/[?#]/)[0]!;
  const scheme = base.slice(0, Math.max(base.indexOf(":"), 0)).toLowerCase();
  if (scheme === "file") return isClassFile(base) ? [uriFsPath(decode(base.replace(/^file:(\/\/)?/, "")))] : [];
  if (scheme === "jar") {
    const m = /^jar:(?:file:)?(?:\/\/)?(.*?)!\/(.*)$/.exec(base);
    if (!m) return [];
    const jar = uriFsPath(decode(m[1]!));
    const entry = decode(m[2]!);
    const exact = `${jar}!/${entry}`;
    const stem = entry.replace(/\.[^./]*$/, "");
    return [exact, ...jarCandidates(jar, stem, archives).filter((p) => p !== exact)];
  }
  if (scheme !== "jdt") return [];
  // jdt://contents/<jar or module>/<package>/<Class.class>?=<project>/<escaped jar path><package(Class.class
  const segs = base
    .replace(/^jdt:\/\/contents\//, "")
    .split("/")
    .map(decode);
  if (segs.length !== 3) return [];
  const [module, pkg, file] = segs as [string, string, string];
  const stem = [...(pkg ? pkg.split(".") : []), file.replace(/\.(class|java)$/, "")].join("/");
  const query = decode(uri.split("?")[1] ?? "");
  const rest = query.slice(query.indexOf("/") + 1);
  const jar = query.includes("/") ? uriFsPath(rest.replace(/\\/g, "").split(/[<(`=]/)[0]!) : "";
  if (!jar) return [];
  // JDK 9+: `<home>/lib/jrt-fs.jar`, sources per module in `<home>/lib/src.zip`.
  if (jar.endsWith("/jrt-fs.jar")) return [`${parentDir(jar)}/src.zip!/${module}/${stem}.java`];
  return jarCandidates(jar, stem, archives);
}

/** The archive root (`<jar>!`) containing a library document, when it has one. */
export function libraryArchiveRoot(uri: string): string | null {
  const entry = libraryEntryPaths(uri)[0];
  const separator = entry?.indexOf("!/") ?? -1;
  return entry && separator > 0 ? `${entry.slice(0, separator)}!` : null;
}
