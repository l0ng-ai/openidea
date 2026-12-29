import { formatArgs } from "@/platform/commandLine";
/** Run configuration helpers: grouping, overriding, validation and argument parsing. */
import type { RunConfig } from "@/platform/ipc";
import { useRunConfigTypes, type RunConfigTypeContribution } from "@/workbench/contributions";

function matchingType(config: Pick<RunConfig, "kind"> & { id?: string }): RunConfigTypeContribution | undefined {
  const types = useRunConfigTypes.getState().types;
  const exact = types.get(config.kind);
  if (exact) return exact;
  if (config.kind === "plugin" && config.id?.startsWith("plugin:")) {
    for (const t of types.values()) {
      if (t.matches?.(config as RunConfig)) return t;
    }
  }
  return undefined;
}

const KIND_LABELS: Record<string, string> = {
  npm: "npm",
  deno: "Deno",
  bun: "Bun",
  cargo: "Cargo",
  gradle: "Gradle",
  maven: "Maven",
  go: "Go",
  python: "Python",
  pytest: "pytest",
  unittest: "Python unittest",
  doctest: "Python doctest",
  phpunit: "PHPUnit",
  composer: "Composer",
  make: "Make",
  cmake: "CMake",
  just: "Just",
  sbt: "sbt Task",
  shell: "Shell Script",
  program: "Program",
  compound: "Compound",
  application: "Application",
  "jar-application": "JAR Application",
  "spring-boot": "Spring Boot",
  node: "Node.js",
  "java-file": "Java Single File",
  rustc: "Rust Single File",
  kotlinc: "Kotlin Single File",
  cc: "C/C++ Single File",
  native: "Native Executable",
  "cmake-application": "CMake Application",
  ruby: "Ruby",
  php: "PHP",
  perl: "Perl",
  lua: "Lua",
  r: "R",
  swift: "Swift",
  dart: "Dart",
  elixir: "Elixir",
  "scala-cli": "Scala CLI",
  kotlin: "Kotlin Script",
};

export const KIND_OPTIONS = Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }));
/**
 * The menu category of a run configuration kind, for the Services "Add Service"
 * menu (IDEA's template groups): a registered type's group (Docker, Servers),
 * else its language/tool category, else "Others".
 */
export const KIND_CATEGORIES: Record<string, string> = {
  "spring-boot": "Java",
  application: "Java",
  "jar-application": "Java",
  native: "Java",
  "java-file": "Java",
  kotlin: "Java",
  kotlinc: "Java",
  "scala-cli": "Java",
  maven: "Build Tools",
  gradle: "Build Tools",
  cmake: "Build Tools",
  make: "Build Tools",
  just: "Build Tools",
  sbt: "Build Tools",
  npm: "JavaScript",
  node: "JavaScript",
  bun: "JavaScript",
  deno: "JavaScript",
  cypress: "JavaScript",
  python: "Python",
  pytest: "Python",
  unittest: "Python",
  doctest: "Python",
  cargo: "Rust",
  rustc: "Rust",
  go: "Go",
  cc: "C/C++",
  "cmake-application": "C/C++",
  shell: "Shell",
  program: "Shell",
};

/** Category order of the Add Service menu; unlisted categories (plugins) sort after, then "Others". */
export const CATEGORY_ORDER: readonly string[] = [
  "Java",
  "Build Tools",
  "JavaScript",
  "Python",
  "Rust",
  "Go",
  "C/C++",
  "Shell",
  "Servers",
  "Docker",
];

export function categoryOf(kind: string): string {
  return useRunConfigTypes.getState().types.get(kind)?.group ?? KIND_CATEGORIES[kind] ?? "Others";
}

export function kindLabel(kind: string): string {
  const type = useRunConfigTypes.getState().types.get(kind);
  return type?.label ?? KIND_LABELS[kind] ?? (kind ? kind[0]!.toUpperCase() + kind.slice(1) : "Other");
}

export function configIcon(config: Pick<RunConfig, "kind" | "isTest"> & { id?: string }): string {
  switch (config.kind) {
    case "compound":
      return "gutter-run-all";
    case "program":
    case "jar-application":
      return "file-binary";
    case "spring-boot":
      return "spring-boot";
    case "tomcat":
      return "tomcat";
    case "npm":
      return "file-npm";
    case "bun":
      return "file-bun";
    case "deno":
      return "file-ts";
    case "cargo":
      return "file-cargo";
    case "gradle":
      return "file-gradle";
    case "maven":
      return "file-maven";
    case "make":
      return "file-makefile";
    case "cmake":
      return "file-cmake";
    case "dotnet":
    case "dotnet-test":
      return "file-csharp";
    case "go":
      return config.isTest ? "go-test" : "file-go";
    case "rebar3":
    case "escript":
      return "file-erlang";
    case "mix":
      return "file-elixir";
    case "node":
      return "file-js";
    case "application":
      return config.isTest ? "jvm-test" : "class";
    case "java-file":
      return "file-java";
    case "rustc":
      return "file-rust";
    case "cc":
    case "cmake-application":
      return "file-cpp";
    case "shell":
      return "file-shell";
    case "ruby":
      return "file-ruby";
    case "php":
      return "file-php";
    case "perl":
      return "file-perl";
    case "lua":
      return "file-lua";
    case "r":
      return "file-r";
    case "swift":
    case "swiftpm":
    case "xcode-test":
      return "file-swift";
    case "dart":
      return "file-dart";
    case "elixir":
      return "file-elixir";
    case "scala-cli":
    case "sbt":
      return "file-scala";
    case "kotlinc":
      return "file-kotlin";
    case "kotlin":
      return "file-kotlin-script";
    case "zig":
    case "zig-application":
      return "file-zig";
    case "gleam":
      return "file-gleam";
    case "native":
      return "file-binary";
    case "python":
    case "pytest":
    case "unittest":
    case "doctest":
      return "file-python";
    case "phpunit":
    case "composer":
      return "file-php";
    case "dart-command":
      return "file-dart";
    default:
      return matchingType(config)?.icon ?? (config.isTest ? "jvm-test" : "terminal");
  }
}

export interface ConfigGroup {
  kind: string;
  label: string;
  configs: RunConfig[];
}

/** Groups by kind, keeping the backend's order (detection order) within and across groups. */
export function groupConfigs(configs: readonly RunConfig[]): ConfigGroup[] {
  const groups = new Map<string, ConfigGroup>();
  for (const c of configs) {
    // A dynamic `kind: "plugin"` config belongs to the declared type its id matches,
    // so it groups with manually created configs of that type (same label/icon).
    const type = matchingType(c);
    const kind = type?.id ?? c.kind;
    let g = groups.get(kind);
    if (!g) groups.set(kind, (g = { kind, label: type?.label ?? kindLabel(c.kind), configs: [] }));
    g.configs.push(c);
  }
  return [...groups.values()];
}

/** Configs persisted in `.openidea/run.toml` (everything not regenerated by detection). */
export function userConfigs(configs: readonly RunConfig[]): RunConfig[] {
  return configs.filter((c) => !c.detected);
}

/**
 * Applies an edit. Editing a detected config produces a user copy with the
 * same id, which then overrides the detected one (`run_configs` drops detected
 * entries whose id a user config shares).
 */
export function upsertConfig(configs: readonly RunConfig[], edited: RunConfig): RunConfig[] {
  const next: RunConfig = { ...edited, detected: false };
  const i = configs.findIndex((c) => c.id === edited.id);
  if (i < 0) return [...configs, next];
  const out = [...configs];
  out[i] = next;
  return out;
}

/**
 * The saved configurations after "Create Run Configuration" for `config`, or `null` when one with
 * its id is already saved: that one opens as the user left it. Gutter and tool-window actions
 * build their configuration with a fixed id, so saving it again would reset the user's edits
 * (a Dockerfile configuration's bound ports, #6047).
 */
export function createdConfigs(
  configs: readonly RunConfig[],
  temporary: readonly string[],
  config: RunConfig,
): RunConfig[] | null {
  const saved = configs.filter((c) => !c.detected && !temporary.includes(c.id));
  if (saved.some((c) => c.id === config.id)) return null;
  return [...saved, { ...config, detected: false }];
}

export function removeConfig(configs: readonly RunConfig[], id: string): RunConfig[] {
  return configs.filter((c) => c.id !== id);
}

/** Merges detected + user configs the way the backend does (user ids win, user configs last). */
export function mergeConfigs(detected: readonly RunConfig[], user: readonly RunConfig[]): RunConfig[] {
  const ids = new Set(user.map((u) => u.id));
  return [...detected.filter((d) => !ids.has(d.id)), ...user];
}

let counter = 0;
export function uid(): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `user:${rnd}${++counter}`;
}

/**
 * What follows the name of one of `entries`: its module directory, when several of them have that name.
 */
export function moduleSuffixes(entries: readonly RunConfig[]): (config: RunConfig) => string {
  const count = new Map<string, number>();
  for (const c of entries) count.set(c.name, (count.get(c.name) ?? 0) + 1);
  return (c) => {
    if ((count.get(c.name) ?? 0) < 2) return "";
    const relativeCwd =
      c.cwd && !c.cwd.startsWith("/") && !c.cwd.startsWith("\\") && !/^[A-Za-z]:/.test(c.cwd) ? c.cwd : null;
    const module = c.module ?? relativeCwd;
    return module ? ` (${module})` : "";
  };
}

/** The label of `config` beside `configs`; a session's configuration keeps the name it was launched with. */
export function configLabel(config: RunConfig, configs: readonly RunConfig[]): string {
  return config.name + moduleSuffixes([config, ...configs.filter((c) => c.id !== config.id)])(config);
}

export function uniqueName(base: string, configs: readonly RunConfig[]): string {
  const names = new Set(configs.map((c) => c.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) {
    const n = `${base} (${i})`;
    if (!names.has(n)) return n;
  }
}

export function newConfig(configs: readonly RunConfig[]): RunConfig {
  return {
    id: uid(),
    name: uniqueName("Unnamed", configs),
    kind: "shell",
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: null,
  };
}

export function duplicateConfig(config: RunConfig, configs: readonly RunConfig[]): RunConfig {
  return {
    ...structuredClone(config),
    id: uid(),
    name: uniqueName(`${config.name} (copy)`, configs),
    detected: false,
  };
}

/** Field errors: `name`, `command`, `env`, `cwd`, `compound`, `beforeLaunch` or a type param key. */
export type ConfigErrors = Partial<Record<string, string>>;

export function moduleTaskError(config: RunConfig, target: string): string | null {
  if (config.module == null) return "Select a module for the Build Module task";
  if (config.module !== target) return "The Build Module task uses a different module; remove it and add it again";
  return null;
}

/** Before launch tasks complete without a target (`tomcatBuild` is `TOMCAT_BUILD_TASK`, Tomcat's artifact Build). */
const TARGETLESS_TASKS = new Set(["build", "buildArtifacts", "dotnetBuild", "run", "tomcatBuild"]);

export function validateConfig(config: RunConfig, all: readonly RunConfig[] = []): ConfigErrors {
  const errors: ConfigErrors = {};
  if (!config.name.trim()) errors.name = "Name is required";
  else if (all.some((c) => c.id !== config.id && c.name.trim() === config.name.trim()))
    errors.name = "Another configuration has this name";
  if (config.kind === "compound") {
    const children = config.compound ?? [];
    if (!children.length) errors.compound = "Add at least one configuration";
    else if (compoundCycle(config, all)) errors.compound = "A compound configuration can't include itself";
    else if (children.some((id) => !all.some((c) => c.id === id)))
      errors.compound = "Some configurations no longer exist";
  } else {
    const type = matchingType(config);
    if (!config.command.trim() && !type?.debugOnly && !type?.commandOptional) errors.command = "Command is required";
  }
  for (const t of config.beforeLaunch ?? []) {
    if (
      (t.kind === "run" || (t.kind === "build" && t.target)) &&
      (t.target === config.id || !all.some((c) => c.id === t.target))
    )
      errors.beforeLaunch = "A before launch task runs a missing configuration or this one";
    else if (t.kind === "buildModule") {
      const error = moduleTaskError(config, t.target ?? "");
      if (error) errors.beforeLaunch = error;
    } else if (!TARGETLESS_TASKS.has(t.kind) && !(t.target ?? "").trim())
      errors.beforeLaunch = "A before launch task is incomplete";
  }
  for (const key of Object.keys(config.env)) {
    if (!key.trim()) {
      errors.env = "Environment variable names can't be empty";
      break;
    }
    if (/[=\s\0]/.test(key)) {
      errors.env = `Invalid environment variable name: ${key}`;
      break;
    }
  }
  if (config.cwd && /\0/.test(config.cwd)) errors.cwd = "Invalid directory";
  return errors;
}

export const hasErrors = (e: ConfigErrors) => Object.keys(e).length > 0;

export { parseArgs, formatArgs } from "@/platform/commandLine";

/** Display command line, e.g. `pnpm run dev`. */
export function commandLine(config: Pick<RunConfig, "command" | "args">): string {
  return [config.command, formatArgs(config.args)].filter(Boolean).join(" ");
}

/** Whether compound `config` reaches itself through its children. */
export function compoundCycle(config: RunConfig, all: readonly RunConfig[]): boolean {
  const byId = new Map(all.map((c) => [c.id, c]));
  byId.set(config.id, config);
  const seen = new Set<string>();
  const visit = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    return (byId.get(id)?.compound ?? []).some((child) => child === config.id || visit(child));
  };
  return visit(config.id);
}

/** The configurations a compound starts (nested compounds flattened, each once). */
export function compoundChildren(config: RunConfig, all: readonly RunConfig[]): RunConfig[] {
  const out: RunConfig[] = [];
  const seen = new Set<string>([config.id]);
  const walk = (ids: readonly string[]) => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const c = all.find((x) => x.id === id);
      if (!c) continue;
      if (c.kind === "compound") walk(c.compound ?? []);
      else out.push(c);
    }
  };
  walk(config.compound ?? []);
  return out;
}

/** IDEA's one-line environment field: `A=1;B=2` (`;` and `\` in values escaped). */
export function formatEnv(env: RunConfig["env"]): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v.replace(/[\\;]/g, (c) => `\\${c}`)}`)
    .join(";");
}

/** The field's variables; ones not edited keep the line breaks a one-line input can't hold. */
export function editedEnv(env: RunConfig["env"], text: string): RunConfig["env"] {
  return Object.fromEntries(
    parseEnv(text).map(({ key, value }) => {
      const old = env[key];
      return [key, old?.replace(/[\r\n]/g, "") === value ? old : value];
    }),
  );
}

/** Parses the one-line field: `A=1;B=2`. */
export function parseEnv(text: string): Array<{ key: string; value: string }> {
  const entries: string[] = [];
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && (text[i + 1] === ";" || text[i + 1] === "\\")) cur += text[++i];
    else if (ch === ";") {
      entries.push(cur);
      cur = "";
    } else cur += ch;
  }
  entries.push(cur);
  const out: Array<{ key: string; value: string }> = [];
  for (const raw of entries) {
    const line = raw.trimStart();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out.push({ key: line.slice(0, eq).trim(), value: line.slice(eq + 1) });
  }
  return out;
}

const DOTENV_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r" };

/** A quoted value at the start of `text`, which may span lines, and the text after its closing quote. */
function quotedEnvValue(text: string): { value: string; rest: string } | null {
  const m = /^(?:'([^']*)'|"([^"\\]*(?:\\[^][^"\\]*)*)")/.exec(text);
  if (!m) return null;
  const value = m[1] ?? m[2]!.replace(/\\([^])/gu, (_, c: string) => DOTENV_ESCAPES[c] ?? c);
  return { value, rest: text.slice(m[0].length) };
}

/** `.env` lines, read as `crates/ide-run/src/envfile.rs` does, except that `${VAR}` stays as written. */
function parseDotenv(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trimStart().replace(/^export\s+/, "");
    const eq = line.indexOf("=");
    if (eq <= 0 || line.startsWith("#")) continue;
    const after = line.slice(eq + 1);
    let value = after.trim();
    if (/^["']/.test(value)) {
      const quoted = quotedEnvValue([after.trimStart(), ...lines.slice(i + 1)].join("\n"));
      const end = quoted ? lines.length - quoted.rest.split("\n").length : i;
      // Text after a quote on a later line: that quote opens another variable's value, this one is unclosed.
      if (quoted && (end === i || /^[^\S\n]*(?:#|\n|$)/.test(quoted.rest))) {
        value = quoted.value;
        i = end;
      }
    } else value = after.split(/\s#/, 1)[0]!.trim();
    out.push({ key: line.slice(0, eq).trim(), value });
  }
  return out;
}

/** Parses pasted variables: `.env` lines, or the text of the one-line field. */
export function parsePastedEnv(text: string): Array<{ key: string; value: string }> {
  const line = text.trim();
  if (line.includes("\n")) return parseDotenv(text);
  const quoted = quotedEnvValue(line.slice(line.indexOf("=") + 1).trimStart());
  const oneVariable = quoted ? /^\s*(#|$)/.test(quoted.rest) : !/;|\\\\/.test(line);
  return oneVariable ? parseDotenv(line) : parseEnv(line);
}

/** A `NAME=value` line that {@link parsePastedEnv} reads back, quoted only when the value needs it. */
export function envLine(key: string, value: string): string {
  const line = `${key}=${value}`;
  // An opening quote could close on a later line.
  if (!/^\s*["']/.test(value)) {
    const read = parsePastedEnv(line);
    if (read.length === 1 && read[0]!.value === value) return line;
  }
  if (!/['\r]/.test(value)) return `${key}='${value}'`;
  return `${key}="${value.replace(/["\\$]/g, "\\$&").replace(/\r/g, "\\r")}"`;
}
