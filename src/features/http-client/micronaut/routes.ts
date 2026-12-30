/**
 * Micronaut routes (`io.micronaut.http.annotation`) of Java / Kotlin sources: the `@Get`, `@Post`…
 * methods of `@Controller` classes, their own or inherited from an interface or base class.
 */
import {
  buildWorld,
  lineCol,
  lineStarts,
  simpleTypeName,
  supertypeChain,
  type BuiltWorld,
  type ClassRecord,
  type JaxrsSource,
} from "../jaxrs/routes";
import { joinPaths, type Controller, type Endpoint, type ExternalConstant } from "../spring/endpoints";
import { resolveConfigValue } from "../spring/request";
import type { Annotation, Expr, Method, SourceFile } from "../spring/source";
import type { EndpointEntry } from "@/workbench/contributions";

const PACKAGE = "io.micronaut.http.annotation";

const HTTP_METHODS: Record<string, string> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Delete: "DELETE",
  Patch: "PATCH",
  Head: "HEAD",
  Options: "OPTIONS",
  Trace: "TRACE",
};
/** Methods whose request body Micronaut doesn't read. */
const BODILESS = new Set(["GET", "HEAD", "TRACE"]);
const COLLECTED = new Set(["Map", "HttpHeaders", "HttpParameters", "ConvertibleMultiValues", "ConvertibleValues"]);

/** `io.micronaut.http.MediaType`. */
const MEDIA_TYPES: Record<string, string> = {
  ALL: "*/*",
  APPLICATION_ATOM_XML: "application/atom+xml",
  APPLICATION_FORM_URLENCODED: "application/x-www-form-urlencoded",
  APPLICATION_GRAPHQL: "application/graphql",
  APPLICATION_GZIP: "application/gzip",
  APPLICATION_HAL_JSON: "application/hal+json",
  APPLICATION_HAL_XML: "application/hal+xml",
  APPLICATION_JSON: "application/json",
  APPLICATION_JSON_FEED: "application/feed+json",
  APPLICATION_JSON_MERGE_PATCH: "application/merge-patch+json",
  APPLICATION_JSON_PATCH: "application/json-patch+json",
  APPLICATION_JSON_PROBLEM: "application/problem+json",
  APPLICATION_JSON_SCHEMA: "application/schema+json",
  APPLICATION_JSON_STREAM: "application/x-json-stream",
  APPLICATION_OCTET_STREAM: "application/octet-stream",
  APPLICATION_PDF: "application/pdf",
  APPLICATION_TOML: "application/toml",
  APPLICATION_VND_ERROR: "application/vnd.error+json",
  APPLICATION_XHTML: "application/xhtml+xml",
  APPLICATION_XML: "application/xml",
  APPLICATION_YAML: "application/x-yaml",
  APPLICATION_ZIP: "application/zip",
  IMAGE_GIF: "image/gif",
  IMAGE_JPEG: "image/jpeg",
  IMAGE_PNG: "image/png",
  IMAGE_SVG: "image/svg+xml",
  IMAGE_WEBP: "image/webp",
  MICROSOFT_EXCEL: "application/vnd.ms-excel",
  MICROSOFT_EXCEL_OPEN_XML: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  MULTIPART_FORM_DATA: "multipart/form-data",
  TEXT_CSS: "text/css",
  TEXT_CSV: "text/csv",
  TEXT_EVENT_STREAM: "text/event-stream",
  TEXT_HTML: "text/html",
  TEXT_JAVASCRIPT: "text/javascript",
  TEXT_JSON: "text/json",
  TEXT_MARKDOWN: "text/markdown",
  TEXT_PLAIN: "text/plain",
  TEXT_XML: "text/xml",
};

export type MicronautConstants = (file: SourceFile) => ExternalConstant;

export function mayHaveMicronautControllers(text: string): boolean {
  return text.includes(PACKAGE);
}

/** `ann` as `io.micronaut.http.annotation.<name>`: Spring and Retrofit annotations share the simple names. */
function isMicronaut(ann: Annotation, file: SourceFile): boolean {
  if (ann.qualifiedName) return ann.qualifiedName === `${PACKAGE}.${ann.name}`;
  const explicit = file.imports.filter((imp) => imp.endsWith(`.${ann.name}`));
  return explicit.length ? explicit.includes(`${PACKAGE}.${ann.name}`) : file.imports.includes(`${PACKAGE}.*`);
}

/** Constants of Micronaut's `MediaType` and `HttpHeaders`, also statically imported, then the project's. */
function withLibraryConstants(external?: MicronautConstants): MicronautConstants {
  return (file) => {
    const project = external?.(file);
    const isOf = (owner: string, qualifier: string | undefined, name: string) =>
      qualifier
        ? qualifier === owner
        : [name, "*"].some((member) => file.imports.includes(`io.micronaut.http.${owner}.${member}`));
    return (qualifier, name) => {
      if (isOf("MediaType", qualifier, name) && Object.hasOwn(MEDIA_TYPES, name)) return MEDIA_TYPES[name]!;
      const own = project?.(qualifier, name);
      if (own != null) return own;
      // `CONTENT_TYPE` is "Content-Type".
      return isOf("HttpHeaders", qualifier, name) && /^[A-Z][A-Z0-9_]*$/.test(name)
        ? name
            .toLowerCase()
            .replace(/_/g, "-")
            .replace(/\b[a-z]/g, (c) => c.toUpperCase())
        : null;
    };
  };
}

const find = (annotations: readonly Annotation[], file: SourceFile, name: string) =>
  annotations.find((a) => a.name === name && isMicronaut(a, file));

/** The mapping of `method`: Micronaut takes the first one when there are several. */
function mappingOf(method: Method, file: SourceFile): Annotation | undefined {
  return method.annotations.find(
    (a) => (Object.hasOwn(HTTP_METHODS, a.name) || a.name === "CustomHttpMethod") && isMicronaut(a, file),
  );
}

/**
 * A URI template (RFC 6570) as a path: `{id:[0-9]+}` and `{+id}` → `{id}`, `{/id}` → `/{id}`,
 * and the variables of `{?max,offset}`, which are query parameters.
 */
export function readUriTemplate(raw: string): { path: string; variables: string[]; query: string[] } {
  const variables: string[] = [];
  const query: string[] = [];
  let path = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "{") {
      path += raw[i];
      continue;
    }
    let end = i;
    for (let depth = 0; end < raw.length; end++) {
      if (raw[end] === "{") depth++;
      else if (raw[end] === "}" && --depth === 0) break;
    }
    // Unfinished, or a property placeholder without a default: as written.
    if (end === raw.length || raw[i - 1] === "$") {
      path += raw.slice(i, end + 1);
      i = end;
      continue;
    }
    const [, operator, list] = /^([+#./;?&]?)([\s\S]*)$/.exec(raw.slice(i + 1, end))!;
    i = end;
    // A pattern may hold commas and braces of its own, and ends the expression.
    const colon = list!.indexOf(":");
    const names = (colon < 0 ? list! : list!.slice(0, colon))
      .split(",")
      .map((name) => name.trim().replace(/\*$/, ""))
      .filter(Boolean);
    if (operator === "?" || operator === "&") query.push(...names);
    else if (operator !== "#") {
      variables.push(...names);
      const separator = operator === "/" || operator === "." ? operator : "";
      path += separator + names.map((name) => `{${name}}`).join(separator || ",");
    }
  }
  return { path, variables, query };
}

interface Mapping {
  /** Null when an argument can't be read: the route is unknown. */
  uris: string[] | null;
  /** Where each URI has its first string literal. */
  literals: number[];
}

/** `value` / `uri` and `uris` of a mapping (`/` when it has none), property placeholders replaced by their defaults. */
function readMapping(ann: Annotation, { constants }: ClassRecord): Mapping {
  const single = ann.args.get("uri") ?? ann.args.get("value");
  const args = [ann.args.get("uris"), single].filter((expr): expr is Expr => !!expr?.length);
  const uris: string[] = [];
  const literals: number[] = [];
  for (const expr of args) {
    const values = constants.strings(expr);
    if (!values.length) return { uris: null, literals: [] };
    uris.push(...values.map((value) => resolveConfigValue(value) ?? value));
    let first = true;
    for (const t of expr) {
      if (t.kind === "str" && first) literals.push(t.start);
      first = t.text === "," || (first && t.kind !== "str");
    }
  }
  return { uris: uris.length ? [...new Set(uris)] : ["/"], literals };
}

interface Route {
  controller: ClassRecord;
  /** The class that declares `method`: the controller, or a type it inherits the method from. */
  owner: ClassRecord;
  method: Method;
  endpoint: Endpoint;
}

interface Handler {
  owner: ClassRecord;
  method: Method;
  mapping: Annotation;
  /** Where the mapping is written: `owner`, or the type whose method this one overrides. */
  mapped: ClassRecord;
  declared: Method;
}

const PRIMITIVES: Record<string, string> = { int: "integer", char: "character" };
/** A type's simple name, the same for Java's `long` / `Long` and Kotlin's `Long?`. */
const comparable = (type: string) => {
  const name = simpleTypeName(type).toLowerCase();
  return PRIMITIVES[name] ?? name;
};

/** The type parameters a class declares: `ID` and `T` of `class Crud<ID, T extends Item<ID>>`. */
function typeParameters({ cls, source }: ClassRecord): Set<string> {
  const rest = source.text.slice(cls.nameStart + cls.name.length);
  const out = new Set<string>();
  if (!/^\s*</.test(rest)) return out;
  let depth = 0;
  let expected = false;
  for (const [token] of rest.matchAll(/[<>,]|[\w$]+/g)) {
    if (token === "<") expected = ++depth === 1;
    else if (token === ">") {
      if (--depth === 0) break;
    } else if (token === ",") expected ||= depth === 1;
    // Kotlin's variance comes first.
    else if (expected && token !== "in" && token !== "out") {
      out.add(token);
      expected = false;
    }
  }
  return out;
}

/** Whether `method` overrides `declared` of `type`, whose parameters may be of a type variable (`ID id`). */
function overrides(method: Method, declared: Method, type: ClassRecord): boolean {
  if (method.name !== declared.name || method.params.length !== declared.params.length) return false;
  const variables = typeParameters(type);
  return declared.params.every(
    (p, i) =>
      !p.type || variables.has(simpleTypeName(p.type)) || comparable(p.type) === comparable(method.params[i]!.type),
  );
}

/** The supertypes of `type` as Java picks a method from them: classes first, an interface before the ones it extends. */
function lineage(type: ClassRecord, world: BuiltWorld): ClassRecord[] {
  const chain = supertypeChain(type, world);
  const interfaces: ClassRecord[] = [];
  for (const next of chain.filter((t) => t.cls.kind === "interface")) {
    const extended = new Set(supertypeChain(next, world).map((t) => t.key));
    const at = interfaces.findIndex((t) => extended.has(t.key));
    interfaces.splice(at < 0 ? interfaces.length : at, 0, next);
  }
  return [...chain.filter((t) => t.cls.kind !== "interface"), ...interfaces];
}

function overridden(owner: ClassRecord, method: Method, world: BuiltWorld): Handler | null {
  for (const mapped of lineage(owner, world)) {
    for (const declared of mapped.cls.methods) {
      const mapping = overrides(method, declared, mapped) && mappingOf(declared, mapped.source.file);
      if (mapping) return { owner, method, mapping, mapped, declared };
    }
  }
  return null;
}

/** The mapped methods of a controller; an override takes the annotations of the method it overrides. */
function handlers(controller: ClassRecord, world: BuiltWorld): Handler[] {
  const out: Handler[] = [];
  const seen: Method[] = [];
  for (const owner of [controller, ...lineage(controller, world)]) {
    // An interface's abstract methods are served by the class that implements them.
    const candidates = owner.cls.methods.filter(
      (m) => (owner.cls.kind !== "interface" || m.hasBody) && !seen.some((s) => overrides(s, m, owner)),
    );
    for (const method of candidates) {
      const mapping = mappingOf(method, owner.source.file);
      const handler = mapping
        ? { owner, method, mapping, mapped: owner, declared: method }
        : overridden(owner, method, world);
      if (handler) out.push(handler);
    }
    seen.push(...candidates);
  }
  return out;
}

/** `contentType` → `content-type`: the header an `@Header` parameter without a name reads. */
const hyphenated = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

/** An annotation of the overriding declaration, else of the overridden one, with the class to read it in. */
function findEither(
  name: string,
  ...places: (readonly [readonly Annotation[] | undefined, ClassRecord])[]
): { ann: Annotation; text: (key: string) => string | null } | null {
  for (const [annotations, { source, constants }] of places) {
    const ann = annotations && find(annotations, source.file, name);
    if (ann) return { ann, text: (key) => constants.string(ann.args.get(key)) };
  }
  return null;
}

function readParams({ owner, method, mapped, declared }: Handler, variables: Set<string>, templateQuery: string[]) {
  const query: Endpoint["query"] = [];
  const headers: Endpoint["headers"] = [];
  let bodyType: string | null = null;
  for (const [i, p] of method.params.entries()) {
    const either = (name: string) =>
      findEither(name, [p.annotations, owner], [declared.params[i]?.annotations, mapped]);
    const value = either("QueryValue");
    const header = either("Header");
    const body = either("Body");
    if (body) {
      // `@Body("name")` is one property of the body.
      if (!body.ann.args.has("value")) bodyType = p.type || "Object";
    } else if (COLLECTED.has(simpleTypeName(p.type))) continue;
    else if (header) {
      const name = header.text("name") || header.text("value") || hyphenated(p.name);
      headers.push({ name, value: header.text("defaultValue") ?? `{{${name}}}` });
    } else if (value || templateQuery.includes(p.name)) {
      const name = value?.text("value") || p.name;
      if (!variables.has(name)) query.push({ name, value: value?.text("defaultValue") ?? null });
    }
  }
  for (const name of templateQuery) if (!query.some((q) => q.name === name)) query.push({ name, value: null });
  return { query, headers, bodyType };
}

/** The first media type a handler reads or writes: the method's, else its class's, the controller's or an inherited one. */
function mediaType(
  kind: "consumes" | "produces",
  handler: Handler,
  controller: ClassRecord,
  world: BuiltWorld,
): string | null {
  const { owner, method, mapping, mapped, declared } = handler;
  const annotation = kind === "consumes" ? "Consumes" : "Produces";
  const onMethod = findEither(annotation, [method.annotations, owner]);
  if (onMethod) return onMethod.text("value");
  const inMapping = mapping.args.get(kind) ?? mapping.args.get("processes");
  if (inMapping?.length) return mapped.constants.string(inMapping);
  const inherited = findEither(annotation, [declared.annotations, mapped], [owner.cls.annotations, owner]);
  if (inherited) return inherited.text("value");
  const own = findEither(annotation, [controller.cls.annotations, controller])?.text("value");
  return (
    own ??
    findEither("Controller", [controller.cls.annotations, controller])?.text(kind) ??
    findEither(
      annotation,
      ...supertypeChain(controller, world).map((type) => [type.cls.annotations, type] as const),
    )?.text("value") ??
    null
  );
}

/** An abstract `@Controller` can't be created: Micronaut answers its paths with an error. */
const isController = ({ cls, source }: ClassRecord) =>
  cls.kind !== "interface" &&
  !cls.isAnnotation &&
  !cls.isAbstract &&
  !!find(cls.annotations, source.file, "Controller");

function classMapping(controller: ClassRecord): { bases: string[]; literals: number[] } {
  const ann = find(controller.cls.annotations, controller.source.file, "Controller")!;
  const { uris, literals } = readMapping(ann, controller);
  return { bases: uris ?? [], literals };
}

function routesOf(controller: ClassRecord, world: BuiltWorld): Route[] {
  const { bases } = classMapping(controller);
  const out: Route[] = [];
  for (const handler of handlers(controller, world)) {
    const { owner, method, mapping, mapped } = handler;
    const { uris, literals } = readMapping(mapping, mapped);
    const httpMethod = HTTP_METHODS[mapping.name] ?? mapped.constants.string(mapping.args.get("method"));
    if (!uris || !bases.length || !httpMethod) continue;
    const templates = bases.flatMap((base) => {
      const outer = readUriTemplate(base);
      return uris.map((uri) => {
        // An empty URI is the method's name.
        const inner = readUriTemplate(uri || hyphenated(method.name));
        return {
          path: joinPaths(outer.path, inner.path),
          variables: [...outer.variables, ...inner.variables],
          query: [...outer.query, ...inner.query],
        };
      });
    });
    const variables = new Set(templates.flatMap((t) => t.variables));
    const templateQuery = [...new Set(templates.flatMap((t) => t.query))];
    out.push({
      controller,
      owner,
      method,
      endpoint: {
        framework: "Micronaut",
        className: owner.cls.name,
        methodName: method.name,
        offset: method.nameStart,
        range: { from: method.start, to: method.end },
        classOffset: owner.cls.nameStart,
        httpMethod,
        paths: [...new Set(templates.map((t) => t.path))],
        ...readParams(handler, variables, templateQuery),
        consumes: BODILESS.has(httpMethod) ? null : mediaType("consumes", handler, controller, world),
        produces: mediaType("produces", handler, controller, world),
        urls: mapped === owner ? literals : [],
      },
    });
  }
  return out;
}

const worldOf = (sources: readonly JaxrsSource[], external?: MicronautConstants) =>
  buildWorld(sources, { external: withLibraryConstants(external) });

/** Every route of the project's `sources`, for the Endpoints window, Search Everywhere and `.http` files. */
export function micronautRoutes(sources: readonly JaxrsSource[], external?: MicronautConstants): EndpointEntry[] {
  const world = worldOf(sources, external);
  const lines = new Map<string, number[]>();
  const out: EndpointEntry[] = [];
  for (const { controller, owner, method, endpoint } of world.classes
    .filter(isController)
    .flatMap((c) => routesOf(c, world))) {
    const { path, rel, text } = owner.source;
    let starts = lines.get(path);
    if (!starts) lines.set(path, (starts = lineStarts(text)));
    const at = lineCol(starts, method.nameStart);
    for (const url of endpoint.paths)
      out.push({
        method: endpoint.httpMethod,
        url,
        framework: "Micronaut",
        controller: controller.cls.name,
        methodName: method.name,
        path,
        rel,
        line: at.line,
        col: at.col,
      });
  }
  return out;
}

/** The classes of the source at `path` that are controllers, or that controllers inherit handlers from. */
export function micronautControllersIn(
  path: string,
  sources: readonly JaxrsSource[],
  external?: MicronautConstants,
): Controller[] {
  const world = worldOf(sources, external);
  const inFile = world.classes.filter((c) => c.source.path === path);
  if (!inFile.length) return [];
  const endpoints = new Map<string, Endpoint[]>(inFile.map((c) => [c.key, []]));
  const routes = world.classes.filter(isController).flatMap((c) => routesOf(c, world));
  const isOwn = (route: Route) => route.controller === route.owner;
  // A handler several controllers inherit has a path in each of them, its own class's first.
  for (const { owner, endpoint } of [...routes.filter(isOwn), ...routes.filter((route) => !isOwn(route))]) {
    const found = endpoints.get(owner.key);
    const same = found?.find((e) => e.offset === endpoint.offset);
    if (same) same.paths = [...new Set([...same.paths, ...endpoint.paths])];
    else found?.push(endpoint);
  }
  return inFile.flatMap((rec) => {
    const own = isController(rec) ? classMapping(rec) : null;
    const found = endpoints.get(rec.key)!;
    if (!own && !found.length) return [];
    return [
      {
        name: rec.cls.name,
        offset: rec.cls.nameStart,
        range: { from: rec.cls.start, to: rec.cls.end },
        endpoints: found,
        paths: own?.bases.map((base) => joinPaths(readUriTemplate(base).path, "")) ?? [],
        urls: own?.literals ?? [],
      },
    ];
  });
}
