/**
 * GraphQL schema discovery (IDEA's GraphQL plugin, scoped): which files make up
 * a schema, read from graphql-config files (`.graphqlrc*`, `graphql.config.*`)
 * or, without one, every GraphQL file of the project ("Default project-wide
 * schema"), and which endpoints a configuration declares. Pure: the store reads
 * the files, this module interprets them.
 */
import type { Diagnostic } from "@/bindings";
import type { JsonValue } from "@/platform/losslessJson";
import { formatJsonText, parseJsonText, stringifyJson, toJsonValue } from "@/platform/losslessJson";
import { tx } from "@/platform/i18n";

export const SCHEMA_EXTENSIONS = ["graphql", "graphqls", "gql"];

/** graphql-config file names; the first is the one "Add Schema Configuration" creates. */
export const CONFIG_NAMES = [
  "graphql.config.yml",
  "graphql.config.yaml",
  "graphql.config.json",
  "graphql.config.js",
  "graphql.config.cjs",
  "graphql.config.mjs",
  "graphql.config.ts",
  "graphql.config.cts",
  "graphql.config.mts",
  ".graphqlrc",
  ".graphqlrc.yml",
  ".graphqlrc.yaml",
  ".graphqlrc.json",
  ".graphqlrc.js",
  ".graphqlrc.cjs",
  ".graphqlrc.mjs",
  ".graphqlrc.ts",
  ".graphqlrc.cts",
  ".graphqlrc.mts",
];

/** Written by "Add Schema Configuration" (IDEA's template). */
export const CONFIG_TEMPLATE = `schema: schema.graphql
documents: '**/*.graphql'
`;

export interface Endpoint {
  name: string;
  url: string;
  headers: Record<string, string>;
}

/** What a config declares for one schema, at its top level or under `projects`. */
interface ConfigScope {
  /** Globs (relative to the config's folder) or URLs of introspected schemas. */
  schema: string[];
  /** Globs of the operations written against the schema. */
  documents: string[];
  /** Globs of further files that belong to it, and of files that do not. */
  include: string[];
  exclude: string[];
  endpoints: Endpoint[];
}

export interface GraphQLConfig extends ConfigScope {
  /** The named projects of a multi-project config; each takes a schema or endpoints it leaves out from the top level. */
  projects: Array<ConfigScope & { name: string }>;
  /** A JS/TS config: its contents are code and are not evaluated. */
  dynamic: boolean;
  /** Environment variables it uses (`${NAME}`, `${NAME:default}`). */
  variables: string[];
}

/** Definitions counted the way IDEA's "Schema discovery summary" reports them. */
export interface SchemaStats {
  /** Object, interface, union and scalar types. */
  types: number;
  inputs: number;
  enums: number;
  directives: number;
}

/** A named type a definition refers to, checked against the whole schema. */
export interface TypeReference {
  name: string;
  /** The type declaring the field (or the union / implementing type). */
  owner: string;
  line: number;
  col: number;
}

export interface SchemaFile {
  path: string;
  stats: SchemaStats;
  /** Type names it defines. */
  defined: string[];
  references: TypeReference[];
}

/** One schema: a config file's (or one of its `projects`), or the project-wide default one. */
export interface SchemaProject {
  key: string;
  /** Its name under the config's `projects`; null when the config is a single project. */
  name: string | null;
  /** The config file; null for the default schema. */
  configPath: string | null;
  /** The folder its globs are relative to. */
  root: string;
  /** The config's local schema pointers (globs or files), relative to `root`. */
  pointers: string[];
  documents: string[];
  include: string[];
  exclude: string[];
  files: SchemaFile[];
  /** Schema pointers that are URLs (introspected remotely, not read here). */
  remote: string[];
  endpoints: Endpoint[];
  dynamic: boolean;
  /** Environment variables its config uses. */
  variables: string[];
}

export function isSchemaFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && SCHEMA_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}

export function isConfigFile(name: string): boolean {
  return CONFIG_NAMES.includes(name);
}

// --- config parsing --------------------------------------------------------------------------

type Value = string | Value[] | { [key: string]: Value };

/** The YAML a graphql-config uses: nested maps, `-` lists, scalars and flow lists. */
export function parseYaml(text: string): Value {
  const lines = text
    .split(/\r?\n/)
    .map((raw) => ({ indent: raw.search(/\S/), text: stripComment(raw).trim() }))
    .filter((l) => l.indent >= 0 && l.text && l.text !== "---");
  let i = 0;
  const isItem = (t: string) => t === "-" || t.startsWith("- ");

  function block(indent: number): Value {
    const line = lines[i];
    if (!line || line.indent < indent) return "";
    return isItem(line.text) ? list(line.indent) : map(line.indent);
  }

  function list(indent: number): Value[] {
    const out: Value[] = [];
    for (let line = lines[i]; line && line.indent === indent && isItem(line.text); line = lines[i]) {
      const rest = line.text.slice(1).trim();
      if (!rest) {
        i++;
        out.push(block(indent + 1));
      } else if (keyOf(rest)) {
        // "- key: value" opens a map whose further keys are indented past the dash.
        const inner = indent + line.text.length - rest.length;
        lines[i] = { indent: inner, text: rest };
        out.push(map(inner));
      } else {
        i++;
        out.push(scalar(rest));
      }
    }
    return out;
  }

  function map(indent: number): Value {
    const out: { [key: string]: Value } = {};
    for (let line = lines[i]; line && line.indent === indent; line = lines[i]) {
      const kv = keyOf(line.text);
      if (!kv) break;
      i++;
      const next = lines[i];
      // The dashes of a key's list may line up with the key itself.
      const aligned = next?.indent === indent && isItem(next.text);
      out[kv.key] = kv.value ? scalar(kv.value) : aligned ? list(indent) : block(indent + 1);
    }
    return out;
  }

  return block(0);
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) return line.slice(0, i);
  }
  return line;
}

function keyOf(text: string): { key: string; value: string } | null {
  // Only a colon before a space or the line's end closes a plain key: `https://api.dev/graphql:`.
  const m = /^("[^"]*"|'[^']*'|[^\s:'"](?:[^:]|:(?=\S))*?)\s*:(?:\s+(.*))?$/.exec(text);
  return m ? { key: unquote(m[1] ?? ""), value: m[2]?.trim() ?? "" } : null;
}

function scalar(text: string): Value {
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    // Commas inside quotes and `{a,b}` globs do not separate items.
    const items = inner.match(/(?:"[^"]*"|'[^']*'|\{[^}]*\}|[^,])+/g) ?? [];
    return items.map((s) => unquote(s.trim()));
  }
  return unquote(text);
}

function unquote(s: string): string {
  return s.length >= 2 && (s[0] === '"' || s[0] === "'") && s.at(-1) === s[0] ? s.slice(1, -1) : s;
}

function asStrings(v: unknown): string[] {
  if (typeof v === "string") return v ? [v] : [];
  if (Array.isArray(v)) return v.flatMap(asStrings);
  // `schema: { "https://api/graphql": { headers } }`: the pointer is the key.
  // Bare words after it are its options, written level with it: `headers`.
  if (v && typeof v === "object") return Object.keys(v).filter((key, i) => i === 0 || !/^\w+$/.test(key));
  return [];
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asHeaders(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"));
}

function asEndpoints(v: unknown): Endpoint[] {
  if (!v || typeof v !== "object" || Array.isArray(v)) return [];
  return Object.entries(v).flatMap(([name, e]): Endpoint[] => {
    if (typeof e === "string") return [{ name, url: e, headers: {} }];
    if (e && typeof e === "object" && !Array.isArray(e) && typeof (e as { url?: unknown }).url === "string") {
      const { url, headers } = e as { url: string; headers?: unknown };
      return [{ name, url, headers: asHeaders(headers) }];
    }
    return [];
  });
}

/** `raw`'s own settings; the schema and endpoints it leaves out come from `defaults`, as in IDEA. */
function configScope(raw: unknown, defaults?: ConfigScope): ConfigScope {
  const o = asRecord(raw);
  const globs = (...keys: string[]) => keys.flatMap((key) => asStrings(o[key]));
  const schema = globs("schema", "schemaPath");
  const { endpoints } = asRecord(o.extensions);
  return {
    schema: !schema.length && defaults ? defaults.schema : schema,
    // Not from `defaults`: a top-level `**/*.graphql` would give every file to the first project.
    documents: globs("documents"),
    include: globs("include", "includes"),
    exclude: globs("exclude", "excludes"),
    endpoints: !endpoints && defaults ? defaults.endpoints : asEndpoints(endpoints),
  };
}

/** Reads a graphql-config file (graphql-config v3+, and the legacy `schemaPath`). */
export function parseConfig(name: string, text: string): GraphQLConfig {
  const variables = [...new Set([...text.matchAll(ENV_VARIABLE)].map((m) => m[1] ?? ""))];
  const empty = { ...configScope(null), projects: [], variables };
  if (/\.[cm]?[jt]s$/.test(name)) return { ...empty, dynamic: true };
  let data: unknown;
  try {
    data = name.endsWith(".json") || /^\s*\{/.test(text) ? JSON.parse(text) : parseYaml(text);
  } catch {
    return { ...empty, dynamic: false };
  }
  const top = configScope(data);
  const projects = Object.entries(asRecord(asRecord(data).projects));
  return {
    ...top,
    projects: projects.map(([project, raw]) => ({ ...configScope(raw, top), name: project })),
    dynamic: false,
    variables,
  };
}

/** graphql-config's environment variables: `${NAME}` or `${NAME:default}`. */
const ENV_VARIABLE = /\$\{([A-Za-z_]\w*)(?::([^}]*))?\}/g;

/** `text` with its `${NAME}` / `${NAME:default}` replaced from `values` (else the default, else ""). */
export function expandVariables(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(ENV_VARIABLE, (_m, name: string, fallback?: string) => values[name] ?? fallback ?? "");
}

/** Variables `endpoint` uses that have neither a value nor a default: it cannot run before they are set. */
export function missingVariables(endpoint: Endpoint, values: Readonly<Record<string, string>>): string[] {
  const missing = new Set<string>();
  for (const text of [endpoint.url, ...Object.values(endpoint.headers)])
    for (const [, name = "", fallback] of text.matchAll(ENV_VARIABLE))
      if (!values[name] && fallback === undefined) missing.add(name);
  return [...missing];
}

/** A response size as IDEA's result header shows it: "286 bytes", "1.7 kb". */
export function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} kb`;
}

/** `endpoint` with its URL and headers expanded. */
export function expandEndpoint(endpoint: Endpoint, values: Readonly<Record<string, string>>): Endpoint {
  return {
    ...endpoint,
    url: expandVariables(endpoint.url, values),
    headers: Object.fromEntries(Object.entries(endpoint.headers).map(([k, v]) => [k, expandVariables(v, values)])),
  };
}

/** An endpoint's line in a config file; `project` is the one of its `projects` it runs for. */
export interface EndpointLine {
  endpoint: string;
  line: number;
  project: string | null;
}

/** 0-based lines declaring the endpoints of a config file, for its ▶ gutter (YAML or JSON). */
export function endpointLines(name: string, text: string): EndpointLine[] {
  const config = parseConfig(name, text);
  const lines = text.split(/\r?\n/);
  if (!config.projects.length) return declaredEndpoints(lines, 0, lines.length, config.endpoints, null);

  // An endpoint or an extension may be called `projects` too: the section is the least indented.
  const depth = Math.min(...lines.filter((l) => keyLine("projects").test(l)).map(indentOf));
  const section = lines.findIndex((l) => keyLine("projects").test(l) && indentOf(l) === depth);
  const first = lines.findIndex((l, i) => i > section && indentOf(l) >= 0);
  if (section < 0 || first < 0) return [];
  const indent = indentOf(lines[first]!);
  const own = config.projects.flatMap((p) => {
    if (p.endpoints === config.endpoints) return [];
    const key = keyLine(p.name);
    const at = lines.findIndex((l, i) => i > section && indentOf(l) === indent && key.test(l));
    return at < 0 ? [] : declaredEndpoints(lines, at + 1, blockEnd(lines, at), p.endpoints, p.name);
  });
  // The top level's endpoints run for the first project that takes them.
  const heir = config.projects.find((p) => p.endpoints === config.endpoints);
  if (!heir) return own;
  const end = blockEnd(lines, section);
  const top = lines.map((l, i) => (i >= section && i < end ? "" : l));
  return [...own, ...declaredEndpoints(top, 0, top.length, config.endpoints, heir.name)];
}

/** Matches a line that starts with the key `name`, quoted or plain. */
function keyLine(name: string): RegExp {
  const plain = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*(?:(["'])${plain}\\1\\s*:|${plain}\\s*:(?=\\s|$))`);
}

/** The column a line's text starts at; -1 for blank lines and YAML comments. */
function indentOf(line: string): number {
  return line.search(/[^\s#]/) === line.search(/\S/) ? line.search(/\S/) : -1;
}

/** The line after the block that the key on line `at` opens. */
function blockEnd(lines: readonly string[], at: number): number {
  const indent = indentOf(lines[at] ?? "");
  const end = lines.findIndex((l, i) => i > at && indentOf(l) >= 0 && indentOf(l) <= indent);
  return end < 0 ? lines.length : end;
}

function declaredEndpoints(
  lines: readonly string[],
  from: number,
  to: number,
  endpoints: readonly Endpoint[],
  project: string | null,
): EndpointLine[] {
  const section = lines.findIndex((l, i) => i >= from && i < to && keyLine("endpoints").test(l));
  if (section < 0) return [];
  return endpoints.flatMap(({ name: endpoint }) => {
    const key = keyLine(endpoint);
    const line = lines.findIndex((l, i) => i > section && i < to && key.test(l));
    return line < 0 ? [] : [{ endpoint, line, project }];
  });
}

// --- schema files ----------------------------------------------------------------------------

/** `**`, `*`, `?` and `{a,b}` globs, matched against a `/`-separated relative path. */
export function globToRegExp(pattern: string): RegExp {
  const glob = pattern.replace(/^\.\//, "");
  let re = "";
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{" && closeOf(glob, i) > 0) {
      braces++;
      re += "(?:";
    } else if (c === "}" && braces) {
      braces--;
      re += ")";
    } else if (c === "," && braces) re += "|";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function isUrl(pointer: string): boolean {
  return /^https?:\/\//i.test(pointer);
}

const BUILTIN_TYPES = ["String", "Int", "Float", "Boolean", "ID"];

const DEFINITION =
  /\b(extend[ \t]+)?(type|interface|enum|input|union|scalar)[ \t]+([_A-Za-z]\w*)|\bdirective[ \t]+@([_A-Za-z]\w*)/g;

/** Comments and strings blanked out, offsets kept (so positions still match `text`). */
function codeOnly(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  return text.replace(/"""(?:\\"""|[\s\S])*?"""|"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, blank);
}

/** The offset after the bracket closing the one at `open`, or -1 while it is still being typed. */
function closeOf(code: string, open: number): number {
  const closers: string[] = [];
  for (let i = open; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === "(") closers.push(")");
    else if (c === "[") closers.push("]");
    else if (c === "{") closers.push("}");
    else if (")]}".includes(c)) {
      if (closers.pop() !== c) return -1;
      if (!closers.length) return i + 1;
    }
  }
  return -1;
}

/**
 * `code` with applied directives and object and list default values blanked out: their names are
 * not types. Commas (ignored by GraphQL) keep the words around them apart, unlike spaces.
 */
function withoutValues(code: string): string {
  let out = "";
  let from = 0;
  for (const m of code.matchAll(/(\bdirective[ \t]+)?@[ \t]*\w+(\s*\()?|=\s*[[{]/g)) {
    if (m.index < from || m[1]) continue;
    const end = m.index + m[0].length;
    const bracket = m[2] !== undefined || m[0].startsWith("=");
    const close = bracket ? closeOf(code, end - 1) : end;
    if (close < 0 && !m[2]) continue;
    const to = close < 0 ? end - m[2]!.length : close;
    out += code.slice(from, m.index) + code.slice(m.index, to).replace(/[^\n]/g, ",");
    from = to;
  }
  return out + code.slice(from);
}

/** The body of the `{ … }` block starting at `open`, or "" when there is none. */
function blockAt(code: string, open: number): { body: string; start: number } {
  const close = code.indexOf("}", open);
  return close < 0 ? { body: "", start: open } : { body: code.slice(open + 1, close), start: open + 1 };
}

/** Definitions and type references of a schema file (a light parse, enough for discovery). */
export function analyzeSchema(text: string): Pick<SchemaFile, "stats" | "defined" | "references"> {
  const code = withoutValues(codeOnly(text));
  const lineStarts = [0];
  for (let i = 0; i < code.length; i++) if (code[i] === "\n") lineStarts.push(i + 1);
  const position = (offset: number) => {
    let line = 0;
    while (line + 1 < lineStarts.length && (lineStarts[line + 1] ?? Infinity) <= offset) line++;
    return { line, col: offset - (lineStarts[line] ?? 0) };
  };
  const stats: SchemaStats = { types: 0, inputs: 0, enums: 0, directives: 0 };
  const defined = new Set<string>();
  const references: TypeReference[] = [];
  const refer = (name: string, owner: string, offset: number) => references.push({ name, owner, ...position(offset) });

  for (const m of code.matchAll(DEFINITION)) {
    const [whole, extend, kind, name, directive] = m;
    const at = m.index ?? 0;
    if (directive) {
      stats.directives++;
      continue;
    }
    if (!kind || !name) continue;
    if (!extend && !defined.has(name)) {
      defined.add(name);
      if (kind === "input") stats.inputs++;
      else if (kind === "enum") stats.enums++;
      else stats.types++;
    }
    const after = at + whole.length;
    const headerEnd = (() => {
      const brace = code.indexOf("{", after);
      const next = code
        .slice(after)
        .search(/\n[ \t]*(?:extend\b|type\b|interface\b|enum\b|input\b|union\b|scalar\b|directive\b|schema\b)/);
      const nextAt = next < 0 ? code.length : after + next;
      return brace >= 0 && brace < nextAt ? brace : nextAt;
    })();
    const header = code.slice(after, headerEnd);
    if (kind === "union" || /\bimplements\b/.test(header)) {
      const list =
        kind === "union" ? header.slice(header.indexOf("=") + 1) : header.slice(header.indexOf("implements") + 10);
      const listAt = after + header.length - list.length;
      for (const r of list.matchAll(/[_A-Za-z]\w*/g)) refer(r[0], name, listAt + (r.index ?? 0));
    }
    if (kind === "enum" || kind === "scalar" || kind === "union" || code[headerEnd] !== "{") continue;
    // Field and argument types: the name after each `:` (past `[`) in the block.
    const { body, start } = blockAt(code, headerEnd);
    for (const r of body.matchAll(/:\s*\[*\s*([_A-Za-z]\w*)/g)) {
      const typeName = r[1] ?? "";
      refer(typeName, name, start + (r.index ?? 0) + r[0].length - typeName.length);
    }
  }
  return { stats, defined: [...defined], references };
}

/** The producer of the diagnostics discovery publishes for schema files. */
export const DIAGNOSTICS_SOURCE = "graphql-schema";

/** Named types used but defined nowhere in the schema (IDEA's "Schema errors"). */
export function unresolvedTypes(project: SchemaProject): Array<{ path: string; diagnostic: Diagnostic }> {
  const known = new Set([...BUILTIN_TYPES, ...project.files.flatMap((f) => f.defined)]);
  return project.files.flatMap((f) =>
    f.references
      .filter((r) => !known.has(r.name))
      .map((r) => ({
        path: f.path,
        diagnostic: {
          range: { start: { line: r.line, col: r.col }, end: { line: r.line, col: r.col + r.name.length } },
          severity: "error" as const,
          message: tx`The field type '${r.name}' is not present when resolving type '${r.owner}'`,
          source: "graphql",
          server: DIAGNOSTICS_SOURCE,
          code: null,
        },
      })),
  );
}

export function schemaStats(project: SchemaProject): SchemaStats {
  const total: SchemaStats = { types: 0, inputs: 0, enums: 0, directives: 0 };
  for (const f of project.files) {
    total.types += f.stats.types;
    total.inputs += f.stats.inputs;
    total.enums += f.stats.enums;
    total.directives += f.stats.directives;
  }
  return total;
}

function relativeTo(root: string, path: string): string | null {
  if (root === "/") return path.replace(/^\//, "");
  return path.startsWith(root + "/") ? path.slice(root.length + 1) : null;
}

function matchesGlobs(project: SchemaProject, globs: readonly string[], path: string): boolean {
  const rel = relativeTo(project.root, path);
  return rel !== null && globs.some((g) => globToRegExp(g).test(rel));
}

/**
 * Which of one config's `projects` the file `path` belongs to, as graphql-config picks it: the first
 * whose schema, documents or `include` (less `exclude`) match, else the first with neither of those two.
 * The schema file introspection writes for a project is its own, whatever its globs.
 */
export function projectForFile(projects: readonly SchemaProject[], path: string): SchemaProject | null {
  const [only] = projects;
  if (only && only.name === null) return only;
  return (
    projects.find((p) => introspectionTarget(p) === path) ??
    projects.find(
      (p) =>
        matchesGlobs(p, [...p.pointers, ...p.documents], path) ||
        (matchesGlobs(p, p.include, path) && !matchesGlobs(p, p.exclude, path)),
    ) ??
    projects.find((p) => !p.include.length && !p.exclude.length) ??
    null
  );
}

/**
 * The schemas of a project: one per config file (or per entry of its `projects`), its `schema` globs
 * picking files under the config's folder; with no config, every GraphQL file is in the default schema.
 */
export function discoverSchemas(
  root: string,
  configs: ReadonlyArray<{ path: string; config: GraphQLConfig }>,
  files: readonly SchemaFile[],
): SchemaProject[] {
  if (!configs.length) {
    return [
      {
        key: "default",
        name: null,
        configPath: null,
        root,
        pointers: [],
        documents: [],
        include: [],
        exclude: [],
        files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
        remote: [],
        endpoints: [],
        dynamic: false,
        variables: [],
      },
    ];
  }
  // A config that can be read goes before one that is code: the first in a folder supplies its endpoints.
  return [...configs]
    .sort((a, b) => Number(a.config.dynamic) - Number(b.config.dynamic) || a.path.localeCompare(b.path))
    .flatMap(({ path, config }) => {
      const scopes: Array<ConfigScope & { name: string | null }> = config.projects.length
        ? config.projects
        : [{ ...config, name: null }];
      return scopes.map((scope) => ({ path, config, scope }));
    })
    .map(({ path, config, scope }) => {
      const { name } = scope;
      const dir = path.slice(0, path.lastIndexOf("/")) || "/";
      const globs = scope.schema.filter((p) => !isUrl(p)).map(globToRegExp);
      return {
        key: name === null ? path : `${path}:${name}`,
        name,
        configPath: path,
        root: dir,
        pointers: scope.schema.filter((p) => !isUrl(p)),
        documents: scope.documents,
        include: scope.include,
        exclude: scope.exclude,
        files: files
          .filter((f) => {
            const rel = relativeTo(dir, f.path);
            return rel !== null && globs.some((g) => g.test(rel));
          })
          .sort((a, b) => a.path.localeCompare(b.path)),
        remote: scope.schema.filter(isUrl),
        endpoints: scope.endpoints,
        dynamic: config.dynamic,
        variables: config.variables,
      };
    });
}

// --- tool window tree ------------------------------------------------------------------------

export type SchemaNode =
  | { kind: "project"; key: string; project: SchemaProject }
  | { kind: "summary"; key: string; project: SchemaProject }
  | { kind: "file"; key: string; file: SchemaFile }
  | { kind: "remote"; key: string; url: string }
  | { kind: "errors"; key: string; project: SchemaProject }
  | { kind: "error"; key: string; path: string; diagnostic: Diagnostic }
  | { kind: "noErrors"; key: string }
  | { kind: "endpoints"; key: string; project: SchemaProject }
  | { kind: "endpoint"; key: string; endpoint: Endpoint }
  | { kind: "noEndpoints"; key: string; project: SchemaProject };

export function projectNodes(projects: readonly SchemaProject[]): SchemaNode[] {
  return projects.map((project) => ({ kind: "project", key: project.key, project }));
}

/**
 * A schema's errors: unresolved types found by discovery, and the errors and warnings
 * the language server reports for its open files (the same problem only once).
 */
export function schemaProblems(
  project: SchemaProject,
  diagnosticsFor: (path: string) => readonly Diagnostic[],
): Array<{ path: string; diagnostic: Diagnostic }> {
  const own = unresolvedTypes(project);
  const seen = new Set(own.map(({ path, diagnostic: d }) => `${path}:${d.range.start.line}:${d.range.start.col}`));
  const reported = project.files.flatMap((f) =>
    diagnosticsFor(f.path)
      // Discovery's own, published for editors, may be another schema's that shares the file.
      .filter((d) => d.server !== DIAGNOSTICS_SOURCE)
      .filter((d) => d.severity === "error" || d.severity === "warning")
      .filter((d) => !seen.has(`${f.path}:${d.range.start.line}:${d.range.start.col}`))
      .map((diagnostic) => ({ path: f.path, diagnostic })),
  );
  return [...own, ...reported];
}

export function childNodes(
  node: SchemaNode,
  diagnosticsFor: (path: string) => readonly Diagnostic[],
): SchemaNode[] | undefined {
  const k = node.key;
  switch (node.kind) {
    case "project":
      return [
        { kind: "summary", key: `${k}#summary`, project: node.project },
        { kind: "errors", key: `${k}#errors`, project: node.project },
        { kind: "endpoints", key: `${k}#endpoints`, project: node.project },
      ];
    case "summary":
      return [
        ...node.project.files.map((file): SchemaNode => ({ kind: "file", key: `${k}:${file.path}`, file })),
        ...node.project.remote.map((url): SchemaNode => ({ kind: "remote", key: `${k}:${url}`, url })),
      ];
    case "errors": {
      const problems = schemaProblems(node.project, diagnosticsFor);
      if (!problems.length) return [{ kind: "noErrors", key: `${k}:none` }];
      return problems.map(({ path, diagnostic: d }, i) => ({
        kind: "error",
        key: `${k}:${i}:${path}:${d.range.start.line}:${d.range.start.col}`,
        path,
        diagnostic: d,
      }));
    }
    case "endpoints":
      if (!node.project.endpoints.length) return [{ kind: "noEndpoints", key: `${k}:none`, project: node.project }];
      return node.project.endpoints.map((endpoint) => ({ kind: "endpoint", key: `${k}:${endpoint.name}`, endpoint }));
    default:
      return undefined;
  }
}

// --- query execution -------------------------------------------------------------------------

/** A top-level definition of an executable document. */
export interface Definition {
  kind: "operation" | "fragment" | "other";
  name: string | null;
  from: number;
  to: number;
}

/** Top-level definitions of `doc`, found by brace matching outside comments and strings. */
export function topLevelDefinitions(doc: string): Definition[] {
  const code = codeOnly(doc);
  const out: Definition[] = [];
  let i = 0;
  while (i < code.length) {
    while (i < code.length && /[\s,]/.test(code.charAt(i))) i++;
    if (i >= code.length) break;
    const from = i;
    const open = code.indexOf("{", i);
    if (open < 0) break;
    let depth = 0;
    let j = open;
    for (; j < code.length; j++) {
      if (code[j] === "{") depth++;
      else if (code[j] === "}" && --depth === 0) break;
    }
    const to = Math.min(j + 1, code.length);
    const header = code.slice(from, open).trim();
    const m = /^(query|mutation|subscription|fragment)\b\s*([_A-Za-z]\w*)?/.exec(header);
    const kind = !header || (m && m[1] !== "fragment") ? "operation" : m ? "fragment" : "other";
    out.push({ kind, name: m?.[2] ?? null, from, to });
    i = to;
  }
  return out;
}

export interface QueryContext {
  /** What is sent. */
  text: string;
  /** The parts of the document it comes from (the rest is greyed out, as in IDEA). */
  ranges: Array<{ from: number; to: number }>;
}

/**
 * What Execute GraphQL sends, as IDEA's GraphQL plugin picks it: the selection; else the
 * operation around the caret with the fragments it uses; else the whole document.
 */
export function queryContext(doc: string, selection: { from: number; to: number } | null): QueryContext {
  if (selection && selection.to > selection.from)
    return { text: doc.slice(selection.from, selection.to).trim(), ranges: [selection] };
  const whole = { text: doc.trim(), ranges: [{ from: 0, to: doc.length }] };
  const defs = topLevelDefinitions(doc);
  const caret = selection?.from ?? -1;
  const op = defs.find((d) => d.kind === "operation" && d.from <= caret && caret <= d.to);
  if (!op) return whole;
  const code = codeOnly(doc);
  const fragments = new Map(defs.filter((d) => d.kind === "fragment" && d.name).map((d) => [d.name!, d]));
  const used = new Set<string>();
  const visit = (d: Definition) => {
    for (const s of code.slice(d.from, d.to).matchAll(/\.\.\.\s*([_A-Za-z]\w*)/g)) {
      const name = s[1] ?? "";
      const fragment = fragments.get(name);
      if (name === "on" || !fragment || used.has(name)) continue;
      used.add(name);
      visit(fragment);
    }
  };
  visit(op);
  const sent = defs.filter((d) => d === op || (d.kind === "fragment" && used.has(d.name ?? "")));
  return {
    text: sent.map((d) => doc.slice(d.from, d.to)).join("\n\n"),
    ranges: sent.map(({ from, to }) => ({ from, to })),
  };
}

export function queryText(doc: string, selection: { from: number; to: number } | null): string {
  return queryContext(doc, selection).text;
}

/** The parts of `[0, length)` outside `ranges` (sorted, non-overlapping). */
export function outsideRanges(
  length: number,
  ranges: ReadonlyArray<{ from: number; to: number }>,
): Array<{ from: number; to: number }> {
  const out: Array<{ from: number; to: number }> = [];
  let pos = 0;
  for (const r of [...ranges].sort((a, b) => a.from - b.from)) {
    if (r.from > pos) out.push({ from: pos, to: r.from });
    pos = Math.max(pos, r.to);
  }
  if (pos < length) out.push({ from: pos, to: length });
  return out;
}

/** Errors in a GraphQL response body (`errors` array), 0 when it is not a GraphQL response. */
export function responseErrorCount(body: string | null): number {
  if (!body) return 0;
  try {
    const errors = (JSON.parse(body) as { errors?: unknown }).errors;
    return Array.isArray(errors) ? errors.length : 0;
  } catch {
    return 0;
  }
}

/** An `.http` request posting `query` (and `variables`) to `endpoint`, for the HTTP client to execute. */
export function httpRequestText(endpoint: Endpoint, query: string, variables: JsonValue | null = null): string {
  const headers = { "Content-Type": "application/json", ...endpoint.headers };
  return [
    `POST ${endpoint.url}`,
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    "",
    jsonWithoutTemplates(variables ? { query, variables } : { query }),
    "",
  ].join("\n");
}

/**
 * JSON the HTTP client sends as written, with numeric values kept exact (a BIGINT
 * variable must not round on its way to the endpoint): it expands `{{name}}`, which a
 * GraphQL selection (`{ a { b }}`) can contain, so braces inside strings are escaped.
 */
export function jsonWithoutTemplates(value: unknown): string {
  return stringifyJson(toJsonValue(value)).replace(/"(?:[^"\\]|\\.)*"/g, (s) =>
    s.replace(/[{}]/g, (c) => (c === "{" ? "\\u007b" : "\\u007d")),
  );
}

/** The variables editor's text: empty, or a JSON object (numeric literals kept exact). */
export function parseVariables(text: string): { variables: JsonValue | null } | { error: string } {
  if (!text.trim()) return { variables: null };
  const v = parseJsonText(text);
  if (v === null) {
    try {
      JSON.parse(text);
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
    return { error: "Variables must be a JSON object" };
  }
  return v.t === "obj" ? { variables: v } : { error: "Variables must be a JSON object" };
}

/** Pretty-prints a JSON body with numeric values kept exact; other bodies are shown as received. */
export function formatBody(body: string | null): string {
  if (body === null) return "";
  try {
    return formatJsonText(body, 2, true) ?? body;
  } catch {
    return body;
  }
}

// --- introspection ---------------------------------------------------------------------------

/** graphql-js `getIntrospectionQuery()` with descriptions. */
export const INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types { ...FullType }
    directives { name description locations args { ...InputValue } }
  }
}
fragment FullType on __Type {
  kind name description
  fields(includeDeprecated: true) {
    name description args { ...InputValue } type { ...TypeRef } isDeprecated deprecationReason
  }
  inputFields { ...InputValue }
  interfaces { ...TypeRef }
  enumValues(includeDeprecated: true) { name description isDeprecated deprecationReason }
  possibleTypes { ...TypeRef }
}
fragment InputValue on __InputValue { name description type { ...TypeRef } defaultValue }
fragment TypeRef on __Type {
  kind name ofType { kind name ofType { kind name ofType { kind name ofType {
    kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } }
}`;

interface TypeRef {
  kind: string;
  name: string | null;
  ofType?: TypeRef | null;
}
interface InputValue {
  name: string;
  description?: string | null;
  type: TypeRef;
  defaultValue?: string | null;
}
interface Deprecation {
  isDeprecated?: boolean;
  deprecationReason?: string | null;
}
interface Field extends Deprecation {
  name: string;
  description?: string | null;
  args?: InputValue[];
  type: TypeRef;
}
interface EnumValue extends Deprecation {
  name: string;
  description?: string | null;
}
interface FullType {
  kind: string;
  name: string;
  description?: string | null;
  fields?: Field[] | null;
  inputFields?: InputValue[] | null;
  interfaces?: TypeRef[] | null;
  enumValues?: EnumValue[] | null;
  possibleTypes?: TypeRef[] | null;
}
interface IntrospectionSchema {
  queryType?: { name: string } | null;
  mutationType?: { name: string } | null;
  subscriptionType?: { name: string } | null;
  types: FullType[];
  directives?: Array<{ name: string; description?: string | null; locations: string[]; args?: InputValue[] }>;
}

const BUILTIN_SCALARS = new Set(["String", "Int", "Float", "Boolean", "ID"]);
/** Spec directives every server has; `@oneOf` is printed, as IDEA does. */
const BUILTIN_DIRECTIVES = new Set(["include", "skip", "deprecated", "specifiedBy"]);

/** First line of a schema file written by "Get GraphQL Schema from Endpoint" (IDEA's). */
export const GENERATED_HEADER = "# This file was generated. Do not edit manually.";

/** IDEA (graphql-java's SchemaPrinter) indents by four spaces. */
const INDENT = "    ";

/** IDEA prints types grouped by kind, each group by name. */
const KIND_ORDER = ["INTERFACE", "UNION", "OBJECT", "ENUM", "SCALAR", "INPUT_OBJECT"];

const byName = <T extends { name: string }>(list: readonly T[] | null | undefined): T[] =>
  [...(list ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

function printTypeRef(t: TypeRef): string {
  if (t.kind === "NON_NULL" && t.ofType) return `${printTypeRef(t.ofType)}!`;
  if (t.kind === "LIST" && t.ofType) return `[${printTypeRef(t.ofType)}]`;
  return t.name ?? "";
}

function printDescription(text: string | null | undefined, indent: string): string {
  if (!text) return "";
  if (!text.includes("\n")) return `${indent}${JSON.stringify(text)}\n`;
  const body = text
    .replace(/"""/g, '\\"""')
    .split("\n")
    .map((l) => (l ? indent + l : l))
    .join("\n");
  return `${indent}"""\n${body}\n${indent}"""\n`;
}

function printDeprecated(d: Deprecation): string {
  if (!d.isDeprecated) return "";
  return d.deprecationReason && d.deprecationReason !== "No longer supported"
    ? ` @deprecated(reason: ${JSON.stringify(d.deprecationReason)})`
    : " @deprecated";
}

function printInputValue(v: InputValue): string {
  return `${v.name}: ${printTypeRef(v.type)}${v.defaultValue != null ? ` = ${v.defaultValue}` : ""}`;
}

function printArgs(list: InputValue[] | undefined): string {
  return list?.length ? `(${list.map(printInputValue).join(", ")})` : "";
}

function printBlock(lines: string[]): string {
  return lines.length ? ` {\n${lines.join("\n")}\n}` : "";
}

function printType(t: FullType): string {
  const head = printDescription(t.description, "");
  switch (t.kind) {
    case "SCALAR":
      return `${head}scalar ${t.name}`;
    case "OBJECT":
    case "INTERFACE": {
      const impl = t.interfaces?.length ? ` implements ${t.interfaces.map(printTypeRef).join(" & ")}` : "";
      const fields = byName(t.fields).map(
        (f) =>
          `${printDescription(f.description, INDENT)}${INDENT}${f.name}${printArgs(f.args)}: ${printTypeRef(f.type)}${printDeprecated(f)}`,
      );
      return `${head}${t.kind === "OBJECT" ? "type" : "interface"} ${t.name}${impl}${printBlock(fields)}`;
    }
    case "UNION":
      return `${head}union ${t.name} = ${(t.possibleTypes ?? []).map(printTypeRef).join(" | ")}`;
    case "ENUM":
      return `${head}enum ${t.name}${printBlock(
        (t.enumValues ?? []).map(
          (v) => `${printDescription(v.description, INDENT)}${INDENT}${v.name}${printDeprecated(v)}`,
        ),
      )}`;
    case "INPUT_OBJECT":
      return `${head}input ${t.name}${printBlock(
        byName(t.inputFields).map((v) => `${printDescription(v.description, INDENT)}${INDENT}${printInputValue(v)}`),
      )}`;
    default:
      return "";
  }
}

/**
 * The schema file "Get GraphQL Schema from Endpoint" writes for an introspection response
 * body (`{"data":{"__schema":…}}`), laid out as IDEA writes it. Throws when there is no schema.
 */
export function introspectionToSdl(body: string): string {
  const json = JSON.parse(body) as { data?: { __schema?: IntrospectionSchema }; errors?: Array<{ message: string }> };
  const schema = json.data?.__schema;
  if (!schema) throw new Error(json.errors?.map((e) => e.message).join("\n") || "The response has no __schema");
  const roots: Array<[string, string | undefined]> = [
    ["query", schema.queryType?.name],
    ["mutation", schema.mutationType?.name],
    ["subscription", schema.subscriptionType?.name],
  ];
  const ops = roots.filter(([, name]) => name).map(([op, name]) => `${INDENT}${op}: ${name}`);
  const parts = [`schema {\n${ops.join("\n")}\n}`];
  for (const d of byName(schema.directives)) {
    if (BUILTIN_DIRECTIVES.has(d.name)) continue;
    parts.push(
      `${printDescription(d.description, "")}directive @${d.name}${printArgs(d.args)} on ${d.locations.join(" | ")}`,
    );
  }
  const types = schema.types.filter(
    (t) => !t.name.startsWith("__") && !(t.kind === "SCALAR" && BUILTIN_SCALARS.has(t.name)),
  );
  for (const kind of KIND_ORDER) for (const t of byName(types.filter((x) => x.kind === kind))) parts.push(printType(t));
  return `${GENERATED_HEADER}\n\n${parts.filter(Boolean).join("\n\n")}\n`;
}

/**
 * Where "Get GraphQL Schema from Endpoint" writes (IDEA): the config's first schema
 * pointer naming a file, else `schema.graphql` next to the config (`<name>.schema.graphql` for
 * one of several projects, which would overwrite each other's).
 */
export function introspectionTarget(project: SchemaProject): string {
  const own = project.name === null ? "" : `${project.name.replace(/[\\/:*?"<>|]+/g, "-")}.`;
  const file = project.pointers.find((p) => !/[*?{[]/.test(p)) ?? `${own}schema.graphql`;
  const base = project.root === "/" ? "" : project.root;
  return `${base}/${file.replace(/^\.\//, "")}`;
}
