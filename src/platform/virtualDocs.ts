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

/** The JSON a `<scheme>:<hex of its JSON>/<name>` URI carries. */
function hexJsonOf(uri: string, scheme: string): Record<string, unknown> | null {
  const hex = uri.startsWith(scheme) ? /^([0-9a-fA-F]+)\//.exec(uri.slice(scheme.length))?.[1] : undefined;
  if (!hex || hex.length % 2) return null;
  try {
    const bytes = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A file at a Git revision, as the VCS views open it: `git-revision:<hex of its JSON>/<name>`. */
export function gitRevisionOf(uri: string): { repo: string; revision: string; path: string } | null {
  const v = hexJsonOf(uri, "git-revision:");
  return v && typeof v.repo === "string" && typeof v.revision === "string" && typeof v.path === "string"
    ? { repo: v.repo, revision: v.revision, path: v.path }
    : null;
}

/** What a Show Bytecode document disassembles, from its `javap:` URI. */
export function bytecodeOf(uri: string): { classFile: string; binaryName: string } | null {
  const v = hexJsonOf(uri, "javap:");
  return v && typeof v.classFile === "string" && typeof v.binaryName === "string"
    ? { classFile: v.classFile, binaryName: v.binaryName }
    : null;
}

/** Show Effective POM's document URI: `effective-pom:<hex of its JSON>/effective-pom.xml`. */
export function effectivePomUri(pom: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ pom }));
  const encoded = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `effective-pom:${encoded}/effective-pom.xml`;
}

/** The POM path carried by an `effective-pom:` URI. */
export function effectivePomOf(uri: string): { pom: string } | null {
  const v = hexJsonOf(uri, "effective-pom:");
  return v && typeof v.pom === "string" ? { pom: v.pom } : null;
}

/** The package of a Show Bytecode document's class, `""` in the default package. */
export function bytecodePackage(binaryName: string): string {
  return binaryName.slice(0, Math.max(0, binaryName.lastIndexOf(".")));
}

/** Show Bytecode's document of a compiled class: `javap:<hex of its JSON>/<Class>.javap`. */
export function bytecodeUri(module: string, classFile: string, binaryName: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ module, classFile, binaryName }));
  const encoded = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `javap:${encoded}/${encodeURIComponent(binaryName.slice(binaryName.lastIndexOf(".") + 1))}.javap`;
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
  // `javap › com.acme`: the class's package.
  const bytecode = bytecodeOf(uri);
  if (bytecode) return ["javap", bytecodePackage(bytecode.binaryName)].filter(Boolean).join(" › ");
  // `Effective POM › app/pom.xml`: the Maven module whose effective model is shown.
  const effective = effectivePomOf(uri);
  if (effective) return ["Effective POM", effective.pom].join(" › ");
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
/** Resolved `description` per cached virtual document (e.g. `csharp/metadata` `assemblyName`). */
const cachedDescriptions = new Map<string, string>();

export function invalidateVirtualDocument(uri: string): void {
  cache.delete(uri);
  cachedDescriptions.delete(uri);
}

/** Forgets every cached document: a build tool reload may have replaced library jars in place. */
export function invalidateVirtualDocuments(): void {
  cache.clear();
  cachedDescriptions.clear();
}

/** Forgets cached Effective POM documents after a Maven reload; their URI stays the same. */
export function invalidateEffectivePomDocuments(): void {
  for (const uri of [...cache.keys()]) {
    if (uri.startsWith("effective-pom:")) invalidateVirtualDocument(uri);
  }
}

/** Resolved description of a cached virtual document (e.g. C# assembly name), if loaded. */
export function cachedVirtualDescription(uri: string): string | null {
  return cachedDescriptions.get(uri) ?? null;
}

/** Contents of a virtual document (cached; failures are retried on the next call). */
export function virtualDocument(uri: string): Promise<VirtualDocument> {
  let p = cache.get(uri);
  if (p) {
    cache.delete(uri);
  } else {
    const fetched = (p = call(commands.lspVirtualDocument(uri)));
    fetched.then(
      (doc) => {
        if (cache.get(uri) !== fetched) return;
        if (doc.description) cachedDescriptions.set(uri, doc.description);
        // A project's class file is built again at the same path: the backend knows when.
        if (uri.startsWith("file:")) cache.delete(uri);
      },
      () => {
        if (cache.get(uri) === fetched) {
          cache.delete(uri);
          cachedDescriptions.delete(uri);
        }
      },
    );
  }
  cache.set(uri, p);
  if (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest);
    cachedDescriptions.delete(oldest);
  }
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

/** A legacy `kotlin-language-server` temp copy: OS temp dir › `kotlinlangserver<digits>` › `<Name><digits>.<ext>`. */
export interface KotlinTempLibraryPath {
  stem: string;
  ext: "java" | "kt" | "class";
}

const KOTLIN_TEMP_DIRS: readonly RegExp[] = [
  // macOS (`$TMPDIR` under `/var/folders/.../T` or `/private/var/folders/.../T`)
  /^\/(?:private\/)?var\/folders\/(?:[^/]+\/)+T\/kotlinlangserver\d+\/(?:[^/]+\/)*([^/]+)$/,
  // Linux / macOS `/tmp`, `/var/tmp`, `/run/user/<uid>`
  /^\/(?:(?:private\/)?tmp|var\/tmp|run\/user\/\d+)\/kotlinlangserver\d+\/(?:[^/]+\/)*([^/]+)$/,
  // Windows (`%TEMP%`: `Users/<user>/AppData/Local/Temp`, `Windows/Temp`, `C:/Temp`, optional session dir)
  /^[A-Za-z]:\/(?:(?:Users\/[^/]+\/AppData\/Local|Windows)\/)?(?:Temp|Tmp)\/(?:\d+\/)?kotlinlangserver\d+\/(?:[^/]+\/)*([^/]+)$/i,
];

/**
 * Parses a legacy `kotlin-language-server` temporary library copy path (e.g.
 * `/private/var/folders/gx/T/kotlinlangserver1146/LocalDate1643.java`). Returns `null`
 * for regular project files, virtual URIs, or files outside an OS temp `kotlinlangserver<digits>` folder.
 */
export function parseKotlinTempLibraryPath(path: string): KotlinTempLibraryPath | null {
  if (!path || isVirtualUri(path)) return null;
  const norm = ipcPath(path);
  let file: string | null = null;
  for (const pattern of KOTLIN_TEMP_DIRS) {
    const match = pattern.exec(norm);
    if (match) {
      file = match[1]!;
      break;
    }
  }
  if (!file) return null;
  const parsed = /^([^\d./][^/]*)\.(java|kt|class)$/i.exec(file);
  if (!parsed) return null;
  return { stem: parsed[1]!, ext: parsed[2]!.toLowerCase() as KotlinTempLibraryPath["ext"] };
}

export interface JvmSourceHeader {
  /** Declared package name (`java.time`, `kotlin.collections`), or `""` for the default package. */
  pkg: string;
  /** Top-level declared type names and `@file:JvmName(...)` names found near the top of the file. */
  types: string[];
}

/** Strips `//` and `/* *\/` comments from the leading slice of a Java/Kotlin source file. */
function stripLeadingComments(text: string, maxChars = 16384): string {
  const slice = text.length > maxChars ? text.slice(0, maxChars) : text;
  let out = "";
  let i = 0;
  let inString: string | null = null;
  while (i < slice.length) {
    const ch = slice[i]!;
    const next = slice[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === inString) inString = null;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < slice.length && slice[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < slice.length && !(slice[i] === "*" && slice[i + 1] === "/")) {
        if (slice[i] === "\n") out += "\n";
        i++;
      }
      i = Math.min(i + 2, slice.length);
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") inString = ch;
    out += ch;
    i++;
  }
  return out;
}

const JVM_PACKAGE = /^\s*package\s+([A-Za-z0-9_$.`\u00A0-\uFFFF]+)\s*;?/;
const KOTLIN_JVM_NAME = /@file\s*:\s*JvmName\s*\(\s*"([^"]+)"\s*\)/g;
const JVM_TYPE_DECL =
  /^\s*(?:(?:public|private|protected|internal|abstract|final|sealed|open|data|value|inline|inner|enum|annotation|expect|actual|static|strictfp|non-sealed|external|fun)\s+)*(?:class|interface|object|enum|record|@interface)\s+`?([^\s`<(:{;,.]+)`?/;

/** Extracts the `package` declaration and top-level type names from a Java/Kotlin file header. */
export function parseJvmSourceHeader(text: string): JvmSourceHeader {
  const cleaned = stripLeadingComments(text);
  let pkg = "";
  let sawCode = false;
  const types: string[] = [];
  const seen = new Set<string>();
  const addType = (name: string) => {
    if (name && !seen.has(name)) {
      seen.add(name);
      types.push(name);
    }
  };
  for (const match of cleaned.matchAll(KOTLIN_JVM_NAME)) addType(match[1]!);
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!pkg && !sawCode) {
      const pm = JVM_PACKAGE.exec(trimmed);
      if (pm) {
        pkg = pm[1]!.replace(/`/g, "");
        continue;
      }
      if (!trimmed.startsWith("@")) sawCode = true;
    }
    const tm = JVM_TYPE_DECL.exec(trimmed);
    if (tm) addType(tm[1]!);
  }
  return { pkg, types };
}

/**
 * Picks the archive/folder file entry matching a `kotlin-language-server` temp copy
 * (e.g. `LocalDate1643.java` → `LocalDate.java` or `LocalDate.class`, `Function2819234.kt` →
 * `Function2.class`, `Collections1643.kt` → `CollectionsKt.class`).
 */
export function matchKotlinTempEntry(
  entries: readonly { name: string; kind: string }[],
  temp: KotlinTempLibraryPath,
  declaredTypes: readonly string[] = [],
): string | null {
  const allowedExts =
    temp.ext === "java"
      ? new Set([".class", ".java"])
      : temp.ext === "kt"
        ? new Set([".class", ".kt"])
        : new Set([".class", ".java", ".kt"]);
  const declared = new Set(declaredTypes);
  let best: { name: string; score: number } | null = null;
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const dot = entry.name.lastIndexOf(".");
    if (dot <= 0) continue;
    const entryStem = entry.name.slice(0, dot);
    const entryExt = entry.name.slice(dot).toLowerCase();
    if (!allowedExts.has(entryExt)) continue;

    let matchKind: "direct" | "facade" | null = null;
    if (temp.stem.startsWith(entryStem) && /^\d*$/.test(temp.stem.slice(entryStem.length))) {
      matchKind = "direct";
    } else if (temp.ext === "kt" && entryExt === ".class" && entryStem.endsWith("Kt")) {
      const base = entryStem.slice(0, -2);
      if (base.length > 0 && temp.stem.startsWith(base) && /^\d*$/.test(temp.stem.slice(base.length))) {
        matchKind = "facade";
      }
    }
    if (!matchKind) continue;

    const extRank = entryExt === ".class" ? 2 : entryExt === `.${temp.ext}` ? 1 : 0;
    const score =
      (declared.has(entryStem) ? 10000 : 0) + (matchKind === "direct" ? 1000 : 0) + entryStem.length * 10 + extRank;
    if (!best || score > best.score) best = { name: entry.name, score };
  }
  return best?.name ?? null;
}

/** Parsed fields of a `csharp:` virtual document URI (decompiled assembly or source-generated file). */
export interface CSharpVirtualUri {
  /** Normalized path to `.csproj`/`.fsproj`/`.vbproj` when encoded in the URI. */
  projectPath: string | null;
  /** Project name (e.g. `App` from `App.csproj` or `/metadata/projects/App/...`). */
  projectName: string | null;
  kind: "decompiled" | "generated";
  /** Assembly name when encoded in the URI (`csharp:/metadata/.../assemblies/<Name>/...`). */
  assemblyName: string | null;
  /** Generator name when encoded in a `generated` URI (`.../generated/<Generator>/...`). */
  generatorName: string | null;
  /** Symbol/type name without `.cs` / `.g.cs` extension. */
  symbolName: string | null;
  /** The framework reference (`Microsoft.AspNetCore.App`) whose targeting pack holds the assembly. */
  framework?: string | null;
}

const DOTNET_PROJECT_SEG = /\.(?:cs|fs|vb)proj$/i;

/**
 * Parses `csharp:` decompiled and source-generated URIs from `csharp-ls` (both modern
 * `csharp:/.../App.csproj/decompiled/...` and legacy `csharp:/metadata/projects/App/assemblies/...`).
 */
export function parseCSharpVirtualUri(uri: string): CSharpVirtualUri | null {
  const base = uri.split(/[?#]/)[0]!;
  if (!/^csharp:/i.test(base)) return null;
  const rest = base.replace(/^csharp:(?:\/\/)?/i, "");
  const segs = rest.split("/").filter(Boolean).map(decode);
  if (!segs.length) return null;

  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!;
    const kind = segs[i + 1];
    if (DOTNET_PROJECT_SEG.test(seg) && (kind === "decompiled" || kind === "generated")) {
      const projectPath = uriFsPath(`/${segs.slice(0, i + 1).join("/")}`);
      const projectName = seg.replace(DOTNET_PROJECT_SEG, "");
      const tail = segs.slice(i + 2);
      const generatorName = kind === "generated" && tail.length >= 2 ? tail[0]! : null;
      const last = tail.at(-1) ?? null;
      const symbolName = last ? last.replace(/(?:\.g)?\.cs$/i, "") : null;
      return { projectPath, projectName, kind, assemblyName: null, generatorName, symbolName };
    }
  }

  if (segs[0]!.toLowerCase() === "metadata") {
    const pIdx = segs.findIndex((s) => s.toLowerCase() === "projects");
    const aIdx = segs.findIndex((s) => s.toLowerCase() === "assemblies");
    const sIdx = segs.findIndex((s) => s.toLowerCase() === "symbols");
    const nextNonKeyword = (idx: number, keywords: readonly string[]) => {
      const v = idx >= 0 ? segs[idx + 1] : undefined;
      return v && !keywords.includes(v.toLowerCase()) ? v : null;
    };
    const projectName = nextNonKeyword(pIdx, ["assemblies", "symbols"]);
    const assemblyName = nextNonKeyword(aIdx, ["symbols"]);
    const last =
      sIdx >= 0 && segs.length > sIdx + 1 ? segs.at(-1)! : aIdx >= 0 && segs.length > aIdx + 2 ? segs.at(-1)! : null;
    const symbolName = last ? last.replace(/\.cs$/i, "") : null;
    if (!projectName && !assemblyName && !symbolName) return null;
    return { projectPath: null, projectName, kind: "decompiled", assemblyName, generatorName: null, symbolName };
  }

  return null;
}

/** Roslyn's metadata-as-source documents: plain `.cs` files under its temporary `MetadataAsSource` folder. */
export const isRoslynMetadataAsSourcePath = (path: string) =>
  /[\\/]MetadataAsSource[\\/]/.test(path) && /\.cs$/i.test(path);

/** What a Roslyn decompiled type's header and namespace fit in: bytes read from disk, characters of an open editor. */
export const ROSLYN_HEAD_SIZE = 16384;

/** A .NET library document: a type Roslyn decompiled, or a `csharp:` decompiled or generated source. */
export function isDotnetLibraryDocument(path: string): boolean {
  return isRoslynMetadataAsSourcePath(path) || !!parseCSharpVirtualUri(path);
}

/**
 * The assembly and type of a Roslyn metadata-as-source document, from its header: `#region Assembly
 * <Name>, Version=…` (the word is localized) and `// <path of the .dll>`, whose NuGet folder
 * (`.nuget/packages/<id>/`) names the package. Neither the path nor the header names a project.
 */
export function parseRoslynMetadataAsSource(path: string, text: string): CSharpVirtualUri | null {
  if (!isRoslynMetadataAsSourcePath(path)) return null;
  const head = text.split(/\r?\n/, 20).map((line) => line.trim());
  // The `.dll` line wins over the assembly name of `#region`.
  let assemblyName: string | null = null;
  let framework: string | null = null;
  for (const line of head) {
    const dll = /^\/\/\s*(.+\.dll)$/i.exec(line);
    if (dll) {
      const file = dll[1]!.replace(/\\/g, "/");
      // A targeting pack (`microsoft.aspnetcore.app.ref`), from NuGet or the SDK's `packs` folder, is
      // its framework reference (`Microsoft.AspNetCore.App`); a NuGet package folder names the package.
      const pack = /\/(?:\.nuget\/packages\/([^/]+)|packs\/([^/]+\.ref))\//i.exec(file);
      const name = pack?.[1] ?? pack?.[2];
      framework = (name && /^(.+\.app)\.ref$/i.exec(name)?.[1]) || null;
      assemblyName = name && !framework ? name : file.slice(file.lastIndexOf("/") + 1).replace(/\.dll$/i, "");
      break;
    }
    assemblyName ??= /^#region\s+\S+\s+([^,\s]+),\s*Version=/.exec(line)?.[1] ?? null;
  }
  if (!assemblyName) return null;
  const file = path.replace(/\\/g, "/");
  const type = file.slice(file.lastIndexOf("/") + 1).replace(/\.cs$/i, "");
  const namespace = /^\s*namespace\s+([\w.]+)/m.exec(text);
  return {
    projectPath: null,
    projectName: null,
    kind: "decompiled",
    assemblyName,
    generatorName: null,
    symbolName: namespace ? `${namespace[1]}.${type}` : type,
    ...(framework && { framework }),
  };
}

export interface DotnetDependencyNode {
  id?: string;
  label: string;
  children?: readonly DotnetDependencyNode[];
}

const dottedMatch = (value: string, prefix: string) => {
  const v = value.toLowerCase();
  const p = prefix.toLowerCase();
  return !!p && (v === p || v.startsWith(`${p}.`));
};

const WINDOWS_DESKTOP_PREFIXES = [
  "System.Windows",
  "PresentationCore",
  "PresentationFramework",
  "WindowsBase",
  "System.Drawing.Common",
  "System.Xaml",
];
const ASPNET_PREFIXES = ["Microsoft.AspNetCore", "Microsoft.JSInterop"];
const BCL_PREFIXES = [
  "System",
  "mscorlib",
  "netstandard",
  "Microsoft.CSharp",
  "Microsoft.VisualBasic",
  "Microsoft.Win32",
];

/** The framework reference whose targeting pack the header names: surer than any name. */
const TARGETING_PACK_SCORE = 600;
/** A framework reference chosen by the assembly's or namespace's well-known prefix. */
const FRAMEWORK_PREFIX_SCORE = 200;

/**
 * Picks the relative key segments from a .NET project's `Dependencies` node down to the best
 * matching leaf (package, project reference, framework reference, or analyzer), falling back to
 * `Analyzers` (for generated sources) or `Dependencies` itself; with how well the leaf matches:
 * higher is surer, 0 is no leaf.
 */
export function matchDotnetDependency(
  dependenciesNode: DotnetDependencyNode,
  uri: CSharpVirtualUri,
  cachedAssembly?: string | null,
): { segs: string[]; score: number } {
  const segOf = (node: DotnetDependencyNode) => node.id ?? node.label;
  const depsSeg = segOf(dependenciesNode);
  const groupOf = (id: string) => dependenciesNode.children?.find((c) => c.id === id);
  const assembly = (uri.assemblyName ?? cachedAssembly ?? "").replace(/\.dll$/i, "").trim();
  const symbol = (uri.symbolName ?? "").replace(/`\d+$/, "").trim();

  if (uri.kind === "generated") {
    const analyzers = groupOf("analyzers");
    const generator = (uri.generatorName ?? "").replace(/\.dll$/i, "").trim();
    if (analyzers?.children?.length) {
      let best: { leaf: DotnetDependencyNode; score: number } | null = null;
      for (const leaf of analyzers.children) {
        const stem = leaf.label.replace(/\.dll$/i, "");
        let score = 0;
        for (const probe of [generator, assembly]) {
          if (!probe) continue;
          if (probe.toLowerCase() === stem.toLowerCase()) score = Math.max(score, 400 + stem.length);
          else if (dottedMatch(probe, stem)) score = Math.max(score, 300 + stem.length);
          else if (dottedMatch(stem, probe)) score = Math.max(score, 250 + probe.length);
        }
        if (score > 0 && (!best || score > best.score)) best = { leaf, score };
      }
      if (best) return { segs: [depsSeg, segOf(analyzers), segOf(best.leaf)], score: best.score };
    }
    const packages = groupOf("packages");
    if (packages?.children?.length) {
      let best: { leaf: DotnetDependencyNode; score: number } | null = null;
      for (const leaf of packages.children) {
        let score = 0;
        for (const probe of [generator, assembly]) {
          if (!probe) continue;
          if (probe.toLowerCase() === leaf.label.toLowerCase()) score = Math.max(score, 400 + leaf.label.length);
          else if (dottedMatch(probe, leaf.label)) score = Math.max(score, 300 + leaf.label.length);
          else if (dottedMatch(leaf.label, probe)) score = Math.max(score, 250 + probe.length);
        }
        if (score > 0 && (!best || score > best.score)) best = { leaf, score };
      }
      if (best) return { segs: [depsSeg, segOf(packages), segOf(best.leaf)], score: best.score };
    }
    return { segs: analyzers?.children?.length ? [depsSeg, segOf(analyzers)] : [depsSeg], score: 0 };
  }

  let bestGroup: DotnetDependencyNode | null = null;
  let bestLeaf: DotnetDependencyNode | null = null;
  let bestScore = 0;

  for (const id of ["projects", "packages"] as const) {
    const group = groupOf(id);
    for (const leaf of group?.children ?? []) {
      const name = leaf.label;
      let score = 0;
      if (assembly) {
        if (assembly.toLowerCase() === name.toLowerCase()) score = Math.max(score, 500 + name.length);
        else if (dottedMatch(assembly, name)) score = Math.max(score, 400 + name.length);
        else if (dottedMatch(name, assembly)) score = Math.max(score, 350 + assembly.length);
      }
      if (symbol && symbol.toLowerCase().startsWith(`${name.toLowerCase()}.`)) {
        score = Math.max(score, 300 + name.length);
      }
      if (score > bestScore) {
        bestGroup = group!;
        bestLeaf = leaf;
        bestScore = score;
      }
    }
  }

  const frameworks = groupOf("frameworks");
  for (const leaf of frameworks?.children ?? []) {
    const fwBase = leaf.label.replace(/\.App$/i, "");
    let score = uri.framework?.toLowerCase() === leaf.label.toLowerCase() ? TARGETING_PACK_SCORE : 0;
    if (assembly) {
      if (assembly.toLowerCase() === leaf.label.toLowerCase() || assembly.toLowerCase() === fwBase.toLowerCase())
        score = Math.max(score, 480 + fwBase.length);
      else if (dottedMatch(assembly, fwBase)) score = Math.max(score, 380 + fwBase.length);
    }
    if (symbol && symbol.toLowerCase().startsWith(`${fwBase.toLowerCase()}.`)) {
      score = Math.max(score, 280 + fwBase.length);
    }
    if (score > bestScore) {
      bestGroup = frameworks!;
      bestLeaf = leaf;
      bestScore = score;
    }
  }

  if (bestGroup && bestLeaf) return { segs: [depsSeg, segOf(bestGroup), segOf(bestLeaf)], score: bestScore };

  if (frameworks?.children?.length) {
    const findFramework = (id: string) => frameworks.children!.find((f) => f.label.toLowerCase() === id.toLowerCase());
    const probe = assembly || symbol;
    if (probe) {
      if (WINDOWS_DESKTOP_PREFIXES.some((p) => dottedMatch(probe, p))) {
        const desktop = findFramework("Microsoft.WindowsDesktop.App");
        if (desktop) return { segs: [depsSeg, segOf(frameworks), segOf(desktop)], score: FRAMEWORK_PREFIX_SCORE };
      }
      if (ASPNET_PREFIXES.some((p) => dottedMatch(probe, p))) {
        const aspnet = findFramework("Microsoft.AspNetCore.App");
        if (aspnet) return { segs: [depsSeg, segOf(frameworks), segOf(aspnet)], score: FRAMEWORK_PREFIX_SCORE };
      }
      if (BCL_PREFIXES.some((p) => dottedMatch(probe, p))) {
        const netcore = findFramework("Microsoft.NETCore.App");
        if (netcore) return { segs: [depsSeg, segOf(frameworks), segOf(netcore)], score: FRAMEWORK_PREFIX_SCORE };
      }
    }
  }

  return { segs: [depsSeg], score: 0 };
}
