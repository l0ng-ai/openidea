/**
 * Shared agent-plugins model behind Settings › Agents › Plugins: native harness-owned
 * bundle discovery, marketplace browsing, capability consent, and projection labels.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type {
  AgentMarketplaceBrowseResult,
  AgentPluginCatalog,
  AgentPluginFormat,
  AgentPluginPreview,
  AgentPluginSource,
  InstallAgentPluginRequest,
  McpScope,
} from "@/bindings";
import { call, commands, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";

export const EMPTY_PLUGIN_CATALOG: AgentPluginCatalog = {
  plugins: [],
  marketplaces: [],
  projectedSkills: 0,
  projectedMcpServers: 0,
  projectedRules: 0,
};

export interface PluginsBackend {
  list(): Promise<AgentPluginCatalog>;
  setEnabled(
    id: string,
    scope: McpScope,
    enabled: boolean,
    approveCapabilities?: boolean,
    capabilityHash?: string | null,
  ): Promise<AgentPluginCatalog>;
  addMarketplace?(scope: McpScope, source: string): Promise<AgentPluginCatalog>;
  removeMarketplace?(scope: McpScope, source: string): Promise<AgentPluginCatalog>;
  browseMarketplace?(source: string, requestId?: number): Promise<AgentMarketplaceBrowseResult>;
  preview?(
    source: string,
    subpath: string | null,
    marketplace: string | null,
    requestId?: number,
  ): Promise<AgentPluginPreview>;
  install?(input: InstallAgentPluginRequest, requestId?: number): Promise<AgentPluginCatalog>;
}

export const defaultPluginsBackend: PluginsBackend = {
  list: () =>
    isTauri() && typeof commands.agentPluginsList === "function"
      ? call(commands.agentPluginsList())
      : Promise.resolve(usePluginsCatalog.getState().catalog),
  setEnabled: (id, scope, enabled, approveCapabilities = false, capabilityHash = null) =>
    call(commands.agentPluginsSetEnabled(id, scope, enabled, approveCapabilities, capabilityHash)),
  addMarketplace: (scope, source) => call(commands.agentPluginsAddMarketplace(scope, source)),
  removeMarketplace: (scope, source) => call(commands.agentPluginsRemoveMarketplace(scope, source)),
  browseMarketplace: (source, req = nextRequestId()) => call(commands.agentPluginsBrowseMarketplace(source, req)),
  preview: (source, subpath, marketplace, req = nextRequestId()) =>
    call(commands.agentPluginsPreview(source, subpath, marketplace, req)),
  install: (input, req = nextRequestId()) => call(commands.agentPluginsInstall(input, req)),
};

export const PLUGIN_SOURCE_GROUPS: Record<
  AgentPluginSource,
  {
    label: string;
    qualifier: "User" | null;
    paths: string;
    agent: string | null;
  }
> = {
  copilotUser: {
    label: "GitHub Copilot",
    qualifier: null,
    paths: "~/.copilot/installed-plugins",
    agent: "copilot",
  },
  claudeUser: {
    label: "Claude Code",
    qualifier: null,
    paths: "~/.claude/plugins/cache",
    agent: "claude",
  },
  codexUser: {
    label: "Codex",
    qualifier: null,
    paths: "~/.codex/plugins/cache",
    agent: "codex",
  },
  geminiUser: {
    label: "Gemini CLI",
    qualifier: null,
    paths: "~/.gemini/extensions",
    agent: "gemini",
  },
};

export function pluginGroupTitle(source: AgentPluginSource, tx: (text: string) => string): string {
  const { label, qualifier } = PLUGIN_SOURCE_GROUPS[source];
  return qualifier ? `${tx(label)} (${tx(qualifier)})` : tx(label);
}

export function pluginGroupPath(source: AgentPluginSource, scope: McpScope): string {
  if (scope === "user") return PLUGIN_SOURCE_GROUPS[source].paths;
  switch (source) {
    case "claudeUser":
      return ".claude/settings.json";
    case "copilotUser":
      return ".github/copilot/settings.json";
    case "codexUser":
      return ".codex/config.toml";
    case "geminiUser":
      return "~/.gemini/extensions/extension-enablement.json";
  }
}

export function isCliDiscoveredPluginSource(source: AgentPluginSource): boolean {
  return source === "copilotUser" || source === "claudeUser" || source === "codexUser" || source === "geminiUser";
}

export function pluginFormatLabel(fmt: AgentPluginFormat): string {
  switch (fmt) {
    case "agentPluginsV1":
      return "Agent Plugins 1.0";
    case "openIdea":
      return ".openidea/plugin.json";
    case "claude":
      return ".claude-plugin";
    case "copilot":
      return ".plugin";
    case "codex":
      return ".codex-plugin";
    case "geminiExtension":
      return "gemini-extension";
  }
}

interface PluginsCatalogState {
  catalog: AgentPluginCatalog;
  loaded: boolean;
}

export const usePluginsCatalog = create<PluginsCatalogState>(() => ({
  catalog: EMPTY_PLUGIN_CATALOG,
  loaded: false,
}));

let pluginsListenerAttached = false;

export async function refreshPluginsCatalog(backend: PluginsBackend = defaultPluginsBackend): Promise<void> {
  if (!isTauri()) return;
  try {
    const catalog = await backend.list();
    usePluginsCatalog.setState({ catalog, loaded: true });
  } catch {
    /* keep last known catalog when backend is unavailable */
  }
}

export function usePluginsCatalogSync(eager: boolean, backend: PluginsBackend = defaultPluginsBackend): void {
  const root = useProject((s) => s.project?.root);
  useEffect(() => {
    if (!isTauri()) return;
    const onFocus = () => void refreshPluginsCatalog(backend);
    if (eager) {
      onFocus();
      window.addEventListener("focus", onFocus);
    }
    if (!pluginsListenerAttached && typeof onIdeEvent === "function") {
      pluginsListenerAttached = true;
      onIdeEvent("settingsChanged", (e) => {
        if (!e.key || e.key.startsWith("agents.plugins")) {
          void refreshPluginsCatalog(backend);
        }
      });
    }
    return () => window.removeEventListener("focus", onFocus);
  }, [eager, root, backend]);
}
