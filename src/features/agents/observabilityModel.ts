/**
 * Agent Observability state, Level 0 entry telemetry helpers, Tauri IPC backend,
 * and plain-browser/e2e fallback derivation for Levels 1 and 2.
 */
import { create } from "zustand";
import type {
  AgentEntry,
  AgentMemoryCatalog,
  AgentSkillState,
  AgentToolDiff,
  AgentTask,
  McpServer,
  ObservabilityScope,
  OtelExportResult,
  SessionObservabilityReport,
  TokenTotals,
  TraceSpan,
  TurnUsageSummary,
  WorkspaceObservabilityFilter,
  WorkspaceObservabilityReport,
} from "@/bindings";
import { call, commands, isTauri } from "@/platform/ipc";
import { editorService } from "@/workbench/contributions";
import { OBSERVABILITY_KEY, OBSERVABILITY_KIND, USAGE_KIND, isBusy, usageKey } from "./model";
import { useMcpCatalog } from "./mcpModel";
import { useMemoryCatalog } from "./memoryModel";
import { useSkillsCatalog } from "./skillsModel";
import { useAgents } from "./store";

export type ObservabilityFacet = "trace" | "mcp" | "skills" | "memory" | "plugins" | "changes";

export interface ObservabilityBackend {
  sessionReport(taskId: string, scope: ObservabilityScope): Promise<SessionObservabilityReport>;
  workspaceReport(filter: WorkspaceObservabilityFilter): Promise<WorkspaceObservabilityReport>;
  exportOtel(taskId: string | null, pushOtlp: boolean): Promise<OtelExportResult>;
  /** Writes the task's AI provenance (Markdown and JSON) into `folder`; returns both files. */
  saveProvenance(taskId: string, folder: string): Promise<string[]>;
}

/** Lightweight Level 0 usage counters computed synchronously from timeline entries (no IPC). */
export interface EntryUsageSummary {
  totalCalls: number;
  mcpCalls: number;
  skillUses: number;
  memoryOps: number;
  failures: number;
  mcpByServer: ReadonlyMap<string, { calls: number; failures: number }>;
  skillsByName: ReadonlyMap<string, number>;
  memoryPaths: ReadonlyMap<string, { reads: number; writes: number }>;
}

/** Compact attribution summary for a single folded ProcessRun row. */
type ProcessTool = Extract<AgentEntry, { type: "tool" }>;

const EMPTY_USAGE: EntryUsageSummary = {
  totalCalls: 0,
  mcpCalls: 0,
  skillUses: 0,
  memoryOps: 0,
  failures: 0,
  mcpByServer: new Map(),
  skillsByName: new Map(),
  memoryPaths: new Map(),
};

function parseMcpFromTitle(title: string, kind: string): { server: string; tool: string } | null {
  if (title.startsWith("mcp__")) {
    const rest = title.slice(5);
    const sep = rest.indexOf("__");
    if (sep > 0) return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
  }
  if (kind === "other") {
    const sep = title.indexOf(": ");
    if (sep > 0) {
      const server = title.slice(0, sep);
      const tool = title.slice(sep + 2);
      if (server && tool && !server.includes(" ") && !tool.includes(" ")) {
        return { server, tool };
      }
    }
  }
  return null;
}

function parseSkillFromTitle(title: string): string | null {
  if (title.startsWith("Load skill: ")) {
    const name = title.slice("Load skill: ".length).trim();
    return name || null;
  }
  return null;
}

function isMemoryLikePath(path: string): boolean {
  const norm = path.replace(/\\/g, "/");
  return (
    norm.endsWith("/AGENTS.md") ||
    norm === "AGENTS.md" ||
    norm.endsWith("/CLAUDE.md") ||
    norm === "CLAUDE.md" ||
    norm.endsWith("/MEMORY.md") ||
    norm.includes("/.claude/rules/") ||
    norm.includes("/.github/instructions/") ||
    norm.includes("/.cursor/rules/") ||
    norm.includes("/memory/")
  );
}

/** Summarizes MCP, skill, memory, and failure counts directly from in-memory `AgentEntry[]`. */
export function summarizeEntriesUsage(entries: readonly AgentEntry[] | null | undefined): EntryUsageSummary {
  if (!entries || entries.length === 0) return EMPTY_USAGE;
  let totalCalls = 0;
  let mcpCalls = 0;
  let skillUses = 0;
  let memoryOps = 0;
  let failures = 0;
  const mcpByServer = new Map<string, { calls: number; failures: number }>();
  const skillsByName = new Map<string, number>();
  const memoryPaths = new Map<string, { reads: number; writes: number }>();

  for (const entry of entries) {
    if (entry.type !== "tool") continue;
    totalCalls += 1;
    const failed = entry.status === "failed";
    if (failed) failures += 1;
    const attr = entry.attribution;
    const mcpServer = attr?.mcpServer ?? parseMcpFromTitle(entry.title, entry.kind)?.server ?? null;
    if (attr?.category === "mcp" || mcpServer) {
      mcpCalls += 1;
      const key = (mcpServer ?? "unknown").toLowerCase();
      const prev = mcpByServer.get(key) ?? { calls: 0, failures: 0 };
      prev.calls += 1;
      if (failed) prev.failures += 1;
      mcpByServer.set(key, prev);
    }
    const skillName = attr?.skillName ?? parseSkillFromTitle(entry.title);
    if (skillName) {
      skillUses += 1;
      const key = skillName.toLowerCase();
      skillsByName.set(key, (skillsByName.get(key) ?? 0) + 1);
    }
    if (attr?.memoryEntryId) {
      memoryOps += 1;
    }
    for (const loc of entry.locations) {
      if (isMemoryLikePath(loc)) {
        if (!attr?.memoryEntryId) memoryOps += 1;
        const norm = loc.replace(/\\/g, "/");
        const prev = memoryPaths.get(norm) ?? { reads: 0, writes: 0 };
        if (entry.kind === "edit") prev.writes += 1;
        else prev.reads += 1;
        memoryPaths.set(norm, prev);
      }
      if (loc.replace(/\\/g, "/").endsWith("/SKILL.md") && !skillName) {
        const parts = loc.replace(/\\/g, "/").split("/");
        const folder = parts.at(-2);
        if (folder) {
          skillUses += 1;
          skillsByName.set(folder.toLowerCase(), (skillsByName.get(folder.toLowerCase()) ?? 0) + 1);
        }
      }
    }
  }
  return { totalCalls, mcpCalls, skillUses, memoryOps, failures, mcpByServer, skillsByName, memoryPaths };
}

/** Tools behind each inline count, in execution order. A failed call can also be an MCP call. */
export function summarizeProcessEntries(entries: readonly AgentEntry[]) {
  const mcp: ProcessTool[] = [];
  const skills: ProcessTool[] = [];
  const memory: ProcessTool[] = [];
  const failed: ProcessTool[] = [];
  const servers = new Set<string>();
  const skillNames = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "tool") continue;
    if (entry.status === "failed") failed.push(entry);
    const attr = entry.attribution;
    const server = attr?.mcpServer ?? parseMcpFromTitle(entry.title, entry.kind)?.server;
    if (attr?.category === "mcp" || server) {
      mcp.push(entry);
      if (server) servers.add(server);
    }
    const skill =
      attr?.skillName ??
      parseSkillFromTitle(entry.title) ??
      entry.locations
        .find((loc) => loc.replace(/\\/g, "/").endsWith("/SKILL.md"))
        ?.split(/[\\/]/)
        .at(-2);
    if (skill) {
      skills.push(entry);
      skillNames.add(skill);
    }
    if (attr?.memoryEntryId || attr?.category === "memory" || entry.locations.some(isMemoryLikePath))
      memory.push(entry);
  }
  return { mcp, servers: [...servers], skills, skillNames: [...skillNames], memory, failed };
}

/** Pure TypeScript session report derivation used in plain-browser/e2e mode when Tauri is absent. */
export function deriveLocalSessionReport(
  task: AgentTask,
  entries: readonly AgentEntry[],
  scope: ObservabilityScope,
  catalogs?: {
    mcpServers?: readonly McpServer[];
    skills?: readonly AgentSkillState[];
    memories?: AgentMemoryCatalog;
  },
): SessionObservabilityReport {
  const mcpCatalog = catalogs?.mcpServers ?? useMcpCatalog.getState().servers;
  const skillsCatalog = catalogs?.skills ?? useSkillsCatalog.getState().skills;
  const memoryCatalog = catalogs?.memories ?? useMemoryCatalog.getState().catalog;

  const turns: TurnUsageSummary[] = [];
  let turnIndex = 0;
  interface LocalCall {
    turnIndex: number;
    entryIndex: number;
    id: string;
    title: string;
    kind: string;
    status: "pending" | "running" | "completed" | "failed";
    startedMs: number | null;
    durationMs: number;
    waitMs: number;
    outputBytes: number;
    error: string | null;
    mcpServer: string | null;
    mcpTool: string | null;
    skillName: string | null;
    memoryPath: string | null;
    memoryWrite: boolean;
    rawName: string;
    category: "builtin" | "mcp" | "skill" | "memory" | "subagent" | "other";
    confidence: "observed" | "inferred" | "loadedOnly";
    plugin: { ecosystem: "agentBundle" | "ideWasm" | "ideCore"; id: string; name: string } | null;
  }
  const calls: LocalCall[] = [];
  const promptSkills: Array<{ turnIndex: number; name: string }> = [];
  const changes = new Map<string, SessionObservabilityReport["changes"][number]>();
  const cwd = task.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const providerAt = (i: number) =>
    task.previousAgents?.find((segment) => i < segment.endEntry)?.provider ?? task.provider;
  const recordChanges = (
    diffs: AgentToolDiff[],
    turn: number,
    entryIndex: number,
    outsideEdit: boolean,
    anchorOf: (diff: (typeof diffs)[number]) => number = () => entryIndex,
  ) => {
    if (scope.kind === "turn" && scope.turn !== turn) return;
    const provider = providerAt(entryIndex);
    const counted = new Set<string>();
    for (const d of diffs) {
      const path = d.path.replace(/\\/g, "/");
      const key = path.startsWith("/") || /^[A-Za-z]:\//.test(path) ? path : `${cwd}/${path}`;
      let row = changes.get(key);
      if (!row) {
        row = {
          path: d.path,
          displayPath: key.startsWith(`${cwd}/`) ? key.slice(cwd.length + 1) : key,
          added: 0,
          removed: 0,
          edits: 0,
          turns: [],
          providers: [],
          subagentIds: [],
          outsideEdit: false,
        };
        changes.set(key, row);
      }
      row.added += d.added;
      row.removed += d.removed;
      if (outsideEdit) row.outsideEdit = true;
      else if (!counted.has(key)) {
        counted.add(key);
        row.edits += 1;
      }
      if (!row.turns.includes(turn)) row.turns.push(turn);
      if (!row.providers.includes(provider)) row.providers.push(provider);
      row.lastEntryIndex = anchorOf(d);
    }
  };
  const toolEntryIndex = new Map<string, number>();
  // Working-copy changes outside edits are seen when their turn ends, after its tool calls.
  let pendingTurnDiffs: (() => void) | null = null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.type === "user") {
      if (!entry.steered) {
        pendingTurnDiffs?.();
        pendingTurnDiffs = null;
        turnIndex += 1;
        const dur =
          entry.sentMs != null && entry.doneMs != null && entry.doneMs >= entry.sentMs
            ? Math.round(entry.doneMs - entry.sentMs)
            : 0;
        turns.push({
          turnIndex,
          promptPreview: entry.text.trim().split("\n")[0]?.slice(0, 120) ?? "",
          startedMs: entry.sentMs ?? null,
          endedMs: entry.doneMs ?? null,
          durationMs: dur,
          modelMs: 0,
          toolMs: 0,
          permissionWaitMs: 0,
          tokens: entry.turnTokens ?? null,
          toolCalls: 0,
          mcpCalls: 0,
          skillUses: 0,
          memoryOps: 0,
          failures: 0,
          subagentCount: 0,
          addedLines: (entry.turnDiffs ?? []).reduce((sum, d) => sum + d.added, 0),
          removedLines: (entry.turnDiffs ?? []).reduce((sum, d) => sum + d.removed, 0),
        });
        const turnDiffs = entry.turnDiffs ?? [];
        if (turnDiffs.length > 0) {
          const turn = turnIndex;
          const userIndex = i;
          pendingTurnDiffs = () =>
            recordChanges(
              turnDiffs,
              turn,
              userIndex,
              true,
              (d) => (d.afterToolId ? toolEntryIndex.get(d.afterToolId) : undefined) ?? userIndex,
            );
        }
      }
      const firstTok = entry.text.trimStart().split(/\s+/)[0] ?? "";
      if (firstTok.startsWith("/") || firstTok.startsWith("$")) {
        const name = firstTok.slice(1).replace(/[^a-zA-Z0-9_-]/g, "");
        if (name && skillsCatalog.some((s) => s.skill.name.toLowerCase() === name.toLowerCase())) {
          promptSkills.push({ turnIndex: Math.max(1, turnIndex), name });
        }
      }
    } else if (entry.type === "tool") {
      toolEntryIndex.set(entry.id, i);
      const tNo = Math.max(1, turnIndex);
      const attr = entry.attribution;
      const parsedMcp = parseMcpFromTitle(entry.title, entry.kind);
      const mcpServer = attr?.mcpServer ?? parsedMcp?.server ?? null;
      const mcpTool = attr?.mcpTool ?? parsedMcp?.tool ?? null;
      const skillName = attr?.skillName ?? parseSkillFromTitle(entry.title);
      const memLoc = entry.locations.find(isMemoryLikePath) ?? null;
      const dur =
        entry.startedMs != null && entry.endedMs != null && entry.endedMs >= entry.startedMs
          ? Math.round(entry.endedMs - entry.startedMs)
          : 0;
      const waitMs = attr?.permissionWaitMs ?? 0;
      const outputBytes = attr?.resultBytes ?? (entry.output ? entry.output.length : 0);
      const category =
        attr?.category ??
        (mcpServer
          ? "mcp"
          : skillName
            ? "skill"
            : entry.kind === "read" ||
                entry.kind === "edit" ||
                entry.kind === "execute" ||
                entry.kind === "search" ||
                entry.kind === "fetch"
              ? "builtin"
              : "other");
      const plugin =
        attr?.plugin ??
        (mcpServer?.toLowerCase() === "openidea"
          ? mcpTool?.startsWith("dengliu_kubernetes__")
            ? { ecosystem: "ideWasm" as const, id: "dengliu.kubernetes", name: "Kubernetes" }
            : { ecosystem: "ideCore" as const, id: "openidea", name: "OpenIDEA Core MCP" }
          : null);
      calls.push({
        turnIndex: tNo,
        entryIndex: i,
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        status: entry.status,
        startedMs: entry.startedMs ?? null,
        durationMs: dur,
        waitMs,
        outputBytes,
        error: entry.status === "failed" ? (entry.output?.split("\n")[0]?.slice(0, 160) ?? "Failed") : null,
        mcpServer,
        mcpTool,
        skillName,
        memoryPath: memLoc,
        memoryWrite: entry.kind === "edit",
        rawName: attr?.rawName ?? (entry.title || entry.kind),
        category,
        confidence: attr?.confidence ?? "inferred",
        plugin,
      });
      const turn = turns[tNo - 1];
      if (turn) {
        turn.toolCalls += 1;
        turn.toolMs += Math.max(0, dur - waitMs);
        turn.permissionWaitMs += waitMs;
        if (entry.status === "failed") turn.failures += 1;
        if (category === "mcp") turn.mcpCalls += 1;
        if (skillName) turn.skillUses += 1;
        if (memLoc || attr?.memoryEntryId) turn.memoryOps += 1;
        // The same edits as `changes`: a failed one changed nothing.
        for (const d of entry.status === "completed" ? entry.diffs : []) {
          turn.addedLines += d.added;
          turn.removedLines += d.removed;
        }
      }
      if (entry.status === "completed" && entry.diffs.length > 0) recordChanges(entry.diffs, tNo, i, false);
    }
  }

  pendingTurnDiffs?.();

  for (const t of turns) {
    const nonModel = t.toolMs + t.permissionWaitMs;
    if (t.durationMs < nonModel) t.durationMs = nonModel;
    t.modelMs = Math.max(0, t.durationMs - nonModel);
  }

  const scoped = calls.filter((c) => (scope.kind === "turn" ? c.turnIndex === scope.turn : true));

  // Build MCP server rows
  const mcpMap = new Map<string, SessionObservabilityReport["mcpServers"][number]>();
  const ensureServer = (
    name: string,
    builtin: boolean,
    enabled: boolean,
    serverId?: string,
    scopeVal?: "user" | "workspace",
  ) => {
    const key = name.toLowerCase();
    let row = mcpMap.get(key);
    if (!row) {
      row = {
        name,
        serverId,
        scope: scopeVal,
        builtin,
        enabledInSession: enabled,
        state: "unused",
        calls: 0,
        failures: 0,
        totalMs: 0,
        avgMs: 0,
        permissionWaitMs: 0,
        outputBytes: 0,
        toolCount: builtin ? 24 : 8,
        estSchemaTokens: (builtin ? 24 : 8) * 200,
        plugin: builtin ? { ecosystem: "ideCore", id: "openidea", name: "OpenIDEA Core MCP" } : undefined,
        confidence: "observed",
        tools: [],
      };
      mcpMap.set(key, row);
    }
    return row;
  };

  if (task.mcpOverrides?.openidea !== false) {
    ensureServer("openidea", true, true);
  }
  for (const srv of mcpCatalog) {
    const active = task.mcpOverrides?.[srv.name] ?? srv.enabled;
    if (active && !srv.unapproved) {
      const r = ensureServer(srv.name, false, true, srv.id, srv.scope);
      if (srv.pluginId) {
        r.plugin = { ecosystem: "agentBundle", id: srv.pluginId, name: srv.pluginName ?? srv.pluginId };
      }
    }
  }

  const builtinMap = new Map<string, SessionObservabilityReport["builtinTools"][number]>();
  const skillMap = new Map<string, SessionObservabilityReport["skills"][number]>();
  const memMap = new Map<string, SessionObservabilityReport["memories"][number]>();
  const pluginMap = new Map<string, SessionObservabilityReport["plugins"][number]>();

  for (const sk of skillsCatalog) {
    const mode = task.skillOverrides?.[sk.skill.name] ?? sk.mode;
    if (mode === "off") continue;
    skillMap.set(sk.skill.name.toLowerCase(), {
      name: sk.skill.name,
      source: sk.skill.source,
      mode,
      path: sk.skill.path,
      state: "unused",
      invocations: 0,
      triggers: [],
      turnsUsed: [],
      plugin: sk.skill.pluginId
        ? { ecosystem: "agentBundle", id: sk.skill.pluginId, name: sk.skill.pluginName ?? sk.skill.pluginId }
        : undefined,
      confidence: "observed",
      estTokens: mode === "auto" ? 120 : 0,
    });
  }

  for (const mem of memoryCatalog.entries) {
    const loaded = mem.kind === "instruction";
    memMap.set(mem.path.replace(/\\/g, "/"), {
      id: mem.id,
      title: mem.title,
      kind: mem.kind,
      source: mem.source,
      path: mem.path,
      state: loaded ? "loadedOnly" : "unused",
      ops: loaded ? ["loaded"] : [],
      readCount: 0,
      writeCount: 0,
      approxTokens: mem.approxTokens,
      lineCount: mem.lineCount,
      byteLen: mem.byteLen,
      plugin: mem.pluginId
        ? { ecosystem: "agentBundle", id: mem.pluginId, name: mem.pluginName ?? mem.pluginId }
        : undefined,
      confidence: loaded ? "loadedOnly" : "observed",
      turnsUsed: [],
    });
  }

  const toolDurations = new Map<string, number[]>();
  const pushToolDuration = (key: string, ms: number) => {
    const arr = toolDurations.get(key);
    if (arr) arr.push(ms);
    else toolDurations.set(key, [ms]);
  };
  const percentileMs = (values: number[], pct: number): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.floor(((sorted.length - 1) * pct) / 100);
    return Math.round(sorted[idx] ?? 0);
  };

  for (const c of scoped) {
    if (c.category === "mcp" && c.mcpServer) {
      const srv = ensureServer(c.mcpServer, c.mcpServer.toLowerCase() === "openidea", true);
      srv.state = "invoked";
      srv.calls += 1;
      if (c.status === "failed") srv.failures += 1;
      srv.totalMs += c.durationMs;
      srv.avgMs = Math.round(srv.totalMs / srv.calls);
      srv.permissionWaitMs += c.waitMs;
      srv.outputBytes += c.outputBytes;
      const toolName = c.mcpTool ?? c.rawName;
      let tRow = srv.tools.find((t) => t.name === toolName);
      const mcpCategory = "mcp" as const;
      if (!tRow) {
        tRow = {
          name: toolName,
          displayName: toolName,
          category: mcpCategory,
          server: srv.name,
          state: "invoked",
          calls: 0,
          failures: 0,
          totalMs: 0,
          avgMs: 0,
          p95Ms: 0,
          permissionWaitMs: 0,
          outputBytes: 0,
          plugin: c.plugin ?? srv.plugin,
          confidence: c.confidence,
          firstEntryIndex: c.entryIndex,
          turnsUsed: [],
          lastError: undefined,
        };
        srv.tools.push(tRow);
      }
      tRow.calls += 1;
      if (c.status === "failed") {
        tRow.failures += 1;
        tRow.lastError = c.error ?? undefined;
      }
      tRow.totalMs += c.durationMs;
      tRow.avgMs = Math.round(tRow.totalMs / tRow.calls);
      pushToolDuration(`mcp:${srv.name}:${toolName}`, c.durationMs);
      tRow.permissionWaitMs += c.waitMs;
      tRow.outputBytes += c.outputBytes;
      if (!tRow.turnsUsed.includes(c.turnIndex)) tRow.turnsUsed.push(c.turnIndex);
    } else {
      const bKey = c.rawName;
      let bRow = builtinMap.get(bKey);
      if (!bRow) {
        bRow = {
          name: bKey,
          displayName: bKey,
          category: c.category,
          state: "invoked",
          calls: 0,
          failures: 0,
          totalMs: 0,
          avgMs: 0,
          p95Ms: 0,
          permissionWaitMs: 0,
          outputBytes: 0,
          confidence: c.confidence,
          firstEntryIndex: c.entryIndex,
          turnsUsed: [],
        };
        builtinMap.set(bKey, bRow);
      }
      bRow.calls += 1;
      if (c.status === "failed") bRow.failures += 1;
      bRow.totalMs += c.durationMs;
      bRow.avgMs = Math.round(bRow.totalMs / bRow.calls);
      pushToolDuration(`builtin:${bKey}`, c.durationMs);
      bRow.permissionWaitMs += c.waitMs;
      bRow.outputBytes += c.outputBytes;
      if (!bRow.turnsUsed.includes(c.turnIndex)) bRow.turnsUsed.push(c.turnIndex);
    }

    if (c.skillName) {
      const k = c.skillName.toLowerCase();
      let sRow = skillMap.get(k);
      if (!sRow) {
        sRow = {
          name: c.skillName,
          source: "workspace",
          mode: "auto",
          state: "invoked",
          invocations: 0,
          triggers: [],
          turnsUsed: [],
          confidence: c.confidence,
          estTokens: 0,
        };
        skillMap.set(k, sRow);
      }
      sRow.state = "invoked";
      sRow.invocations += 1;
      if (!sRow.triggers.includes("skillTool")) sRow.triggers.push("skillTool");
      if (!sRow.turnsUsed.includes(c.turnIndex)) sRow.turnsUsed.push(c.turnIndex);
    }

    if (c.memoryPath) {
      const norm = c.memoryPath.replace(/\\/g, "/");
      let mRow = memMap.get(norm);
      if (!mRow) {
        const title = norm.split("/").at(-1) ?? norm;
        mRow = {
          id: `workspace::${title}`,
          title,
          kind: "rule",
          source: "workspace",
          path: c.memoryPath,
          state: "invoked",
          ops: [],
          readCount: 0,
          writeCount: 0,
          approxTokens: 400,
          lineCount: 40,
          byteLen: 1600,
          confidence: "observed",
          turnsUsed: [],
        };
        memMap.set(norm, mRow);
      }
      mRow.state = "invoked";
      mRow.confidence = "observed";
      if (c.memoryWrite) {
        mRow.writeCount += 1;
        if (!mRow.ops.includes("write")) mRow.ops.push("write");
      } else {
        mRow.readCount += 1;
        if (!mRow.ops.includes("read")) mRow.ops.push("read");
      }
      if (!mRow.turnsUsed.includes(c.turnIndex)) mRow.turnsUsed.push(c.turnIndex);
    }

    if (c.plugin) {
      const pKey = `${c.plugin.ecosystem}:${c.plugin.id}`;
      let pRow = pluginMap.get(pKey);
      if (!pRow) {
        pRow = {
          id: c.plugin.id,
          name: c.plugin.name,
          ecosystem: c.plugin.ecosystem,
          enabled: true,
          state: "invoked",
          mcpCalls: 0,
          skillUses: 0,
          memoryOps: 0,
          failures: 0,
          totalMs: 0,
          attachedMcpServers: 1,
          attachedSkills: 0,
          attachedMemories: 0,
          confidence: c.confidence,
        };
        pluginMap.set(pKey, pRow);
      }
      pRow.mcpCalls += 1;
      if (c.status === "failed") pRow.failures += 1;
      pRow.totalMs += c.durationMs;
    }
  }

  for (const ps of promptSkills) {
    if (scope.kind === "turn" && ps.turnIndex !== scope.turn) continue;
    const sRow = skillMap.get(ps.name.toLowerCase());
    if (sRow) {
      sRow.state = "invoked";
      if (!sRow.turnsUsed.includes(ps.turnIndex)) {
        sRow.invocations += 1;
        sRow.turnsUsed.push(ps.turnIndex);
      }
      if (!sRow.triggers.includes("slashCommand")) sRow.triggers.push("slashCommand");
    }
  }

  // Waterfall
  const baseMs =
    (scope.kind === "turn" ? turns.find((t) => t.turnIndex === scope.turn)?.startedMs : turns[0]?.startedMs) ??
    scoped[0]?.startedMs ??
    0;
  const waterfall: TraceSpan[] = [];
  let cursor = 0;
  for (const t of turns) {
    if (scope.kind === "turn" && t.turnIndex !== scope.turn) continue;
    if (t.modelMs > 0) {
      const modelSpanName = ["Turn", String(t.turnIndex), "·", "Model"].join(" ");
      waterfall.push({
        id: `turn:${t.turnIndex}:model`,
        label: modelSpanName,
        kind: "model",
        turnIndex: t.turnIndex,
        offsetMs: t.startedMs != null ? Math.max(0, Math.round(t.startedMs - baseMs)) : cursor,
        durationMs: t.modelMs,
        waitMs: 0,
        status: "completed",
        depth: 0,
      });
    }
  }
  for (const c of scoped) {
    const off = c.startedMs != null ? Math.max(0, Math.round(c.startedMs - baseMs)) : cursor;
    const dur = Math.max(1, c.durationMs);
    cursor = Math.max(cursor, off + dur);
    const spanName = c.skillName
      ? "Skill: " + c.skillName
      : c.mcpServer && c.mcpTool
        ? "MCP: " + c.mcpServer + "." + c.mcpTool
        : c.title || c.rawName;
    waterfall.push({
      id: c.id,
      label: spanName,
      kind: c.skillName ? "skill" : c.memoryPath ? "memory" : c.category === "mcp" ? "mcp" : "tool",
      turnIndex: c.turnIndex,
      offsetMs: off,
      durationMs: dur,
      waitMs: Math.min(dur, c.waitMs),
      status: c.status,
      entryIndex: c.entryIndex,
      depth: 0,
      error: c.error ?? undefined,
      mcpServer: c.mcpServer ?? undefined,
      pluginName: c.plugin?.name,
    });
  }
  waterfall.sort((a, b) => a.offsetMs - b.offsetMs);

  for (const srv of mcpMap.values()) {
    for (const tRow of srv.tools) {
      tRow.p95Ms = percentileMs(toolDurations.get(`mcp:${srv.name}:${tRow.name}`) ?? [], 95);
    }
  }
  for (const bRow of builtinMap.values()) {
    bRow.p95Ms = percentileMs(toolDurations.get(`builtin:${bRow.name}`) ?? [], 95);
  }

  const mcpServers = [...mcpMap.values()].sort((a, b) => Number(b.builtin) - Number(a.builtin) || b.calls - a.calls);
  const builtinTools = [...builtinMap.values()].sort((a, b) => b.calls - a.calls);
  const skills = [...skillMap.values()].sort((a, b) => b.invocations - a.invocations);
  const memories = [...memMap.values()];
  const plugins = [...pluginMap.values()].sort((a, b) => b.mcpCalls - a.mcpCalls);

  const durTotal =
    scope.kind === "turn"
      ? (turns.find((t) => t.turnIndex === scope.turn)?.durationMs ?? 0)
      : turns.reduce((s, t) => s + t.durationMs, 0);
  const modelTotal =
    scope.kind === "turn"
      ? (turns.find((t) => t.turnIndex === scope.turn)?.modelMs ?? 0)
      : turns.reduce((s, t) => s + t.modelMs, 0);
  const toolTotal =
    scope.kind === "turn"
      ? (turns.find((t) => t.turnIndex === scope.turn)?.toolMs ?? 0)
      : turns.reduce((s, t) => s + t.toolMs, 0);
  const waitTotal =
    scope.kind === "turn"
      ? (turns.find((t) => t.turnIndex === scope.turn)?.permissionWaitMs ?? 0)
      : turns.reduce((s, t) => s + t.permissionWaitMs, 0);

  const last = turns.at(-1);
  const running = isBusy(task.status) && last?.endedMs == null ? last : undefined;

  return {
    taskId: task.id,
    taskTitle: task.title,
    provider: task.provider,
    model: task.model ?? undefined,
    scope,
    kpis: {
      durationMs: durTotal,
      modelMs: modelTotal,
      toolMs: toolTotal,
      permissionWaitMs: waitTotal,
      totalCalls: scoped.length,
      mcpCalls: mcpServers.reduce((s, x) => s + x.calls, 0),
      builtinCalls: builtinTools.reduce((s, x) => s + x.calls, 0),
      skillUses: skills.reduce((s, x) => s + x.invocations, 0),
      memoryReads: memories.reduce((s, x) => s + x.readCount, 0),
      memoryWrites: memories.reduce((s, x) => s + x.writeCount, 0),
      failures: scoped.filter((c) => c.status === "failed").length,
      attachedAssets: mcpServers.length + skills.length + plugins.length,
      usedAssets:
        mcpServers.filter((x) => x.state === "invoked").length +
        skills.filter((x) => x.state === "invoked").length +
        plugins.filter((x) => x.state === "invoked").length,
      unusedMcpSchemaTokens: mcpServers
        .filter((x) => x.enabledInSession && x.state === "unused")
        .reduce((s, x) => s + x.estSchemaTokens, 0),
      contextUsedTokens: task.usage?.used,
      contextMaxTokens: task.usage?.size,
      cost: task.usage?.cost ?? undefined,
      tokens: tokenTotals(scope.kind === "turn" ? turns.filter((t) => t.turnIndex === scope.turn) : turns, running),
    },
    turns,
    subagents: [],
    mcpServers,
    builtinTools,
    skills,
    memories,
    plugins,
    changes: [...changes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row),
    waterfall,
    serverVerifiedIdeMcpCalls: 0,
  };
}

/** Pure TypeScript workspace rollup fallback for plain-browser/e2e mode. */
export function deriveLocalWorkspaceReport(filter: WorkspaceObservabilityFilter): WorkspaceObservabilityReport {
  const state = useAgents.getState();
  const tasks = [...state.tasks.values()];
  const now = Date.now();
  const cutoff =
    filter.range === "days7" ? now - 7 * 86_400_000 : filter.range === "days30" ? now - 30 * 86_400_000 : 0;

  let totalTasks = 0;
  let interactiveTasks = 0;
  let swarmTasks = 0;
  let automationTasks = 0;
  let totalTurns = 0;
  let totalCalls = 0;
  let ideMcpCalls = 0;
  let extMcpCalls = 0;
  let builtinCalls = 0;
  let totalFailures = 0;

  const dwMap = new Map<
    string,
    {
      id: string;
      name: string;
      kind: "mcpServer" | "agentPlugin" | "ideWasmPlugin" | "skill";
      attached: number;
      invoked: number;
      estTokens: number;
      disableTarget?: string;
      scope?: "user" | "workspace";
    }
  >();
  const hotspotMap = new Map<
    string,
    {
      displayName: string;
      category: "builtin" | "mcp" | "skill" | "memory" | "subagent" | "other";
      server?: string;
      calls: number;
      failures: number;
      totalMs: number;
      durations: number[];
      waitMs: number;
    }
  >();
  const pluginMap = new Map<
    string,
    {
      id: string;
      name: string;
      ecosystem: "agentBundle" | "ideWasm" | "ideCore";
      tasksUsed: number;
      totalCalls: number;
      errors: number;
      totalMs: number;
    }
  >();

  for (const task of tasks) {
    if (cutoff > 0 && (task.updatedMs ?? 0) < cutoff) continue;
    const tKind = task.automation ? "automation" : task.swarm ? "swarm" : "interactive";
    if (filter.kind !== "all" && filter.kind !== tKind) continue;
    totalTasks += 1;
    if (tKind === "automation") automationTasks += 1;
    else if (tKind === "swarm") swarmTasks += 1;
    else interactiveTasks += 1;

    const taskEntries = state.entries.get(task.id) ?? [];
    const report = deriveLocalSessionReport(task, taskEntries, { kind: "session" });
    totalTurns += report.turns.length;
    totalCalls += report.kpis.totalCalls;
    builtinCalls += report.kpis.builtinCalls;
    totalFailures += report.kpis.failures;

    // Collect raw per-call durations from the task's waterfall spans so workspace hotspot p95
    // reflects true call-level durations rather than a percentile of per-task p95s.
    const spanDurations = new Map<string, number[]>();
    for (const sp of report.waterfall) {
      if (sp.kind === "model" || sp.kind === "subagent") continue;
      const key =
        sp.mcpServer && sp.label.startsWith(`MCP: ${sp.mcpServer}.`)
          ? `${sp.mcpServer}:${sp.label.slice(`MCP: ${sp.mcpServer}.`.length)}`
          : `builtin:${sp.label}`;
      const list = spanDurations.get(key);
      if (list) list.push(sp.durationMs);
      else spanDurations.set(key, [sp.durationMs]);
    }

    for (const srv of report.mcpServers) {
      if (srv.builtin) ideMcpCalls += srv.calls;
      else {
        extMcpCalls += srv.calls;
        if (srv.enabledInSession) {
          const k = `mcp:${srv.name.toLowerCase()}`;
          const prev = dwMap.get(k) ?? {
            id: srv.serverId ?? srv.name,
            name: srv.name,
            kind: "mcpServer" as const,
            attached: 0,
            invoked: 0,
            estTokens: srv.estSchemaTokens,
            disableTarget: srv.serverId ?? undefined,
            scope: srv.scope ?? undefined,
          };
          prev.attached += 1;
          if (srv.calls > 0) prev.invoked += 1;
          dwMap.set(k, prev);
        }
      }
      const mcpCat = "mcp" as const;
      for (const tool of srv.tools) {
        const k = `${srv.name}:${tool.name}`;
        const prev = hotspotMap.get(k) ?? {
          displayName: `${srv.name}: ${tool.displayName}`,
          category: mcpCat,
          server: srv.name,
          calls: 0,
          failures: 0,
          totalMs: 0,
          durations: [],
          waitMs: 0,
        };
        prev.calls += tool.calls;
        prev.failures += tool.failures;
        prev.totalMs += tool.totalMs;
        const rawDurs = spanDurations.get(k);
        if (rawDurs && rawDurs.length > 0) prev.durations.push(...rawDurs);
        else if (tool.calls > 0) prev.durations.push(tool.p95Ms);
        prev.waitMs += tool.permissionWaitMs;
        hotspotMap.set(k, prev);
      }
    }

    for (const tool of report.builtinTools) {
      const k = `builtin:${tool.name}`;
      const prev = hotspotMap.get(k) ?? {
        displayName: tool.displayName,
        category: tool.category,
        calls: 0,
        failures: 0,
        totalMs: 0,
        durations: [],
        waitMs: 0,
      };
      prev.calls += tool.calls;
      prev.failures += tool.failures;
      prev.totalMs += tool.totalMs;
      const rawDurs = spanDurations.get(k);
      if (rawDurs && rawDurs.length > 0) prev.durations.push(...rawDurs);
      else if (tool.calls > 0) prev.durations.push(tool.p95Ms);
      prev.waitMs += tool.permissionWaitMs;
      hotspotMap.set(k, prev);
    }

    for (const sk of report.skills) {
      if (sk.mode === "auto") {
        const k = `skill:${sk.name.toLowerCase()}`;
        const prev = dwMap.get(k) ?? {
          id: sk.name,
          name: sk.name,
          kind: "skill" as const,
          attached: 0,
          invoked: 0,
          estTokens: sk.estTokens,
          disableTarget: sk.name,
        };
        prev.attached += 1;
        if (sk.invocations > 0) prev.invoked += 1;
        dwMap.set(k, prev);
      }
    }

    for (const pl of report.plugins) {
      const c = pl.mcpCalls + pl.skillUses + pl.memoryOps;
      if (c === 0) continue;
      const k = `${pl.ecosystem}:${pl.id}`;
      const prev = pluginMap.get(k) ?? {
        id: pl.id,
        name: pl.name,
        ecosystem: pl.ecosystem,
        tasksUsed: 0,
        totalCalls: 0,
        errors: 0,
        totalMs: 0,
      };
      prev.tasksUsed += 1;
      prev.totalCalls += c;
      prev.errors += pl.failures;
      prev.totalMs += pl.totalMs;
      pluginMap.set(k, prev);
    }
  }

  const minSessions = Math.max(1, filter.deadWeightMinSessions ?? 3);
  const deadWeight = [...dwMap.values()]
    .filter((d) => d.invoked === 0 && d.attached >= minSessions)
    .map((d) => ({
      id: d.id,
      name: d.name,
      kind: d.kind,
      attachedTasks: d.attached,
      estTokensPerTurn: d.estTokens,
      disableTarget: d.disableTarget,
      scope: d.scope,
    }))
    .sort((a, b) => b.estTokensPerTurn - a.estTokensPerTurn);

  const percentile95 = (values: number[]): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.floor(((sorted.length - 1) * 95) / 100);
    return Math.round(sorted[idx] ?? 0);
  };
  const hotspots = [...hotspotMap.entries()]
    .map(([key, h]) => ({
      key,
      displayName: h.displayName,
      category: h.category,
      server: h.server,
      calls: h.calls,
      failures: h.failures,
      failRate: h.calls > 0 ? Math.round((h.failures / h.calls) * 1000) / 10 : 0,
      avgMs: h.calls > 0 ? Math.round(h.totalMs / h.calls) : 0,
      p95Ms: percentile95(h.durations),
      avgWaitMs: h.calls > 0 ? Math.round(h.waitMs / h.calls) : 0,
    }))
    .sort((a, b) => b.failures - a.failures || b.p95Ms - a.p95Ms);

  const plugins = [...pluginMap.values()]
    .map((p) => ({
      id: p.id,
      name: p.name,
      ecosystem: p.ecosystem,
      tasksUsed: p.tasksUsed,
      totalTasks,
      totalCalls: p.totalCalls,
      errors: p.errors,
      avgLatencyMs: p.totalCalls > 0 ? Math.round(p.totalMs / p.totalCalls) : 0,
      activitySharePct: totalCalls > 0 ? Math.round((p.totalCalls / totalCalls) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.totalCalls - a.totalCalls);

  return {
    range: filter.range,
    kind: filter.kind,
    totalTasks,
    interactiveTasks,
    swarmTasks,
    automationTasks,
    totalTurns,
    totalCalls,
    ideMcpCalls,
    extMcpCalls,
    builtinCalls,
    totalFailures,
    errorRate: totalCalls > 0 ? Math.round((totalFailures / totalCalls) * 1000) / 10 : 0,
    reclaimableSchemaTokens: deadWeight.reduce((s, d) => s + d.estTokensPerTurn, 0),
    deadWeight,
    hotspots,
    plugins,
    otlpConfigured: false,
  };
}

function buildLocalOtelResult(reports: readonly SessionObservabilityReport[]): OtelExportResult {
  const spans = reports.flatMap((r) => [
    {
      traceId: r.taskId.padEnd(32, "0").slice(0, 32),
      spanId: "0000000000000001",
      name: `invoke_agent ${r.provider}`,
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: "invoke_agent" } },
        { key: "gen_ai.system", value: { stringValue: r.provider } },
        { key: "gen_ai.agent.id", value: { stringValue: r.taskId } },
      ],
    },
    ...r.waterfall.map((sp, i) => ({
      traceId: r.taskId.padEnd(32, "0").slice(0, 32),
      spanId: String(i + 2).padStart(16, "0"),
      parentSpanId: "0000000000000001",
      name: `execute_tool ${sp.label}`,
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: sp.kind === "model" ? "chat" : "execute_tool" } },
        { key: "gen_ai.tool.name", value: { stringValue: sp.label } },
      ],
    })),
  ]);
  const payload = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "openidea-agent" } }] },
        scopeSpans: [{ scope: { name: "openidea.agent.observability", version: "1.0.0" }, spans }],
      },
    ],
  };
  return {
    json: JSON.stringify(payload, null, 2),
    spanCount: spans.length,
    truncated: false,
    pushedToOtlp: false,
    otlpRejectedSpans: 0,
  };
}

export const defaultObservabilityBackend: ObservabilityBackend = {
  async sessionReport(taskId, scope) {
    if (isTauri()) {
      return call(commands.agentSessionObservability(taskId, scope));
    }
    const state = useAgents.getState();
    const task = state.tasks.get(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    return deriveLocalSessionReport(task, state.entries.get(taskId) ?? [], scope);
  },
  async workspaceReport(filter) {
    if (isTauri()) {
      return call(commands.agentWorkspaceObservability(filter));
    }
    return deriveLocalWorkspaceReport(filter);
  },
  async exportOtel(taskId, pushOtlp) {
    if (isTauri()) {
      return call(commands.agentObservabilityExportOtel(taskId, pushOtlp));
    }
    const state = useAgents.getState();
    const tasks = taskId ? [state.tasks.get(taskId)].filter((t): t is AgentTask => !!t) : [...state.tasks.values()];
    const reports = tasks.map((t) => deriveLocalSessionReport(t, state.entries.get(t.id) ?? [], { kind: "session" }));
    return buildLocalOtelResult(reports);
  },
  saveProvenance(taskId, folder) {
    return call(commands.agentSaveProvenance(taskId, folder));
  },
};

export interface TurnUsageTarget {
  task: string;
  turn: number;
  facet: ObservabilityFacet;
  focusEntry?: number;
}

export interface TaskInspectorUiState {
  focusEntry?: number;
  scope: ObservabilityScope;
  facet: ObservabilityFacet;
}

const DEFAULT_INSPECTOR_UI: TaskInspectorUiState = {
  scope: { kind: "session" },
  facet: "mcp",
};

interface ObservabilityUiStore {
  byTask: Readonly<Record<string, TaskInspectorUiState>>;
  jump?: { task: string; target: number | string };
  setScope: (taskId: string, scope: ObservabilityScope) => void;
  setFacet: (taskId: string, facet: ObservabilityFacet) => void;
}

export const useObservabilityUi = create<ObservabilityUiStore>((set) => ({
  byTask: {},
  setScope: (taskId, scope) =>
    set((s) => {
      const prev = s.byTask[taskId] ?? DEFAULT_INSPECTOR_UI;
      return {
        byTask: {
          ...s.byTask,
          [taskId]: { ...prev, scope, focusEntry: undefined },
        },
      };
    }),
  setFacet: (taskId, facet) =>
    set((s) => {
      const prev = s.byTask[taskId] ?? DEFAULT_INSPECTOR_UI;
      return {
        byTask: {
          ...s.byTask,
          [taskId]: { ...prev, facet, focusEntry: undefined },
        },
      };
    }),
}));

export function openSessionUsage(
  task: string,
  facet: ObservabilityFacet = "mcp",
  scope: ObservabilityScope = { kind: "session" },
  focusEntry?: number,
) {
  useObservabilityUi.setState((s) => ({ byTask: { ...s.byTask, [task]: { scope, facet, focusEntry } } }));
  void editorService().openInput({ kind: USAGE_KIND, key: usageKey(task), data: { task } }, { focus: true });
}

export function taskInspectorUi(state: ObservabilityUiStore, taskId: string): TaskInspectorUiState {
  return state.byTask[taskId] ?? DEFAULT_INSPECTOR_UI;
}

/** Opens the Level 2 Workspace Agent Observability editor tab. */
export async function openWorkspaceObservability(): Promise<void> {
  await editorService().openInput({
    kind: OBSERVABILITY_KIND,
    key: OBSERVABILITY_KEY,
    data: {},
  });
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The turns' tokens, summed; undefined when none has counts. */
function tokenTotals(turns: readonly TurnUsageSummary[], running?: TurnUsageSummary): TokenTotals | undefined {
  const counted = turns.flatMap((t) => t.tokens ?? []);
  if (!counted.length) return undefined;
  return {
    input: counted.reduce((s, t) => s + t.input, 0),
    cached: counted.reduce((s, t) => s + t.cached, 0),
    output: counted.reduce((s, t) => s + t.output, 0),
    missingTurns: turns.filter((t) => !t.tokens && t !== running).length,
  };
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

export function formatLatencyMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)} ms`;
}
