/**
 * Settings shape as the UI consumes it: every field present and in range.
 * Values come from user-edited TOML (via the backend) or from older versions,
 * so `validateSettings` never throws — anything unknown or malformed falls
 * back to the default (mirrors `ide-core::settings` defaults).
 */
import { AGENT_IDLE_RELEASE_LIMITS, DEFAULT_AGENT_SETTINGS } from "@/platform/agentSettings";
import { validateActionAbbreviations, type ActionAbbreviations } from "@/platform/actionAbbreviations";
import { DEFAULT_FILE_COLORS, validateFileColors, type FileColorSettings } from "@/platform/fileColors";
import { validateQuickLists, type QuickListValid } from "../quickLists";
import { validateScopes, type NamedScope } from "@/platform/scopes";
import { validateCMake, validateToolchains, type ToolchainValid } from "@/platform/cmakeSettings";
import { SUPPORTED_LOCALES, type Locale } from "@/platform/i18n";
import { DEFAULT_IGNORED_NAMES } from "@/platform/ignoredNames";
import { validateCustomFileTypes, type CustomFileTypes } from "@/platform/customFileTypes";
import { validateFileTypeOverrides, validateFileTypes, type FileTypeAssociations } from "@/platform/fileTypes";
import type {
  ContainerEngine,
  AgentSettings,
  JsonSchemaMapping,
  LanguageServerSettings,
  Settings,
  SwarmMachineSettings,
} from "@/platform/ipc";
import {
  DEFAULT_LANGUAGES,
  DEFAULT_PROJECT_STRUCTURE,
  validateLanguages,
  validateProjectStructure,
  type LanguagesValid,
  type ProjectStructureValid,
} from "@/platform/languageSettings";
import { EDITOR_EXTRA_DEFAULTS, validateEditorExtras, type EditorExtras } from "@/platform/editorSettings";
import {
  DEFAULT_AGENT_RUNS,
  DEFAULT_WORKFLOW,
  validateAgentRuns,
  validateWorkflow,
  type WorkflowSettings,
} from "@/platform/workflowSettings";
import { DEFAULT_INSPECTIONS, validateInspections, type InspectionSettingsValid } from "@/platform/inspections";
import { DEFAULT_PROXY, validateProxy, type ProxySettingsValid } from "@/platform/proxySettings";
import {
  DEFAULT_APPEARANCE_EXTRAS,
  DEFAULT_GENERAL_EXTRAS,
  DEFAULT_NOTIFICATIONS,
  validateAppearanceExtras,
  validateGeneralExtras,
  validateNotifications,
  type AppearanceExtras,
  type GeneralExtras,
  type NotificationsValid,
} from "./behaviorSchema";
import { isThemeChoiceId, type ThemeChoiceId } from "@/platform/themes";
import { DEFAULT_REMOTE_IDLE_MINUTES, validRemoteIdleMinutes } from "@/platform/remoteIdle";
import {
  COLOR_MAPPINGS,
  COLOR_MAPPING_SCOPES,
  DEFAULT_COLOR_BOOLEAN_COLUMNS,
  DEFAULT_COLOR_MAPPING,
  DEFAULT_COLOR_MAPPING_SCOPE,
  type ColorMapping,
  type ColorMappingScope,
} from "@/platform/tableColorMapping";
import { validateSqlDialectSettings } from "@/platform/sqlDialectSettings";

/** Agents › IDE MCP Server › Port: its default (`ide-core::settings::DEFAULT_MCP_PORT`) and range. */
export const DEFAULT_MCP_PORT = 26371;
export const MCP_PORT_LIMITS = { min: 1, max: 65535 };
/** Agents › IDE MCP Server › Background projects: the idle minutes (0 = never unload) and the project limit. */
export const MCP_BACKGROUND_IDLE_LIMITS = { min: 0, max: 1440 };
export const MCP_BACKGROUND_PROJECT_LIMITS = { min: 1, max: 32 };
export const MCP_BACKGROUND_MODES = ["off", "trusted", "listed"] as const;
export const MCP_TOOL_PROFILES = ["all", "ideOnly"] as const;
/** Agents › IDE MCP Server › Listen address: its default (`ide-core::settings::DEFAULT_MCP_ADDRESS`). */
export const DEFAULT_MCP_ADDRESS = "127.0.0.1";

/** A built-in theme, a plugin's (`plugin:<id>/<theme>`) or the legacy `"system"`. */
export type ThemeId = ThemeChoiceId | "system";

/** A user keymap (Keymap › Duplicate…): its own overrides on top of a bundled preset. */
export interface CustomKeymapSettings {
  name: string;
  parent: string;
  overrides: Record<string, string[]>;
}

export type JsonSchemaMappingValid = Required<JsonSchemaMapping>;

export function validateJsonSchemas(raw: unknown): JsonSchemaMappingValid[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((m) => {
    const o = obj(m);
    return typeof o.name === "string"
      ? [{ name: o.name, schema: typeof o.schema === "string" ? o.schema : "", files: stringList(o.files) }]
      : [];
  });
}

/** A mapping pattern that takes every JSON or YAML file in the project, such as `*.json`. */
export function matchesEveryFile(pattern: string): boolean {
  const p = pattern
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/|\/|\*\*\/)+/, "");
  return ["*", "**", "*.*", "*.json", "*.jsonc", "*.yaml", "*.yml"].includes(p);
}

export interface ValidSettings extends WorkflowSettings {
  plugins: Record<string, Record<string, unknown>>;
  scopes: NamedScope[];
  /** Languages & Frameworks › JSON Schema Mappings. */
  jsonSchemas: JsonSchemaMappingValid[];
  fileColors: FileColorSettings;
  /** Appearance & Behavior › Quick Lists (global). */
  quickLists: QuickListValid[];
  /** Database › Data Editor and Viewer and Query Execution. */
  database: ReturnType<typeof validateSqlDialectSettings> & {
    /** Data grids shade every second row (IDEA's Data Editor and Viewer › Alternate row colors). */
    alternateRowColors: boolean;
    /** Data grids shade numeric cells by value (IDEA's Table Color Mapping). */
    tableColorMapping: ColorMapping;
    /** The range a value is placed in for Table Color Mapping. */
    tableColorMappingScope: ColorMappingScope;
    /** Table Color Mapping also shades the cells of boolean columns (IDEA's Color Boolean Columns). */
    colorBooleanColumns: boolean;
    inEditorResults: boolean;
    outputDestination: "databaseOutput" | "services";
    resolutionScopes: Array<{ path: string; dataSource: string; schema: string }>;
  };
  general: {
    reopenLastProject: boolean;
    confirmExit: boolean;
    /** Last window closes instead of showing the Welcome screen. */
    closeWithoutWelcome: boolean;
    /** Closing a window drops its saved editor tabs. */
    closeTabsWithWindow: boolean;
  } & GeneralExtras;
  appearance: { theme: ThemeId; accent: string; uiFontSize: number; locale: Locale } & AppearanceExtras;
  editor: {
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    tabSize: number;
    insertSpaces: boolean;
    softWrap: boolean;
    showWhitespace: boolean;
    inlayHints: boolean;
    stickyScroll: boolean;
    formatOnSave: boolean;
    /** `theme-default` follows the IDE theme. */
    colorScheme: string;
  } & EditorExtras;
  keymap: string;
  files: {
    autoSave: boolean;
    syncOnFocus: boolean;
    exclude: string[];
    ignoredNames: string[];
    trimTrailingWhitespace: boolean;
    ensureFinalNewline: boolean;
    /** Local History keeps this many working days (days with changes). */
    localHistoryDays: number;
    /** Local History size bound per project, MB. */
    localHistoryMaxMb: number;
    /** File Types: the user's patterns per language id. */
    fileTypes: FileTypeAssociations;
    /** File types the user defined, by language id. */
    customFileTypes: CustomFileTypes;
    /** Override File Type: file → language id (project scope). */
    fileTypeOverrides: Record<string, string>;
    /** Files opened in associated applications: file-name patterns. */
    associatedApplications: string[];
  };
  keymapOverrides: Record<string, string[]>;
  customKeymaps: Record<string, CustomKeymapSettings>;
  /** Keymap › action abbreviations (global). */
  actionAbbreviations: ActionAbbreviations;
  notifications: NotificationsValid;
  /** System Settings › HTTP Proxy (global). */
  proxy: ProxySettingsValid;
  docker: { engine: ContainerEngine; executable: string };
  remoteDevelopment: { idleTimeoutMinutes: number };
  /** Tools › Web Server (global). Empty username: `user`; no port/host: 8080 on 127.0.0.1. */
  webServer: {
    username: string;
    password: string;
    token: string;
    port: number | null;
    host: string | null;
  };
  /**
   * Tools › Download sources: a mirror prefix for the installer's release downloads. System
   * Settings › Updates: the daily check for language server updates and their automatic download.
   */
  toolDownloads: {
    githubMirror: string;
    configuredRegistriesOnly: boolean;
    preferManagedNode: boolean;
    vueLanguageServerVersion: string;
    autoCheckUpdates: boolean;
    autoDownloadUpdates: boolean;
  };
  /** Tools › Mobile Pairing: the relay servers phones pair through. */
  mobile: { relayUrls: string };
  /** Settings Sync (global): the repository and the categories that sync. */
  settingsSync: SettingsSyncValid;
  languages: LanguagesValid;
  cmake: ReturnType<typeof validateCMake>;
  /** Build, Execution, Deployment › Toolchains (global); the first is the default. */
  toolchains: ToolchainValid[];
  projectStructure: ProjectStructureValid;
  inspections: InspectionSettingsValid;
  /** Editor › Natural Languages › Spelling. */
  spelling: SpellingValid;
  /** Executables chosen for language servers / debug adapters, by command. */
  tools: Record<string, { path: string }>;
  /** Settings › Language Servers, by server name (as the backend sends them). */
  languageServers: Record<string, LanguageServerEntry>;
  /** Tools › Agents › Chat: the meters in an agent task's header. */
  agents: Required<AgentSettings>;
  /** Agents › IDE MCP Server (global). */
  mcpServer: {
    enabled: boolean;
    /** `claude` in a terminal connects to the project window. Independent of `enabled`. */
    claudeCodeIde: boolean;
    runWithoutConfirmation: boolean;
    agentTabLimit: number;
    agentArchiveLimit: number;
    /** The IP address to listen on (`127.0.0.1`: this computer only); the backend checks it. */
    address: string;
    /** Listen on `port` in every run rather than a free port each time. */
    fixedPort: boolean;
    port: number;
    /** Keep the bearer token across runs rather than make a new one each run. */
    fixedToken: boolean;
    /** Which folders without an open window the server still serves. */
    backgroundProjects: (typeof MCP_BACKGROUND_MODES)[number];
    /** The folders `listed` serves (and `trusted` serves even when untrusted). */
    backgroundProjectPaths: string[];
    /** Minutes a background project may sit idle before it unloads; 0 keeps it until the IDE quits. */
    backgroundIdleMinutes: number;
    /** Background projects loaded at once. */
    backgroundProjectLimit: number;
    /** Exposed IDE Tools turned off: neither listed to clients nor run. */
    disabledTools: string[];
    /** Built-in tool preset exposed before per-tool `disabledTools` overrides. */
    toolProfile: (typeof MCP_TOOL_PROFILES)[number];
    /** Hide optional tool groups whose backing features are absent from the project. */
    contextualTools: boolean;
  };
}

/** One `languageServers.<name>` entry; every field optional, like in settings.toml. */
export type LanguageServerEntry = Partial<LanguageServerSettings>;

export interface SpellingValid {
  ideWords: string[];
  projectWords: string[];
  customDictionaries: string[];
  /** Where "Save '…' to dictionary" writes; empty means project (application without a project). */
  defaultDictionary: string;
}

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];

function validateSpelling(raw: unknown): SpellingValid {
  const r = obj(raw);
  return {
    ideWords: stringList(r.ideWords),
    projectWords: stringList(r.projectWords),
    customDictionaries: stringList(r.customDictionaries),
    defaultDictionary: typeof r.defaultDictionary === "string" ? r.defaultDictionary : "",
  };
}

export { ACCENT_PRESETS } from "@/workbench/theme";

type SettingsSyncValid = NonNullable<Settings["settingsSync"]>;
const DEFAULT_SETTINGS_SYNC: SettingsSyncValid = {
  backend: "git",
  repository: "",
  repositoryFolder: "",
  webdavUrl: "",
  webdavUsername: "",
  webdavPassword: "",
  auto: true,
  appearance: true,
  editor: true,
  keymaps: true,
  other: true,
  templates: true,
  macros: true,
  ui: true,
  plugins: true,
};

export const DEFAULT_SETTINGS: ValidSettings = {
  plugins: {},
  scopes: [],
  jsonSchemas: [],
  fileColors: DEFAULT_FILE_COLORS,
  quickLists: [],
  database: {
    alternateRowColors: false,
    tableColorMapping: DEFAULT_COLOR_MAPPING,
    tableColorMappingScope: DEFAULT_COLOR_MAPPING_SCOPE,
    colorBooleanColumns: DEFAULT_COLOR_BOOLEAN_COLUMNS,
    inEditorResults: false,
    outputDestination: "databaseOutput",
    resolutionScopes: [],
    ...validateSqlDialectSettings(undefined),
  },
  general: {
    reopenLastProject: true,
    confirmExit: true,
    closeWithoutWelcome: false,
    closeTabsWithWindow: false,
    ...DEFAULT_GENERAL_EXTRAS,
  },
  appearance: { theme: "light", accent: "#3871e1", uiFontSize: 13, locale: "en", ...DEFAULT_APPEARANCE_EXTRAS },
  editor: {
    fontFamily: "JetBrains Mono",
    fontSize: 13,
    lineHeight: 22,
    tabSize: 4,
    insertSpaces: true,
    softWrap: true,
    showWhitespace: false,
    inlayHints: true,
    stickyScroll: true,
    formatOnSave: false,
    colorScheme: "theme-default",
    ...EDITOR_EXTRA_DEFAULTS,
  },
  keymap: "intellij-macos",
  files: {
    autoSave: true,
    syncOnFocus: true,
    exclude: ["**/.git", "**/node_modules", "**/target"],
    ignoredNames: [...DEFAULT_IGNORED_NAMES],
    trimTrailingWhitespace: true,
    ensureFinalNewline: false,
    localHistoryDays: 5,
    localHistoryMaxMb: 512,
    fileTypes: {},
    customFileTypes: {},
    fileTypeOverrides: {},
    associatedApplications: ["*.xlsx", "*.xls", "*.docx", "*.doc", "*.pptx", "*.ppt", "*.pdf"],
  },
  keymapOverrides: {},
  customKeymaps: {},
  actionAbbreviations: {},
  notifications: DEFAULT_NOTIFICATIONS,
  proxy: DEFAULT_PROXY,
  docker: { engine: "auto", executable: "" },
  remoteDevelopment: { idleTimeoutMinutes: DEFAULT_REMOTE_IDLE_MINUTES },
  toolDownloads: {
    githubMirror: "",
    configuredRegistriesOnly: false,
    preferManagedNode: false,
    vueLanguageServerVersion: "",
    autoCheckUpdates: true,
    autoDownloadUpdates: false,
  },
  mobile: { relayUrls: "https://122.51.164.233" },
  settingsSync: DEFAULT_SETTINGS_SYNC,
  languages: DEFAULT_LANGUAGES,
  cmake: {},
  toolchains: [],
  projectStructure: DEFAULT_PROJECT_STRUCTURE,
  inspections: DEFAULT_INSPECTIONS,
  spelling: { ideWords: [], projectWords: [], customDictionaries: [], defaultDictionary: "" },
  tools: {},
  languageServers: {},
  agents: DEFAULT_AGENT_SETTINGS,
  mcpServer: {
    enabled: false,
    claudeCodeIde: true,
    runWithoutConfirmation: false,
    agentTabLimit: DEFAULT_AGENT_RUNS.tabLimit,
    agentArchiveLimit: DEFAULT_AGENT_RUNS.archiveLimit,
    address: DEFAULT_MCP_ADDRESS,
    fixedPort: true,
    port: DEFAULT_MCP_PORT,
    fixedToken: false,
    backgroundProjects: "off",
    backgroundProjectPaths: [],
    backgroundIdleMinutes: 30,
    backgroundProjectLimit: 8,
    disabledTools: [],
    toolProfile: "all",
    contextualTools: false,
  },
  webServer: { username: "", password: "", token: "", port: null, host: null },
  ...DEFAULT_WORKFLOW,
};

export const LIMITS = {
  uiFontSize: { min: 10, max: 18 },
  fontSize: { min: 6, max: 72 },
  lineHeight: { min: 8, max: 120 },
  tabSize: { min: 1, max: 16 },
  localHistoryDays: { min: 1, max: 365 },
  localHistoryMaxMb: { min: 16, max: 16384 },
} as const;

const theme = (v: unknown, d: ThemeId): ThemeId => (v === "system" || isThemeChoiceId(v) ? v : d);
export const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const str = (v: unknown, d: string) => (typeof v === "string" && v.trim() ? v : d);
const stringMap = (v: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(v)).filter((e): e is [string, string] => typeof e[1] === "string"));

/** Agent id → option id → value, keeping only string values. */
function agentDefaults(v: unknown): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(obj(v)).map(([agent, options]) => [agent, stringMap(options)]));
}

/** Agent id → model IDs typed in for it. */
function agentCustomModels(v: unknown): Record<string, string[]> {
  return Object.fromEntries(Object.entries(obj(v)).map(([agent, models]) => [agent, stringList(models)]));
}

function agentMcpServers(v: unknown): Required<AgentSettings>["mcpServers"] {
  const out: Required<AgentSettings>["mcpServers"] = {};
  for (const [name, raw] of Object.entries(obj(v))) {
    if (!name.trim()) continue;
    const s = obj(raw);
    const transport = oneOf(s.transport, ["stdio", "http", "sse"] as const, "stdio");
    const enabled = bool(s.enabled, true);
    const command = typeof s.command === "string" && s.command.trim() ? s.command.trim() : null;
    const args = stringList(s.args);
    const env = stringMap(s.env);
    const url = typeof s.url === "string" && s.url.trim() ? s.url.trim() : null;
    const headers = stringMap(s.headers);
    const agents = stringList(s.agents);
    const registryName = typeof s.registryName === "string" && s.registryName.trim() ? s.registryName.trim() : null;
    const registryUrl = typeof s.registryUrl === "string" && s.registryUrl.trim() ? s.registryUrl.trim() : null;
    out[name] = {
      transport,
      enabled,
      ...(command ? { command } : {}),
      ...(args.length ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(url ? { url } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(agents.length ? { agents } : {}),
      ...(registryName ? { registryName } : {}),
      ...(registryUrl ? { registryUrl } : {}),
    };
  }
  return out;
}

function agentSkillPolicies(v: unknown): Required<AgentSettings>["skills"] {
  const out: Required<AgentSettings>["skills"] = {};
  for (const [name, raw] of Object.entries(obj(v))) {
    if (!name.trim()) continue;
    out[name] = { mode: oneOf(obj(raw).mode, ["auto", "slashOnly", "off"] as const, "auto") };
  }
  return out;
}

function agentMemorySettings(v: unknown): Required<AgentSettings>["memory"] {
  const m = obj(v);
  const autoModes = ["inherit", "readWrite", "readOnly", "off"] as const;
  const providers: NonNullable<Required<AgentSettings>["memory"]["providers"]> = {};
  for (const [id, raw] of Object.entries(obj(m.providers))) {
    if (!id.trim()) continue;
    providers[id] = { autoMemory: oneOf(obj(raw).autoMemory, autoModes, "inherit") };
  }
  return { providers };
}

function agentPluginSettings(v: unknown): Required<AgentSettings>["plugins"] {
  const p = obj(v);
  const marketplaces = stringList(p.marketplaces);
  const entries: NonNullable<Required<AgentSettings>["plugins"]["entries"]> = {};
  for (const [id, raw] of Object.entries(obj(p.entries))) {
    if (!id.trim()) continue;
    const r = obj(raw);
    const config = stringMap(r.config);
    entries[id] = {
      ...(Object.keys(config).length ? { config } : {}),
    };
  }
  return {
    marketplaces,
    entries,
  };
}

function agentAutomationSettings(v: unknown): Required<Required<AgentSettings>["automations"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.automations;
  return {
    autoStartService: bool(a.autoStartService, d.autoStartService ?? false),
    keepAliveInBackground: bool(a.keepAliveInBackground, d.keepAliveInBackground ?? true),
    keepRemoteDaemonAlive: bool(a.keepRemoteDaemonAlive, d.keepRemoteDaemonAlive ?? true),
    preventSleep: oneOf(a.preventSleep, ["ac", "always", "never"] as const, d.preventSleep ?? "ac"),
    misfirePolicy: oneOf(a.misfirePolicy, ["runOnce", "skip"] as const, d.misfirePolicy ?? "runOnce"),
    autoCleanWorktrees: bool(a.autoCleanWorktrees, d.autoCleanWorktrees ?? true),
    maxDirtyWorktrees: num(a.maxDirtyWorktrees, d.maxDirtyWorktrees ?? 5, { min: 1, max: 50 }, true),
  };
}

// Keep in sync with `is_sensitive_otlp_header` in `crates/ide-core/src/settings.rs`.
function isSensitiveOtlpHeader(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "authorization" ||
    lower === "proxy-authorization" ||
    lower === "cookie" ||
    lower === "set-cookie" ||
    lower.includes("token") ||
    lower.includes("secret") ||
    lower.includes("password") ||
    lower.includes("api-key") ||
    lower.includes("apikey") ||
    lower.includes("credential")
  );
}

function agentObservabilitySettings(v: unknown): Required<Required<AgentSettings>["observability"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.observability;
  const otlpHeaders: Record<string, string> = {};
  for (const [k, raw] of Object.entries(obj(a.otlpHeaders))) {
    const trimmed = k.trim();
    if (trimmed && typeof raw === "string" && !isSensitiveOtlpHeader(trimmed)) otlpHeaders[trimmed] = raw;
  }
  return {
    enabled: bool(a.enabled, d.enabled ?? true),
    deadWeightMinSessions: num(a.deadWeightMinSessions, d.deadWeightMinSessions ?? 3, { min: 1, max: 50 }, true),
    otlpEndpoint: typeof a.otlpEndpoint === "string" ? a.otlpEndpoint.trim() : (d.otlpEndpoint ?? ""),
    otlpHeaders,
  };
}

function agentSwarmSettings(v: unknown): Required<Required<AgentSettings>["swarm"]> {
  const a = obj(v);
  const machines: Record<string, SwarmMachineSettings> = {};
  for (const [name, raw] of Object.entries(obj(a.machines))) {
    const m = obj(raw);
    const remoteRepoPath =
      typeof m.remoteRepoPath === "string" && m.remoteRepoPath.trim() ? m.remoteRepoPath.trim() : undefined;
    machines[name] = {
      enabled: bool(m.enabled, name === "local"),
      parallel: num(m.parallel, 4, { min: 1, max: 32 }, true),
      ...(Array.isArray(m.excludedAgents)
        ? { excludedAgents: m.excludedAgents.filter((x): x is string => typeof x === "string") }
        : {}),
      ...(remoteRepoPath ? { remoteRepoPath } : {}),
    };
  }
  const memberModels: Record<string, string> = {};
  for (const [agent, model] of Object.entries(obj(a.memberModels))) {
    if (typeof model === "string" && model.trim()) memberModels[agent] = model.trim();
  }
  const memberEfforts: Record<string, string> = {};
  for (const [agent, effort] of Object.entries(obj(a.memberEfforts))) {
    if (typeof effort === "string" && effort.trim()) memberEfforts[agent] = effort.trim();
  }
  return { machines, memberModels, memberEfforts };
}

function agentStatusBarSettings(v: unknown): Required<Required<AgentSettings>["statusBar"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.statusBar;
  return {
    show: bool(a.show, d.show ?? true),
    onlyWhenActive: bool(a.onlyWhenActive, d.onlyWhenActive ?? false),
    scope: oneOf(a.scope, ["current", "all"] as const, d.scope ?? "current"),
  };
}

function agentPlacementSettings(v: unknown): Required<Required<AgentSettings>["placement"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.placement;
  return {
    topMenu: oneOf(a.topMenu, ["left-before-project", "current"] as const, d.topMenu ?? "current"),
    panel: oneOf(a.panel, ["left", "current"] as const, d.panel ?? "current"),
  };
}

function agentNavigationSettings(v: unknown): Required<Required<AgentSettings>["navigation"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.navigation;
  return {
    click: oneOf(a.click, ["window", "project"] as const, d.click ?? "window"),
    followWorktree: bool(a.followWorktree, d.followWorktree ?? true),
  };
}

function agentPanelSettings(v: unknown): Required<Required<AgentSettings>["panel"]> {
  const a = obj(v);
  const d = DEFAULT_SETTINGS.agents.panel;
  return {
    scope: oneOf(a.scope, ["current", "all"] as const, d.scope ?? "all"),
  };
}

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d;
const num = (v: unknown, d: number, { min, max }: { min: number; max: number }, int = false) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return d;
  const n = Math.min(max, Math.max(min, v));
  return int ? Math.round(n) : n;
};

function bindingMap(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [id, keys] of Object.entries(obj(raw))) {
    if (Array.isArray(keys)) out[id] = keys.filter((k): k is string => typeof k === "string" && !!k.trim());
  }
  return out;
}

export function validateSettings(raw: Settings | unknown): ValidSettings {
  const d = DEFAULT_SETTINGS;
  const root = obj(raw);
  const g = obj(root.general);
  const a = obj(root.appearance);
  const e = obj(root.editor);
  const f = obj(root.files);
  const agents = obj(root.agents);
  const overrides = bindingMap(root.keymapOverrides);
  const customKeymaps: Record<string, CustomKeymapSettings> = {};
  for (const [id, raw] of Object.entries(obj(root.customKeymaps))) {
    const k = obj(raw);
    if (!id.trim()) continue;
    customKeymaps[id] = { name: str(k.name, id), parent: str(k.parent, d.keymap), overrides: bindingMap(k.overrides) };
  }
  return {
    plugins: Object.fromEntries(Object.entries(obj(root.plugins)).map(([id, values]) => [id, obj(values)])),
    scopes: validateScopes(root.scopes),
    jsonSchemas: validateJsonSchemas(root.jsonSchemas),
    fileColors: validateFileColors(root.fileColors),
    quickLists: validateQuickLists(root.quickLists),
    database: {
      ...validateSqlDialectSettings(root.database),
      alternateRowColors: bool(obj(root.database).alternateRowColors, d.database.alternateRowColors),
      tableColorMapping: oneOf(obj(root.database).tableColorMapping, COLOR_MAPPINGS, d.database.tableColorMapping),
      tableColorMappingScope: oneOf(
        obj(root.database).tableColorMappingScope,
        COLOR_MAPPING_SCOPES,
        d.database.tableColorMappingScope,
      ),
      colorBooleanColumns: bool(obj(root.database).colorBooleanColumns, d.database.colorBooleanColumns),
      inEditorResults: bool(obj(root.database).inEditorResults, d.database.inEditorResults),
      outputDestination:
        obj(root.database).outputDestination === "services" ? "services" : d.database.outputDestination,
      resolutionScopes: (Array.isArray(obj(root.database).resolutionScopes)
        ? (obj(root.database).resolutionScopes as unknown[])
        : []
      ).map((r) => ({
        path: str(obj(r).path, ""),
        dataSource: str(obj(r).dataSource, ""),
        schema: str(obj(r).schema, ""),
      })),
    },
    general: {
      ...validateGeneralExtras(g),
      reopenLastProject: bool(g.reopenLastProject, d.general.reopenLastProject),
      confirmExit: bool(g.confirmExit, d.general.confirmExit),
      closeWithoutWelcome: bool(g.closeWithoutWelcome, d.general.closeWithoutWelcome),
      closeTabsWithWindow: bool(g.closeTabsWithWindow, d.general.closeTabsWithWindow),
    },
    appearance: {
      ...validateAppearanceExtras(a),
      theme: theme(a.theme, d.appearance.theme),
      accent: typeof a.accent === "string" && HEX_COLOR.test(a.accent) ? a.accent.toLowerCase() : d.appearance.accent,
      uiFontSize: num(a.uiFontSize, d.appearance.uiFontSize, LIMITS.uiFontSize, true),
      locale: oneOf(a.locale, SUPPORTED_LOCALES, d.appearance.locale),
    },
    editor: {
      fontFamily: str(e.fontFamily, d.editor.fontFamily),
      fontSize: num(e.fontSize, d.editor.fontSize, LIMITS.fontSize),
      lineHeight: num(e.lineHeight, d.editor.lineHeight, LIMITS.lineHeight),
      tabSize: num(e.tabSize, d.editor.tabSize, LIMITS.tabSize, true),
      insertSpaces: bool(e.insertSpaces, d.editor.insertSpaces),
      softWrap: bool(e.softWrap, d.editor.softWrap),
      showWhitespace: bool(e.showWhitespace, d.editor.showWhitespace),
      inlayHints: bool(e.inlayHints, d.editor.inlayHints),
      stickyScroll: bool(e.stickyScroll, d.editor.stickyScroll),
      formatOnSave: bool(e.formatOnSave, d.editor.formatOnSave),
      colorScheme: str(e.colorScheme, d.editor.colorScheme),
      ...validateEditorExtras(e),
    },
    keymap: str(root.keymap, d.keymap),
    files: {
      autoSave: bool(f.autoSave, d.files.autoSave),
      syncOnFocus: bool(f.syncOnFocus, d.files.syncOnFocus),
      exclude: Array.isArray(f.exclude)
        ? f.exclude.filter((x): x is string => typeof x === "string" && !!x.trim())
        : [...d.files.exclude],
      ignoredNames: Array.isArray(f.ignoredNames)
        ? f.ignoredNames.filter((x): x is string => typeof x === "string" && !!x.trim())
        : [...d.files.ignoredNames],
      trimTrailingWhitespace: bool(f.trimTrailingWhitespace, d.files.trimTrailingWhitespace),
      ensureFinalNewline: bool(f.ensureFinalNewline, d.files.ensureFinalNewline),
      localHistoryDays: num(f.localHistoryDays, d.files.localHistoryDays, LIMITS.localHistoryDays, true),
      localHistoryMaxMb: num(f.localHistoryMaxMb, d.files.localHistoryMaxMb, LIMITS.localHistoryMaxMb, true),
      fileTypes: validateFileTypes(f.fileTypes),
      customFileTypes: validateCustomFileTypes(f.customFileTypes),
      fileTypeOverrides: validateFileTypeOverrides(f.fileTypeOverrides),
      associatedApplications: Array.isArray(f.associatedApplications)
        ? stringList(f.associatedApplications)
        : [...d.files.associatedApplications],
    },
    keymapOverrides: overrides,
    customKeymaps,
    actionAbbreviations: validateActionAbbreviations(root.actionAbbreviations),
    notifications: validateNotifications(root.notifications),
    proxy: validateProxy(root.proxy),
    docker: {
      engine: oneOf(obj(root.docker).engine, ["auto", "docker", "podman"] as const, "auto"),
      executable: str(obj(root.docker).executable, ""),
    },
    remoteDevelopment: {
      idleTimeoutMinutes: validRemoteIdleMinutes(obj(root.remoteDevelopment).idleTimeoutMinutes),
    },
    toolDownloads: {
      githubMirror:
        typeof obj(root.toolDownloads).githubMirror === "string"
          ? String(obj(root.toolDownloads).githubMirror).trim()
          : "",
      configuredRegistriesOnly: obj(root.toolDownloads).configuredRegistriesOnly === true,
      preferManagedNode: obj(root.toolDownloads).preferManagedNode === true,
      vueLanguageServerVersion:
        typeof obj(root.toolDownloads).vueLanguageServerVersion === "string"
          ? String(obj(root.toolDownloads).vueLanguageServerVersion).trim()
          : "",
      autoCheckUpdates: obj(root.toolDownloads).autoCheckUpdates !== false,
      autoDownloadUpdates: obj(root.toolDownloads).autoDownloadUpdates === true,
    },
    mobile: {
      relayUrls:
        typeof obj(root.mobile).relayUrls === "string"
          ? String(obj(root.mobile).relayUrls).trim()
          : DEFAULT_SETTINGS.mobile.relayUrls,
    },
    settingsSync: Object.fromEntries(
      Object.entries(DEFAULT_SETTINGS_SYNC).map(([key, fallback]) => {
        const value = obj(root.settingsSync)[key];
        return [key, typeof value === typeof fallback ? value : fallback];
      }),
    ) as SettingsSyncValid,
    languages: validateLanguages(root.languages),
    cmake: validateCMake(root.cmake),
    toolchains: validateToolchains(root.toolchains),
    projectStructure: validateProjectStructure(root.projectStructure),
    inspections: validateInspections(root.inspections),
    spelling: validateSpelling(root.spelling),
    tools: Object.fromEntries(
      Object.entries(obj(root.tools)).flatMap(([cmd, t]) => {
        const path = obj(t).path;
        return typeof path === "string" ? [[cmd, { path }]] : [];
      }),
    ),
    languageServers: Object.fromEntries(
      Object.entries(obj(root.languageServers)).map(([name, ls]) => [name, obj(ls) as LanguageServerEntry]),
    ),
    agents: {
      showContextUsage: bool(agents.showContextUsage, d.agents.showContextUsage),
      showWorkTime: bool(agents.showWorkTime, d.agents.showWorkTime),
      showUsageLimits: bool(agents.showUsageLimits, d.agents.showUsageLimits),
      showCost: bool(agents.showCost, d.agents.showCost),
      showClaudeStatusLine: bool(agents.showClaudeStatusLine, d.agents.showClaudeStatusLine),
      smoothText: bool(agents.smoothText, d.agents.smoothText),
      conversationWidth: oneOf(
        agents.conversationWidth,
        ["normal", "wide", "full"] as const,
        d.agents.conversationWidth,
      ),
      optimizePromptButton: bool(agents.optimizePromptButton, d.agents.optimizePromptButton),
      dictationButton: bool(agents.dictationButton, d.agents.dictationButton),
      readAloudVoice: str(agents.readAloudVoice, d.agents.readAloudVoice),
      readAloudSpeed: oneOf(
        agents.readAloudSpeed,
        ["slow", "normal", "fast", "faster", "fastest"] as const,
        d.agents.readAloudSpeed,
      ),
      readRepliesAloud: bool(agents.readRepliesAloud, d.agents.readRepliesAloud),
      chatUseUiFont: bool(agents.chatUseUiFont, d.agents.chatUseUiFont),
      chatFontFamily: str(agents.chatFontFamily, d.agents.chatFontFamily),
      chatFontFallback: str(agents.chatFontFallback, d.agents.chatFontFallback),
      chatFontSize: num(agents.chatFontSize, d.agents.chatFontSize, LIMITS.fontSize, true),
      codeUseDefaultFont: bool(agents.codeUseDefaultFont, d.agents.codeUseDefaultFont),
      codeFontFamily: str(agents.codeFontFamily, d.agents.codeFontFamily),
      codeFontFallback: str(agents.codeFontFallback, d.agents.codeFontFallback),
      codeFontSize: num(agents.codeFontSize, d.agents.codeFontSize, LIMITS.fontSize, true),
      thinking: oneOf(agents.thinking, ["auto", "expanded", "collapsed"] as const, d.agents.thinking),
      toolCalls: oneOf(agents.toolCalls, ["grouped", "each"] as const, d.agents.toolCalls),
      expandToolOutput: bool(agents.expandToolOutput, d.agents.expandToolOutput),
      sendWith: oneOf(agents.sendWith, ["enter", "modEnter"] as const, d.agents.sendWith),
      whileRunning: oneOf(agents.whileRunning, ["queue", "steer"] as const, d.agents.whileRunning),
      attachOpenFile: bool(agents.attachOpenFile, d.agents.attachOpenFile),
      newTaskApprovals: oneOf(agents.newTaskApprovals, ["bypass", "ask"] as const, d.agents.newTaskApprovals),
      reviewEdits: bool(agents.reviewEdits, d.agents.reviewEdits),
      networkRetryWindow: oneOf(
        agents.networkRetryWindow,
        ["off", "15m", "1h", "4h", "24h"] as const,
        d.agents.networkRetryWindow,
      ),
      resumeInterrupted: oneOf(
        agents.resumeInterrupted,
        ["ask", "restart", "window", "off"] as const,
        d.agents.resumeInterrupted,
      ),
      confirmTerminateOnClose: bool(agents.confirmTerminateOnClose, d.agents.confirmTerminateOnClose),
      idleReleaseMinutes: num(agents.idleReleaseMinutes, d.agents.idleReleaseMinutes, AGENT_IDLE_RELEASE_LIMITS, true),
      defaults: agentDefaults(agents.defaults),
      customModels: agentCustomModels(agents.customModels),
      mcpServers: agentMcpServers(agents.mcpServers),
      mcpRegistryUrl: typeof agents.mcpRegistryUrl === "string" ? agents.mcpRegistryUrl.trim() : "",
      defaultAgent: typeof agents.defaultAgent === "string" ? agents.defaultAgent.trim() : "",
      skills: agentSkillPolicies(agents.skills),
      memory: agentMemorySettings(agents.memory),
      plugins: agentPluginSettings(agents.plugins),
      automations: agentAutomationSettings(agents.automations),
      swarm: agentSwarmSettings(agents.swarm),
      observability: agentObservabilitySettings(agents.observability),
      statusBar: agentStatusBarSettings(agents.statusBar),
      placement: agentPlacementSettings(agents.placement),
      navigation: agentNavigationSettings(agents.navigation),
      panel: agentPanelSettings(agents.panel),
    },
    mcpServer: {
      enabled: bool(obj(root.mcpServer).enabled, d.mcpServer.enabled),
      claudeCodeIde: bool(obj(root.mcpServer).claudeCodeIde, d.mcpServer.claudeCodeIde),
      runWithoutConfirmation: bool(obj(root.mcpServer).runWithoutConfirmation, d.mcpServer.runWithoutConfirmation),
      agentTabLimit: validateAgentRuns(root.mcpServer).tabLimit,
      agentArchiveLimit: validateAgentRuns(root.mcpServer).archiveLimit,
      address: str(obj(root.mcpServer).address, d.mcpServer.address).trim(),
      fixedPort: bool(obj(root.mcpServer).fixedPort, d.mcpServer.fixedPort),
      port: num(obj(root.mcpServer).port, d.mcpServer.port, MCP_PORT_LIMITS, true),
      fixedToken: bool(obj(root.mcpServer).fixedToken, d.mcpServer.fixedToken),
      backgroundProjects: oneOf(
        obj(root.mcpServer).backgroundProjects,
        MCP_BACKGROUND_MODES,
        d.mcpServer.backgroundProjects,
      ),
      backgroundProjectPaths: [...new Set(stringList(obj(root.mcpServer).backgroundProjectPaths))],
      disabledTools: [...new Set(stringList(obj(root.mcpServer).disabledTools))],
      toolProfile: oneOf(obj(root.mcpServer).toolProfile, MCP_TOOL_PROFILES, d.mcpServer.toolProfile),
      contextualTools: bool(obj(root.mcpServer).contextualTools, d.mcpServer.contextualTools),
      backgroundIdleMinutes: num(
        obj(root.mcpServer).backgroundIdleMinutes,
        d.mcpServer.backgroundIdleMinutes,
        MCP_BACKGROUND_IDLE_LIMITS,
        true,
      ),
      backgroundProjectLimit: num(
        obj(root.mcpServer).backgroundProjectLimit,
        d.mcpServer.backgroundProjectLimit,
        MCP_BACKGROUND_PROJECT_LIMITS,
        true,
      ),
    },
    webServer: (() => {
      const ws = obj(root.webServer);
      const text = (v: unknown) => (typeof v === "string" ? v : "");
      const port = typeof ws.port === "number" && Number.isInteger(ws.port) && ws.port >= 1 && ws.port <= 65535;
      return {
        username: text(ws.username),
        password: text(ws.password),
        token: text(ws.token),
        port: port ? (ws.port as number) : null,
        host: typeof ws.host === "string" && ws.host.trim() ? ws.host : null,
      };
    })(),
    ...validateWorkflow(root),
  };
}

/** Reads a dotted key (`editor.fontSize`); `undefined` when absent. */
export function getAt(source: unknown, key: string): unknown {
  let cur: unknown = source;
  for (const seg of key.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Obj)[seg];
  }
  return cur;
}

/** Returns a copy of `source` with the dotted `key` set (immutable path copy). */
export function setAt<T>(source: T, key: string, value: unknown): T {
  const [head, ...rest] = key.split(".");
  const base = obj(source);
  return { ...base, [head!]: rest.length ? setAt(base[head!], rest.join("."), value) : value } as T;
}

/** Like `setAt`, but `null` / `undefined` removes the key (as a settings write of `null` does). */
export function putAt<T>(source: T, key: string, value: unknown): T {
  const [head, ...rest] = key.split(".");
  const base = { ...obj(source) };
  if (rest.length) base[head!] = putAt(base[head!], rest.join("."), value);
  else if (value == null) delete base[head!];
  else base[head!] = value;
  return base as T;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || !a || !b || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as Obj);
  const kb = Object.keys(b as Obj);
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Obj)[k], (b as Obj)[k]));
}
