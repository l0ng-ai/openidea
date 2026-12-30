import { commands, isTauri } from "@/platform/ipc";
import { onLanguageListChanged } from "@/platform/languageList";
/**
 * Editor › Inspections tree: language → language server → diagnostic codes
 * seen, plugins' problems under Plugins, plus the built-in checks; enabled /
 * severity state against a profile's overrides (`@/platform/inspections`).
 */
import {
  BUILTIN_INSPECTIONS,
  INSPECTION_LEVELS,
  codeInspectionId,
  copyProfileName,
  customProfileId,
  enabledByDefault,
  newProfileKey,
  overridesOf,
  producerInspectionId,
  profileDescription,
  profileLabel,
  profileLocation,
  validateInspections,
  validateProfileName,
  type CustomProfile,
  type InspectionLevel,
  type InspectionOverride,
  type InspectionSettingsValid,
  type ProfileId,
  type ProfileLevel,
  type ProfileOverrides,
  type SeenCode,
} from "@/platform/inspections";
import { tx } from "@/platform/i18n";

export interface InspectionNode {
  /** Unique in the tree (a server serving several languages appears under each). */
  key: string;
  /** Inspection id; absent for language / category groups. */
  id?: string;
  name: string;
  description: string;
  children: InspectionNode[];
}

export interface LanguageServers {
  name: string;
  servers: readonly string[];
}

const OTHER = "Other";
const PLUGINS = "Plugins";
const PLUGIN_PREFIX = "plugin:";

function serverNode(
  group: string,
  server: string,
  codes: readonly SeenCode[],
  languages: string,
  plugin?: string,
): InspectionNode {
  const id = producerInspectionId(server);
  return {
    key: `${group}/${id}`,
    id,
    name: plugin ?? server,
    description: plugin
      ? tx`Problems the ${plugin} plugin reports. Severity "As reported" keeps the level the plugin assigns; a code below can override it.`
      : languages
        ? tx`Problems the ${server} language server reports in ${languages} files. Severity "As reported" keeps the level the server assigns; a code below can override it.`
        : tx`Problems the ${server} language server reports. Severity "As reported" keeps the level the server assigns; a code below can override it.`,
    children: codeNodes(group, id, plugin ?? server, codes),
  };
}

function codeNodes(group: string, id: string, owner: string, codes: readonly SeenCode[]): InspectionNode[] {
  return [...codes]
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))
    .map((c) => ({
      key: `${group}/${codeInspectionId(id, c.code)}`,
      id: codeInspectionId(id, c.code),
      name: c.code,
      description: codeDescription(owner, c),
      children: [],
    }));
}

/**
 * The inspection tree: one group per language that has language servers, the
 * built-in checks under their category, and servers known only from seen
 * diagnostics or stored overrides under "Other", plugins (`plugin:<id>`,
 * named by `names`) under "Plugins". Groups sort by name.
 */
export function buildInspectionTree(
  languages: readonly LanguageServers[],
  seen: readonly SeenCode[],
  overrides: readonly ProfileOverrides[] = [],
  names: ReadonlyMap<string, string> = new Map(),
): InspectionNode[] {
  const codes = new Map<string, Map<string, SeenCode>>();
  const addCode = (c: SeenCode) => {
    let m = codes.get(c.producer);
    if (!m) codes.set(c.producer, (m = new Map()));
    if (!m.has(c.code)) m.set(c.code, c);
  };
  seen.forEach(addCode);
  // Codes with stored overrides stay listed even if not seen in this session.
  for (const profile of overrides) {
    for (const id of Object.keys(profile)) {
      // `lsp:<producer>[:<code>]`; a plugin's producer is `plugin:<id>`.
      const m = /^lsp:(plugin:[^:]+|[^:]+)(?::(.+))?$/.exec(id);
      if (m?.[2]) addCode({ producer: m[1]!, code: m[2], source: "", sample: "" });
      else if (m && !codes.has(m[1]!)) codes.set(m[1]!, new Map());
      const builtin = BUILTIN_INSPECTIONS.find((b) => b.byCode && id.startsWith(`${b.id}:`));
      if (builtin)
        addCode({ producer: builtin.producer, code: id.slice(builtin.id.length + 1), source: "", sample: "" });
    }
  }
  const servedBy = new Map<string, string[]>();
  for (const l of languages) {
    for (const s of l.servers) servedBy.set(s, [...(servedBy.get(s) ?? []), l.name]);
  }

  const groups = new Map<string, InspectionNode>();
  const group = (name: string) => {
    let g = groups.get(name);
    if (!g) groups.set(name, (g = { key: `group:${name}`, name, description: "", children: [] }));
    return g;
  };
  for (const l of languages) {
    if (!l.servers.length) continue;
    const g = group(l.name);
    for (const s of l.servers) {
      g.children.push(serverNode(l.name, s, [...(codes.get(s)?.values() ?? [])], servedBy.get(s)!.join(", ")));
    }
  }
  const builtinProducers = new Set(BUILTIN_INSPECTIONS.map((b) => b.producer));
  for (const b of BUILTIN_INSPECTIONS) {
    group(b.group).children.push({
      key: `${b.group}/${b.id}`,
      id: b.id,
      name: b.name,
      description: b.description,
      children: b.byCode ? codeNodes(b.group, b.id, b.name, [...(codes.get(b.producer)?.values() ?? [])]) : [],
    });
  }
  for (const [producer, list] of codes) {
    if (servedBy.has(producer) || builtinProducers.has(producer)) continue;
    if (producer.startsWith(PLUGIN_PREFIX)) {
      const name = names.get(producer) ?? producer.slice(PLUGIN_PREFIX.length);
      group(PLUGINS).children.push(serverNode(PLUGINS, producer, [...list.values()], "", name));
    } else group(OTHER).children.push(serverNode(OTHER, producer, [...list.values()], ""));
  }
  for (const g of groups.values()) {
    g.description = `${g.children.length} inspection${g.children.length === 1 ? "" : "s"}.`;
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Built-in default severity of inspection `id`, or `undefined` when it uses the server's own severity. */
export function defaultSeverityOf(id: string): InspectionLevel | undefined {
  return BUILTIN_INSPECTIONS.find((b) => b.id === id)?.defaultLevel;
}

/** Severity of inspection `id`: its override, else its built-in default, else `inherited` (its producer's). */
export function inspectionSeverity(
  o: ProfileOverrides,
  id: string,
  inherited?: InspectionLevel,
): InspectionLevel | undefined {
  return o[id]?.severity ?? defaultSeverityOf(id) ?? inherited;
}

export type SeverityFilter = "all" | "reported" | InspectionLevel;

export const SEVERITY_FILTER_OPTIONS: readonly { value: SeverityFilter; label: string }[] = [
  { value: "all", label: "All severities" },
  ...INSPECTION_LEVELS.map((l) => ({ value: l.value, label: l.label })),
  { value: "reported", label: "As reported" },
];

export interface InspectionTreeFilters {
  /** Overrides used to resolve each inspection's severity (required for severity filtering). */
  overrides?: ProfileOverrides;
  severity?: SeverityFilter;
  /** Root group name; empty keeps every group. */
  group?: string;
}

/**
 * Nodes whose name, id or description (or an ancestor's name) contain every query word; ancestors
 * kept. `filters.group` keeps one root group; `filters.severity` keeps inspections at that
 * effective severity (`reported`: none of their own or their producer's), keeping ancestors.
 */
export function filterInspectionTree(
  nodes: readonly InspectionNode[],
  query: string,
  filters: InspectionTreeFilters = {},
): InspectionNode[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const overrides = filters.overrides ?? {};
  const severity = filters.severity ?? "all";
  const severityActive = severity !== "all";
  const matchesSeverity = (level: InspectionLevel | undefined) =>
    severity === "reported" ? level === undefined : level === severity;
  const walk = (list: readonly InspectionNode[], trail: string, inherited?: InspectionLevel): InspectionNode[] =>
    list.flatMap((n) => {
      const hay = `${trail} ${n.name} ${n.id ?? ""} ${n.description}`.toLowerCase();
      const text = terms.every((t) => hay.includes(t));
      if (!severityActive && text) return [n];
      const level = n.id ? inspectionSeverity(overrides, n.id, inherited) : inherited;
      const own = text && (!severityActive || (n.id !== undefined && matchesSeverity(level)));
      const children = walk(n.children, `${trail} ${n.name}`, level);
      if (own) return [{ ...n, children: severityActive ? children : n.children }];
      return children.length ? [{ ...n, children }] : [];
    });
  const roots = filters.group ? nodes.filter((n) => n.name === filters.group) : nodes;
  return walk(roots, "");
}

/** `group` when it still names a root group in `nodes`; otherwise `""` (All groups). */
export function reconcileGroupFilter(nodes: readonly InspectionNode[], group: string): string {
  return group && nodes.some((n) => n.name === group) ? group : "";
}

/** Producer inspection id for a per-code inspection (`lsp:<producer>:<code>` or `<byCodeBuiltin>:<code>`). */
function parentInspectionId(id: string): string | null {
  const lsp = /^lsp:(plugin:[^:]+|[^:]+):(.+)$/.exec(id);
  if (lsp) return `lsp:${lsp[1]!}`;
  const builtin = BUILTIN_INSPECTIONS.find((b) => b.byCode && id.startsWith(`${b.id}:`));
  return builtin ? builtin.id : null;
}

/** Inspection ids of a node and its descendants. */
export function inspectionIds(node: InspectionNode): string[] {
  return [...(node.id ? [node.id] : []), ...node.children.flatMap(inspectionIds)];
}

export const isEnabled = (o: ProfileOverrides, id: string): boolean => {
  const parent = parentInspectionId(id);
  if (parent && !isEnabled(o, parent)) return false;
  return o[id]?.enabled ?? enabledByDefault(id);
};

export type CheckState = "on" | "off" | "mixed";

/** Checkbox of a node: an inspection that is off is off; otherwise mixed when some descendant is off. */
export function checkState(o: ProfileOverrides, node: InspectionNode): CheckState {
  if (node.id && !isEnabled(o, node.id)) return "off";
  const ids = inspectionIds(node);
  const on = ids.filter((id) => isEnabled(o, id)).length;
  if (on === ids.length) return "on";
  return on === 0 ? "off" : "mixed";
}

function findNodeById(nodes: readonly InspectionNode[], id: string): InspectionNode | undefined {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findNodeById(n.children, id);
    if (hit) return hit;
  }
  return undefined;
}

function withOverride(o: ProfileOverrides, id: string, patch: Partial<InspectionOverride>): ProfileOverrides {
  const next: Record<string, InspectionOverride> = { ...o };
  const entry: InspectionOverride = { ...o[id], ...patch };
  for (const k of Object.keys(entry) as (keyof InspectionOverride)[]) if (entry[k] === undefined) delete entry[k];
  if (Object.keys(entry).length) next[id] = entry;
  else delete next[id];
  return next;
}

/**
 * Turns a node and all its descendants on or off; an inspection back at its default drops the override.
 * Enabling a per-code child under a disabled producer re-enables the producer while keeping its other
 * known codes disabled, so the tree checkbox becomes mixed and `applyProfile` reports the enabled code.
 */
export function setEnabled(
  o: ProfileOverrides,
  node: InspectionNode,
  enabled: boolean,
  tree?: readonly InspectionNode[],
): ProfileOverrides {
  let next = o;
  if (enabled && node.id) {
    const parent = parentInspectionId(node.id);
    if (parent && !isEnabled(next, parent)) {
      next = withOverride(next, parent, { enabled: true === enabledByDefault(parent) ? undefined : true });
      const parentNode = tree ? findNodeById(tree, parent) : undefined;
      for (const sibling of parentNode?.children ?? []) {
        if (!sibling.id || sibling.id === node.id) continue;
        if (next[sibling.id]?.enabled !== false) {
          next = withOverride(next, sibling.id, {
            enabled: false === enabledByDefault(sibling.id) ? undefined : false,
          });
        }
      }
    }
  }
  return inspectionIds(node).reduce(
    (acc, id) => withOverride(acc, id, { enabled: enabled === enabledByDefault(id) ? undefined : enabled }),
    next,
  );
}

/** `undefined` (or a built-in inspection's own default level) restores the default. */
export function setLevel(o: ProfileOverrides, id: string, level: InspectionLevel | undefined): ProfileOverrides {
  const effective = level !== undefined && level === defaultSeverityOf(id) ? undefined : level;
  return withOverride(o, id, { severity: effective });
}

/** Sets option `key` of inspection `id` (dropped again when back to its default). */
export function setOption(o: ProfileOverrides, id: string, key: string, value: boolean): ProfileOverrides {
  const fallback = BUILTIN_INSPECTIONS.find((b) => b.id === id)?.options?.find((x) => x.key === key)?.default ?? true;
  const options: Record<string, boolean> = { ...o[id]?.options };
  if (value === fallback) delete options[key];
  else options[key] = value;
  return withOverride(o, id, { options: Object.keys(options).length ? options : undefined });
}

/** Keys of `id`'s node and its ancestors in `nodes`, outermost first; null when absent. */
export function pathToInspection(nodes: readonly InspectionNode[], id: string): string[] | null {
  for (const n of nodes) {
    if (n.id === id) return [n.key];
    const below = pathToInspection(n.children, id);
    if (below) return [n.key, ...below];
  }
  return null;
}

export const AS_REPORTED = "";

export const LEVEL_OPTIONS = [
  { value: AS_REPORTED, label: "As reported" },
  ...INSPECTION_LEVELS.map((l) => ({ value: l.value, label: l.label })),
];

/** Search texts for the settings search (built-in checks and levels; servers load asynchronously). */
export const INSPECTION_KEYWORDS = [
  "inspections",
  "inspection profile",
  "code analysis",
  "lint",
  "linter",
  "diagnostics",
  "severity",
  "highlighting level",
  "language server",
  "copy profile",
  "rename profile",
  "delete profile",
  "export profile",
  "import profile",
  "profile description",
  "reset to empty",
  "spelling",
  "proofreading",
  "process code",
  "process literals",
  "process comments",
  ...BUILTIN_INSPECTIONS.map((b) => b.name),
  ...INSPECTION_LEVELS.map((l) => l.label),
];

// --- profile management (gear menu) ------------------------------------------

/** Replaces the overrides of profile `id`. */
export function withProfileOverrides(
  s: InspectionSettingsValid,
  id: ProfileId,
  overrides: ProfileOverrides,
): InspectionSettingsValid {
  const { level, key } = profileLocation(id);
  if (key === null) return level === "project" ? { ...s, project: overrides } : { ...s, default: overrides };
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const existing = s[field][key];
  if (!existing) return s;
  return { ...s, [field]: { ...s[field], [key]: { ...existing, overrides } } };
}

/** Copy of profile `from` named `name` at `level`, made the chosen profile. */
export function copyProfile(
  s: InspectionSettingsValid,
  from: ProfileId,
  name: string,
  level: ProfileLevel,
): InspectionSettingsValid {
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const key = newProfileKey(name, s[field]);
  const description = profileDescription(s, from);
  const copy: CustomProfile = {
    name: name.trim(),
    ...(description ? { description } : {}),
    overrides: { ...overridesOf(s, from) },
  };
  return { ...s, [field]: { ...s[field], [key]: copy }, profile: customProfileId(level, key) };
}

/** Sets the description of profile `id` (never its overrides). */
export function setProfileDescription(
  s: InspectionSettingsValid,
  id: ProfileId,
  description: string,
): InspectionSettingsValid {
  if (profileDescription(s, id) === description) return s;
  if (id === "default") return { ...s, defaultDescription: description };
  if (id === "project") return { ...s, projectDescription: description };
  const { level, key } = profileLocation(id);
  if (key === null) return s;
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const existing = s[field][key];
  if (!existing) return s;
  const profile: CustomProfile = { ...existing };
  if (description) profile.description = description;
  else delete profile.description;
  return { ...s, [field]: { ...s[field], [key]: profile } };
}

/**
 * Overrides that leave no inspection running (PyCharm's Reset to Empty): every inspection that
 * is on by default is turned off, including the built-in checks, language-server producers once
 * `languages` has loaded and ids present in `existing` but absent from `nodes`; off-by-default
 * checks stay unset.
 */
export function emptyProfileOverrides(
  nodes: readonly InspectionNode[],
  existing: ProfileOverrides = {},
  languages: readonly LanguageServers[] = [],
): ProfileOverrides {
  const out: Record<string, InspectionOverride> = {};
  const add = (id: string) => {
    if (enabledByDefault(id)) out[id] = { enabled: false };
  };
  for (const b of BUILTIN_INSPECTIONS) add(b.id);
  for (const node of nodes) for (const id of inspectionIds(node)) add(id);
  for (const language of languages) for (const server of language.servers) add(producerInspectionId(server));
  for (const id of Object.keys(existing)) add(id);
  return out;
}

/** Whether `o` is exactly the minimal set of overrides that turns every inspection off. */
export function isEmptyProfile(
  o: ProfileOverrides,
  nodes: readonly InspectionNode[],
  languages: readonly LanguageServers[] = [],
): boolean {
  const minimal = emptyProfileOverrides(nodes, o, languages);
  const ids = Object.keys(o);
  return (
    ids.length === Object.keys(minimal).length &&
    ids.every((id) => {
      const entry = o[id]!;
      return minimal[id]?.enabled === false && entry.enabled === false && Object.keys(entry).length === 1;
    })
  );
}

/** Reset to Empty waits for the language-server list (so its inspections are known) and a non-empty profile. */
export function canResetToEmpty(
  languagesLoaded: boolean,
  overrides: ProfileOverrides,
  nodes: readonly InspectionNode[],
  languages: readonly LanguageServers[] = [],
): boolean {
  return languagesLoaded && !isEmptyProfile(overrides, nodes, languages);
}

export const INSPECTION_PROFILE_FORMAT = "openidea.inspection-profile";
export const INSPECTION_PROFILE_VERSION = 1;

export interface InspectionProfileFile {
  format: typeof INSPECTION_PROFILE_FORMAT;
  version: typeof INSPECTION_PROFILE_VERSION;
  name: string;
  description?: string;
  overrides: ProfileOverrides;
}

/** A JSON inspection profile file that cannot be imported; `message` says what is wrong with it. */
export class InspectionProfileParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InspectionProfileParseError";
  }
}

/** Profile `id` serialized in the JSON format documented in docs/guide/inspections.mdx. */
export function exportInspectionProfile(s: InspectionSettingsValid, id: ProfileId): string {
  const description = profileDescription(s, id).trim();
  const file: InspectionProfileFile = {
    format: INSPECTION_PROFILE_FORMAT,
    version: INSPECTION_PROFILE_VERSION,
    name: profileLabel(s, id),
    ...(description ? { description } : {}),
    overrides: overridesOf(s, id),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export interface ParsedInspectionProfile {
  name: string;
  description?: string;
  overrides: ProfileOverrides;
}

/** Parses a JSON inspection profile; throws `InspectionProfileParseError` when it is not one. */
export function parseInspectionProfile(text: string): ParsedInspectionProfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new InspectionProfileParseError(tx("The file is not valid JSON."));
  }
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!o || o.format !== INSPECTION_PROFILE_FORMAT) {
    throw new InspectionProfileParseError(tx("The file is not an OpenIDEA inspection profile."));
  }
  if (o.version !== INSPECTION_PROFILE_VERSION) {
    throw new InspectionProfileParseError(tx`Unsupported inspection profile version ${String(o.version)}.`);
  }
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!name) throw new InspectionProfileParseError(tx("The profile has no name."));
  if (!o.overrides || typeof o.overrides !== "object" || Array.isArray(o.overrides)) {
    throw new InspectionProfileParseError(tx("The profile has no inspection overrides."));
  }
  const description = typeof o.description === "string" ? o.description.trim() : "";
  const overrides = validateInspections({
    ideProfiles: { imported: { name, description, overrides: o.overrides } },
  }).ideProfiles.imported!.overrides;
  return { name, ...(description ? { description } : {}), overrides };
}

/**
 * Adds `profile` as a copied profile at `level` and selects it. An existing copy of the same
 * name is replaced when `replace` is true, else kept and the import numbered; built-ins are
 * never replaced.
 */
export function importProfile(
  s: InspectionSettingsValid,
  profile: ParsedInspectionProfile,
  level: ProfileLevel,
  replace = false,
): InspectionSettingsValid {
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const map = s[field];
  const name = profile.name.trim();
  const existingKey = Object.entries(map).find(([, p]) => p.name === name)?.[0];
  const replaceKey = replace && existingKey ? existingKey : null;
  const taken = validateProfileName(name, level, s) !== null;
  const uniqueName = taken && !replaceKey ? copyProfileName(name, level, s) : name;
  const key = replaceKey ?? newProfileKey(uniqueName, map);
  const description = profile.description?.trim() ?? "";
  const copy: CustomProfile = {
    name: uniqueName,
    ...(description ? { description } : {}),
    overrides: { ...profile.overrides },
  };
  return { ...s, [field]: { ...map, [key]: copy }, profile: customProfileId(level, key) };
}

/** Renames a copied profile (the two defaults keep their names). */
export function renameProfile(s: InspectionSettingsValid, id: ProfileId, name: string): InspectionSettingsValid {
  const { level, key } = profileLocation(id);
  if (key === null) return s;
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const existing = s[field][key];
  if (!existing) return s;
  return { ...s, [field]: { ...s[field], [key]: { ...existing, name: name.trim() } } };
}

/** Deletes a copied profile; the chosen profile falls back to the level's default. */
export function deleteProfile(s: InspectionSettingsValid, id: ProfileId): InspectionSettingsValid {
  const { level, key } = profileLocation(id);
  if (key === null) return s;
  const field = level === "project" ? "projectProfiles" : "ideProfiles";
  const rest = { ...s[field] };
  delete rest[key];
  const profile = s.profile === id ? (level === "project" ? "project" : "default") : s.profile;
  return { ...s, [field]: rest, profile };
}

function codeDescription(server: string, { code, source, sample }: SeenCode): string {
  const what =
    source && source !== server
      ? tx`${server} problems with code ${code} (${source}).`
      : tx`${server} problems with code ${code}.`;
  return sample ? tx`${what}\n\nExample: ${sample}` : what;
}

let languagesCache: LanguageServers[] | null = null;
onLanguageListChanged(() => (languagesCache = null));

export function cachedInspectionLanguages(): LanguageServers[] {
  return languagesCache ?? [];
}

export async function loadInspectionLanguages(): Promise<LanguageServers[]> {
  if (languagesCache) return languagesCache;
  if (!isTauri()) return [];
  const list = await commands.languages();
  languagesCache = list.map((l) => ({ name: l.name, servers: l.languageServers ?? [] }));
  return languagesCache;
}
