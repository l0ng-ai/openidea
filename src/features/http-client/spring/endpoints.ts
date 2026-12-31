/**
 * Spring Web request mappings of a Java / Kotlin source: `@RequestMapping` /
 * `@GetMapping`… methods of `@RestController` / `@Controller` classes, with
 * the class-level mapping applied. Constants are resolved within the file, and
 * through an {@link ExternalConstant} in other classes (`constants.ts`).
 */
import {
  allClasses,
  parseSource,
  type Annotation,
  type ClassDecl,
  type Expr,
  type Param,
  type SourceFile,
  type Tok,
} from "./source";

export interface QueryParam {
  name: string;
  /** Required mapping value or `defaultValue`, if any. */
  value: string | null;
}

export interface Endpoint {
  framework: "Spring" | "JAX-RS" | "Micronaut";
  className: string;
  methodName: string;
  /** Offset of the method name (gutter line). */
  offset: number;
  /** The method declaration, annotations included. */
  range: { from: number; to: number };
  /** Offset of the controller class name. */
  classOffset: number;
  httpMethod: string;
  /** Class × method paths (`/` joined, `{var}` kept), first one first. */
  paths: string[];
  query: QueryParam[];
  headers: { name: string; value: string }[];
  /** `consumes` (first). */
  consumes: string | null;
  /** `produces` (first). */
  produces: string | null;
  /** `@RequestBody` parameter type as written, if any. */
  bodyType: string | null;
  /** Offsets of the method mapping's path string literals. */
  urls: number[];
}

export interface Controller {
  name: string;
  offset: number;
  /** The class declaration, annotations included. */
  range: { from: number; to: number };
  endpoints: Endpoint[];
  /** The class-level mapping's paths. */
  paths: string[];
  /** Offsets of the class-level mapping's path string literals. */
  urls: number[];
}

const SHORTCUTS: Record<string, string> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
};

const CONTROLLER = new Set(["RestController", "Controller"]);

const MEDIA_TYPES: Record<string, string> = {
  ALL: "*/*",
  APPLICATION_JSON: "application/json",
  APPLICATION_JSON_UTF8: "application/json;charset=UTF-8",
  APPLICATION_XML: "application/xml",
  APPLICATION_ATOM_XML: "application/atom+xml",
  APPLICATION_FORM_URLENCODED: "application/x-www-form-urlencoded",
  APPLICATION_OCTET_STREAM: "application/octet-stream",
  APPLICATION_PDF: "application/pdf",
  APPLICATION_PROBLEM_JSON: "application/problem+json",
  APPLICATION_PROBLEM_XML: "application/problem+xml",
  APPLICATION_NDJSON: "application/x-ndjson",
  APPLICATION_STREAM_JSON: "application/stream+json",
  APPLICATION_CBOR: "application/cbor",
  APPLICATION_GRAPHQL_RESPONSE: "application/graphql-response+json",
  IMAGE_GIF: "image/gif",
  IMAGE_JPEG: "image/jpeg",
  IMAGE_PNG: "image/png",
  MULTIPART_FORM_DATA: "multipart/form-data",
  MULTIPART_MIXED: "multipart/mixed",
  TEXT_EVENT_STREAM: "text/event-stream",
  TEXT_HTML: "text/html",
  TEXT_MARKDOWN: "text/markdown",
  TEXT_PLAIN: "text/plain",
  TEXT_XML: "text/xml",
};

/** The value of constant `name` of another class (`qualifier`, or an inherited / statically imported one when absent). */
export type ExternalConstant = (qualifier: string | undefined, name: string) => string | null;

/** RequestMapping attributes a composed route annotation may forward. */
const REQUEST_MAPPING_ATTRIBUTES = new Set([
  "name",
  "value",
  "path",
  "method",
  "params",
  "headers",
  "consumes",
  "produces",
]);

/** What a custom annotation composed from `@RequestMapping` / `@GetMapping` says. */
export interface ComposedMapping {
  /** The meta annotation's simple name (`RequestMapping`, `GetMapping`, …). */
  name: string;
  /** HTTP method fixed by a shortcut meta annotation, else null. */
  method: string | null;
  /** Custom annotation attribute name → RequestMapping attribute name. */
  attributes: ReadonlyMap<string, string>;
  /** Defaults of mapped attributes, evaluated from the annotation declaration. */
  defaults: ReadonlyMap<string, readonly string[]>;
}

/** Resolves a custom annotation's composition from its declaration, whether in source or a jar. */
export type MetaResolver = (file: SourceFile, annotation: Annotation) => ComposedMapping | null;

/** Simple class name of a class literal (`RequestMapping.class` → `RequestMapping`). */
function classLiteralSimple(expr: Expr | undefined): string | null {
  if (!expr?.length) return null;
  const ids = expr.filter((t) => t.kind === "id" && t.text !== "class").map((t) => t.text);
  const simple = ids[ids.length - 1];
  if (!simple) return null;
  if (expr.some((t) => t.kind !== "id" && !(t.kind === "p" && t.text === "."))) return null;
  return simple;
}

/** `@AliasFor` arguments: target annotation simple name and aliased attribute. */
function aliasFor(annotation: Annotation, c: Constants): { target: string | null; attribute: string | null } {
  const target = classLiteralSimple(annotation.args.get("annotation"));
  const attribute = c.string(annotation.args.get("attribute")) ?? c.string(annotation.args.get("value"));
  return { target, attribute };
}

/**
 * Reads an annotation declaration's `@RequestMapping` meta-annotation and its `@AliasFor`
 * attribute mappings, including defaults (`method() default RequestMethod.POST`).
 */
export function composedMapping(cls: ClassDecl, c: Constants): ComposedMapping | null {
  const meta = cls.annotations.find((a) => a.name === "RequestMapping" || a.name in SHORTCUTS);
  if (!meta) return null;
  const name = meta.name;
  const direct = new Map<string, string>();
  const intra = new Map<string, string>();
  const canonical = new Map<string, string>();
  for (const member of cls.methods) {
    const alias = member.annotations.find((a) => a.name === "AliasFor");
    if (!alias) {
      if (REQUEST_MAPPING_ATTRIBUTES.has(member.name)) canonical.set(member.name, member.name);
      continue;
    }
    const info = aliasFor(alias, c);
    const attribute = info.attribute || member.name;
    if (info.target && (info.target === name || info.target === "RequestMapping")) {
      direct.set(member.name, attribute);
    } else if (!info.target || info.target === "AliasFor" || info.target === "Annotation") {
      intra.set(member.name, attribute);
    } else {
      continue;
    }
  }
  for (const member of cls.methods) {
    let attr = direct.get(member.name);
    if (!attr && intra.has(member.name)) {
      const seen = new Set([member.name]);
      let next: string | undefined = intra.get(member.name);
      while (next && !seen.has(next)) {
        seen.add(next);
        attr = direct.get(next);
        if (attr) break;
        next = intra.get(next);
      }
    }
    if (!attr && REQUEST_MAPPING_ATTRIBUTES.has(member.name)) attr = member.name;
    if (attr && REQUEST_MAPPING_ATTRIBUTES.has(attr)) canonical.set(member.name, attr);
  }
  const attributes = new Map<string, string>();
  for (const [source, target] of canonical) attributes.set(source, target);
  const defaults = new Map<string, readonly string[]>();
  const metaMethod = meta.args.get("method");
  if (metaMethod) {
    const values = c.strings(metaMethod, true);
    if (values.length) defaults.set("method", values);
  }
  for (const member of cls.methods) {
    const target = canonical.get(member.name);
    const expr = member.defaultValue;
    if (!target || !expr || defaults.has(target)) continue;
    const values = target === "method" ? c.strings(expr, true) : c.strings(expr);
    if (values.length) defaults.set(target, values);
    else if (expr[0]?.kind === "p" && (expr[0].text === "{" || expr[0].text === "[")) defaults.set(target, []);
  }
  return { name, method: SHORTCUTS[name] ?? null, attributes, defaults };
}

function valuesExpr(values: readonly string[]): Expr | null {
  if (!values.length) return null;
  if (values.length === 1) return [literal(values[0]!)];
  return [punct("{"), ...values.flatMap((v, i) => (i ? [punct(","), literal(v)] : [literal(v)])), punct("}")];
}

function composedUsage(ann: Annotation, meta: ComposedMapping): Annotation {
  const args = new Map<string, Expr>();
  for (const [key, expr] of ann.args) {
    const target = meta.attributes.get(key);
    if (target && REQUEST_MAPPING_ATTRIBUTES.has(target) && !args.has(target)) args.set(target, expr);
  }
  for (const [target, values] of meta.defaults) {
    if (args.has(target)) continue;
    const expr = valuesExpr(values);
    if (expr) args.set(target, expr);
  }
  return { name: meta.name, args };
}

function ownMetaResolver(file: SourceFile, c: Constants): MetaResolver {
  const declarations = new Map(
    allClasses(file)
      .filter((cls) => cls.isAnnotation)
      .map((cls) => [cls.name, cls]),
  );
  return (_file, ann) => {
    const cls = declarations.get(ann.name);
    return cls ? composedMapping(cls, c) : null;
  };
}

/** Evaluates string-valued annotation arguments within one file. */
export class Constants {
  private readonly fields = new Map<string, Expr>();
  private readonly classes: Set<string>;
  constructor(
    file: SourceFile,
    private readonly external?: ExternalConstant,
  ) {
    const classes = allClasses(file);
    for (const f of [...file.fields, ...classes.flatMap((c) => c.fields)])
      if (f.init && !this.fields.has(f.name)) this.fields.set(f.name, f.init);
    this.classes = new Set(classes.map((c) => c.name));
  }

  /** The value of this file's constant `name`. */
  named(name: string): string | null {
    const init = this.fields.get(name);
    return init ? this.value(init, false, new Set([name])) : null;
  }

  /** Every element of an array (`{a, b}`, `[a, b]`, `arrayOf(a, b)`) or the single value; unresolvable ones dropped. */
  strings(expr: Expr | undefined, enums = false): string[] {
    if (!expr?.length) return [];
    return elements(expr)
      .map((e) => this.value(e, enums, new Set()))
      .filter((v): v is string => v !== null);
  }

  string(expr: Expr | undefined, enums = false): string | null {
    return this.strings(expr, enums)[0] ?? null;
  }

  private value(expr: Expr, enums: boolean, seen: Set<string>): string | null {
    let out = "";
    for (const part of splitPlus(expr)) {
      const v = this.part(part, enums, seen);
      if (v === null) return null;
      out += v;
    }
    return out;
  }

  private part(part: Expr, enums: boolean, seen: Set<string>): string | null {
    // Kotlin templates of constants; other `${…}` are property placeholders, kept.
    if (part.length === 1 && part[0]!.kind === "str")
      return (part[0]!.value ?? "").replace(
        /\$\{(\w+)\}|\$([A-Za-z_]\w*)/g,
        (m, a: string | undefined, b: string | undefined) => {
          const name = (a ?? b)!;
          const init = seen.has(name) ? undefined : this.fields.get(name);
          if (init) return this.value(init, false, new Set([...seen, name])) ?? m;
          return seen.has(name) ? m : (this.external?.(undefined, name) ?? m);
        },
      );
    if (part.length === 1 && part[0]!.kind === "num") return part[0]!.text;
    if (part[0]?.text === "(" && part[part.length - 1]?.text === ")") return this.value(part.slice(1, -1), enums, seen);
    // `NAME`, `Paths.NAME`, `MediaType.APPLICATION_JSON_VALUE`, `RequestMethod.GET`.
    if (!part.every((t, i) => (i % 2 ? t.kind === "p" && t.text === "." : t.kind === "id"))) return null;
    const names = part.filter((t) => t.kind === "id").map((t) => t.text);
    const last = names[names.length - 1]!;
    const qualifier = names[names.length - 2];
    if (qualifier === "MediaType")
      return MEDIA_TYPES[last.replace(/_VALUE$/, "")] ?? this.external?.(qualifier, last) ?? null;
    // `Other.NAME` of a class declared elsewhere.
    if (qualifier && !this.classes.has(qualifier)) {
      const v = this.external?.(qualifier, last);
      if (v != null) return v;
    }
    const init = this.fields.get(last);
    if (init && !seen.has(last)) return this.value(init, enums, new Set([...seen, last]));
    if (!qualifier && !enums) {
      const v = this.external?.(undefined, last);
      if (v != null) return v;
    }
    return enums ? last : null;
  }
}

/** The elements of an array expression, else the expression itself. */
function elements(expr: Expr): Expr[] {
  const first = expr[0]!;
  if (first.kind === "p" && (first.text === "{" || first.text === "[")) return splitTop(expr.slice(1, -1));
  if (first.kind === "id" && /^(arrayOf|listOf|setOf)$/.test(first.text) && expr[1]?.text === "(")
    return splitTop(expr.slice(2, -1));
  return [expr];
}

function splitTop(expr: Expr): Expr[] {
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

function splitPlus(expr: Expr): Expr[] {
  const parts: Expr[] = [];
  let cur: Expr = [];
  let depth = 0;
  for (const t of expr) {
    if (t.kind === "p" && "([{".includes(t.text)) depth++;
    if (t.kind === "p" && ")]}".includes(t.text)) depth--;
    if (depth === 0 && t.kind === "p" && t.text === "+") {
      parts.push(cur);
      cur = [];
    } else cur.push(t);
  }
  parts.push(cur);
  return parts;
}

function mapping(
  annotations: Annotation[],
  file: SourceFile,
  meta?: MetaResolver,
): { ann: Annotation; method: string | null } | null {
  for (const ann of annotations) {
    if (SHORTCUTS[ann.name]) return { ann, method: SHORTCUTS[ann.name]! };
    if (ann.name === "RequestMapping") return { ann, method: null };
    const composed = meta?.(file, ann);
    if (composed) return { ann: composedUsage(ann, composed), method: composed.method };
  }
  return null;
}

function mappingPaths(ann: Annotation | undefined, c: Constants): string[] {
  if (!ann) return [];
  return c.strings(ann.args.get("path") ?? ann.args.get("value"));
}

/** Where each path of the mapping starts its first string literal (none for a bare constant). */
function pathLiterals(ann: Annotation | undefined): number[] {
  const expr = ann?.args.get("path") ?? ann?.args.get("value");
  if (!expr?.length) return [];
  // `end > start`: arguments copied from an interface in another file have no position.
  return elements(expr).flatMap((e) => e.find((t) => t.kind === "str" && t.end > t.start)?.start ?? []);
}

export function joinPaths(base: string, path: string): string {
  const joined = `/${base}/${path}`.replace(/\/{2,}/g, "/");
  return joined.length > 1 ? joined.replace(/\/$/, "") : "/";
}

// Spring 6 matches a trailing slash literally. An empty method mapping keeps the class path.
function springPath(base: string, path: string): string {
  const joined = joinPaths(base, path);
  return joined !== "/" && (path || base).endsWith("/") ? `${joined}/` : joined;
}

function annotation(p: Param, name: string): Annotation | undefined {
  return p.annotations.find((a) => a.name === name);
}

/** Unnamed `@RequestParam` maps and `@RequestHeader` maps collect all values. */
const isMap = (type: string) =>
  /^(java\.util\.)?(Map|HashMap)\b/.test(type) ||
  /^(org\.springframework\.util\.)?(Linked)?MultiValueMap\b/.test(type) ||
  /^(org\.springframework\.http\.)?HttpHeaders\b/.test(type);

/** Only `!name` requires absence. Any "!" or "=" after the first "=" belongs to the value. */
function condition(cond: string): { name: string; value?: string; negated?: boolean } {
  const at = cond.indexOf("=");
  if (at < 0) {
    const name = cond.trim();
    return name.startsWith("!") ? { name: name.slice(1), negated: true } : { name };
  }
  const name = cond.slice(0, at).trim();
  const value = cond.slice(at + 1).trim();
  return name.endsWith("!") ? { name: name.slice(0, -1).trimEnd(), value, negated: true } : { name, value };
}

function endpoint(
  cls: ClassDecl,
  method: ClassDecl["methods"][number],
  c: Constants,
  file: SourceFile,
  meta: MetaResolver,
): Endpoint | null {
  const m = mapping(method.annotations, file, meta);
  if (!m) return null;
  const classMapping = cls.annotations.find((a) => a.name === "RequestMapping");
  const httpMethod =
    m.method ??
    c.string(m.ann.args.get("method"), true) ??
    (classMapping && c.string(classMapping.args.get("method"), true)) ??
    "GET";
  const bases = mappingPaths(classMapping, c);
  const own = mappingPaths(m.ann, c);
  const paths: string[] = [];
  for (const b of bases.length ? bases : [""]) for (const p of own.length ? own : [""]) paths.push(springPath(b, p));

  let query: QueryParam[] = [];
  let headers: { name: string; value: string }[] = [];
  let bodyType: string | null = null;
  for (const p of method.params) {
    const rp = annotation(p, "RequestParam");
    const rh = annotation(p, "RequestHeader");
    if (rp) {
      const name = c.string(rp.args.get("value")) || c.string(rp.args.get("name"));
      if (isMap(p.type) && !name?.trim()) continue;
      query.push({ name: name || p.name, value: c.string(rp.args.get("defaultValue")) });
    } else if (rh && !isMap(p.type)) {
      const name = c.string(rh.args.get("value")) || c.string(rh.args.get("name")) || p.name;
      headers.push({ name, value: c.string(rh.args.get("defaultValue")) ?? `{{${name}}}` });
    } else if (annotation(p, "RequestBody")) bodyType = p.type || "Object";
  }
  // Spring matches the incoming request before applying defaults. Drop forbidden defaults
  // first so a separate presence condition can still supply a placeholder.
  const conditions = (key: string) => {
    const all = [...c.strings(classMapping?.args.get(key)), ...c.strings(m.ann.args.get(key))].map(condition);
    return [...all.filter((item) => item.negated), ...all.filter((item) => !item.negated)];
  };
  for (const { name, value, negated } of conditions("params")) {
    if (!name) continue;
    if (negated) {
      query = query.filter((q) => q.name !== name || (value !== undefined && q.value !== value));
      continue;
    }
    const param = query.find((q) => q.name === name);
    if (!param) query.push({ name, value: value ?? null });
    else if (value !== undefined) param.value = value;
  }
  for (const { name, value, negated } of conditions("headers")) {
    if (!name) continue;
    const key = name.toLowerCase();
    // Spring handles media types separately and ignores their name-only conditions.
    if (value === undefined && (key === "accept" || key === "content-type")) continue;
    if (negated) {
      headers = headers.filter((h) => h.name.toLowerCase() !== key || (value !== undefined && h.value !== value));
      continue;
    }
    const header = headers.find((h) => h.name.toLowerCase() === key);
    if (!header) headers.push({ name, value: value ?? `{{${name}}}` });
    else if (value !== undefined) header.value = value;
  }
  const first = (key: string) =>
    c.string(m.ann.args.get(key)) ?? (classMapping && c.string(classMapping.args.get(key))) ?? null;
  return {
    framework: "Spring",
    className: cls.name,
    methodName: method.name,
    offset: method.nameStart,
    range: { from: method.start, to: method.end },
    classOffset: cls.nameStart,
    httpMethod: httpMethod.toUpperCase(),
    paths,
    query,
    headers,
    consumes: first("consumes"),
    produces: first("produces"),
    bodyType,
    urls: pathLiterals(m.ann),
  };
}

/** Interfaces whose methods carry request mappings (an OpenAPI-generated `OwnersApi`), by simple name. */
export type MappedInterfaces = ReadonlyMap<string, { cls: ClassDecl; constants: Constants }>;

/** The interfaces of `files` that declare request mappings, for [`controllersOf`] to inherit from. */
export function mappedInterfaces(
  files: readonly SourceFile[],
  external?: (file: SourceFile) => ExternalConstant,
  metaResolver?: MetaResolver,
): Map<string, { cls: ClassDecl; constants: Constants }> {
  const out = new Map<string, { cls: ClassDecl; constants: Constants }>();
  for (const file of files) {
    let constants: Constants | undefined;
    for (const cls of allClasses(file)) {
      if (cls.kind !== "interface" || cls.isAnnotation) continue;
      const own = (constants ??= new Constants(file, external?.(file)));
      const meta = metaResolver ?? ownMetaResolver(file, own);
      if (cls.methods.some((m) => mapping(m.annotations, file, meta))) out.set(cls.name, { cls, constants: own });
    }
  }
  return out;
}

const literal = (value: string): Tok => ({
  kind: "str",
  text: JSON.stringify(value),
  value,
  start: 0,
  end: 0,
  nl: false,
});
const punct = (text: string): Tok => ({ kind: "p", text, start: 0, end: 0, nl: false });

/** `ann` with its arguments resolved in the file that declares it: they may name that file's constants. */
function resolvedIn(ann: Annotation, c: Constants): Annotation {
  const args = new Map<string, Expr>();
  for (const [key, expr] of ann.args) {
    const values = c.strings(expr, key === "method");
    if (!values.length) args.set(key, expr);
    else if (values.length === 1) args.set(key, [literal(values[0]!)]);
    else
      args.set(key, [
        punct("{"),
        ...values.flatMap((v, i) => (i ? [punct(","), literal(v)] : [literal(v)])),
        punct("}"),
      ]);
  }
  return { ...ann, args };
}

const simpleName = (type: string) => type.slice(type.lastIndexOf(".") + 1);

/**
 * A controller method without a mapping of its own takes the one its interface declares, as Spring
 * does (`OwnerRestController implements OwnersApi`): the interface method of the same name and
 * parameter count. The class-level `@RequestMapping` is the controller's own, else the interface's.
 */
function inherited(
  cls: ClassDecl,
  method: ClassDecl["methods"][number],
  interfaces: MappedInterfaces,
  file: SourceFile,
  meta: MetaResolver,
): { cls: ClassDecl; method: ClassDecl["methods"][number] } | null {
  if (mapping(method.annotations, file, meta)) return null;
  for (const type of cls.supertypes ?? []) {
    const entry = interfaces.get(simpleName(type));
    const iface = entry?.cls;
    const declared = iface?.methods.find(
      (m) => m.name === method.name && m.params.length === method.params.length && mapping(m.annotations, file, meta),
    );
    if (!entry || !iface || !declared) continue;
    const own = cls.annotations.some((a) => a.name === "RequestMapping");
    const resolve = (a: Annotation) => resolvedIn(a, entry.constants);
    const classMapping = own ? [] : iface.annotations.filter((a) => a.name === "RequestMapping").map(resolve);
    // Parameter annotations (`@RequestParam`, `@RequestBody`) usually stay on the interface too.
    const params = declared.params.map((p) => ({ ...p, annotations: p.annotations.map(resolve) }));
    return {
      cls: { ...cls, annotations: [...cls.annotations, ...classMapping] },
      method: { ...method, annotations: [...method.annotations, ...declared.annotations.map(resolve)], params },
    };
  }
  return null;
}

export function controllersOf(
  file: SourceFile,
  external?: ExternalConstant,
  interfaces: MappedInterfaces = new Map(),
  metaResolver?: MetaResolver,
): Controller[] {
  const constants = new Constants(file, external);
  const meta = metaResolver ?? ownMetaResolver(file, constants);
  const out: Controller[] = [];
  for (const cls of allClasses(file)) {
    if (!cls.annotations.some((a) => CONTROLLER.has(a.name))) continue;
    const endpoints = cls.methods
      .map((m) => {
        const from = interfaces.size ? inherited(cls, m, interfaces, file, meta) : null;
        return from ? endpoint(from.cls, from.method, constants, file, meta) : endpoint(cls, m, constants, file, meta);
      })
      .filter((e): e is Endpoint => !!e);
    const classMapping = cls.annotations.find((a) => a.name === "RequestMapping");
    out.push({
      name: cls.name,
      offset: cls.nameStart,
      range: { from: cls.start, to: cls.end },
      endpoints,
      paths: mappingPaths(classMapping, constants).map((p) => springPath(p, "")),
      urls: pathLiterals(classMapping),
    });
  }
  return out;
}

/** Controllers of a Java / Kotlin source, with their endpoints. */
export function springControllers(text: string, external?: (file: SourceFile) => ExternalConstant): Controller[] {
  // Cheap guard: most files are not controllers.
  if (!/@(?:[\w.]+\.)?(?:Rest)?Controller\b/.test(text)) return [];
  const file = parseSource(text);
  return controllersOf(file, external?.(file));
}

/** The controller and endpoint whose declaration holds `offset`. */
export function springAt(
  controllers: Controller[],
  offset: number,
): { controller: Controller | null; endpoint: Endpoint | null } {
  // Innermost controller (nested classes come after their outer one).
  const controller = controllers.filter((c) => c.range.from <= offset && offset <= c.range.to).pop() ?? null;
  const endpoint = controller?.endpoints.find((e) => e.range.from <= offset && offset <= e.range.to) ?? null;
  return { controller, endpoint };
}
