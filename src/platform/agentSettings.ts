/** Settings › Agents, with the defaults filled in. */
import { useMemo } from "react";
import type { AgentSettings } from "@/bindings";
import { useProject } from "@/platform/project";

export type ResolvedAgentSettings = Required<AgentSettings> & {
  navigation: Required<Required<AgentSettings>["navigation"]> & { followWorktree: boolean };
};

export const DEFAULT_AGENT_SETTINGS: ResolvedAgentSettings = {
  showContextUsage: true,
  showWorkTime: true,
  showUsageLimits: true,
  showCost: false,
  smoothText: true,
  fitWindowWidth: false,
  dictationButton: true,
  readAloudVoice: "",
  readAloudSpeed: "normal",
  readRepliesAloud: false,
  chatUseUiFont: true,
  chatFontFamily: "Inter",
  chatFontFallback: "",
  chatFontSize: 13,
  codeUseDefaultFont: true,
  codeFontFamily: "JetBrains Mono",
  codeFontFallback: "",
  codeFontSize: 13,
  thinking: "auto",
  toolCalls: "grouped",
  expandToolOutput: false,
  sendWith: "enter",
  whileRunning: "queue",
  newTaskApprovals: "bypass",
  networkRetryWindow: "1h",
  resumeInterrupted: "ask",
  confirmTerminateOnClose: true,
  defaults: {},
  mcpServers: {},
  mcpRegistryUrl: "",
  defaultAgent: "",
  swarm: { machines: {}, memberModels: {} },
  skills: {},
  memory: {
    providers: {},
  },
  plugins: {
    marketplaces: [],
    entries: {},
  },
  automations: {
    autoStartService: false,
    keepAliveInBackground: true,
    keepRemoteDaemonAlive: true,
    preventSleep: "ac",
    misfirePolicy: "runOnce",
    autoCleanWorktrees: true,
    maxDirtyWorktrees: 5,
  },
  swarm: { machines: {}, memberModels: {}, memberEfforts: {} },
  statusBar: {
    show: true,
    onlyWhenActive: false,
    scope: "current",
  },
  placement: {
    topMenu: "current",
    panel: "current",
  },
  navigation: {
    click: "window",
    followWorktree: true,
  },
  panel: {
    scope: "all",
  },
};

export function resolveAgentSettings(s: AgentSettings | null | undefined): ResolvedAgentSettings {
  const set = Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v !== undefined && v !== null));
  return {
    ...DEFAULT_AGENT_SETTINGS,
    ...set,
    automations: {
      ...DEFAULT_AGENT_SETTINGS.automations,
      ...Object.fromEntries(Object.entries(s?.automations ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
    statusBar: {
      ...DEFAULT_AGENT_SETTINGS.statusBar,
      ...Object.fromEntries(Object.entries(s?.statusBar ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
    placement: {
      ...DEFAULT_AGENT_SETTINGS.placement,
      ...Object.fromEntries(Object.entries(s?.placement ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
    navigation: {
      ...DEFAULT_AGENT_SETTINGS.navigation,
      ...Object.fromEntries(Object.entries(s?.navigation ?? {}).filter(([, v]) => v !== undefined && v !== null)),
      followWorktree:
        s?.navigation?.followWorktree === false ? false : DEFAULT_AGENT_SETTINGS.navigation.followWorktree,
    },
    panel: {
      ...DEFAULT_AGENT_SETTINGS.panel,
      ...Object.fromEntries(Object.entries(s?.panel ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
  };
}

export function useAgentSettings(): ResolvedAgentSettings {
  const s = useProject((p) => p.settings?.agents);
  return useMemo(() => resolveAgentSettings(s), [s]);
}
