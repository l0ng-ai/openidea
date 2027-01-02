/**
 * Spring endpoints → `.http` requests: the server address from
 * `application.properties` / `application.yml`, `{var}` → `{{var}}`, query
 * parameters, headers and a JSON skeleton of the `@RequestBody` type.
 */
import { propertiesEntry } from "@/editor/core/copyReference";
import type { Endpoint } from "./endpoints";
import { allClasses, parseSource, type ClassDecl, type SourceFile } from "./source";

/** Only an odd number of backslashes immediately before the line break continues a property. */
function continues(line: string): boolean {
  let n = 0;
  while (n < line.length && line[line.length - 1 - n] === "\\") n++;
  return n % 2 === 1;
}

/** Flat `key → value` of a `.properties` file (`=`, `:` or space separated; `#` / `!` comments). */
export function parseProperties(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let earlier: Set<string> | undefined;
  const lines = text.split(/\r?\n/);
  const comment = (i: number) => /^[#!]/.test(lines[i]?.trimStart() ?? "");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trimStart();
    if (!line) continue;
    if (comment(i)) {
      // Keep the first document defining a key, but let later entries in that document win.
      if (/^[#!]---\s*$/.test(lines[i]!) && !comment(i - 1)) {
        while (lines[i + 1]?.trim() === "") i++;
        if (!comment(i + 1)) earlier = new Set(out.keys());
      }
      continue;
    }
    while (continues(line) && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i]!.trimStart();
    const entry = propertiesEntry(line);
    // The generated request URL must stay on a single line after decoding escapes.
    if (entry?.value == null || /[\r\n]/.test(entry.value) || earlier?.has(entry.key)) continue;
    out.set(entry.key, entry.value.trim());
  }
  return out;
}

/** Flat dotted keys of a YAML file's first document (block mappings and scalars only; enough for `server.*`). */
export function parseYaml(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const stack: { indent: number; key: string }[] = [];
  let started = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^---/.test(raw)) {
      if (started) break;
      continue;
    }
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#") || line.trim().startsWith("- ")) continue;
    const m = /^(\s*)("[^"]*"|'[^']*'|[^:]+?)\s*:(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    started = true;
    const indent = m[1]!.length;
    while (stack.length && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const key = m[2]!.replace(/^["']|["']$/g, "");
    const path = [...stack.map((s) => s.key), key].join(".");
    const value = m[3]?.trim();
    if (value && value !== "|" && value !== ">") {
      if (!out.has(path)) out.set(path, value.replace(/^"(.*)"$|^'(.*)'$/, "$1$2"));
    } else stack.push({ indent, key });
  }
  return out;
}

/** An innermost placeholder; its default may hold plain braces, two deep (`${BASE:/{id:[0-9]{3}}}`). */
const INNERMOST_PLACEHOLDER = /\$\{([^{}:]*)(?::((?:[^${}]|\$(?!\{)|\{(?:[^{}]|\{[^{}]*\})*\})*))?\}/;

/** `${PORT:8081}` and `${PORT:${SERVER_PORT:8081}}` → `8081`; a placeholder without a default is unknown. */
export function resolveConfigValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  let out = value;
  for (let m; (m = INNERMOST_PLACEHOLDER.exec(out));) {
    if (m[2] === undefined) return null;
    out = out.slice(0, m.index) + m[2] + out.slice(m.index + m[0].length);
  }
  return out;
}

/** Spring Boot binds these spellings within each file before consulting lower-priority sources. */
function springPropertyNames(key: string): string[] {
  return [
    key,
    key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    key.replaceAll("-", "_"),
    key.replaceAll("-", ""),
  ];
}

/** `http://localhost:<server.port><context path>` from Spring Boot / Quarkus / Micronaut configuration (first file with a value wins). */
export function hostFromConfig(configs: Map<string, string>[]): string {
  const get = (...keys: string[]) => {
    for (const c of configs)
      for (const k of keys) {
        const v = resolveConfigValue(c.get(k));
        // A profile can explicitly clear a value such as the base context path.
        if (v !== null) return v;
      }
    return null;
  };
  const quarkusHttps = /^disabled$/i.test(get("quarkus.http.insecure-requests") ?? "");
  // Spring Boot enables TLS by default when the server has a key store, SSL bundle or PEM certificate.
  const enabled = get("server.ssl.enabled")?.trim() ?? "";
  const micronautHttps = /^true$/i.test(get("micronaut.server.ssl.enabled", "micronaut.ssl.enabled") ?? "");
  const ssl =
    quarkusHttps ||
    micronautHttps ||
    /^(?:true|on|yes|1)$/i.test(enabled) ||
    (!/^(?:false|off|no|0)$/i.test(enabled) &&
      !!(
        get(...springPropertyNames("server.ssl.key-store")) ||
        get("server.ssl.bundle") ||
        get("server.ssl.certificate")
      ));
  const port = quarkusHttps
    ? (get("quarkus.http.ssl-port") ?? "8443")
    : micronautHttps
      ? (get("micronaut.server.ssl.port", "micronaut.ssl.port") ?? "8443")
      : get("server.port", "quarkus.http.port", "micronaut.server.port");
  const scheme = ssl ? "https" : "http";
  const portNum = port && /^\d+$/.test(port) && port !== "0" ? Number(port) : 8080;
  const context = [
    get(
      ...springPropertyNames("server.servlet.context-path"),
      ...springPropertyNames("server.context-path"),
      ...springPropertyNames("spring.webflux.base-path"),
      "quarkus.http.root-path",
      "micronaut.server.context-path",
    ) ?? "",
    get("spring.mvc.servlet.path") ?? "",
  ]
    .join("/")
    .replace(/\/{2,}/g, "/")
    .replace(/\/$/, "");
  const ctx = context && !context.startsWith("/") ? `/${context}` : context;
  return `${scheme}://localhost:${portNum}${ctx}`;
}

const NUMBER =
  /^(byte|short|int|long|float|double|Byte|Short|Integer|Long|Float|Double|Int|BigDecimal|BigInteger|Number|UByte|UShort|UInt|ULong)\??$/;
const BOOLEAN = /^(boolean|Boolean)\??$/;
const STRING =
  /^(String|CharSequence|char|Character|Char|UUID|LocalDate|LocalDateTime|LocalTime|Instant|OffsetDateTime|ZonedDateTime|Date|Duration|URI|URL)\??$/;
const COLLECTION =
  /^(List|ArrayList|LinkedList|Set|HashSet|TreeSet|LinkedHashSet|Collection|Iterable|MutableList|MutableSet|Flux|Array|.*Array)(<.*>)?\??$|\[\]$|\.\.\.$/;
const MAP = /^(Map|HashMap|LinkedHashMap|TreeMap|MutableMap|MultiValueMap|JsonNode|ObjectNode)(<.*>)?\??$/;

/** Unwraps `Mono<T>`, `Optional<T>`, `HttpEntity<T>`, `@Valid`-less qualified names and nullability. */
export function bareType(type: string): string {
  let t = type.trim().replace(/\?$/, "");
  for (;;) {
    const m = /^(?:[\w.]*\.)?(Mono|Optional|HttpEntity|RequestEntity|Deferred|CompletableFuture)<(.*)>$/.exec(t);
    if (!m) break;
    t = m[2]!.trim();
  }
  return t.replace(/^(?:[a-z_$][\w$]*\.)+/, "");
}

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Built-in values need no source lookup, even when a DTO repeats the same field type many times. */
function builtinValue(t: string): Json | undefined {
  if (NUMBER.test(t)) return 0;
  if (BOOLEAN.test(t)) return false;
  // Jackson encodes primitive byte arrays as Base64 strings.
  if (STRING.test(t) || t === "byte[]" || t === "ByteArray") return "";
  if (COLLECTION.test(t)) return [];
  if (MAP.test(t) || t === "Object" || t === "Any" || !t) return {};
  return undefined;
}

/** Placeholder value for a field / body of `type`; classes found by `lookup` get their properties (one level deep for nested ones). */
export function skeleton(type: string, lookup: (name: string) => ClassDecl | null, depth = 0): Json {
  const t = bareType(type);
  const value = builtinValue(t);
  if (value !== undefined) return value;
  const cls = lookup(t.replace(/<.*$/, ""));
  if (!cls || depth > 1) return {};
  // Superclass properties first, as Jackson writes them.
  const chain = [cls];
  for (let c = cls; c.superclass && chain.length <= MAX_SUPERCLASSES;) {
    const parent = lookup(bareType(c.superclass).replace(/<.*$/, ""));
    if (!parent || chain.includes(parent)) break;
    chain.unshift((c = parent));
  }
  // JSON property names such as "constructor" must not collide with the object prototype.
  const obj: { [k: string]: Json } = Object.create(null);
  for (const c of chain) {
    for (const p of c.ctorParams) if (!(p.name in obj)) obj[p.name] = skeleton(p.type, lookup, depth + 1);
    for (const f of c.fields) if (!f.isStatic && !(f.name in obj)) obj[f.name] = skeleton(f.type, lookup, depth + 1);
  }
  return obj;
}

const pathVariables = (path: string) => path.replace(/\{\*?([\w.-]+)(?::[^{}]*(?:\{[^{}]*\}[^{}]*)*)?\}/g, "{{$1}}");

export interface RenderOptions {
  host: string;
  /** Path to use (one of `endpoint.paths`); default the first. */
  path?: string;
  /** JSON body of the `@RequestBody` type. */
  body?: Json;
}

/** The address of `path` on `host`, `{var}` written as a request variable. */
export const requestAddress = (host: string, path: string) => `${host}${pathVariables(path)}`;

/** One `### Name` request block, ending with a line break. */
export function renderRequest(e: Endpoint, opts: RenderOptions): string {
  const query = e.query
    .map(
      ({ name, value }) => `${encodeURIComponent(name)}=${value === null ? `{{${name}}}` : encodeURIComponent(value)}`,
    )
    .join("&");
  const lines = [
    `### ${e.className}.${e.methodName}`,
    `${e.httpMethod} ${requestAddress(opts.host, opts.path ?? e.paths[0] ?? "/")}${query ? `?${query}` : ""}`,
  ];
  // Mapping media types take precedence over bound header placeholders.
  const headers = e.headers.filter(
    ({ name }) =>
      !(e.produces && name.toLowerCase() === "accept") && !(e.consumes && name.toLowerCase() === "content-type"),
  );
  const suppliedType = headers.find((h) => h.name.toLowerCase() === "content-type");
  const contentType = e.consumes ?? suppliedType?.value ?? (e.bodyType ? "application/json" : null);
  if (e.produces) headers.unshift({ name: "Accept", value: e.produces });
  if (contentType && !suppliedType) headers.push({ name: "Content-Type", value: contentType });
  for (const h of headers) lines.push(`${h.name}: ${h.value}`);
  if (e.bodyType) {
    lines.push("");
    const body = opts.body ?? {};
    const media = contentType?.split(";")[0]!.trim().toLowerCase();
    const form =
      media === "application/x-www-form-urlencoded" && body && typeof body === "object" && !Array.isArray(body);
    lines.push(
      form
        ? Object.keys(body)
            .map((k) => `${k}=`)
            .join("&")
        : JSON.stringify(body, null, 2),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Text to append to a request file holding `existing`, and the offset (in the new text) of the first request line. */
export function appendRequests(existing: string, blocks: string[]): { insert: string; from: number; caret: number } {
  const from = existing.length;
  let sep = "";
  if (existing.trim()) sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const insert = sep + blocks.join("\n");
  const firstLine = blocks[0]?.indexOf("\n") ?? -1;
  return { insert, from, caret: from + sep.length + (firstLine >= 0 ? firstLine + 1 : 0) };
}

// --- project lookups -------------------------------------------------------------

export interface SourceReader {
  /** File text, null when missing. */
  read(path: string): Promise<string | null>;
  /** The project's files called `name` (from the index). */
  filesNamed?(name: string): Promise<string[]>;
}

/** How many superclasses of a body type are followed for their fields. */
const MAX_SUPERCLASSES = 5;

const dirname = (p: string) => p.replace(/[\\/][^\\/]*$/, "");

/** The Spring Boot / Quarkus configuration files (of `profile`) for `sourcePath` (its module's `src/main/resources`), most specific first. */
export function configCandidates(
  sourcePath: string,
  projectRoot: string | null,
  profile?: string,
  spring = false,
): string[] {
  const norm = sourcePath.replace(/\\/g, "/");
  const genAt = norm.search(/\/(?:target\/generated-sources|build\/generated)\//);
  const at = genAt >= 0 ? genAt : norm.lastIndexOf("/src/main/");
  const roots = at >= 0 ? [norm.slice(0, at)] : [];
  if (projectRoot && !roots.includes(projectRoot)) roots.push(projectRoot.replace(/\\/g, "/").replace(/\/$/, ""));
  const resources = roots.map((r) => `${r}/src/main/resources`);
  const dirs = spring ? resources.flatMap((dir) => [`${dir}/config`, dir]) : resources;
  return dirs.flatMap((dir) =>
    ["properties", "yml", "yaml"].map((x) => `${dir}/application${profile ? `-${profile}` : ""}.${x}`),
  );
}

export async function findHost(
  sourcePath: string,
  projectRoot: string | null,
  fs: SourceReader,
  spring = true,
): Promise<string> {
  const read = async (paths: string[]) => {
    // Independent reads: collect them together, then parse in candidate order so the first file with a value still wins.
    const texts = await Promise.all(paths.map((path) => fs.read(path).catch(() => null)));
    const configs: Map<string, string>[] = [];
    for (const [i, text] of texts.entries()) {
      if (text === null) continue;
      const path = paths[i]!;
      configs.push(path.endsWith(".properties") ? parseProperties(text) : parseYaml(text));
    }
    return configs;
  };
  const candidates = (profile?: string) => configCandidates(sourcePath, projectRoot, profile, spring);
  const base = await read(candidates());
  // Active profiles replace the configured defaults, even when their files are missing. The last profile wins.
  const setting = (key: string) => base.map((c) => resolveConfigValue(c.get(key))).find(Boolean);
  const active = setting("spring.profiles.active");
  const profiles = (active ?? (spring ? (setting("spring.profiles.default") ?? "default") : ""))
    .split(",")
    .map((p) => p.trim())
    .filter((p) => /^[\p{L}\p{Nd}_.+@-]+$/u.test(p))
    .reverse();
  const profiled = await read(profiles.flatMap(candidates));
  return hostFromConfig([...profiled, ...base]);
}

/**
 * Body types of `endpoints`: classes of the controller's file, then `<Type>.java|.kt` beside
 * it or where its import points (same source root), else the project file of that name in the
 * imported (or same / wildcard-imported) package, e.g. a DTO in another Maven module. Their
 * superclasses are loaded too.
 */
export async function bodyLookup(
  sourcePath: string,
  file: SourceFile,
  endpoints: Pick<Endpoint, "bodyType">[],
  fs: SourceReader,
): Promise<(name: string) => ClassDecl | null> {
  const known = new Map<string, ClassDecl>();
  /** Where each class was read: names in its declarations resolve from that file. */
  const origins = new Map<string, Origin>();
  const add = (o: Origin) => {
    for (const c of allClasses(o.file))
      if (!known.has(c.name)) {
        known.set(c.name, c);
        origins.set(c.name, o);
      }
  };
  const origin = { path: sourcePath.replace(/\\/g, "/"), file };
  add(origin);
  const sourceRoot = (path: string, f: SourceFile) => {
    let root = dirname(path);
    for (let i = f.packageName ? f.packageName.split(".").length : 0; i > 0; i--) root = dirname(root);
    return root;
  };
  const ext = /\.kt$/.test(sourcePath) ? [".kt", ".java"] : [".java", ".kt"];
  const readAt = async (path: string) => {
    const text = await fs.read(path).catch(() => null);
    if (text === null) return null;
    const loaded = { path, file: parseSource(text, path.endsWith(".kt")) };
    add(loaded);
    return loaded;
  };
  /** Loads `name` as seen from `from` (its imports, then its package). */
  const load = async (name: string, from: Origin) => {
    if (known.has(name)) return origins.get(name) ?? null;
    if (!/^[A-Z]\w*$/.test(name)) return null;
    const imported = from.file.imports.find((i) => i.endsWith(`.${name}`));
    const packages = imported
      ? [imported.split(".").slice(0, -1).join(".")]
      : [from.file.packageName, ...from.file.imports.filter((i) => i.endsWith(".*")).map((i) => i.slice(0, -2))];
    const root = sourceRoot(from.path, from.file);
    const dirs = new Set(packages.map((p) => (p ? `${root}/${p.replace(/\./g, "/")}` : root)));
    // A same-named sibling must not shadow an explicit import from another source root.
    if (!imported) dirs.add(dirname(from.path));
    for (const d of dirs)
      for (const x of ext) {
        // oxlint-disable-next-line no-await-in-loop -- stop at the first candidate that exists; readAt feeds the shared class map
        const loaded = await readAt(`${d}/${name}${x}`);
        if (loaded) return loaded;
      }
    // Another source root or module: the project's files of that name, in one of those packages.
    if (!fs.filesNamed) return null;
    const suffixes = packages.map((p) => `/${p ? `${p.replace(/\./g, "/")}/` : ""}${name}`);
    for (const x of ext) {
      // oxlint-disable-next-line no-await-in-loop -- .java/.kt candidates are tried in order; a hit skips the remaining extensions
      const paths = (await fs.filesNamed(`${name}${x}`).catch(() => [])).map((p) => p.replace(/\\/g, "/"));
      const path = paths.find((p) => suffixes.some((s) => p.endsWith(`${s}${x}`)));
      // oxlint-disable-next-line no-await-in-loop -- stop at the first matching file in an imported package
      const loaded = path ? await readAt(path) : null;
      if (loaded) return loaded;
    }
    return null;
  };
  const typeName = (t: string) => bareType(t).replace(/<.*$/, "");
  /** `name`, its superclasses, and the property types of each, one level down. */
  const loadWithProperties = async (name: string, from: Origin, depth: number) => {
    const seen = new Set<string>();
    let [current, at]: [string | undefined, Origin | null] = [name, from];
    while (current && at && !seen.has(current) && seen.size < MAX_SUPERCLASSES) {
      seen.add(current);
      // oxlint-disable-next-line no-await-in-loop -- each superclass comes from the class resolved in the previous iteration
      const loaded = await load(current, at);
      const c = known.get(current);
      if (!c || !loaded) break;
      if (depth > 0)
        for (const p of [...c.ctorParams, ...c.fields.filter((f) => !f.isStatic)]) {
          const type = bareType(p.type);
          if (builtinValue(type) !== undefined) continue;
          // oxlint-disable-next-line no-await-in-loop -- property types share the known/origins maps and the depth budget
          await loadWithProperties(typeName(type), loaded, depth - 1);
        }
      [current, at] = [c.superclass && typeName(c.superclass), loaded];
    }
  };
  const names = new Set(endpoints.flatMap((e) => (e.bodyType ? [typeName(e.bodyType)] : [])));
  for (const n of names)
    // oxlint-disable-next-line no-await-in-loop -- body types share the known/origins maps
    await loadWithProperties(n, origin, 1);
  return (name) => known.get(name) ?? null;
}

interface Origin {
  path: string;
  file: SourceFile;
}
