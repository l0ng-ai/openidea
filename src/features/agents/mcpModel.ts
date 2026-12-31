/**
 * Shared MCP server model, multi-level inheritance resolution (IDE -> Project -> Global -> Agent CLI),
 * and reactive cache for Settings › Agents › MCP Connections and the Composer MCP picker.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type {
  McpDiscoveredServer,
  McpExternalSource,
  McpImportSelection,
  McpKeyValue,
  McpProbeResult,
  McpRegistryInputField,
  McpRegistryInstallOption,
  McpRegistryPage,
  McpRegistryServer,
  McpScope,
  McpServer,
  McpServerInput,
  McpServerStatus,
  McpSignIn,
} from "@/bindings";
import { call, commands, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";

export const BUILTIN_MCP_NAME = "openidea";
export const IDE_MCP_SETTINGS_PAGE = "agents.mcp.server";

export const MCP_REGISTRY_PRESETS = [
  { id: "github", label: "GitHub MCP Registry", url: "https://api.mcp.github.com" },
  { id: "official", label: "Official MCP Registry", url: "https://registry.modelcontextprotocol.io" },
] as const;

export interface McpRegistrySearchParams {
  registryUrl?: string | null;
  query?: string | null;
  cursor?: string | null;
  limit?: number | null;
  requestId?: number;
}

export interface McpBackend {
  list(): Promise<McpServer[]>;
  save(input: McpServerInput): Promise<McpServer[]>;
  saveJson?(scope: McpScope, rawJson: string, fallbackName: string | null, agents: string[]): Promise<McpServer[]>;
  setEnabled(id: string, enabled: boolean): Promise<McpServer[]>;
  remove(id: string): Promise<McpServer[]>;
  importWorkspace(): Promise<McpServer[]>;
  discoverSources?(): Promise<McpExternalSource[]>;
  importSelected?(scope: McpScope, selections: McpImportSelection[], overwrite: boolean): Promise<McpServer[]>;
  testServer?(id: string): Promise<McpProbeResult>;
  /** The remote servers the user signed in to. */
  signIns?(): Promise<McpSignIn[]>;
  /** Signs in to a remote server in the web browser; `onPage` gets the page that opened there. */
  signIn?(id: string, onPage: (url: string) => void, signal: AbortSignal): Promise<McpSignIn[]>;
  signOut?(id: string): Promise<McpSignIn[]>;
  listBuiltinTools?(): Promise<McpProbeResult>;
  builtinStatus?(): Promise<McpServerStatus | null>;
  searchRegistry?(params: McpRegistrySearchParams): Promise<McpRegistryPage>;
  cancelRequest?(requestId: number): Promise<void>;
  saveRegistryUrl?(url: string): Promise<void>;
}

/**
 * This computer listens for the browser, wherever the project is; the project's host talks to the
 * authorization server and keeps the tokens.
 */
async function signInInBrowser(id: string, onPage: (url: string) => void, signal: AbortSignal): Promise<McpSignIn[]> {
  const callback = await call(commands.oauthCallbackBegin(0, "/callback"));
  let page;
  try {
    page = await call(commands.agentMcpSignInStart(id, callback.redirectUri));
    signal.throwIfAborted();
  } catch (e) {
    void commands.oauthCallbackClose(callback.id).catch(() => {});
    throw e;
  }
  const request = nextRequestId();
  const cancel = () => void commands.cancelRequest(request).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = call(commands.oauthCallbackWait(callback.id, page.state, request));
    onPage(page.url);
    void openExternalUrl(page.url);
    return await call(commands.agentMcpSignInFinish(id, await answer));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export const defaultMcpBackend: McpBackend = {
  list: () => (typeof commands.agentMcpList === "function" ? call(commands.agentMcpList()) : Promise.resolve([])),
  save: (input) => call(commands.agentMcpSave(input)),
  saveJson: (scope, rawJson, fallbackName, agents) =>
    call(commands.agentMcpSaveJson(scope, rawJson, fallbackName, agents)),
  setEnabled: (id, enabled) => call(commands.agentMcpSetEnabled(id, enabled)),
  remove: (id) => call(commands.agentMcpRemove(id)),
  importWorkspace: () => call(commands.agentMcpImport()),
  discoverSources: () =>
    typeof commands.agentMcpDiscoverSources === "function"
      ? call(commands.agentMcpDiscoverSources())
      : Promise.resolve([]),
  importSelected: (scope, selections, overwrite) => call(commands.agentMcpImportSelected(scope, selections, overwrite)),
  testServer: (id) => call(commands.agentMcpTest(id)),
  signIns: () => call(commands.agentMcpSignIns()),
  signIn: signInInBrowser,
  signOut: (id) => call(commands.agentMcpSignOut(id)),
  listBuiltinTools: () =>
    typeof commands.mcpServerTools === "function"
      ? call(commands.mcpServerTools())
      : Promise.resolve({
          ok: false,
          serverName: "OpenIDEA",
          serverVersion: null,
          protocolVersion: null,
          tools: [],
          durationMs: 0,
          error: "Unavailable",
        }),
  builtinStatus: () =>
    typeof commands.mcpServerStatus === "function"
      ? call(commands.mcpServerStatus()).catch(() => null)
      : Promise.resolve(null),
  searchRegistry: ({ registryUrl = null, query = null, cursor = null, limit = 30, requestId = nextRequestId() }) =>
    call(commands.agentMcpRegistrySearch(registryUrl, query, cursor, limit, requestId)),
  cancelRequest: (requestId) =>
    typeof commands.cancelRequest === "function"
      ? commands.cancelRequest(requestId).catch(() => undefined)
      : Promise.resolve(),
  saveRegistryUrl: async (url) => {
    if (isTauri() && typeof commands.settingsSet === "function") {
      await call(commands.settingsSet("global", "agents.mcpRegistryUrl", JSON.stringify(url.trim())));
    }
  },
};

export function normalizeRegistryBaseUrl(url: string | null | undefined): string {
  const trimmed = (url ?? "").trim().replace(/\/+$/, "");
  return trimmed || MCP_REGISTRY_PRESETS[0].url;
}

export function formatStarCount(stars: number): string {
  if (stars >= 1_000_000) return `${(stars / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (stars >= 1_000) return `${(stars / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(stars);
}

export function formatOptionPreview(option: McpRegistryInstallOption): string {
  if (option.transport === "stdio") {
    return [option.command, ...option.args].filter(Boolean).join(" ");
  }
  return `${option.transport.toUpperCase()} · ${option.url ?? ""}`;
}

/** True when a server has a single install method whose runtime is available and requires no inputs. */
export function canOneClickInstall(server: McpRegistryServer): boolean {
  if (server.installOptions.length !== 1) return false;
  const opt = server.installOptions[0]!;
  return opt.runtimeAvailable && opt.inputs.every((field) => !field.required);
}

/** Picks the best default install option (preferring available runtimes, then remote HTTP). */
export function pickDefaultInstallOption(server: McpRegistryServer): McpRegistryInstallOption | null {
  if (server.installOptions.length === 0) return null;
  return server.installOptions.find((o) => o.runtimeAvailable) ?? server.installOptions[0] ?? null;
}

/** Finds an installed standalone (non-plugin) MCP server corresponding to a registry entry. */
export function findInstalledRegistryServer(
  servers: readonly McpServer[],
  entry: McpRegistryServer,
  preferredScope?: McpScope,
): McpServer | undefined {
  const standalone = servers.filter((s) => !s.pluginId);
  const byScope = preferredScope
    ? [...standalone.filter((s) => s.scope === preferredScope), ...standalone.filter((s) => s.scope !== preferredScope)]
    : standalone;

  const byRegistry = byScope.find((s) => s.registryName === entry.name);
  if (byRegistry) return byRegistry;

  const byName = byScope.find((s) => s.name === entry.suggestedName || s.name === entry.name);
  if (byName) return byName;

  for (const opt of entry.installOptions) {
    if (opt.transport === "stdio" && opt.command) {
      const targetArgs = opt.args.join("\0");
      const matched = byScope.find(
        (s) => s.transport === "stdio" && s.command === opt.command && s.args.join("\0") === targetArgs,
      );
      if (matched) return matched;
    } else if (opt.url && !opt.url.includes("{")) {
      const matched = byScope.find((s) => s.transport === opt.transport && s.url === opt.url);
      if (matched) return matched;
    }
  }
  return undefined;
}

export function initialRegistryInputValues(option: McpRegistryInstallOption): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of option.inputs) {
    out[field.key] = field.defaultValue ?? "";
  }
  return out;
}

function replaceToken(text: string, token: string, value: string): string {
  return token ? text.split(token).join(value) : text;
}

/** Builds a concrete `McpServerInput` from a registry install option and user-entered values. */
export function resolveRegistryInstallInput(
  entry: McpRegistryServer,
  option: McpRegistryInstallOption,
  values: Readonly<Record<string, string>>,
  opts: {
    scope: McpScope;
    name?: string;
    agents?: string[];
    registryUrl: string;
    maskSecrets?: boolean;
  },
): McpServerInput {
  const getVal = (field: McpRegistryInputField): string => {
    const raw = (values[field.key] ?? field.defaultValue ?? "").trim();
    if (opts.maskSecrets && field.secret && raw) return "•••";
    return raw;
  };

  let url = option.url ?? null;
  const args = [...option.args];
  const env: McpKeyValue[] = [];
  const headerMap = new Map<string, string>();
  for (const h of option.headers) {
    headerMap.set(h.name, h.value);
  }

  for (const field of option.inputs) {
    const val = getVal(field);
    switch (field.kind) {
      case "env":
        if (val) env.push({ name: field.label, value: val });
        break;
      case "urlVar":
        if (url && field.templateToken && val) {
          url = replaceToken(url, field.templateToken, val);
        }
        break;
      case "header": {
        const headerName = field.headerName ?? field.label;
        if (field.templateToken) {
          const current = headerMap.get(headerName) ?? "";
          if (val) {
            headerMap.set(headerName, replaceToken(current, field.templateToken, val));
          } else if (!field.required && current.includes(field.templateToken)) {
            headerMap.delete(headerName);
          }
        } else if (val) {
          headerMap.set(headerName, val);
        }
        break;
      }
      case "arg":
        if (field.templateToken) {
          for (let i = 0; i < args.length; i++) {
            if (args[i]!.includes(field.templateToken) && val) {
              args[i] = replaceToken(args[i]!, field.templateToken, val);
            }
          }
        } else if (val) {
          if (field.flag) args.push(field.flag);
          args.push(val);
        }
        break;
    }
  }

  const headers: McpKeyValue[] = [...headerMap.entries()]
    .filter(([, value]) => value.trim().length > 0)
    .map(([name, value]) => ({ name, value }));

  return {
    id: null,
    name: (opts.name ?? entry.suggestedName).trim() || entry.suggestedName,
    scope: opts.scope,
    transport: option.transport,
    enabled: true,
    command: option.transport === "stdio" ? (option.command ?? null) : null,
    args: option.transport === "stdio" ? args : [],
    env: option.transport === "stdio" ? env : [],
    url: option.transport === "stdio" ? null : url,
    headers: option.transport === "stdio" ? [] : headers,
    agents: opts.agents ?? [],
    registryName: entry.name,
    registryUrl: normalizeRegistryBaseUrl(opts.registryUrl),
  };
}

export const normalizeProviderId = (id: string): string => (id.endsWith("-acp") ? id.slice(0, -4) : id);

export function matchesAgentProvider(agents: readonly string[] | undefined, provider: string): boolean {
  if (!agents || agents.length === 0) return true;
  const target = normalizeProviderId(provider);
  return agents.some((raw) => {
    const trimmed = raw.trim();
    return trimmed === provider || normalizeProviderId(trimmed) === target;
  });
}

export interface SessionMcpItem {
  name: string;
  level: "ide" | "workspace" | "user";
  server?: McpServer;
  /** Default state inherited from IDE / Project / Global settings for `provider`. */
  defaultEnabled: boolean;
  /** Effective state for this session after applying `overrides`. */
  enabled: boolean;
  /** True when `overrides` explicitly diverges from `defaultEnabled`. */
  overridden: boolean;
  /** True when a Project server shadows a Global server of the same name. */
  shadowsGlobal: boolean;
  /** Cannot be toggled in-session (e.g. IDE MCP server is off globally, or unapproved Project server). */
  lockedReason: "ideDisabled" | "unapproved" | null;
}

export interface NativeCliMcpItem {
  name: string;
  sourceId: string;
  sourceLabel: string;
  sourcePath: string;
  server: McpDiscoveredServer;
  defaultEnabled: boolean;
  enabled: boolean;
  overridden: boolean;
}

export interface ResolvedSessionMcp {
  ide: SessionMcpItem;
  workspace: SessionMcpItem[];
  user: SessionMcpItem[];
  nativeCli: NativeCliMcpItem[];
  activeCount: number;
  totalCount: number;
  overrideCount: number;
}

/**
 * Resolves the effective MCP servers for a session running `provider` across all levels:
 * 1. Built-in IDE MCP server (`openidea`)
 * 2. Project (`workspace` scope — overrides `user` servers with the same name)
 * 3. Global (`user` scope)
 * 4. Agent-native CLI config directories not yet imported into OpenIDEA (`~/.copilot/...`, `~/.claude.json`, etc.)
 */
export function resolveSessionMcp(
  servers: readonly McpServer[],
  sources: readonly McpExternalSource[],
  ideMcpEnabled: boolean,
  provider: string,
  overrides: Readonly<Record<string, boolean>> = {},
  swarm = false,
): ResolvedSessionMcp {
  const ideOverride = overrides[BUILTIN_MCP_NAME];
  const ideDefault = ideMcpEnabled && !swarm;
  const ideEffective = ideMcpEnabled && (ideOverride ?? ideDefault);
  const ide: SessionMcpItem = {
    name: BUILTIN_MCP_NAME,
    level: "ide",
    defaultEnabled: ideDefault,
    enabled: ideEffective,
    overridden: ideMcpEnabled && ideOverride !== undefined && ideOverride !== ideDefault,
    shadowsGlobal: false,
    lockedReason: ideMcpEnabled ? null : "ideDisabled",
  };

  const userNames = new Set(servers.filter((s) => s.scope === "user").map((s) => s.name));
  const seenNames = new Set<string>([BUILTIN_MCP_NAME]);
  const workspace: SessionMcpItem[] = [];
  const user: SessionMcpItem[] = [];

  for (const srv of servers.filter((s) => s.scope === "workspace")) {
    seenNames.add(srv.name);
    const unapproved = !!srv.unapproved;
    const defaultEnabled = !unapproved && srv.enabled && matchesAgentProvider(srv.agents, provider);
    const explicit = overrides[srv.name];
    const enabled = unapproved ? false : (explicit ?? defaultEnabled);
    workspace.push({
      name: srv.name,
      level: "workspace",
      server: srv,
      defaultEnabled,
      enabled,
      overridden: !unapproved && explicit !== undefined && explicit !== defaultEnabled,
      shadowsGlobal: userNames.has(srv.name),
      lockedReason: unapproved ? "unapproved" : null,
    });
  }

  for (const srv of servers.filter((s) => s.scope === "user")) {
    if (seenNames.has(srv.name)) continue;
    seenNames.add(srv.name);
    const defaultEnabled = srv.enabled && matchesAgentProvider(srv.agents, provider);
    const explicit = overrides[srv.name];
    const enabled = explicit ?? defaultEnabled;
    user.push({
      name: srv.name,
      level: "user",
      server: srv,
      defaultEnabled,
      enabled,
      overridden: explicit !== undefined && explicit !== defaultEnabled,
      shadowsGlobal: false,
      lockedReason: null,
    });
  }

  const normalizedProvider = normalizeProviderId(provider);
  const nativeCli: NativeCliMcpItem[] = [];
  for (const src of sources) {
    if (!src.nativeProvider || normalizeProviderId(src.nativeProvider) !== normalizedProvider) continue;
    for (const srv of src.servers) {
      if (seenNames.has(srv.name) || !srv.enabled) continue;
      seenNames.add(srv.name);
      const explicit = overrides[srv.name];
      const enabled = explicit ?? true;
      nativeCli.push({
        name: srv.name,
        sourceId: src.id,
        sourceLabel: src.label,
        sourcePath: src.path,
        server: srv,
        defaultEnabled: true,
        enabled,
        overridden: explicit !== undefined && explicit !== true,
      });
    }
  }

  const controllable = [...(ideMcpEnabled ? [ide] : []), ...workspace.filter((i) => !i.lockedReason), ...user];
  const activeCount = controllable.filter((i) => i.enabled).length + nativeCli.filter((i) => i.enabled).length;
  const totalCount = controllable.length + nativeCli.length;
  const overrideCount = controllable.filter((i) => i.overridden).length + nativeCli.filter((i) => i.overridden).length;

  return { ide, workspace, user, nativeCli, activeCount, totalCount, overrideCount };
}

/** Computes the minimal `mcpOverrides` map after toggling `name` to `nextEnabled`. */
export function nextSessionOverrides(
  current: Readonly<Record<string, boolean>> | undefined,
  item: Pick<SessionMcpItem, "name" | "defaultEnabled">,
  nextEnabled: boolean,
): Record<string, boolean> {
  const next = { ...(current ?? {}) };
  if (nextEnabled === item.defaultEnabled) {
    delete next[item.name];
  } else {
    next[item.name] = nextEnabled;
  }
  return next;
}

/** Shared window-level cache of configured MCP servers and discovered external CLI configs. */
interface McpCatalogState {
  servers: McpServer[];
  sources: McpExternalSource[];
  loaded: boolean;
  probes: Record<string, McpProbeResult>;
  probing: Record<string, boolean>;
}

export const useMcpCatalog = create<McpCatalogState>(() => ({
  servers: [],
  sources: [],
  loaded: false,
  probes: {},
  probing: {},
}));

let listenerAttached = false;
let catalogSeq = 0;

export function resetMcpCatalog(): void {
  catalogSeq++;
  useMcpCatalog.setState({ servers: [], sources: [], loaded: false, probes: {}, probing: {} });
}

export async function refreshMcpCatalog(): Promise<void> {
  if (!isTauri()) return;
  const seq = ++catalogSeq;
  const [servers, sources] = await Promise.all([
    defaultMcpBackend.list().catch(() => null),
    defaultMcpBackend.discoverSources?.().catch(() => null) ?? Promise.resolve(null),
  ]);
  if (seq !== catalogSeq || (servers === null && sources === null)) return;
  useMcpCatalog.setState((prev) => ({
    servers: servers ?? prev.servers,
    sources: sources ?? prev.sources,
    loaded: true,
  }));
}

export function useMcpCatalogSync(eager: boolean): void {
  const root = useProject((s) => s.project?.root);
  const trusted = useProject((s) => s.project?.trusted);
  useEffect(() => {
    if (!isTauri()) return;
    const onFocus = () => void refreshMcpCatalog();
    if (eager) {
      onFocus();
      window.addEventListener("focus", onFocus);
    }
    if (!listenerAttached && typeof onIdeEvent === "function") {
      listenerAttached = true;
      onIdeEvent("settingsChanged", (e) => {
        if (!e.key || e.key.startsWith("agents.mcpServers") || e.key.startsWith("mcpServer")) {
          void refreshMcpCatalog();
        }
      });
    }
    return () => window.removeEventListener("focus", onFocus);
  }, [eager, root, trusted]);
}
