import { modelServices, type ModelServicesApi } from "@/workbench/modelServices";
/** Agents of the ACP Registry: listing, install / update / remove (`agent_registry_*`). */
import { open } from "@/platform/dialog";
import { choosePath } from "@/platform/choosePath";
import { readDesktopText } from "@/platform/desktopFiles";
import { Channel } from "@tauri-apps/api/core";
import type {
  AcpImportOutcome,
  AgentCliInstallResult,
  AgentCliOffer,
  AgentCliUpdateResult,
  AgentExecutables,
  AgentLoginEvent,
  AgentModelCatalog,
  AgentProvider,
  AgentRegistry,
  ClaudeAuthStatus,
  CopilotAuthStatus,
  CustomAgentInput,
  InstallEvent,
  RegistryAgent,
  RegistryDistribution,
  RequestId,
  TerminalId,
} from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";

export interface RegistryBackend {
  list(request: RequestId): Promise<AgentRegistry>;
  install(id: string, request: RequestId, onEvent: (e: InstallEvent) => void): Promise<void>;
  remove(id: string): Promise<void>;
  cancel(request: RequestId): void;
}

/** The built-in agents' launch commands: read, and override through an agent file. */
export interface CommandsBackend {
  installCli(id: string, approvedCommand: string, request: RequestId): Promise<AgentCliInstallResult>;
  checkCli(id: string, request: RequestId): Promise<AgentCliUpdateResult>;
  updateCli(id: string, offer: AgentCliOffer, request: RequestId): Promise<AgentCliUpdateResult>;
  removeManagedCli?(id: string): Promise<void>;
  cancel(request: RequestId): void;
  providers(): Promise<AgentProvider[]>;
  copilotAuthStatus?(): Promise<CopilotAuthStatus>;
  /** The account Claude Code agent `id` is signed in to; `null` when unknown. Runs its CLI. */
  claudeAuthStatus?(id: string): Promise<ClaudeAuthStatus | null>;
  loginSpawn?(
    id: string,
    cols: number,
    rows: number,
    onEvent: (e: AgentLoginEvent) => void,
    enterpriseHost?: string,
  ): Promise<TerminalId>;
  ghLoginSpawn?(cols: number, rows: number, onEvent: (e: AgentLoginEvent) => void): Promise<TerminalId>;
  refreshModels?(id: string, model: string | null, force?: boolean): Promise<AgentModelCatalog>;
  previewCopilotModels?(account: string, model: string | null): Promise<AgentModelCatalog>;
  set(id: string, command: string | null): Promise<void>;
  setAdditionalArgs(id: string, args: string[]): Promise<void>;
  modelServices?: ModelServicesApi;
  setEnv(id: string, env: Record<string, string>): Promise<void>;
  chooseExecutable(title: string, current?: string, location?: "desktop"): Promise<string | null>;
  /** The installs agent `id`'s Executable can choose; probes each one's `--version`. */
  executables?(id: string): Promise<AgentExecutables>;
  saveCustom(input: CustomAgentInput): Promise<void>;
  /** Sets custom agent `id`'s icon file (`dark`: the one for dark themes); `null` clears it. */
  setCustomIcon(id: string, dark: boolean, icon: string | null): Promise<void>;
  /** An SVG or PNG file on the machine that runs the agents. */
  chooseIcon(title: string, current?: string): Promise<string | null>;
  removeCustom(id: string): Promise<void>;
  importAcp(text: string): Promise<AcpImportOutcome[]>;
  pickAcpJson(): Promise<string | null>;
}

export const tauriRegistry: RegistryBackend = {
  list: (request) => call(commands.agentRegistryList(request)),
  install: async (id, request, onEvent) => {
    const channel = new Channel<InstallEvent>();
    channel.onmessage = onEvent;
    await call(commands.agentRegistryInstall(id, request, channel));
  },
  remove: async (id) => {
    await call(commands.agentRegistryRemove(id));
  },
  cancel: (request) => void commands.cancelRequest(request).catch(() => {}),
};

export const tauriCommands: CommandsBackend = {
  installCli: (id, command, request) => call(commands.agentCliInstall(id, command, request)),
  checkCli: (id, request) => call(commands.agentCliUpdateCheck(id, request)),
  updateCli: (id, offer, request) => call(commands.agentCliUpdate(id, offer, request)),
  removeManagedCli: async (id) => {
    await call(commands.agentCliRemoveManaged(id));
  },
  cancel: tauriRegistry.cancel,
  providers: () => call(commands.agentProviders()),
  copilotAuthStatus: () => call(commands.agentCopilotAuthStatus()),
  claudeAuthStatus: (id) => call(commands.agentClaudeAuthStatus(id)),
  loginSpawn: async (id, cols, rows, onEvent, enterpriseHost) => {
    const channel = new Channel<AgentLoginEvent>();
    channel.onmessage = onEvent;
    const info = await call(commands.agentLoginSpawn(id, cols, rows, enterpriseHost ?? null, channel));
    return info.id;
  },
  ghLoginSpawn: async (cols, rows, onEvent) => {
    const channel = new Channel<AgentLoginEvent>();
    channel.onmessage = onEvent;
    const info = await call(commands.agentGhLoginSpawn(cols, rows, channel));
    return info.id;
  },
  refreshModels: (id, model, force = false) => call(commands.agentRefreshModels(id, force, model)),
  previewCopilotModels: (account, model) => call(commands.agentPreviewCopilotModels(account, model)),
  chooseExecutable: async (title, current, location) => {
    if (location !== "desktop") return choosePath({ title, defaultPath: current, directory: false });
    const picked = await open({ title, defaultPath: current || undefined, directory: false, multiple: false });
    return typeof picked === "string" ? picked : null;
  },
  executables: (id) => call(commands.agentExecutables(id)),
  set: async (id, command) => {
    await call(commands.agentSetCommand(id, command));
  },
  setAdditionalArgs: async (id, args) => {
    await call(commands.agentSetAdditionalArgs(id, args));
  },
  modelServices,
  setEnv: async (id, env) => {
    await call(commands.agentSetEnv(id, env));
  },
  saveCustom: async (input) => {
    await call(commands.agentCustomSave(input));
  },
  setCustomIcon: async (id, dark, icon) => {
    await call(commands.agentCustomSetIcon(id, dark, icon));
  },
  chooseIcon: (title, current) =>
    choosePath({
      title,
      defaultPath: current,
      directory: false,
      filters: [{ name: tx("Image files"), extensions: ["svg", "png"] }],
    }),
  removeCustom: async (id) => {
    await call(commands.agentCustomRemove(id));
  },
  importAcp: (text) => call(commands.agentCustomImport(text)),
  pickAcpJson: async () => {
    const picked = await open({
      title: tx("Select acp.json"),
      directory: false,
      multiple: false,
      filters: [{ name: tx("ACP config"), extensions: ["json"] }],
    });
    if (typeof picked !== "string") return null;
    return readDesktopText(picked);
  },
};

export const DISTRIBUTION_LABEL: Record<RegistryDistribution, string> = {
  binary: "Binary",
  npx: "npm",
  uvx: "uv",
};

/** Every word of `query` occurs in the agent's name, id, description or authors. */
export function matchesQuery(agent: RegistryAgent, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = [agent.name, agent.id, agent.description, ...agent.authors].join(" ").toLowerCase();
  return words.every((w) => text.includes(w));
}

/** What the agent's row offers: install, or for an installed agent update and remove. */
export function rowActions(agent: RegistryAgent): { install: boolean; update: boolean; remove: boolean } {
  const installed = agent.installed != null;
  return {
    install: !installed && agent.distribution != null,
    update: installed && agent.update && agent.distribution != null,
    remove: installed,
  };
}

/** The registry list after `id` was installed at its current version, or removed. */
export function afterInstall(agents: RegistryAgent[], id: string): RegistryAgent[] {
  return agents.map((a) => (a.id === id ? { ...a, installed: a.version, update: false } : a));
}

export function afterRemove(agents: RegistryAgent[], id: string): RegistryAgent[] {
  return agents
    .map((a) => (a.id === id ? { ...a, installed: null, update: false } : a))
    .filter((a) => a.installed != null || a.distribution != null);
}

/**
 * Registry ids of agents from established vendors, most familiar first. The registry has
 * no popularity data and lists alphabetically, which puts small or unrelated projects on top.
 */
const FEATURED = [
  "copilot",
  "gemini",
  "cursor",
  "opencode",
  "amp-acp",
  "devin",
  "factory-droid",
  "junie",
  "cline",
  "kilo",
  "antigravity-acp",
  "grok-build",
  "qoder",
  "pi-acp",
  "poolside",
  "deepagents",
];

/** Installed agents first, then the featured ones in their order, then the rest by name. */
export function sortAgents(agents: RegistryAgent[]): RegistryAgent[] {
  const rank = (a: RegistryAgent) => {
    const featured = FEATURED.indexOf(a.id);
    return [a.installed != null ? 0 : 1, featured < 0 ? FEATURED.length : featured] as const;
  };
  return agents.slice().sort((a, b) => {
    const [ia, fa] = rank(a);
    const [ib, fb] = rank(b);
    return ia - ib || fa - fb || a.name.localeCompare(b.name);
  });
}
