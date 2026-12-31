/**
 * Shared agent-memory model behind Settings › Agents › Rules & Memory and the composer MemoryPicker:
 * discovered instruction files, path-scoped rules, and learned auto-memories across agents,
 * plus per-provider and per-session auto-memory policy for native drivers that enforce it.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type {
  AgentMemoryCatalog,
  AgentMemoryEntry,
  AgentMemoryOverrides,
  AgentMemorySource,
  AutoMemoryMode,
  CreateAgentMemoryInput,
  McpScope,
  PromoteAgentMemoryInput,
} from "@/bindings";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { normalizeProviderId } from "./mcpModel";

export const EMPTY_MEMORY_CATALOG: AgentMemoryCatalog = {
  entries: [],
  providers: [],
  workspaceTrusted: true,
};

export interface MemoryBackend {
  list(): Promise<AgentMemoryCatalog>;
  setAuto(scope: McpScope, provider: string, mode: AutoMemoryMode): Promise<AgentMemoryCatalog>;
  create?(input: CreateAgentMemoryInput): Promise<AgentMemoryCatalog>;
  promote?(input: PromoteAgentMemoryInput): Promise<AgentMemoryCatalog>;
  remove?(id: string): Promise<AgentMemoryCatalog>;
  resetProvider?(provider: string): Promise<AgentMemoryCatalog>;
}

export const defaultMemoryBackend: MemoryBackend = {
  list: () =>
    isTauri() && typeof commands.agentMemoryList === "function"
      ? call(commands.agentMemoryList())
      : Promise.resolve(useMemoryCatalog.getState().catalog),
  setAuto: (scope, provider, mode) => call(commands.agentMemorySetAuto(scope, provider, mode)),
  create: (input) => call(commands.agentMemoryCreate(input)),
  promote: (input) => call(commands.agentMemoryPromote(input)),
  remove: (id) => call(commands.agentMemoryDelete(id)),
  resetProvider: (provider) => call(commands.agentMemoryResetProvider(provider)),
};

export const MEMORY_SOURCE_GROUPS: Record<
  AgentMemorySource,
  {
    label: string;
    /** Tells apart groups of one agent: its user-level files and its auto memory. */
    qualifier: "User" | "Auto Memory" | null;
    paths: string;
    agent: string | null;
    isAuto: boolean;
    isWorkspace: boolean;
  }
> = {
  workspace: {
    label: "Workspace",
    qualifier: null,
    paths: "AGENTS.md · AGENTS.override.md",
    agent: null,
    isAuto: false,
    isWorkspace: true,
  },
  claudeWorkspace: {
    label: "Claude Code",
    qualifier: null,
    paths: "CLAUDE.md · CLAUDE.local.md · .claude/rules",
    agent: "claude",
    isAuto: false,
    isWorkspace: true,
  },
  claudeUser: {
    label: "Claude Code",
    qualifier: "User",
    paths: "~/.claude/CLAUDE.md · ~/.claude/rules",
    agent: "claude",
    isAuto: false,
    isWorkspace: false,
  },
  claudeAuto: {
    label: "Claude Code",
    qualifier: "Auto Memory",
    paths: "~/.claude/projects/…/memory",
    agent: "claude",
    isAuto: true,
    isWorkspace: false,
  },
  githubWorkspace: {
    label: "GitHub Copilot",
    qualifier: null,
    paths: ".github/copilot-instructions.md · .github/instructions",
    agent: "copilot",
    isAuto: false,
    isWorkspace: true,
  },
  copilotUser: {
    label: "GitHub Copilot",
    qualifier: "User",
    paths: "~/.copilot/copilot-instructions.md · ~/.copilot/instructions",
    agent: "copilot",
    isAuto: false,
    isWorkspace: false,
  },
  codexUser: {
    label: "Codex",
    qualifier: "User",
    paths: "~/.codex/AGENTS.md",
    agent: "codex",
    isAuto: false,
    isWorkspace: false,
  },
  codexAuto: {
    label: "Codex",
    qualifier: "Auto Memory",
    paths: "~/.codex/memories",
    agent: "codex",
    isAuto: true,
    isWorkspace: false,
  },
  cursorWorkspace: {
    label: "Cursor",
    qualifier: null,
    paths: ".cursor/rules · .cursorrules",
    agent: "cursor",
    isAuto: false,
    isWorkspace: true,
  },
  geminiWorkspace: {
    label: "Gemini CLI",
    qualifier: null,
    paths: "GEMINI.md",
    agent: "gemini",
    isAuto: false,
    isWorkspace: true,
  },
  geminiUser: {
    label: "Gemini CLI",
    qualifier: "User",
    paths: "~/.gemini/GEMINI.md",
    agent: "gemini",
    isAuto: false,
    isWorkspace: false,
  },
  hermesAuto: {
    label: "Hermes Agent",
    qualifier: "Auto Memory",
    paths: "~/.hermes/memories",
    agent: "hermes",
    isAuto: true,
    isWorkspace: false,
  },
};

/** Group heading: the agent, plus "User" / "Auto Memory" when that agent has several groups. */
export function memoryGroupTitle(source: AgentMemorySource, tx: (text: string) => string): string {
  const { label, qualifier } = MEMORY_SOURCE_GROUPS[source];
  return qualifier ? `${tx(label)} (${tx(qualifier)})` : tx(label);
}

/** Label for an auto-memory mode tailored to what that provider supports. */
export function autoMemoryModeLabel(
  mode: AutoMemoryMode,
  supportedModes: readonly AutoMemoryMode[],
  tx: (text: string) => string,
): string {
  switch (mode) {
    case "inherit":
      return tx("Default");
    case "readWrite":
      return supportedModes.includes("readOnly") ? tx("Read & Write") : tx("On");
    case "readOnly":
      return tx("Read Only");
    case "off":
      return tx("Off");
  }
}

/** Human-readable list of which agents natively load `entry`. */
export function nativeReadersLabel(entry: AgentMemoryEntry, tx: (text: string) => string): string {
  if (entry.source === "workspace") return tx("All coding agents");
  if (entry.source === "claudeWorkspace") return `${tx("Claude Code")} · ${tx("GitHub Copilot")}`;
  return tx(MEMORY_SOURCE_GROUPS[entry.source].label);
}

/** Normalizes a provider id for discovering which files that agent family reads natively. */
export function normalizeMemoryProvider(provider: string): string {
  const norm = normalizeProviderId(provider);
  return norm === "hermes" || norm.startsWith("hermes-") ? "hermes" : norm;
}

/** Exact provider key for auto-memory control (keeps `claude-acp` / `codex-acp` distinct from native drivers). */
export function autoMemoryControlKey(provider: string): string {
  const trimmed = provider.trim();
  return trimmed === "hermes" || trimmed.startsWith("hermes-") ? "hermes" : trimmed;
}

export function isDiscoveredMemorySource(source: AgentMemorySource): boolean {
  return source !== "workspace";
}

export function isWorkspaceMemorySource(source: AgentMemorySource): boolean {
  return MEMORY_SOURCE_GROUPS[source].isWorkspace;
}

/** Whether `entry` is natively loaded by a session running `provider`. */
export function appliesToProvider(entry: AgentMemoryEntry, provider: string): boolean {
  const group = MEMORY_SOURCE_GROUPS[entry.source];
  if (!group.agent) return true;
  const norm = normalizeMemoryProvider(provider);
  // Copilot also reads `CLAUDE.md` natively.
  if (norm === "copilot" && entry.source === "claudeWorkspace") return true;
  return group.agent === norm;
}

export interface SessionMemoryItem {
  id: string;
  entry: AgentMemoryEntry;
  untrusted: boolean;
}

export interface ResolvedSessionMemory {
  groups: Array<{ source: AgentMemorySource; items: SessionMemoryItem[] }>;
  supportedModes: AutoMemoryMode[];
  defaultAutoMemory: AutoMemoryMode;
  autoMemory: AutoMemoryMode;
  autoMemoryOverridden: boolean;
  supportsSessionAutoControl: boolean;
  nativeConfigOnly: boolean;
  totalCount: number;
  overrideCount: number;
  approxTokens: number;
}

export function resolveSessionMemory(
  catalog: AgentMemoryCatalog,
  provider: string,
  overrides?: AgentMemoryOverrides | null,
): ResolvedSessionMemory {
  const controlKey = autoMemoryControlKey(provider);
  const provStatus = catalog.providers.find((p) => p.provider === controlKey);
  const supportedModes = provStatus?.supportedModes ?? [];
  const nativeConfigOnly = provStatus?.nativeConfigOnly ?? false;
  const supportsSessionAutoControl = !nativeConfigOnly && supportedModes.length > 0;
  const defaultAutoMemory = provStatus?.mode ?? "inherit";
  const rawExplicit = overrides?.autoMemory ?? undefined;
  const explicitAuto =
    supportsSessionAutoControl && rawExplicit && supportedModes.includes(rawExplicit) ? rawExplicit : undefined;
  const autoMemory = explicitAuto ?? defaultAutoMemory;
  const autoMemoryOverridden = explicitAuto !== undefined && explicitAuto !== defaultAutoMemory;

  const relevant = catalog.entries.filter((entry) => appliesToProvider(entry, provider));
  const items = relevant.map<SessionMemoryItem>((entry) => ({
    id: entry.id,
    entry,
    untrusted: !catalog.workspaceTrusted && isWorkspaceMemorySource(entry.source),
  }));

  const groups: ResolvedSessionMemory["groups"] = [];
  const seen = new Set<AgentMemorySource>();
  for (const item of items) {
    const src = item.entry.source;
    if (seen.has(src)) continue;
    seen.add(src);
    groups.push({
      source: src,
      items: items.filter((i) => i.entry.source === src),
    });
  }

  const approxTokens = items.reduce((sum, i) => {
    if (i.untrusted) return sum;
    if ((i.entry.paths?.length ?? 0) > 0) return sum;
    return sum + i.entry.approxTokens;
  }, 0);

  return {
    groups,
    supportedModes,
    defaultAutoMemory,
    autoMemory,
    autoMemoryOverridden,
    supportsSessionAutoControl,
    nativeConfigOnly,
    totalCount: items.length,
    overrideCount: autoMemoryOverridden ? 1 : 0,
    approxTokens,
  };
}

export function nextAutoMemoryOverride(
  defaultAutoMemory: AutoMemoryMode,
  nextMode: AutoMemoryMode,
): AgentMemoryOverrides {
  return {
    autoMemory: nextMode === defaultAutoMemory ? null : nextMode,
  };
}

interface MemoryCatalogState {
  catalog: AgentMemoryCatalog;
  loaded: boolean;
}

export const useMemoryCatalog = create<MemoryCatalogState>(() => ({
  catalog: EMPTY_MEMORY_CATALOG,
  loaded: false,
}));

let listenerAttached = false;
let catalogSeq = 0;

export function resetMemoryCatalog(): void {
  catalogSeq++;
  useMemoryCatalog.setState({ catalog: EMPTY_MEMORY_CATALOG, loaded: false });
}

export async function refreshMemoryCatalog(backend: MemoryBackend = defaultMemoryBackend): Promise<void> {
  if (!isTauri()) return;
  const seq = ++catalogSeq;
  const catalog = await backend.list().catch(() => null);
  if (catalog && seq === catalogSeq) useMemoryCatalog.setState({ catalog, loaded: true });
}

export function useMemoryCatalogSync(eager: boolean, backend: MemoryBackend = defaultMemoryBackend): void {
  const root = useProject((s) => s.project?.root);
  const trusted = useProject((s) => s.project?.trusted);
  useEffect(() => {
    if (!isTauri()) return;
    const onFocus = () => void refreshMemoryCatalog(backend);
    if (eager) {
      onFocus();
      window.addEventListener("focus", onFocus);
    }
    if (!listenerAttached && typeof onIdeEvent === "function") {
      listenerAttached = true;
      onIdeEvent("settingsChanged", (e) => {
        if (!e.key || e.key.startsWith("agents.memory")) {
          void refreshMemoryCatalog(backend);
        }
      });
    }
    return () => window.removeEventListener("focus", onFocus);
  }, [eager, root, trusted, backend]);
}
