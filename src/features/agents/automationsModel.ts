/**
 * Host-owned Agent Automations frontend store, IPC backend, plain-browser fallback,
 * and slash-command parser (`/loop`, `/after`, `/automate`).
 */
import { useEffect } from "react";
import { create } from "zustand";
import type {
  AgentAutomation_Serialize,
  AgentTask,
  AutomationRun_Serialize,
  AutomationRunsPage_Serialize,
  AutomationSnapshot_Serialize,
  AutomationTrigger,
  CreateSessionScheduleInput,
  SaveAutomationInput_Deserialize,
  SessionSchedule_Serialize as SessionSchedule,
} from "@/bindings";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { ask } from "@/workbench/messages";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { isRemoteWindow, useRemote } from "@/platform/remote";
import { editorService, notifications } from "@/workbench/contributions";
import { AUTOMATIONS_KEY, AUTOMATIONS_KIND, isBusy, isInterrupted } from "./model";

export type AutomatedRunFilter = "attention" | "all" | "hidden";

const FILTER_STORAGE_KEY = "openidea.agents.automatedRunFilter";

function readStoredFilter(): AutomatedRunFilter {
  try {
    const raw = window.localStorage.getItem(FILTER_STORAGE_KEY);
    if (raw === "attention" || raw === "all" || raw === "hidden") return raw;
  } catch {
    // ignore storage errors
  }
  return "attention";
}

export const EMPTY_AUTOMATION_SNAPSHOT: AutomationSnapshot_Serialize = {
  automations: [],
  runs: [],
  runsNextCursor: null,
  sessionSchedules: [],
  host: {
    remote: false,
    hostLabel: "Local Host",
    activeSchedules: 0,
    runningRuns: 0,
    needsInputRuns: 0,
    unreadRuns: 0,
    nextRunMs: null,
    bootServiceKind: "LaunchAgent",
    bootServiceRegistered: false,
    bootServicePath: null,
    bootServiceError: null,
    linuxLingerEnabled: null,
  },
};

export interface AutomationsBackend {
  snapshot(remote: boolean): Promise<AutomationSnapshot_Serialize>;
  runs?(
    automationId: string | null,
    cursor: number | null,
    limit: number | null,
  ): Promise<AutomationRunsPage_Serialize>;
  setAutoStartService?(enabled: boolean): Promise<void>;
  save(input: SaveAutomationInput_Deserialize): Promise<AgentAutomation_Serialize>;
  setEnabled(id: string, enabled: boolean): Promise<AgentAutomation_Serialize>;
  remove(id: string): Promise<null>;
  runNow(id: string): Promise<AutomationRun_Serialize>;
  pauseAll(allProjects: boolean): Promise<number>;
  markRead(runId: string | null, automationId: string | null): Promise<null>;
  previewSchedule(trigger: AutomationTrigger, count: number): Promise<number[]>;
  exportMarkdown(id: string): Promise<string>;
  importMarkdown(markdown: string, chatOnly: boolean, provider: string): Promise<AgentAutomation_Serialize>;
  createSessionSchedule(input: CreateSessionScheduleInput): Promise<SessionSchedule>;
  setSessionSchedulePaused(id: string, paused: boolean): Promise<SessionSchedule>;
  deleteSessionSchedule(id: string): Promise<null>;
  runSessionScheduleNow(id: string): Promise<null>;
}

// ---------------------------------------------------------------------------
// Lightweight 5-field cron validator + previewer for plain-browser fallback
// ---------------------------------------------------------------------------

const MONTH_MAP: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_MAP: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

function parseCronField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  isDow = false,
): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Invalid cron field "${raw}"`);
    const [rangePart, stepPart] = trimmed.split("/");
    if (trimmed.split("/").length > 2) throw new Error(`Invalid step in "${raw}"`);
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`Invalid step "${stepPart}"`);
    let lo = min;
    let hi = max;
    if (rangePart !== "*") {
      const dash = rangePart!.split("-");
      if (dash.length > 2) throw new Error(`Invalid range "${rangePart}"`);
      if (dash.length === 1 && stepPart !== undefined) {
        throw new Error(`Step values require '*' or a range (e.g. '${min}-${max}/${step}')`);
      }
      const maxAtom = isDow ? 7 : max;
      const parseAtom = (tok: string): number => {
        const upper = tok.toUpperCase();
        if (names && upper in names) return names[upper]!;
        const n = Number(tok);
        if (!Number.isInteger(n)) throw new Error(`Invalid value "${tok}"`);
        if (n < min || n > maxAtom) throw new Error(`Value ${n} out of range (${min}-${maxAtom})`);
        return n;
      };
      const a = parseAtom(dash[0]!);
      if (dash.length === 2) {
        const b = parseAtom(dash[1]!);
        lo = isDow && a === 7 ? 0 : a;
        hi = isDow && b === 0 && lo > 0 ? 7 : b;
        if (lo > hi) throw new Error(`Start ${lo} exceeds end ${hi}`);
      } else {
        lo = isDow && a === 7 ? 0 : a;
        hi = lo;
      }
    }
    for (let v = lo; v <= hi; v += step) {
      out.add(isDow ? v % 7 : v);
    }
  }
  if (!out.size) throw new Error(`Empty cron field "${raw}"`);
  return out;
}

function triggerToCron(trigger: AutomationTrigger): { expr: string; tz: string } | null {
  switch (trigger.kind) {
    case "manual":
    case "oneShot":
      return null;
    case "hourly":
      return { expr: `${trigger.minute} * * * *`, tz: trigger.timeZone };
    case "daily":
      return { expr: `${trigger.minute} ${trigger.hour} * * *`, tz: trigger.timeZone };
    case "weekdays":
      return { expr: `${trigger.minute} ${trigger.hour} * * 1-5`, tz: trigger.timeZone };
    case "weekly": {
      if (!trigger.days.length) throw new Error("Select at least one day of the week");
      return { expr: `${trigger.minute} ${trigger.hour} * * ${trigger.days.join(",")}`, tz: trigger.timeZone };
    }
    case "cron":
      return { expr: trigger.expression, tz: trigger.timeZone };
  }
}

export function previewTriggerBrowser(trigger: AutomationTrigger, fromMs: number, count: number): number[] {
  if (trigger.kind === "manual") return [];
  if (trigger.kind === "oneShot") {
    if (!trigger.runAtMs || !Number.isFinite(trigger.runAtMs)) throw new Error("Choose a valid run timestamp");
    return trigger.runAtMs > fromMs ? [trigger.runAtMs] : [];
  }
  const spec = triggerToCron(trigger);
  if (!spec) return [];
  const fields = spec.expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("Cron expression must have 5 fields (minute hour day month weekday)");
  if (spec.tz && spec.tz !== "local" && spec.tz !== "UTC") {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: spec.tz });
    } catch {
      throw new Error(`Unknown IANA time zone "${spec.tz}"`);
    }
  }
  const mins = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12, MONTH_MAP);
  const dows = parseCronField(fields[4]!, 0, 6, DOW_MAP, true);
  const domWild = fields[2]!.trim() === "*";
  const dowWild = fields[4]!.trim() === "*";

  const tz = !spec.tz || spec.tz === "local" ? undefined : spec.tz;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });

  const out: number[] = [];
  let cursor = (Math.floor(fromMs / 60_000) + 1) * 60_000;
  const maxCursor = cursor + 5 * 366 * 86_400_000;
  while (cursor <= maxCursor && out.length < count) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(cursor)).map((p) => [p.type, p.value]));
    const month = Number(parts.month);
    const day = Number(parts.day);
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    const dow = DOW_MAP[(parts.weekday ?? "Sun").slice(0, 3).toUpperCase()] ?? 0;
    const dayMatch =
      domWild && dowWild ? true : domWild ? dows.has(dow) : dowWild ? doms.has(day) : doms.has(day) || dows.has(dow);
    if (!months.has(month) || !dayMatch) {
      // Jump ahead safely toward midnight without overshooting a DST transition.
      const skipMins = hour < 22 ? (22 - hour) * 60 - minute : 60 - minute;
      cursor += Math.max(1, skipMins) * 60_000;
      continue;
    }
    if (!hours.has(hour)) {
      cursor += Math.max(1, 60 - minute) * 60_000;
      continue;
    }
    if (mins.has(minute)) out.push(cursor);
    cursor += 60_000;
  }
  return out;
}

// ---------------------------------------------------------------------------
// In-memory browser fallback store (when running Vite outside Tauri)
// ---------------------------------------------------------------------------

let fallbackCounter = 1;
const fallbackState: {
  autoStartService: boolean;
  automations: AgentAutomation_Serialize[];
  runs: AutomationRun_Serialize[];
  sessionSchedules: SessionSchedule[];
} = {
  autoStartService: false,
  automations: [],
  runs: [],
  sessionSchedules: [],
};

export function isAutomationActivelyScheduled(a: AgentAutomation_Serialize): boolean {
  if (!a.enabled) return false;
  if (a.trigger.kind === "manual") return a.nextRunOverrideMs != null;
  if (a.trigger.kind === "oneShot") return a.nextRunMs != null || a.nextRunOverrideMs != null;
  return true;
}

/**
 * Orders schedules as an upcoming timeline:
 * 1. Enabled schedules with an upcoming `nextRunMs` (soonest first),
 * 2. Enabled idle/manual schedules with no `nextRunMs` (most recently updated first),
 * 3. Paused automations (most recently updated first).
 */
export function compareAutomationsBySchedule(a: AgentAutomation_Serialize, b: AgentAutomation_Serialize): number {
  const tier = (x: AgentAutomation_Serialize) => (!x.enabled ? 2 : x.nextRunMs != null ? 0 : 1);
  const tDiff = tier(a) - tier(b);
  if (tDiff !== 0) return tDiff;
  if (a.enabled && b.enabled && a.nextRunMs != null && b.nextRunMs != null) {
    const nextDiff = a.nextRunMs - b.nextRunMs;
    if (nextDiff !== 0) return nextDiff;
  }
  const updDiff = (b.updatedMs ?? 0) - (a.updatedMs ?? 0);
  if (updDiff !== 0) return updDiff;
  return a.name.localeCompare(b.name);
}

export function triggersEqual(a: AutomationTrigger, b: AutomationTrigger): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "manual":
      return true;
    case "oneShot":
      return b.kind === "oneShot" && a.runAtMs === b.runAtMs;
    case "hourly":
      return b.kind === "hourly" && a.minute === b.minute && a.timeZone === b.timeZone;
    case "daily":
    case "weekdays":
      return b.kind === a.kind && a.hour === b.hour && a.minute === b.minute && a.timeZone === b.timeZone;
    case "weekly":
      return (
        b.kind === "weekly" &&
        a.hour === b.hour &&
        a.minute === b.minute &&
        a.timeZone === b.timeZone &&
        a.days.length === b.days.length &&
        a.days.every((d, i) => d === b.days[i])
      );
    case "cron":
      return b.kind === "cron" && a.expression === b.expression && a.timeZone === b.timeZone;
  }
}

function buildFallbackSnapshot(remote: boolean): AutomationSnapshot_Serialize {
  const activeSchedules = fallbackState.automations.filter(isAutomationActivelyScheduled).length;
  const unreadRuns = fallbackState.runs.filter((r) => r.unread).length;
  const needsInputRuns = fallbackState.runs.filter((r) => r.status === "needsInput").length;
  const runningRuns = fallbackState.runs.filter((r) => r.status === "running").length;
  const nextRunMs =
    fallbackState.automations
      .filter((a) => a.enabled && a.nextRunMs != null)
      .map((a) => a.nextRunMs!)
      .sort((a, b) => a - b)[0] ?? null;
  for (const auto of fallbackState.automations) {
    auto.unreadRuns = fallbackState.runs.filter((r) => r.automationId === auto.id && r.unread).length;
  }
  const bootRegistered = fallbackState.autoStartService && activeSchedules > 0;
  return {
    automations: [...fallbackState.automations].sort(compareAutomationsBySchedule),
    runs: [...fallbackState.runs],
    runsNextCursor: null,
    sessionSchedules: [...fallbackState.sessionSchedules],
    host: {
      remote,
      hostLabel: remote ? "Remote Daemon" : "Local Host",
      activeSchedules,
      runningRuns,
      needsInputRuns,
      unreadRuns,
      nextRunMs,
      bootServiceKind: remote ? "systemdUser" : "LaunchAgent",
      bootServiceRegistered: bootRegistered,
      bootServicePath: bootRegistered ? "~/Library/LaunchAgents/ai.l0ng.openidea.scheduler.plist" : null,
      bootServiceError: null,
      linuxLingerEnabled: remote ? true : null,
    },
  };
}

const browserFallbackBackend: AutomationsBackend = {
  snapshot: async (remote) => buildFallbackSnapshot(remote),
  setAutoStartService: async (enabled) => {
    fallbackState.autoStartService = enabled;
  },
  runs: async (automationId, cursor, limit) => {
    const filtered = automationId
      ? fallbackState.runs.filter((r) => r.automationId === automationId)
      : fallbackState.runs;
    const start = cursor ?? 0;
    const size = limit ?? 50;
    const slice = filtered.slice(start, start + size);
    const nextCursor = start + size < filtered.length ? start + size : null;
    return { runs: slice, nextCursor };
  },
  save: async (input) => {
    const name = input.name.trim();
    if (!name) throw new Error("Automation name is required");
    if (!input.prompt.text.trim()) throw new Error("Automation prompt is required");
    const now = Date.now();
    const regularNext = previewTriggerBrowser(input.trigger, now, 1)[0] ?? null;
    const existingIdx = input.id ? fallbackState.automations.findIndex((a) => a.id === input.id) : -1;
    const prev = existingIdx >= 0 ? fallbackState.automations[existingIdx] : undefined;
    const allowSelfSchedule = input.allowAgentSchedule ?? false;
    const triggerUnchanged = Boolean(prev && triggersEqual(prev.trigger, input.trigger));
    const maxRunsReached = input.maxRuns != null && (prev?.runCount ?? 0) >= input.maxRuns;
    const preservedOverride =
      prev &&
      input.enabled &&
      allowSelfSchedule &&
      !input.clearOverride &&
      triggerUnchanged &&
      !maxRunsReached &&
      prev.nextRunOverrideMs != null &&
      prev.nextRunOverrideMs > now &&
      (input.disableAfterMs == null || prev.nextRunOverrideMs < input.disableAfterMs)
        ? prev.nextRunOverrideMs
        : null;
    if (input.enabled && preservedOverride == null && input.trigger.kind === "oneShot" && regularNext == null) {
      throw new Error("one-shot timestamp must be in the future when enabled");
    }
    const saved: AgentAutomation_Serialize = {
      id: prev?.id ?? `auto-${fallbackCounter++}`,
      name,
      enabled: input.enabled,
      prompt: input.prompt,
      workspace:
        input.workspace.kind === "chatOnly"
          ? { kind: "chatOnly" }
          : {
              kind: "project",
              root: input.workspace.root,
              isolation: input.workspace.isolation ?? "worktree",
              base: input.workspace.base ?? null,
              autoCleanWorktree: input.workspace.autoCleanWorktree ?? true,
            },
      continuity: input.continuity ?? "newTask",
      lastTaskId: prev?.lastTaskId ?? null,
      provider: input.provider,
      config: input.config ?? [],
      permissions: input.permissions ?? "assisted",
      mcpOverrides: input.mcpOverrides ?? {},
      skillOverrides: input.skillOverrides ?? {},
      memoryOverrides: input.memoryOverrides ?? null,
      trigger: input.trigger,
      allowAgentSchedule: allowSelfSchedule,
      misfirePolicy: input.misfirePolicy ?? null,
      disableAfterMs: input.disableAfterMs ?? null,
      maxRuns: input.maxRuns ?? null,
      nextRunOverrideMs: preservedOverride,
      nextPromptOverride: preservedOverride != null ? (prev?.nextPromptOverride ?? null) : null,
      nextRunMs: input.enabled ? (preservedOverride ?? regularNext) : null,
      runCount: prev?.runCount ?? 0,
      unreadRuns: prev?.unreadRuns ?? 0,
      createdMs: prev?.createdMs ?? now,
      updatedMs: now,
    };
    if (existingIdx >= 0) fallbackState.automations[existingIdx] = saved;
    else fallbackState.automations.unshift(saved);
    return saved;
  },
  setEnabled: async (id, enabled) => {
    const auto = fallbackState.automations.find((a) => a.id === id);
    if (!auto) throw new Error(`Unknown automation ${id}`);
    auto.enabled = enabled;
    auto.nextRunMs = enabled ? (previewTriggerBrowser(auto.trigger, Date.now(), 1)[0] ?? null) : null;
    auto.updatedMs = Date.now();
    return { ...auto };
  },
  remove: async (id) => {
    fallbackState.automations = fallbackState.automations.filter((a) => a.id !== id);
    fallbackState.runs = fallbackState.runs.filter((r) => r.automationId !== id);
    return null;
  },
  runNow: async (id) => {
    const auto = fallbackState.automations.find((a) => a.id === id);
    if (!auto) throw new Error(`Unknown automation ${id}`);
    auto.runCount += 1;
    const now = Date.now();
    const run: AutomationRun_Serialize = {
      id: `run-${fallbackCounter++}`,
      automationId: auto.id,
      automationName: auto.name,
      runNumber: auto.runCount,
      taskId: null,
      projectRoot: auto.workspace.kind === "project" ? auto.workspace.root : null,
      provider: auto.provider,
      origin: { kind: "manual" },
      status: "completed",
      startedMs: now,
      finishedMs: now,
      error: null,
      unread: true,
      added: 0,
      removed: 0,
      branch: auto.workspace.kind === "project" && auto.workspace.isolation === "worktree" ? "auto/run" : "main",
      worktreeCleaned:
        auto.workspace.kind === "project" &&
        auto.workspace.isolation === "worktree" &&
        auto.workspace.autoCleanWorktree,
    };
    fallbackState.runs.unshift(run);
    return run;
  },
  pauseAll: async () => {
    let n = 0;
    for (const auto of fallbackState.automations) {
      if (auto.enabled) {
        auto.enabled = false;
        auto.nextRunMs = null;
        n += 1;
      }
    }
    return n;
  },
  markRead: async (runId, automationId) => {
    for (const r of fallbackState.runs) {
      if (
        (runId && r.id === runId) ||
        (!runId && automationId && r.automationId === automationId) ||
        (!runId && !automationId)
      ) {
        r.unread = false;
      }
    }
    return null;
  },
  previewSchedule: async (trigger, count) => previewTriggerBrowser(trigger, Date.now(), count),
  exportMarkdown: async (id) => {
    const auto = fallbackState.automations.find((a) => a.id === id);
    if (!auto) throw new Error(`Unknown automation ${id}`);
    const cron = triggerToCron(auto.trigger);
    const schedBlock = cron
      ? `schedule:\n  kind: cron\n  expression: "${cron.expr}"\n  timeZone: "${cron.tz}"`
      : `schedule:\n  kind: manual`;
    return `---\nversion: 1\nid: ${auto.id}\nname: "${auto.name.replace(/"/g, '\\"')}"\n${schedBlock}\n---\n\n${auto.prompt.text}\n`;
  },
  importMarkdown: async (markdown, chatOnly, provider) => {
    const trimmed = markdown.trim();
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(trimmed);
    if (!match) throw new Error("Markdown must start with YAML frontmatter (---)");
    const [, front, body] = match;
    const getLine = (key: string) => {
      const m = new RegExp(`^\\s*${key}:\\s*(.+)$`, "m").exec(front!);
      return m?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
    };
    const name = getLine("name") || "Imported Automation";
    const kind = getLine("kind") || "manual";
    const expr = getLine("expression");
    const tz = getLine("timeZone") || "local";
    const trigger: AutomationTrigger =
      kind === "cron" ? { kind: "cron", expression: expr || "0 9 * * *", timeZone: tz } : { kind: "manual" };
    const root = useProject.getState().project?.root ?? "/workspace";
    return browserFallbackBackend.save({
      name,
      enabled: false,
      prompt: { text: body!.trim(), files: [], images: [] },
      workspace: chatOnly
        ? { kind: "chatOnly" }
        : { kind: "project", root, isolation: "worktree", autoCleanWorktree: true },
      continuity: "newTask",
      provider,
      config: [],
      permissions: "assisted",
      trigger,
    });
  },
  createSessionSchedule: async (input) => {
    const now = Date.now();
    const nextRunMs =
      input.kind.kind === "sendLater" ? (input.kind.runAtMs ?? now + 60_000) : now + input.kind.intervalSecs * 1000;
    const sched: SessionSchedule = {
      id: `ssched-${fallbackCounter++}`,
      taskId: input.taskId,
      projectRoot: useProject.getState().project?.root ?? "/workspace",
      prompt: input.prompt,
      kind: input.kind,
      paused: false,
      nextRunMs,
      runs: 0,
      createdMs: now,
    };
    fallbackState.sessionSchedules.push(sched);
    return sched;
  },
  setSessionSchedulePaused: async (id, paused) => {
    const sched = fallbackState.sessionSchedules.find((s) => s.id === id);
    if (!sched) throw new Error(`Unknown session schedule ${id}`);
    sched.paused = paused;
    return { ...sched };
  },
  deleteSessionSchedule: async (id) => {
    fallbackState.sessionSchedules = fallbackState.sessionSchedules.filter((s) => s.id !== id);
    return null;
  },
  runSessionScheduleNow: async (id) => {
    const idx = fallbackState.sessionSchedules.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const sched = fallbackState.sessionSchedules[idx]!;
    if (sched.kind.kind === "sendLater") {
      fallbackState.sessionSchedules.splice(idx, 1);
    } else {
      sched.runs = (sched.runs ?? 0) + 1;
      sched.nextRunMs = Date.now() + sched.kind.intervalSecs * 1000;
    }
    return null;
  },
};

export const defaultAutomationsBackend: AutomationsBackend = {
  snapshot: async (remote) =>
    isTauri() && typeof commands.agentAutomationSnapshot === "function"
      ? call(commands.agentAutomationSnapshot(remote))
      : browserFallbackBackend.snapshot(remote),
  setAutoStartService: async (enabled) => {
    if (isTauri() && typeof commands.settingsSet === "function") {
      await call(commands.settingsSet("global", "agents.automations.autoStartService", JSON.stringify(enabled)));
    } else {
      await browserFallbackBackend.setAutoStartService!(enabled);
    }
  },
  runs: async (automationId, cursor, limit) =>
    isTauri() && typeof commands.agentAutomationRuns === "function"
      ? call(commands.agentAutomationRuns(automationId, cursor, limit))
      : browserFallbackBackend.runs!(automationId, cursor, limit),
  save: async (input) =>
    isTauri() && typeof commands.agentAutomationSave === "function"
      ? call(commands.agentAutomationSave(input))
      : browserFallbackBackend.save(input),
  setEnabled: async (id, enabled) =>
    isTauri() && typeof commands.agentAutomationSetEnabled === "function"
      ? call(commands.agentAutomationSetEnabled(id, enabled))
      : browserFallbackBackend.setEnabled(id, enabled),
  remove: async (id) =>
    isTauri() && typeof commands.agentAutomationDelete === "function"
      ? call(commands.agentAutomationDelete(id))
      : browserFallbackBackend.remove(id),
  runNow: async (id) =>
    isTauri() && typeof commands.agentAutomationRunNow === "function"
      ? call(commands.agentAutomationRunNow(id))
      : browserFallbackBackend.runNow(id),
  pauseAll: async (allProjects) =>
    isTauri() && typeof commands.agentAutomationPauseAll === "function"
      ? call(commands.agentAutomationPauseAll(allProjects))
      : browserFallbackBackend.pauseAll(allProjects),
  markRead: async (runId, automationId) =>
    isTauri() && typeof commands.agentAutomationMarkRead === "function"
      ? call(commands.agentAutomationMarkRead(runId, automationId))
      : browserFallbackBackend.markRead(runId, automationId),
  previewSchedule: async (trigger, count) => {
    if (!isTauri() || typeof commands.agentAutomationPreviewSchedule !== "function") {
      return browserFallbackBackend.previewSchedule(trigger, count);
    }
    const res = await call(commands.agentAutomationPreviewSchedule(trigger, count));
    return res.filter((v): v is number => typeof v === "number");
  },
  exportMarkdown: async (id) =>
    isTauri() && typeof commands.agentAutomationExportMarkdown === "function"
      ? call(commands.agentAutomationExportMarkdown(id))
      : browserFallbackBackend.exportMarkdown(id),
  importMarkdown: async (markdown, chatOnly, provider) =>
    isTauri() && typeof commands.agentAutomationImportMarkdown === "function"
      ? call(commands.agentAutomationImportMarkdown(markdown, chatOnly, provider))
      : browserFallbackBackend.importMarkdown(markdown, chatOnly, provider),
  createSessionSchedule: async (input) =>
    isTauri() && typeof commands.agentSessionScheduleCreate === "function"
      ? call(commands.agentSessionScheduleCreate(input))
      : browserFallbackBackend.createSessionSchedule(input),
  setSessionSchedulePaused: async (id, paused) =>
    isTauri() && typeof commands.agentSessionScheduleSetPaused === "function"
      ? call(commands.agentSessionScheduleSetPaused(id, paused))
      : browserFallbackBackend.setSessionSchedulePaused(id, paused),
  deleteSessionSchedule: async (id) =>
    isTauri() && typeof commands.agentSessionScheduleDelete === "function"
      ? call(commands.agentSessionScheduleDelete(id))
      : browserFallbackBackend.deleteSessionSchedule(id),
  runSessionScheduleNow: async (id) =>
    isTauri() && typeof commands.agentSessionScheduleRunNow === "function"
      ? call(commands.agentSessionScheduleRunNow(id))
      : browserFallbackBackend.runSessionScheduleNow(id),
};

// ---------------------------------------------------------------------------
// Store & Navigation
// ---------------------------------------------------------------------------

type AutomationSettingsPrefill = Pick<
  AgentTask,
  "projectRoot" | "isolation" | "base" | "provider" | "config" | "mcpOverrides" | "skillOverrides" | "memoryOverrides"
>;

export interface AutomationDialogRequest {
  open: boolean;
  editing: AgentAutomation_Serialize | null;
  prefillPrompt: string;
  prefillName: string;
  prefillSettings: AutomationSettingsPrefill | null;
}

export const AUTOMATION_PROMPT_KIND = "agent-automation-prompt";

interface AutomationsState {
  loaded: boolean;
  error: string | null;
  snapshot: AutomationSnapshot_Serialize;
  activeTab: "schedules" | "runs";
  focusAutomationId: string | null;
  focusSeq: number;
  automatedRunFilter: AutomatedRunFilter;
  dialog: AutomationDialogRequest;
  draftName: string;
  draftPrompt: string;
  promptEditor: "inline" | "tab" | "returned";
}

export const useAutomations = create<AutomationsState>(() => ({
  loaded: false,
  error: null,
  snapshot: EMPTY_AUTOMATION_SNAPSHOT,
  activeTab: "schedules",
  focusAutomationId: null,
  focusSeq: 0,
  automatedRunFilter: typeof window === "undefined" ? "attention" : readStoredFilter(),
  draftName: "",
  draftPrompt: "",
  promptEditor: "inline",
  dialog: {
    open: false,
    editing: null,
    prefillPrompt: "",
    prefillName: "",
    prefillSettings: null,
  },
}));

export function setAutomatedRunFilter(filter: AutomatedRunFilter): void {
  try {
    window.localStorage.setItem(FILTER_STORAGE_KEY, filter);
  } catch {
    // ignore storage errors
  }
  useAutomations.setState({ automatedRunFilter: filter });
}

export function setAutomationsTab(tab: "schedules" | "runs"): void {
  useAutomations.setState({ activeTab: tab });
}

export async function openAutomations(opts?: {
  tab?: "schedules" | "runs";
  automationId?: string | null;
}): Promise<void> {
  if (opts?.tab || opts?.automationId !== undefined) {
    useAutomations.setState((s) => ({
      activeTab: opts.tab ?? s.activeTab,
      focusAutomationId: opts.automationId ?? null,
      focusSeq: opts.automationId ? s.focusSeq + 1 : s.focusSeq,
    }));
  }
  await editorService().openInput({
    kind: AUTOMATIONS_KIND,
    key: AUTOMATIONS_KEY,
    data: {},
  });
}

export function openAutomationDialog(opts?: {
  editing?: AgentAutomation_Serialize | null;
  prefillPrompt?: string;
  prefillName?: string;
  prefillSettings?: AutomationSettingsPrefill | null;
}): void {
  const current = useAutomations.getState();
  if (current.promptEditor === "tab") {
    if (!opts?.editing || opts.editing.id !== current.dialog.editing?.id) {
      notifications().notify({ level: "info", title: tx("Finish editing the current automation first.") });
    }
    void backToAutomation();
    return;
  }
  useAutomations.setState({
    draftName: opts?.editing?.name ?? opts?.prefillName ?? "",
    draftPrompt: opts?.editing?.prompt.text ?? opts?.prefillPrompt ?? "",
    promptEditor: "inline",
    dialog: {
      open: true,
      editing: opts?.editing ?? null,
      prefillPrompt: opts?.prefillPrompt ?? "",
      prefillName: opts?.prefillName ?? "",
      prefillSettings: opts?.prefillSettings ?? null,
    },
  });
}

export async function confirmDiscardAutomationPrompt(): Promise<boolean> {
  const { dialog, draftPrompt, promptEditor } = useAutomations.getState();
  if (
    !dialog.open ||
    promptEditor === "inline" ||
    draftPrompt === (dialog.editing?.prompt.text ?? dialog.prefillPrompt)
  )
    return true;
  const { button } = await ask({
    title: tx("Unsaved prompt changes"),
    body: tx("Discard your changes to the automation prompt?"),
    buttons: [
      { id: "discard", label: tx("Discard Changes") },
      { id: "cancel", label: tx("Cancel"), primary: true },
    ],
    icon: "warning",
  });
  return button === "discard";
}

/** Whether the Automation dialog or prompt editor has unsaved prompt changes; no prompts or side effects. */
export function hasUnsavedAutomationPrompt(): boolean {
  const { dialog, draftPrompt, promptEditor } = useAutomations.getState();
  return (
    dialog.open && promptEditor !== "inline" && draftPrompt !== (dialog.editing?.prompt.text ?? dialog.prefillPrompt)
  );
}

export function closeAutomationDialog(): void {
  useAutomations.setState((s) => ({
    dialog: { ...s.dialog, open: false },
    draftName: "",
    draftPrompt: "",
    promptEditor: "inline",
  }));
}

export function setAutomationPrompt(text: string): void {
  useAutomations.setState({ draftPrompt: text });
}

export async function openAutomationPrompt(): Promise<void> {
  const { draftName } = useAutomations.getState();
  useAutomations.setState({ promptEditor: "tab" });
  try {
    await editorService().openInput({
      kind: AUTOMATION_PROMPT_KIND,
      key: AUTOMATION_PROMPT_KIND,
      data: draftName.trim(),
      skipReopen: true,
    });
  } catch (error) {
    useAutomations.setState({ promptEditor: "returned" });
    notifications().notify({
      level: "error",
      title: tx("Could not open the prompt editor."),
      body: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function backToAutomation(): Promise<void> {
  await editorService().closeInput?.(AUTOMATION_PROMPT_KIND);
}

let eventsSubscribed = false;

export async function refreshAutomations(backend: AutomationsBackend = defaultAutomationsBackend): Promise<void> {
  const remote = isRemoteWindow();
  try {
    const snapshot = await backend.snapshot(remote);
    useAutomations.setState({ snapshot, loaded: true, error: null });
  } catch (e: unknown) {
    useAutomations.setState({
      loaded: true,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function loadMoreRuns(backend: AutomationsBackend = defaultAutomationsBackend): Promise<void> {
  const cursor = useAutomations.getState().snapshot.runsNextCursor;
  if (cursor == null || !backend.runs) return;
  const page = await backend.runs(null, cursor, 50);
  useAutomations.setState((s) => {
    const seen = new Set(s.snapshot.runs.map((r) => r.id));
    const merged = [...s.snapshot.runs, ...page.runs.filter((r) => !seen.has(r.id))];
    return {
      snapshot: {
        ...s.snapshot,
        runs: merged,
        runsNextCursor: page.nextCursor ?? null,
      },
    };
  });
}

export function useAutomationsSync(backend: AutomationsBackend = defaultAutomationsBackend): void {
  const root = useProject((s) => s.project?.root);
  const trusted = useProject((s) => s.project?.trusted);
  const session = useRemote((s) => s.session);
  useEffect(() => {
    void refreshAutomations(backend);
    if (!eventsSubscribed && isTauri() && typeof onIdeEvent === "function") {
      eventsSubscribed = true;
      onIdeEvent("automationsChanged", () => {
        void refreshAutomations(backend);
      });
    }
  }, [root, trusted, session, backend]);
}

/** Returns the single latest non-archived task id per automation schedule (by runNumber, then updatedMs). */
export function latestAutomatedTaskIds(tasks: Iterable<AgentTask>): Set<string> {
  const latest = new Map<string, AgentTask>();
  for (const task of tasks) {
    if (!task.automation || task.status === "archived") continue;
    const key = task.automation.automationId;
    const prev = latest.get(key);
    if (!prev) {
      latest.set(key, task);
      continue;
    }
    const runDiff = task.automation.runNumber - (prev.automation?.runNumber ?? 0);
    const timeDiff = (task.updatedMs ?? task.createdMs ?? 0) - (prev.updatedMs ?? prev.createdMs ?? 0);
    if (runDiff > 0 || (runDiff === 0 && timeDiff > 0)) {
      latest.set(key, task);
    }
  }
  return new Set([...latest.values()].map((t) => t.id));
}

/** Whether an automated `AgentTask` should appear in the Agents sidebar tree. */
export function automatedTaskVisible(
  task: AgentTask,
  unreadSet: ReadonlySet<string>,
  filter: AutomatedRunFilter,
  latestTaskIds?: ReadonlySet<string>,
): boolean {
  if (!task.automation) return true;
  if (filter === "all") return true;
  if (filter === "hidden") return false;
  return (
    isBusy(task.status) ||
    isInterrupted(task) ||
    task.status === "failed" ||
    task.status === "limited" ||
    unreadSet.has(task.id) ||
    (task.status !== "archived" && Boolean(latestTaskIds?.has(task.id)))
  );
}

// ---------------------------------------------------------------------------
// Slash Command & Interval Parsing (`/loop`, `/every`, `/after`, `/automate`)
// ---------------------------------------------------------------------------

export function parseIntervalSeconds(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  const m = /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$/.exec(
    trimmed,
  );
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || "m";
  const mult = unit.startsWith("s") ? 1 : unit.startsWith("h") ? 3600 : unit.startsWith("d") ? 86_400 : 60;
  return Math.max(10, val * mult);
}

export type ParsedScheduleCommand =
  | { kind: "loop"; intervalSecs: number; prompt: string }
  | { kind: "sendLater"; delaySecs: number; prompt: string }
  | { kind: "automate"; prompt: string };

export function parseScheduleSlashCommand(raw: string): ParsedScheduleCommand | null {
  const trimmed = raw.trim();
  const loopMatch = /^\/(?:loop|every)\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed);
  if (loopMatch) {
    const secs = parseIntervalSeconds(loopMatch[1]!);
    const prompt = loopMatch[2]!.trim();
    if (secs !== null && prompt) return { kind: "loop", intervalSecs: secs, prompt };
  }
  const afterMatch = /^\/(?:after|in)\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed);
  if (afterMatch) {
    const secs = parseIntervalSeconds(afterMatch[1]!);
    const prompt = afterMatch[2]!.trim();
    if (secs !== null && prompt) return { kind: "sendLater", delaySecs: secs, prompt };
  }
  const autoMatch = /^\/automate(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (autoMatch) {
    return { kind: "automate", prompt: (autoMatch[1] ?? "").trim() };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Human-readable formatters
// ---------------------------------------------------------------------------

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function describeTrigger(trigger: AutomationTrigger, tx: (s: string) => string): string {
  switch (trigger.kind) {
    case "manual":
      return tx("Manual only");
    case "hourly":
      return `:${pad2(trigger.minute)} ${tx("every hour")}`;
    case "daily":
      return `${tx("Daily")} · ${pad2(trigger.hour)}:${pad2(trigger.minute)}`;
    case "weekdays":
      return `${tx("Weekdays")} · ${pad2(trigger.hour)}:${pad2(trigger.minute)}`;
    case "weekly": {
      const days = trigger.days.map((d) => SHORT_DAYS[d] ?? String(d)).join(", ");
      return `${days} · ${pad2(trigger.hour)}:${pad2(trigger.minute)}`;
    }
    case "cron":
      return `${trigger.expression} (${trigger.timeZone || "local"})`;
    case "oneShot":
      return trigger.runAtMs ? `${tx("Once")} · ${formatShortTimestamp(trigger.runAtMs)}` : tx("Once");
  }
}

export function formatShortTimestamp(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "—";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function formatLoopInterval(secs: number): string {
  if (secs % 86_400 === 0) return `${secs / 86_400}d`;
  if (secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}
