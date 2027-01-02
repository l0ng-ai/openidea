/** Source-only Feign relationships. Request generation's default GET is not a
 * server constraint: unconstrained controller mappings accept every method. */
import { joinPaths } from "./endpoints";
import {
  allClasses,
  parseSource,
  type Annotation,
  type ClassDecl,
  type Expr,
  type Method,
  type SourceFile,
  type Tok,
} from "./source";

const WEB = "org.springframework.web.bind.annotation";
const FEIGN = "org.springframework.cloud.openfeign.FeignClient";
export const VERBS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]);
const SHORTCUTS: Record<string, string> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  PatchMapping: "PATCH",
  DeleteMapping: "DELETE",
};
export const MAX_NAVIGATION_SOURCE = 128 * 1024;

export interface HttpShape {
  paths: string[];
  methods: string[];
}
export interface MappedMethod extends HttpShape {
  name: string;
  /** Whole declaration, including its annotations. */
  from: number;
  to: number;
  nameFrom: number;
  nameTo: number;
}
export interface FeignMethod extends MappedMethod {
  /** Literal URL spans, excluding quotes, for modifier-click navigation. */
  links: { from: number; to: number }[];
  service: string | null;
}
function declaration(owner: string, method: Method) {
  return {
    name: `${owner}.${method.name}`,
    from: method.start,
    to: method.end,
    nameFrom: method.nameStart,
    nameTo: method.nameStart + method.name.length,
  };
}

function owned(a: Annotation, file: SourceFile, qualified: string): boolean {
  if (a.duplicateArgs) return false;
  if (a.qualifiedName) return a.qualifiedName === qualified;
  if (a.name !== qualified.slice(qualified.lastIndexOf(".") + 1)) return false;
  if (allClasses(file).some((c) => c.name === a.name)) return false;
  const explicit = file.imports.filter((i) => i.endsWith(`.${a.name}`));
  if (explicit.length) return explicit.every((i) => i === qualified);
  return file.imports.includes(`${qualified.slice(0, qualified.lastIndexOf("."))}.*`);
}

export function literal(t: Tok | undefined): string | null {
  return t?.kind === "str" && /^"[^"\\\r\n]*"$/.test(t.text) && !t.value?.includes("$") ? (t.value ?? "") : null;
}

function arrayContents(tokens: Expr): Expr {
  if (
    (tokens[0]?.text === "{" && tokens.at(-1)?.text === "}") ||
    (tokens[0]?.text === "[" && tokens.at(-1)?.text === "]")
  )
    return tokens.slice(1, -1);
  if (tokens[0]?.text === "arrayOf" && tokens[1]?.text === "(" && tokens.at(-1)?.text === ")")
    return tokens.slice(2, -1);
  return tokens;
}

function strings(expr: Expr | undefined): { values: string[]; links: { from: number; to: number }[] } | null {
  if (!expr) return { values: [""], links: [] };
  const tokens = arrayContents(expr);
  const values: string[] = [];
  const links: { from: number; to: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (i % 2) {
      if (t.kind !== "p" || t.text !== ",") return null;
      continue;
    }
    const value = literal(t);
    if (value === null || values.length === 64) return null;
    values.push(value);
    if (t.end > t.start + 2) links.push({ from: t.start + 1, to: t.end - 1 });
  }
  return values.length ? { values, links } : { values: [""], links: [] };
}

function single(a: Annotation, key: string): string | null {
  const expr = a.args.get(key);
  return expr === undefined ? "" : expr.length === 1 ? literal(expr[0]) : null;
}

function service(a: Annotation): string | null {
  if (single(a, "url") !== "") return null;
  const name = single(a, "name"),
    value = single(a, "value");
  if (name === null || value === null || (name && value && name !== value)) return null;
  const selected = name || value;
  return /^[\w.-]{1,255}$/.test(selected) ? selected : null;
}

function mapping(annotations: Annotation[], file: SourceFile) {
  const found = annotations.filter(
    (a) => (a.name === "RequestMapping" || a.name in SHORTCUTS) && owned(a, file, `${WEB}.${a.name}`),
  );
  return found.length === 1 ? found[0]! : null;
}

function paths(a: Annotation | null) {
  if (!a) return strings(undefined);
  const value = strings(a.args.get("value")),
    path = strings(a.args.get("path"));
  if (!value || !path) return null;
  if (a.args.has("value") && a.args.has("path") && JSON.stringify(value.values) !== JSON.stringify(path.values))
    return null;
  return a.args.has("path") ? path : value;
}

function methods(a: Annotation | null, file: SourceFile): string[] | null {
  if (!a) return ["*"];
  if (SHORTCUTS[a.name]) return [SHORTCUTS[a.name]!];
  const expr = a.args.get("method");
  if (!expr) return ["*"];
  const written = arrayContents(expr)
    .map((t) => t.text)
    .join("");
  if (!written) return ["*"];
  const names = written
    .split(",")
    .filter(Boolean)
    .map((name) => {
      const verb = name.split(".").at(-1)!;
      if (!VERBS.has(verb)) return null;
      if (name === `${WEB}.RequestMethod.${verb}`) return verb;
      if (
        name === `RequestMethod.${verb}` &&
        (file.imports.includes(`${WEB}.RequestMethod`) || file.imports.includes(`${WEB}.*`))
      )
        return verb;
      return name === verb &&
        (file.imports.includes(`${WEB}.RequestMethod.${verb}`) || file.imports.includes(`${WEB}.RequestMethod.*`))
        ? verb
        : null;
    });
  return names.every((n): n is string => n !== null) ? names : null;
}

function combine(base: string[], own: string[]): string[] {
  return base.flatMap((b) => own.map((p) => joinPaths(b, p))).slice(0, 256);
}

export function feignMethods(text: string): FeignMethod[] {
  if (text.length > MAX_NAVIGATION_SOURCE || !text.includes("FeignClient")) return [];
  const file = parseSource(text);
  const result: FeignMethod[] = [];
  for (const cls of allClasses(file)) {
    const feign = cls.annotations.find((a) => owned(a, file, FEIGN));
    if (!feign || cls.kind !== "interface") continue;
    const prefix = single(feign, "path");
    if (prefix === null) continue;
    for (const method of cls.methods) {
      if (method.hasBody) continue;
      const annotation = mapping(method.annotations, file);
      if (!annotation) continue;
      const urls = paths(annotation),
        verbs = methods(annotation, file);
      if (!urls || !verbs) continue;
      result.push({
        ...declaration(cls.name, method),
        paths: combine([prefix], urls.values),
        methods: verbs.map((v) => (v === "*" ? "GET" : v)),
        links: urls.links,
        service: service(feign),
      });
    }
  }
  return result;
}

function isController(cls: ClassDecl, file: SourceFile): boolean {
  return cls.annotations.some(
    (a) =>
      ["Controller", "RestController"].includes(a.name) &&
      owned(a, file, a.name === "Controller" ? "org.springframework.stereotype.Controller" : `${WEB}.RestController`),
  );
}

/** The class-level mapping; null when it cannot be read. */
function classShape(cls: ClassDecl, file: SourceFile): HttpShape | null {
  const annotation = mapping(cls.annotations, file);
  if (!annotation && cls.annotations.some((a) => a.name === "RequestMapping")) return null;
  const base = paths(annotation),
    verbs = methods(annotation, file);
  return base && verbs && { paths: base.values, methods: verbs };
}

function methodShape(base: HttpShape, annotation: Annotation, file: SourceFile): HttpShape | null {
  const own = paths(annotation),
    verbs = methods(annotation, file);
  if (!own || !verbs) return null;
  return {
    paths: combine(base.paths, own.values),
    methods: verbs.includes("*")
      ? base.methods
      : base.methods.includes("*")
        ? verbs
        : [...new Set([...base.methods, ...verbs])],
  };
}

export function controllerMethods(text: string, file?: SourceFile): MappedMethod[] {
  if (text.length > MAX_NAVIGATION_SOURCE || !text.includes("Controller")) return [];
  file ??= parseSource(text);
  const result: MappedMethod[] = [];
  for (const cls of allClasses(file)) {
    const base = isController(cls, file) && classShape(cls, file);
    if (!base) continue;
    for (const method of cls.methods) {
      const annotation = mapping(method.annotations, file);
      const shape = annotation && methodShape(base, annotation, file);
      if (shape) result.push({ ...declaration(cls.name, method), ...shape });
    }
  }
  return result;
}

/** An interface whose mappings a controller may implement. */
export interface MappingInterface {
  path: string;
  file: SourceFile;
  cls: ClassDecl;
  /** `package.Outer.Name`. */
  qualifiedName: string;
}
/** The project's interfaces of a simple name. */
export type InterfacesNamed = (name: string) => readonly MappingInterface[];

export function interfacesIn(path: string, file: SourceFile): MappingInterface[] {
  const out: MappingInterface[] = [];
  const walk = (classes: ClassDecl[], owner: string) => {
    for (const cls of classes) {
      const qualifiedName = owner ? `${owner}.${cls.name}` : cls.name;
      if (cls.kind === "interface" && !cls.isAnnotation) out.push({ path, file, cls, qualifiedName });
      walk(cls.classes, qualifiedName);
    }
  };
  walk(file.classes, file.packageName);
  return out;
}

/** How many leading folders two paths share. */
function sharedFolders(a: string, b: string): number {
  const x = a.split("/"),
    y = b.split("/");
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  return i;
}

/** The interface `type` names in `file`, as Java resolves it; of copies in several modules, the nearest one. */
function resolveInterface(
  type: string,
  path: string,
  file: SourceFile,
  named: InterfacesNamed,
): MappingInterface | null {
  const found = named(type.slice(type.lastIndexOf(".") + 1));
  if (!found.length) return null;
  const head = type.split(".")[0]!;
  const imported = file.imports.find((i) => i.endsWith(`.${head}`));
  const called = (name: string) => found.filter((i) => i.qualifiedName === name);
  const within = (owner: string) => called(owner ? `${owner}.${type}` : type);
  const scopes = imported
    ? [() => called(imported + type.slice(head.length))]
    : [
        () => found.filter((i) => i.path === path && `.${i.qualifiedName}`.endsWith(`.${type}`)),
        () => within(file.packageName),
        () => file.imports.filter((i) => i.endsWith(".*")).flatMap((i) => within(i.slice(0, -2))),
        () => called(type),
      ];
  for (const scope of scopes) {
    const [first, ...rest] = scope();
    if (first) return rest.reduce((a, b) => (sharedFolders(b.path, path) > sharedFolders(a.path, path) ? b : a), first);
  }
  return null;
}

/** The interfaces `cls` implements, those they extend included. */
function interfacesOf(cls: ClassDecl, path: string, file: SourceFile, named: InterfacesNamed): MappingInterface[] {
  const out: MappingInterface[] = [];
  const queue = [{ cls, path, file }];
  for (const from of queue)
    for (const type of from.cls.supertypes ?? []) {
      const found = resolveInterface(type, from.path, from.file, named);
      if (!found || out.includes(found)) continue;
      out.push(found);
      queue.push(found);
    }
  return out;
}

const erased = (type: string) => type.replace(/\?$/, "").replace("...", "[]").replace(/<.*>/s, "").replace(/^.*\./, "");

/** The method of `declaring` that `method` of `cls` implements; overloads are told apart by parameter types. */
function implemented(declaring: ClassDecl, cls: ClassDecl, method: Method): Method | undefined {
  const same = (m: Method) => m.name === method.name && m.params.length === method.params.length;
  const declared = declaring.methods.filter(same);
  if (declared.length < 2 && cls.methods.filter(same).length < 2) return declared[0];
  return declared.find((m) => m.params.every((p, i) => erased(p.type) === erased(method.params[i]!.type)));
}

/**
 * Controller methods without a mapping of their own that implement a mapped interface method. As in
 * Spring, the class-level mapping is the controller's own, else the one of an interface.
 */
export function inheritedMethods(
  path: string,
  text: string,
  named: InterfacesNamed,
  file?: SourceFile,
): MappedMethod[] {
  if (text.length > MAX_NAVIGATION_SOURCE || !text.includes("Controller")) return [];
  file ??= parseSource(text);
  const result: MappedMethod[] = [];
  for (const cls of allClasses(file)) {
    if (!cls.supertypes || !isController(cls, file)) continue;
    const interfaces = interfacesOf(cls, path, file, named);
    if (!interfaces.length) continue;
    const mapped = [{ cls, file }, ...interfaces].find((c) =>
      c.cls.annotations.some((a) => a.name === "RequestMapping"),
    );
    const base = classShape(mapped?.cls ?? cls, mapped?.file ?? file);
    if (!base) continue;
    for (const method of cls.methods) {
      if (method.annotations.some((a) => a.name === "RequestMapping" || a.name in SHORTCUTS)) continue;
      for (const { cls: declaring, file: source } of interfaces) {
        const annotation = mapping(implemented(declaring, cls, method)?.annotations ?? [], source);
        if (!annotation) continue;
        const shape = methodShape(base, annotation, source);
        if (shape) result.push({ ...declaration(cls.name, method), ...shape });
        break;
      }
    }
  }
  return result;
}

/** Literal segments or whole `{variable}` segments; Ant/regex paths remain unresolved. */
export function sameHttpPath(a: string, b: string): boolean {
  const segments = (s: string) => s.split("/").filter(Boolean);
  const x = segments(a),
    y = segments(b);
  const variable = (s: string) => /^\{[\w.-]+\}$/.test(s);
  const supported = (s: string) => variable(s) || !/[{}*$?]/.test(s);
  return (
    x.length === y.length &&
    [...x, ...y].every(supported) &&
    x.every((s, i) => s === y[i] || variable(s) || variable(y[i]!))
  );
}

export function callsEndpoint(client: HttpShape, server: HttpShape): boolean {
  return (
    client.methods.some(
      (m) =>
        server.methods.includes("*") || server.methods.includes(m) || (m === "HEAD" && server.methods.includes("GET")),
    ) && client.paths.some((p) => server.paths.some((s) => sameHttpPath(p, s)))
  );
}
