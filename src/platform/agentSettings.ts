/** Settings › Agents, with defaults filled in (mirrors `ide-core::settings` defaults). */
import { useMemo } from "react";
import type { AgentSettings } from "@/bindings";
import { useProject } from "./project";

type ResolvedAgentSettings = Required<AgentSettings>;

/** Settings › Agents › General: default and bounds for `agents.idleReleaseMinutes` (0 = never release on idle). */
export const DEFAULT_AGENT_IDLE_RELEASE_MINUTES = 5;
export const AGENT_IDLE_RELEASE_LIMITS = { min: 0, max: 1440 };
/** Settings › Agents › General: default and bounds for `agents.goalMaxRounds` (0 = unlimited). */
export const DEFAULT_AGENT_GOAL_MAX_ROUNDS = 20;
export const AGENT_GOAL_ROUND_LIMITS = { min: 0, max: 100 };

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
  idleReleaseMinutes: DEFAULT_AGENT_IDLE_RELEASE_MINUTES,
  goalMaxRounds: DEFAULT_AGENT_GOAL_MAX_ROUNDS,
  defaults: {},
  mcpServers: {},
  mcpRegistryUrl: "",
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
  observability: {
    enabled: true,
    deadWeightMinSessions: 3,
    otlpEndpoint: "",
    otlpHeaders: {},
  },
};

function resolveAgentSettings(s: AgentSettings | null | undefined): ResolvedAgentSettings {
  const set = Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v !== undefined && v !== null));
  return {
    ...DEFAULT_AGENT_SETTINGS,
    ...set,
    automations: {
      ...DEFAULT_AGENT_SETTINGS.automations,
      ...Object.fromEntries(Object.entries(s?.automations ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
    observability: {
      ...DEFAULT_AGENT_SETTINGS.observability,
      ...Object.fromEntries(Object.entries(s?.observability ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    },
  };
}

export function useAgentSettings(): ResolvedAgentSettings {
  const s = useProject((p) => p.settings?.agents);
  return useMemo(() => resolveAgentSettings(s), [s]);
}
