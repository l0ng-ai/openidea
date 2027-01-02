/**
 * JAX-RS (`jakarta.ws.rs` / `javax.ws.rs`) resource parser and endpoint resolver:
 * `@Path` classes and methods, built-in HTTP verbs and `@HttpMethod` meta-annotations,
 * `@ApplicationPath` on `Application` subclasses, Quarkus `quarkus.rest.path` /
 * `quarkus.resteasy*.path` prefixes, regex path templates (`{id: \d+}` → `{id}`),
 * `@Consumes` / `@Produces`, inherited annotations and sub-resource locators.
 */
import {
  Constants,
  joinPaths,
  type Controller,
  type Endpoint,
  type ExternalConstant,
  type QueryParam,
} from "../spring/endpoints";
import { resolveConfigValue } from "../spring/request";
import {
  parseSource,
  type Annotation,
  type ClassDecl,
  type Expr,
  type Method,
  type Param,
  type SourceFile,
} from "../spring/source";

export interface JaxrsSource {
  path: string;
  rel: string;
  /** Module directory (`.../src/main/`'s parent, else project folder root). */
  module: string;
  /** True for files under `src/test/`. */
  isTest: boolean;
  text: string;
  file: SourceFile;
}

export interface JaxrsRoute {
  method: string;
  url: string;
  framework: "JAX-RS";
  controller: string;
  methodName: string;
  path: string;
  rel: string;
  line: number;
  col: number;
}

export interface JaxrsIndexOptions {
  /** External constant resolver per parsed file (`ConstantPool.resolverFor`). */
  external?: (file: SourceFile) => ExternalConstant;
  /** Resolved Quarkus REST path prefix per module directory (`quarkus.rest.path` / `quarkus.resteasy*.path`). */
  quarkusPaths?: ReadonlyMap<string, string>;
}

const BUILT_IN_HTTP_METHODS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);

const HTTP_METHOD_CONSTANTS: Record<string, string> = {
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  DELETE: "DELETE",
  PATCH: "PATCH",
  HEAD: "HEAD",
  OPTIONS: "OPTIONS",
};

const JAXRS_MEDIA_TYPES: Record<string, string> = {
  WILDCARD: "*/*",
  APPLICATION_XML: "application/xml",
  APPLICATION_ATOM_XML: "application/atom+xml",
  APPLICATION_XHTML_XML: "application/xhtml+xml",
  APPLICATION_SVG_XML: "application/svg+xml",
  APPLICATION_JSON: "application/json",
  APPLICATION_FORM_URLENCODED: "application/x-www-form-urlencoded",
  MULTIPART_FORM_DATA: "multipart/form-data",
  APPLICATION_OCTET_STREAM: "application/octet-stream",
  TEXT_PLAIN: "text/plain",
  TEXT_XML: "text/xml",
  TEXT_HTML: "text/html",
  SERVER_SENT_EVENTS: "text/event-stream",
  APPLICATION_JSON_PATCH_JSON: "application/json-patch+json",
  APPLICATION_MERGE_PATCH_JSON: "application/merge-patch+json",
};

const PARAM_ANNOTATIONS = new Set([
  "PathParam",
  "QueryParam",
  "HeaderParam",
  "CookieParam",
  "MatrixParam",
  "FormParam",
  "BeanParam",
  "Context",
  "Suspended",
  "RestPath",
  "RestQuery",
  "RestHeader",
  "RestCookie",
  "RestMatrix",
  "RestForm",
]);

const CONTEXT_TYPES = new Set([
  "UriInfo",
  "HttpHeaders",
  "Request",
  "SecurityContext",
  "AsyncResponse",
  "Sse",
  "SseEventSink",
  "HttpServletRequest",
  "HttpServletResponse",
  "ContainerRequestContext",
  "Providers",
  "Configuration",
  "ResourceInfo",
  "Application",
]);

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const CLIENT_ANNOTATIONS = new Set(["RegisterRestClient", "FeignClient"]);

const SKIPPED_LOCATOR_TYPES = new Set([
  "Class",
  "void",
  "Void",
  "Object",
  "Any",
  "Unit",
  "String",
  "Response",
  "RestResponse",
  "Uni",
  "Multi",
  "CompletionStage",
  "CompletableFuture",
  "boolean",
  "byte",
  "short",
  "int",
  "long",
  "float",
  "double",
  "char",
  "Boolean",
  "Byte",
  "Short",
  "Integer",
  "Long",
  "Float",
  "Double",
  "Character",
  "Int",
  "List",
  "Set",
  "Map",
  "Collection",
  "Optional",
  "Stream",
  "InputStream",
  "OutputStream",
  "StreamingOutput",
  "File",
  "Path",
  "URI",
]);

const MAX_SUBRESOURCE_DEPTH = 8;
const MAX_INHERITANCE_DEPTH = 8;

const QUARKUS_PATH_KEYS = ["quarkus.rest.path", "quarkus.resteasy-reactive.path", "quarkus.resteasy.path"] as const;
const QUARKUS_RESTEASY_PATH = /^quarkus\.resteasy[^.]*\.path$/;

/** Normalizes JAX-RS path templates: `{id: \d+}` and `{ id : [0-9]{1,5} }` become `{id}`. */
export function normalizeJaxrsPath(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== "{") {
      out += raw[i++];
      continue;
    }
    let depth = 0;
    let j = i;
    for (; j < raw.length; j++) {
      const ch = raw[j]!;
      if (ch === "\\" && j + 1 < raw.length) {
        j++;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) break;
    }
    if (depth !== 0 || j >= raw.length) {
      out += raw.slice(i);
      break;
    }
    const inner = raw.slice(i + 1, j);
    const m = /^\s*([A-Za-z0-9_.-]+)\s*(?::[\s\S]*)?$/.exec(inner);
    out += m ? `{${m[1]!}}` : raw.slice(i, j + 1);
    i = j + 1;
  }
  return out;
}

function normalizeAppPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "";
  const joined = joinPaths(normalizeJaxrsPath(trimmed), "");
  return joined === "/" ? "" : joined;
}

/** Quarkus REST root path from parsed `application.properties` / `.yml` configs (first file wins). */
export function quarkusPathFromConfig(configs: Map<string, string>[]): string | null {
  for (const config of configs) {
    for (const key of QUARKUS_PATH_KEYS) {
      const v = resolveConfigValue(config.get(key));
      if (v !== null && v.trim() !== "") return normalizeAppPath(v);
    }
    for (const [key, raw] of config) {
      if (!QUARKUS_RESTEASY_PATH.test(key)) continue;
      const v = resolveConfigValue(raw);
      if (v !== null && v.trim() !== "") return normalizeAppPath(v);
    }
  }
  return null;
}

/** Unwraps `Class<T>` / `Class<? extends T>` / generics / Kotlin `?` from a sub-resource locator return type. */
export function locatorTargetType(returnType: string | undefined): string | null {
  if (!returnType) return null;
  let t = returnType.trim().replace(/\?$/, "").trim();
  const clsMatch = /^(?:java\.lang\.)?Class\s*<\s*(?:\?\s+extends\s+|out\s+)?([^<>?,]+?)\s*>$/.exec(t);
  if (clsMatch) t = clsMatch[1]!.trim();
  t = t
    .replace(/<[\s\S]*$/, "")
    .replace(/\?$/, "")
    .trim();
  if (!t || t === "?" || t === "*" || t.endsWith("[]")) return null;
  const simple = t.slice(t.lastIndexOf(".") + 1);
  if (!/^[A-Z]/.test(simple) || SKIPPED_LOCATOR_TYPES.has(simple)) return null;
  return t;
}

function isWsRsPackage(pkg: string, subpkg?: "core"): boolean {
  return subpkg === "core"
    ? pkg === "jakarta.ws.rs.core" || pkg === "javax.ws.rs.core"
    : pkg === "jakarta.ws.rs" || pkg === "javax.ws.rs";
}

/** Static constant imports (`jakarta.ws.rs.HttpMethod.GET`, `MediaType.*`) never shadow annotations. */
function isWsRsConstantImport(imp: string): boolean {
  return /^(?:jakarta|javax)\.ws\.rs\.(?:HttpMethod|core\.MediaType)\.[A-Z0-9_]+$/.test(imp);
}

/** Whether `ann` resolves to `jakarta.ws.rs.<expected>` or `javax.ws.rs.<expected>` in `file`. */
function isWsRsAnnotation(ann: Annotation, file: SourceFile, expected: string, subpkg?: "core"): boolean {
  if (ann.name !== expected) return false;
  const prefixA = subpkg ? `jakarta.ws.rs.${subpkg}.` : "jakarta.ws.rs.";
  const prefixB = subpkg ? `javax.ws.rs.${subpkg}.` : "javax.ws.rs.";
  if (ann.qualifiedName)
    return ann.qualifiedName === `${prefixA}${expected}` || ann.qualifiedName === `${prefixB}${expected}`;
  const explicit = file.imports.filter((imp) => imp.endsWith(`.${expected}`) && !isWsRsConstantImport(imp));
  if (explicit.length)
    return explicit.some((imp) => imp === `${prefixA}${expected}` || imp === `${prefixB}${expected}`);
  return (
    file.imports.includes(`${prefixA}*`) ||
    file.imports.includes(`${prefixB}*`) ||
    isWsRsPackage(file.packageName, subpkg)
  );
}

function isBuiltInHttpMethod(ann: Annotation, file: SourceFile): string | null {
  return BUILT_IN_HTTP_METHODS.has(ann.name) && isWsRsAnnotation(ann, file, ann.name) ? ann.name : null;
}

function findWsRsAnnotation(
  annotations: readonly Annotation[],
  file: SourceFile,
  name: string,
): Annotation | undefined {
  return annotations.find((a) => isWsRsAnnotation(a, file, name));
}

function isJaxrsApplicationBase(typeName: string, file: SourceFile): boolean {
  const clean = typeName
    .replace(/<[\s\S]*$/, "")
    .replace(/\?$/, "")
    .trim();
  if (
    clean === "jakarta.ws.rs.core.Application" ||
    clean === "javax.ws.rs.core.Application" ||
    clean === "org.glassfish.jersey.server.ResourceConfig"
  )
    return true;
  if (clean === "Application") {
    const explicit = file.imports.filter((imp) => imp.endsWith(".Application"));
    if (explicit.length)
      return explicit.some((imp) => imp === "jakarta.ws.rs.core.Application" || imp === "javax.ws.rs.core.Application");
    return (
      file.imports.includes("jakarta.ws.rs.core.*") ||
      file.imports.includes("javax.ws.rs.core.*") ||
      isWsRsPackage(file.packageName, "core")
    );
  }
  if (clean === "ResourceConfig") {
    const explicit = file.imports.filter((imp) => imp.endsWith(".ResourceConfig"));
    if (explicit.length) return explicit.includes("org.glassfish.jersey.server.ResourceConfig");
    return file.imports.includes("org.glassfish.jersey.server.*") || file.packageName === "org.glassfish.jersey.server";
  }
  return false;
}

function isStaticImportOf(file: SourceFile, owner: string, name: string): boolean {
  return file.imports.includes(`${owner}.${name}`) || file.imports.includes(`${owner}.*`);
}

function jaxrsConstants(file: SourceFile, external?: ExternalConstant): Constants {
  const ext: ExternalConstant = (qualifier, name) => {
    if (qualifier === "HttpMethod" && HTTP_METHOD_CONSTANTS[name]) return HTTP_METHOD_CONSTANTS[name]!;
    if (!qualifier) {
      if (
        (isStaticImportOf(file, "jakarta.ws.rs.core.MediaType", name) ||
          isStaticImportOf(file, "javax.ws.rs.core.MediaType", name)) &&
        JAXRS_MEDIA_TYPES[name]
      )
        return JAXRS_MEDIA_TYPES[name]!;
      if (
        (isStaticImportOf(file, "jakarta.ws.rs.HttpMethod", name) ||
          isStaticImportOf(file, "javax.ws.rs.HttpMethod", name)) &&
        HTTP_METHOD_CONSTANTS[name]
      )
        return HTTP_METHOD_CONSTANTS[name]!;
    }
    return external?.(qualifier, name) ?? null;
  };
  return new Constants(file, ext);
}

/** Splits top-level array/vararg elements (`{a, b}`, `[a, b]`, `arrayOf(a, b)`) for `MediaType` fallback lookup. */
function exprElements(expr: Expr): Expr[] {
  const first = expr[0];
  if (!first) return [];
  if (first.kind === "p" && (first.text === "{" || first.text === "[")) return splitComma(expr.slice(1, -1));
  if (first.kind === "id" && /^(arrayOf|listOf|setOf)$/.test(first.text) && expr[1]?.text === "(")
    return splitComma(expr.slice(2, -1));
  return [expr];
}

function splitComma(expr: Expr): Expr[] {
  const parts: Expr[] = [];
  let cur: Expr = [];
  let depth = 0;
  for (const t of expr) {
    if (t.kind === "p" && "([{".includes(t.text)) depth++;
    if (t.kind === "p" && ")]}".includes(t.text)) depth--;
    if (depth === 0 && t.kind === "p" && t.text === ",") {
      parts.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/** Resolves a dotted `Owner.CONST` expression against `table` (for `MediaType.*` / `HttpMethod.*`). */
function qualifiedTableValue(expr: Expr, owner: string, table: Record<string, string>): string | null {
  if (!expr.length || !expr.every((t, i) => (i % 2 ? t.kind === "p" && t.text === "." : t.kind === "id"))) return null;
  const ids = expr.filter((t) => t.kind === "id").map((t) => t.text);
  const last = ids[ids.length - 1];
  const prev = ids[ids.length - 2];
  return prev === owner && last ? (table[last] ?? null) : null;
}

/** First resolved value of `@Consumes` / `@Produces`, supporting all JAX-RS `MediaType` constants. */
function firstMediaType(ann: Annotation | undefined, c: Constants): string | null {
  const expr = ann?.args.get("value");
  if (!expr?.length) return null;
  for (const el of exprElements(expr)) {
    const direct = c.string(el);
    if (direct !== null) return direct;
    const media = qualifiedTableValue(el, "MediaType", JAXRS_MEDIA_TYPES);
    if (media !== null) return media;
  }
  return null;
}

/** Value of `@HttpMethod(...)` on a custom meta-annotation. */
function httpMethodMetaValue(ann: Annotation, c: Constants): string | null {
  const expr = ann.args.get("value");
  if (!expr?.length) return null;
  const direct = c.string(expr);
  if (direct && /^[A-Za-z][A-Za-z0-9_-]*$/.test(direct.trim())) return direct.trim().toUpperCase();
  const tableVal = qualifiedTableValue(expr, "HttpMethod", HTTP_METHOD_CONSTANTS);
  return tableVal ? tableVal.toUpperCase() : null;
}

/**
 * Evaluates a `@Path` annotation:
 * - absent annotation → `{ present: false, value: "" }`
 * - `@Path` with no value arg → `{ present: true, value: "" }`
 * - `@Path(expr)` resolvable → `{ present: true, value: resolved }`
 * - `@Path(expr)` unresolvable (runtime expression) → `{ present: true, value: null }`
 */
function readPathValue(ann: Annotation | undefined, c: Constants): { present: boolean; value: string | null } {
  if (!ann) return { present: false, value: "" };
  const expr = ann.args.get("value");
  if (!expr?.length) return { present: true, value: "" };
  return { present: true, value: c.string(expr) };
}

function pathLiteralOffsets(ann: Annotation | undefined): number[] {
  const expr = ann?.args.get("value");
  if (!expr?.length) return [];
  const tok = expr.find((t) => t.kind === "str" && t.end > t.start);
  return tok ? [tok.start] : [];
}

interface CustomHttpMethod {
  fqn: string;
  simpleName: string;
  path: string;
  verb: string;
}

export interface ClassRecord {
  key: string;
  fqn: string;
  cls: ClassDecl;
  source: JaxrsSource;
  constants: Constants;
}

export interface BuiltWorld {
  classes: ClassRecord[];
  byFqn: Map<string, ClassRecord[]>;
  bySimple: Map<string, ClassRecord[]>;
  customByFqn: Map<string, CustomHttpMethod>;
  customBySimple: Map<string, CustomHttpMethod[]>;
  modulePrefix: Map<string, string>;
}

function fqnOf(file: SourceFile, cls: ClassDecl, outerPrefix = ""): string {
  const local = outerPrefix ? `${outerPrefix}.${cls.name}` : cls.name;
  return file.packageName ? `${file.packageName}.${local}` : local;
}

function collectClassRecords(
  source: JaxrsSource,
  constants: Constants,
  classes: readonly ClassDecl[],
  out: ClassRecord[],
  outerPrefix = "",
): void {
  for (const cls of classes) {
    const fqn = fqnOf(source.file, cls, outerPrefix);
    const key = `${source.path}#${fqn}:${cls.nameStart}`;
    out.push({ key, fqn, cls, source, constants });
    const nextPrefix = outerPrefix ? `${outerPrefix}.${cls.name}` : cls.name;
    if (cls.classes.length) collectClassRecords(source, constants, cls.classes, out, nextPrefix);
  }
}

export function buildWorld(sources: readonly JaxrsSource[], options: JaxrsIndexOptions = {}): BuiltWorld {
  const classes: ClassRecord[] = [];
  const byFqn = new Map<string, ClassRecord[]>();
  const bySimple = new Map<string, ClassRecord[]>();
  const customByFqn = new Map<string, CustomHttpMethod>();
  const customBySimple = new Map<string, CustomHttpMethod[]>();

  for (const source of sources) {
    const constants = jaxrsConstants(source.file, options.external?.(source.file));
    const fileClasses: ClassRecord[] = [];
    collectClassRecords(source, constants, source.file.classes, fileClasses);
    for (const rec of fileClasses) {
      classes.push(rec);
      const fqnList = byFqn.get(rec.fqn) ?? [];
      fqnList.push(rec);
      byFqn.set(rec.fqn, fqnList);
      const simpleList = bySimple.get(rec.cls.name) ?? [];
      simpleList.push(rec);
      bySimple.set(rec.cls.name, simpleList);
      // Collect `@HttpMethod` meta-annotations (`@interface` / Kotlin `annotation class`).
      const httpMeta = findWsRsAnnotation(rec.cls.annotations, source.file, "HttpMethod");
      if (httpMeta && (rec.cls.isAnnotation || rec.cls.kind === "interface")) {
        const verb = httpMethodMetaValue(httpMeta, constants);
        if (verb) {
          const entry: CustomHttpMethod = { fqn: rec.fqn, simpleName: rec.cls.name, path: source.path, verb };
          customByFqn.set(rec.fqn, entry);
          const list = customBySimple.get(rec.cls.name) ?? [];
          list.push(entry);
          customBySimple.set(rec.cls.name, list);
        }
      }
    }
  }

  // Compute `@ApplicationPath` per `(module, isTest)` bucket, falling back to Quarkus path property.
  const world: BuiltWorld = { classes, byFqn, bySimple, customByFqn, customBySimple, modulePrefix: new Map() };
  const appPaths = new Map<string, string>();
  for (const rec of classes) {
    const ann = findWsRsAnnotation(rec.cls.annotations, rec.source.file, "ApplicationPath");
    if (!ann || !extendsApplication(rec, world)) continue;
    const val = readPathValue(ann, rec.constants);
    if (val.value === null) continue;
    const bucket = `${rec.source.module}\0${rec.source.isTest ? "1" : "0"}`;
    if (!appPaths.has(bucket)) appPaths.set(bucket, normalizeAppPath(val.value));
  }
  const modules = new Set(sources.map((s) => s.module));
  for (const mod of modules) {
    for (const isTest of [false, true]) {
      const bucket = `${mod}\0${isTest ? "1" : "0"}`;
      if (appPaths.has(bucket)) world.modulePrefix.set(bucket, appPaths.get(bucket)!);
      else if (!isTest && options.quarkusPaths?.has(mod))
        world.modulePrefix.set(bucket, options.quarkusPaths.get(mod)!);
      else world.modulePrefix.set(bucket, "");
    }
  }
  return world;
}

function extendsApplication(rec: ClassRecord, world: BuiltWorld, seen = new Set<string>()): boolean {
  if (seen.has(rec.key) || seen.size > MAX_INHERITANCE_DEPTH) return false;
  seen.add(rec.key);
  const candidates = [...(rec.cls.superclass ? [rec.cls.superclass] : []), ...(rec.cls.supertypes ?? [])];
  for (const sup of candidates) {
    if (isJaxrsApplicationBase(sup, rec.source.file)) return true;
    const resolved = resolveClassRef(sup, rec, world);
    if (resolved && extendsApplication(resolved, world, seen)) return true;
  }
  return false;
}

/** Resolves a class name referenced from `from` (explicit import, same file, same package, wildcard import, module). */
function resolveClassRef(typeName: string, from: ClassRecord, world: BuiltWorld): ClassRecord | null {
  const clean = typeName
    .replace(/<[\s\S]*$/, "")
    .replace(/\?$/, "")
    .trim();
  if (!clean) return null;
  const pick = (list: ClassRecord[] | undefined) => {
    if (!list?.length) return null;
    return (
      list.find((r) => r.source.module === from.source.module && r.source.isTest === from.source.isTest) ??
      list.find((r) => r.source.module === from.source.module) ??
      list[0]!
    );
  };
  if (clean.includes(".")) {
    const direct = pick(world.byFqn.get(clean));
    if (direct) return direct;
    // Nested reference relative to current package (`Outer.Inner`).
    if (from.source.file.packageName) {
      const nested = pick(world.byFqn.get(`${from.source.file.packageName}.${clean}`));
      if (nested) return nested;
    }
    // Nested reference whose outer class is imported (`import com.other.Outer;` + `Outer.Inner`).
    const dot = clean.indexOf(".");
    const head = clean.slice(0, dot);
    const tail = clean.slice(dot + 1);
    if (/^[A-Z]/.test(head)) {
      const outerImport = from.source.file.imports.find((imp) => imp.endsWith(`.${head}`));
      if (outerImport) {
        const viaOuter = pick(world.byFqn.get(`${outerImport}.${tail}`));
        if (viaOuter) return viaOuter;
      }
      for (const imp of from.source.file.imports) {
        if (!imp.endsWith(".*")) continue;
        const viaWildcard = pick(world.byFqn.get(`${imp.slice(0, -2)}.${clean}`));
        if (viaWildcard) return viaWildcard;
      }
    } else {
      // Lowercase leading segment is a package-qualified FQN (`com.wrong.Sub`): never fall back to simple name.
      return null;
    }
  }
  const simple = clean.slice(clean.lastIndexOf(".") + 1);
  // Explicit import (`import a.b.ItemResource;`)
  const explicit = from.source.file.imports.find((imp) => imp.endsWith(`.${clean}`) || imp.endsWith(`.${simple}`));
  if (explicit) {
    const targetFqn = explicit.endsWith(`.${clean}`) ? explicit : `${explicit.slice(0, -simple.length)}${clean}`;
    const byImport = pick(world.byFqn.get(targetFqn));
    if (byImport) return byImport;
  }
  // Same file (nested class or sibling top-level class).
  const sameFile = world.bySimple.get(simple)?.find((r) => r.source.path === from.source.path);
  if (sameFile) return sameFile;
  // Same package.
  const pkgFqn = from.source.file.packageName ? `${from.source.file.packageName}.${clean}` : clean;
  const samePkg = pick(world.byFqn.get(pkgFqn));
  if (samePkg) return samePkg;
  // Wildcard imports (`import a.b.*;`).
  for (const imp of from.source.file.imports) {
    if (!imp.endsWith(".*")) continue;
    const candidate = pick(world.byFqn.get(`${imp.slice(0, -2)}.${clean}`));
    if (candidate) return candidate;
  }
  // Unambiguous simple name within the same module, else project-wide.
  const matches = world.bySimple.get(simple);
  if (!matches?.length) return null;
  const inModule = matches.filter(
    (r) => r.source.module === from.source.module && r.source.isTest === from.source.isTest,
  );
  if (inModule.length === 1) return inModule[0]!;
  return matches.length === 1 ? matches[0]! : null;
}

/** Resolves a custom `@HttpMethod` meta-annotation referenced on a method in `source`. */
function resolveCustomHttpMethod(ann: Annotation, source: JaxrsSource, world: BuiltWorld): string | null {
  const { file } = source;
  if (ann.qualifiedName) return world.customByFqn.get(ann.qualifiedName)?.verb ?? null;
  const explicit = file.imports.filter((imp) => imp.endsWith(`.${ann.name}`) && !isWsRsConstantImport(imp));
  if (explicit.length) {
    for (const imp of explicit) {
      const hit = world.customByFqn.get(imp);
      if (hit) return hit.verb;
    }
    return null;
  }
  const sameFile = world.customBySimple.get(ann.name)?.find((c) => c.path === source.path);
  if (sameFile) return sameFile.verb;
  if (file.packageName) {
    const samePkg = world.customByFqn.get(`${file.packageName}.${ann.name}`);
    if (samePkg) return samePkg.verb;
  }
  for (const imp of file.imports) {
    if (!imp.endsWith(".*")) continue;
    const hit = world.customByFqn.get(`${imp.slice(0, -2)}.${ann.name}`);
    if (hit) return hit.verb;
  }
  const byName = world.customBySimple.get(ann.name);
  if (byName?.length === 1 && !file.packageName) return byName[0]!.verb;
  return null;
}

function httpMethodsOf(annotations: readonly Annotation[], source: JaxrsSource, world: BuiltWorld): string[] {
  const verbs: string[] = [];
  for (const ann of annotations) {
    const builtIn = isBuiltInHttpMethod(ann, source.file);
    if (builtIn) {
      if (!verbs.includes(builtIn)) verbs.push(builtIn);
      continue;
    }
    const custom = resolveCustomHttpMethod(ann, source, world);
    if (custom && !verbs.includes(custom)) verbs.push(custom);
  }
  return verbs;
}

function hasAnyJaxrsMethodAnnotation(method: Method, source: JaxrsSource, world: BuiltWorld): boolean {
  return (
    !!findWsRsAnnotation(method.annotations, source.file, "Path") ||
    httpMethodsOf(method.annotations, source, world).length > 0
  );
}

/** Superclasses and implemented interfaces of `rec` in lookup order (superclass first, then interfaces). */
function directSupertypes(rec: ClassRecord, world: BuiltWorld): ClassRecord[] {
  const out: ClassRecord[] = [];
  const seen = new Set<string>();
  const names = [...(rec.cls.superclass ? [rec.cls.superclass] : []), ...(rec.cls.supertypes ?? [])];
  for (const name of names) {
    const target = resolveClassRef(name, rec, world);
    if (target && !seen.has(target.key)) {
      seen.add(target.key);
      out.push(target);
    }
  }
  return out;
}

/** Walks the supertype hierarchy (BFS) to inherit class-level annotations (`@Path`, `@Consumes`, `@Produces`). */
export function supertypeChain(rec: ClassRecord, world: BuiltWorld): ClassRecord[] {
  const result: ClassRecord[] = [];
  const seen = new Set<string>([rec.key]);
  const queue: { node: ClassRecord; depth: number }[] = [{ node: rec, depth: 0 }];
  while (queue.length) {
    const { node, depth } = queue.shift()!;
    if (depth >= MAX_INHERITANCE_DEPTH) continue;
    for (const sup of directSupertypes(node, world)) {
      if (seen.has(sup.key)) continue;
      seen.add(sup.key);
      result.push(sup);
      queue.push({ node: sup, depth: depth + 1 });
    }
  }
  return result;
}

interface EffectiveMethod {
  /** Where the endpoint jumps to and what controller/method name it displays. */
  owner: ClassRecord;
  method: Method;
  /** Where the JAX-RS annotations & constants come from (same as `owner`, or a supertype when inherited). */
  annotatedIn: ClassRecord;
  annotations: readonly Annotation[];
  params: readonly Param[];
  /** Whether the `@Path` literal offsets belong to `owner.source.path`. */
  ownAnnotations: boolean;
}

/** Effective methods of `rec`, including JAX-RS §3.6 inherited method annotations and non-overridden superclass methods. */
function effectiveMethodsOf(rec: ClassRecord, world: BuiltWorld): EffectiveMethod[] {
  const supers = supertypeChain(rec, world);
  const out: EffectiveMethod[] = [];
  const ownSigs = new Set<string>();
  for (const m of rec.cls.methods) {
    const sig = `${m.name}#${m.params.length}`;
    ownSigs.add(sig);
    if (hasAnyJaxrsMethodAnnotation(m, rec.source, world)) {
      out.push({
        owner: rec,
        method: m,
        annotatedIn: rec,
        annotations: m.annotations,
        params: m.params,
        ownAnnotations: true,
      });
      continue;
    }
    // JAX-RS §3.6: inherit annotations from the first superclass/interface method with the same signature.
    let inherited: EffectiveMethod | null = null;
    for (const sup of supers) {
      const superMethod = sup.cls.methods.find(
        (sm) =>
          sm.name === m.name &&
          sm.params.length === m.params.length &&
          hasAnyJaxrsMethodAnnotation(sm, sup.source, world),
      );
      if (superMethod) {
        inherited = {
          owner: rec,
          method: m,
          annotatedIn: sup,
          annotations: superMethod.annotations,
          params: superMethod.params,
          ownAnnotations: false,
        };
        break;
      }
    }
    if (inherited) out.push(inherited);
  }
  // Non-overridden concrete/abstract superclass methods, Java interface `default` methods (`sm.hasBody`),
  // and super-interface methods when `rec` itself is an interface.
  for (const sup of supers) {
    const isIface = sup.cls.kind === "interface";
    for (const sm of sup.cls.methods) {
      if (isIface && rec.cls.kind !== "interface" && !sm.hasBody) continue;
      const sig = `${sm.name}#${sm.params.length}`;
      if (ownSigs.has(sig) || !hasAnyJaxrsMethodAnnotation(sm, sup.source, world)) continue;
      ownSigs.add(sig);
      out.push({
        owner: sup,
        method: sm,
        annotatedIn: sup,
        annotations: sm.annotations,
        params: sm.params,
        ownAnnotations: true,
      });
    }
  }
  return out;
}

function classMediaType(rec: ClassRecord, name: "Consumes" | "Produces", world: BuiltWorld): string | null {
  const own = findWsRsAnnotation(rec.cls.annotations, rec.source.file, name);
  if (own) return firstMediaType(own, rec.constants);
  for (const sup of supertypeChain(rec, world)) {
    const inherited = findWsRsAnnotation(sup.cls.annotations, sup.source.file, name);
    if (inherited) return firstMediaType(inherited, sup.constants);
  }
  return null;
}

function classPathAnnotation(
  rec: ClassRecord,
  world: BuiltWorld,
): { ann: Annotation; inRec: ClassRecord; own: boolean } | null {
  const own = findWsRsAnnotation(rec.cls.annotations, rec.source.file, "Path");
  if (own) return { ann: own, inRec: rec, own: true };
  for (const sup of supertypeChain(rec, world)) {
    const inherited = findWsRsAnnotation(sup.cls.annotations, sup.source.file, "Path");
    if (inherited) return { ann: inherited, inRec: sup, own: false };
  }
  return null;
}

export function simpleTypeName(type: string): string {
  const clean = type
    .replace(/<[\s\S]*$/, "")
    .replace(/\?$/, "")
    .trim();
  return clean.slice(clean.lastIndexOf(".") + 1);
}

function extractParams(
  params: readonly Param[],
  httpMethod: string,
  file: SourceFile,
  c: Constants,
): { query: QueryParam[]; headers: { name: string; value: string }[]; bodyType: string | null } {
  const query: QueryParam[] = [];
  const headers: { name: string; value: string }[] = [];
  let bodyType: string | null = null;
  for (const p of params) {
    const qp = findWsRsAnnotation(p.annotations, file, "QueryParam");
    const hp = findWsRsAnnotation(p.annotations, file, "HeaderParam");
    const dv = findWsRsAnnotation(p.annotations, file, "DefaultValue");
    const defaultVal = dv ? c.string(dv.args.get("value")) : null;
    if (qp) {
      const name = c.string(qp.args.get("value")) || p.name;
      query.push({ name, value: defaultVal });
    } else if (hp) {
      const name = c.string(hp.args.get("value")) || p.name;
      headers.push({ name, value: defaultVal ?? `{{${name}}}` });
    } else if (
      !bodyType &&
      BODY_METHODS.has(httpMethod) &&
      !p.annotations.some((a) => PARAM_ANNOTATIONS.has(a.name)) &&
      p.type &&
      !CONTEXT_TYPES.has(simpleTypeName(p.type))
    ) {
      bodyType = p.type;
    }
  }
  return { query, headers, bodyType };
}

function isClientType(cls: ClassDecl): boolean {
  return cls.annotations.some((a) => CLIENT_ANNOTATIONS.has(a.name));
}

function isRootResourceCandidate(rec: ClassRecord): boolean {
  if (rec.cls.isAnnotation || rec.cls.isAbstract || isClientType(rec.cls)) return false;
  return rec.cls.kind === "class" || rec.cls.kind === "object" || rec.cls.kind === "record";
}

interface ResolvedEndpoint {
  /** Resource class that exposes this endpoint (root or sub-resource class). */
  resource: ClassRecord;
  /** File/method declaration where the handler lives. */
  owner: ClassRecord;
  method: Method;
  httpMethod: string;
  url: string;
  consumes: string | null;
  produces: string | null;
  query: QueryParam[];
  headers: { name: string; value: string }[];
  bodyType: string | null;
  /** Offsets of the method `@Path` string literal in `owner.source.path`. */
  urls: number[];
}

function traverseResource(
  rec: ClassRecord,
  basePath: string,
  world: BuiltWorld,
  visited: Set<string>,
  depth: number,
  out: ResolvedEndpoint[],
  onLocator?: (locator: Method, from: ClassRecord, targetName: string) => void,
): void {
  const classConsumes = classMediaType(rec, "Consumes", world);
  const classProduces = classMediaType(rec, "Produces", world);
  for (const eff of effectiveMethodsOf(rec, world)) {
    const file = eff.annotatedIn.source.file;
    const constants = eff.annotatedIn.constants;
    const pathAnn = findWsRsAnnotation(eff.annotations, file, "Path");
    const pathVal = readPathValue(pathAnn, constants);
    if (pathVal.present && pathVal.value === null) continue;
    const fullUrl = joinPaths(basePath, pathVal.value ? normalizeJaxrsPath(pathVal.value) : "");
    const verbs = httpMethodsOf(eff.annotations, eff.annotatedIn.source, world);
    if (verbs.length) {
      const methodConsumes = findWsRsAnnotation(eff.annotations, file, "Consumes");
      const methodProduces = findWsRsAnnotation(eff.annotations, file, "Produces");
      const consumes = methodConsumes ? firstMediaType(methodConsumes, constants) : classConsumes;
      const produces = methodProduces ? firstMediaType(methodProduces, constants) : classProduces;
      const urls = eff.ownAnnotations ? pathLiteralOffsets(pathAnn) : [];
      for (const httpMethod of verbs) {
        const { query, headers, bodyType } = extractParams(eff.params, httpMethod, file, constants);
        out.push({
          resource: rec,
          owner: eff.owner,
          method: eff.method,
          httpMethod,
          url: fullUrl,
          consumes,
          produces,
          query,
          headers,
          bodyType,
          urls,
        });
      }
      continue;
    }
    // Sub-resource locator: `@Path` without an HTTP method delegates to the returned class.
    if (pathVal.present && depth < MAX_SUBRESOURCE_DEPTH) {
      const targetName = locatorTargetType(eff.method.returnType);
      if (!targetName) continue;
      const target = resolveClassRef(targetName, eff.owner, world);
      if (!target) {
        onLocator?.(eff.method, eff.owner, targetName);
        continue;
      }
      if (visited.has(target.key) || isClientType(target.cls)) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(target.key);
      // JAX-RS §3.7.2: class-level `@Path` on a sub-resource class is ignored during sub-resource dispatch.
      traverseResource(target, fullUrl, world, nextVisited, depth + 1, out, onLocator);
    }
  }
}

function collectRootEntries(
  world: BuiltWorld,
  onLocator?: (locator: Method, from: ClassRecord, targetName: string) => void,
): { endpoints: ResolvedEndpoint[]; rootPaths: Map<string, { paths: string[]; urls: number[] }> } {
  const endpoints: ResolvedEndpoint[] = [];
  const rootPaths = new Map<string, { paths: string[]; urls: number[] }>();
  const implemented = new Set<string>();

  const visitRoot = (rec: ClassRecord) => {
    const classPath = classPathAnnotation(rec, world);
    if (!classPath) return;
    const val = readPathValue(classPath.ann, classPath.inRec.constants);
    if (val.value === null) return;
    const bucket = `${rec.source.module}\0${rec.source.isTest ? "1" : "0"}`;
    const prefix = world.modulePrefix.get(bucket) ?? "";
    const basePath = joinPaths(prefix, normalizeJaxrsPath(val.value));
    const before = endpoints.length;
    traverseResource(rec, basePath, world, new Set([rec.key]), 0, endpoints, onLocator);
    if (rec.cls.kind !== "interface" || endpoints.length > before) {
      rootPaths.set(rec.key, {
        paths: [basePath],
        urls: classPath.own ? pathLiteralOffsets(classPath.ann) : [],
      });
    }
  };

  // Concrete resource classes first; mark every supertype they implement so interfaces aren't duplicated
  // (a test stub under `src/test/` must never suppress a production interface).
  for (const rec of world.classes) {
    if (!isRootResourceCandidate(rec)) continue;
    if (classPathAnnotation(rec, world)) {
      for (const sup of supertypeChain(rec, world)) {
        if (!rec.source.isTest || sup.source.isTest) implemented.add(sup.key);
      }
    }
    visitRoot(rec);
  }
  // Unimplemented JAX-RS interfaces (e.g. OpenAPI-generated `*Api` whose impl has no `ws.rs` import).
  for (const rec of world.classes) {
    if (rec.cls.kind !== "interface" || rec.cls.isAnnotation || isClientType(rec.cls) || implemented.has(rec.key))
      continue;
    visitRoot(rec);
  }
  return { endpoints, rootPaths };
}

function collectResolved(
  sources: readonly JaxrsSource[],
  options: JaxrsIndexOptions = {},
): { world: BuiltWorld; endpoints: ResolvedEndpoint[]; rootPaths: Map<string, { paths: string[]; urls: number[] }> } {
  const world = buildWorld(sources, options);
  const { endpoints, rootPaths } = collectRootEntries(world);
  return { world, endpoints, rootPaths };
}

/** Sub-resource return types that were not present in `sources` (e.g. files using only custom `@HttpMethod`). */
export function unresolvedLocatorTypes(
  sources: readonly JaxrsSource[],
  options: JaxrsIndexOptions = {},
): { from: SourceFile; path: string; module: string; typeName: string }[] {
  const world = buildWorld(sources, options);
  const missing: { from: SourceFile; path: string; module: string; typeName: string }[] = [];
  const seen = new Set<string>();
  collectRootEntries(world, (_locator, from, targetName) => {
    const key = `${from.source.module}\0${targetName}`;
    if (seen.has(key)) return;
    seen.add(key);
    missing.push({
      from: from.source.file,
      path: from.source.path,
      module: from.source.module,
      typeName: targetName,
    });
  });
  return missing;
}

/** Simple names of custom `@HttpMethod` meta-annotations declared across `sources`. */
export function customHttpMethodNames(sources: readonly JaxrsSource[]): Set<string> {
  const out = new Set<string>();
  const world = buildWorld(sources);
  for (const name of world.customBySimple.keys()) out.add(name);
  return out;
}

/** All JAX-RS routes across `sources`, for Search Everywhere, Endpoints window and `.http` completion. */
export function jaxrsRoutes(sources: readonly JaxrsSource[], options: JaxrsIndexOptions = {}): JaxrsRoute[] {
  const { endpoints } = collectResolved(sources, options);
  const lineCache = new Map<string, number[]>();
  const seen = new Set<string>();
  const out: JaxrsRoute[] = [];
  for (const ep of endpoints) {
    const src = ep.owner.source;
    let starts = lineCache.get(src.path);
    if (!starts) {
      starts = lineStarts(src.text);
      lineCache.set(src.path, starts);
    }
    const at = lineCol(starts, ep.method.nameStart);
    const dedup = `${ep.httpMethod}\0${ep.url}\0${src.path}\0${at.line}\0${ep.resource.cls.name}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({
      method: ep.httpMethod,
      url: ep.url,
      framework: "JAX-RS",
      controller: ep.resource.cls.name,
      methodName: ep.method.name,
      path: src.path,
      rel: src.rel,
      line: at.line,
      col: at.col,
    });
  }
  return out;
}

/**
 * Editor `Controller` descriptors for `targetPath` within `sources`, carrying full resolved
 * paths (`@ApplicationPath`, Quarkus prefix, parent sub-resource locator paths), `@Consumes` /
 * `@Produces`, query/header parameters, entity body types and `@Path` literal offsets.
 */
export function jaxrsControllersInSources(
  targetPath: string,
  sources: readonly JaxrsSource[],
  options: JaxrsIndexOptions = {},
): Controller[] {
  const { world, endpoints, rootPaths } = collectResolved(sources, options);
  const fileClasses = world.classes.filter((r) => r.source.path === targetPath);
  if (!fileClasses.length) return [];

  // Group resolved endpoints declared in `targetPath` by `(ownerClassKey, methodStart, httpMethod)`.
  const byClass = new Map<string, Map<string, Endpoint>>();
  for (const ep of endpoints) {
    if (ep.owner.source.path !== targetPath) continue;
    let methods = byClass.get(ep.owner.key);
    if (!methods) {
      methods = new Map();
      byClass.set(ep.owner.key, methods);
    }
    const mKey = `${ep.method.nameStart}:${ep.httpMethod}`;
    const existing = methods.get(mKey);
    if (existing) {
      if (!existing.paths.includes(ep.url)) existing.paths.push(ep.url);
    } else {
      methods.set(mKey, {
        framework: "JAX-RS",
        className: ep.owner.cls.name,
        methodName: ep.method.name,
        offset: ep.method.nameStart,
        range: { from: ep.method.start, to: ep.method.end },
        classOffset: ep.owner.cls.nameStart,
        httpMethod: ep.httpMethod,
        paths: [ep.url],
        query: ep.query,
        headers: ep.headers,
        consumes: ep.consumes,
        produces: ep.produces,
        bodyType: ep.bodyType,
        urls: ep.urls,
      });
    }
  }

  const out: Controller[] = [];
  for (const rec of fileClasses) {
    const root = rootPaths.get(rec.key);
    const eps = [...(byClass.get(rec.key)?.values() ?? [])];
    if (!root && !eps.length) continue;
    out.push({
      name: rec.cls.name,
      offset: rec.cls.nameStart,
      range: { from: rec.cls.start, to: rec.cls.end },
      endpoints: eps,
      paths: root?.paths ?? [],
      urls: root?.urls ?? [],
    });
  }
  return out;
}

/** Single-file JAX-RS fallback (e.g. detached editor or unit test without a project). */
export function jaxrsControllers(text: string, external?: (file: SourceFile) => ExternalConstant): Controller[] {
  if (!text.includes("jakarta.ws.rs") && !text.includes("javax.ws.rs")) return [];
  const file = parseSource(text);
  const path = "<memory>";
  return jaxrsControllersInSources(path, [{ path, rel: path, module: "", isTest: false, text, file }], { external });
}

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

export function lineCol(starts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, col: offset - starts[lo]! };
}
