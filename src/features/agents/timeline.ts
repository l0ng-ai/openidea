/**
 * What a run of the agent's work amounts to. Pure: the conversation renders the rows these
 * describe.
 */
import type { AgentEntry } from "@/bindings";
import { sameCalendarDay, TIME_GAP_MS } from "./conversation";
import { conversationRows, type ConversationRow } from "./session/conversationRows";
import { swarmNotice } from "./swarm";

type ToolEntry = Extract<AgentEntry, { type: "tool" }>;

/** Tool calls of a run counted by what they did; edits count the files they changed. */
export interface WorkSummary {
  thoughts: number;
  read: number;
  search: number;
  edited: number;
  run: number;
  fetch: number;
  other: number;
  added: number;
  removed: number;
  subagents: number;
}

export function summarizeWork(entries: Iterable<AgentEntry>): WorkSummary {
  const s: WorkSummary = {
    thoughts: 0,
    read: 0,
    search: 0,
    edited: 0,
    run: 0,
    fetch: 0,
    other: 0,
    added: 0,
    removed: 0,
    subagents: 0,
  };
  const edited = new Set<string>();
  const readFiles = new Set<string>();
  let untargetedReads = 0;
  for (const e of entries) {
    if (e.type === "thought") s.thoughts++;
    else if (e.type === "subagent") s.subagents++;
    else if (e.type === "tool") untargetedReads += countTool(s, e, edited, readFiles);
  }
  s.edited = edited.size;
  s.read = readFiles.size + untargetedReads;
  return s;
}

function countTool(s: WorkSummary, e: ToolEntry, edited: Set<string>, readFiles: Set<string>): number {
  for (const d of e.diffs) {
    edited.add(d.path);
    s.added += d.added;
    s.removed += d.removed;
  }
  switch (e.kind) {
    case "read":
      if (e.locations.length > 0) {
        e.locations.forEach((l) => readFiles.add(l));
        return 0;
      }
      return 1;
    case "search":
      s.search++;
      break;
    case "execute":
      s.run++;
      break;
    case "fetch":
      s.fetch++;
      break;
    case "edit":
    case "delete":
    case "move":
      if (!e.diffs.length) e.locations.forEach((l) => edited.add(l));
      break;
    case "think":
      break;
    default:
      s.other++;
  }
  return 0;
}

/**
 * The parts of a summary line, most telling first: "Edited 2 files", "Ran 3 commands"… The
 * caller translates each with its count.
 */
export function workParts(s: WorkSummary): Array<{ text: string; count: number }> {
  const parts: Array<[string, string, number]> = [
    ["Edited 1 file", "Edited {count} files", s.edited],
    ["Ran 1 command", "Ran {count} commands", s.run],
    ["Read 1 file", "Read {count} files", s.read],
    ["Searched once", "Searched {count} times", s.search],
    ["Fetched 1 page", "Fetched {count} pages", s.fetch],
    ["1 subagent", "{count} subagents", s.subagents],
    ["1 other tool call", "{count} other tool calls", s.other],
  ];
  return parts.filter(([, , n]) => n > 0).map(([one, many, count]) => ({ text: count === 1 ? one : many, count }));
}

/** A command a tool ran and how it ended, read from its output (Hermes: `$ cmd`, `- **exit_code:** 0`). */
export interface ToolRun {
  command: string | null;
  output: string;
  exitCode: number | null;
}

/** Splits an `execute` tool's text into its command, output and exit code, where it names them. */
export function toolRun(entry: ToolEntry): ToolRun {
  const text = entry.output ?? "";
  const command = /^\$ (.+)$/m.exec(text)?.[1] ?? null;
  const code = /^- \*\*exit_code:\*\* (-?\d+)\s*$/m.exec(text);
  const output = /^- \*\*output:\*\* ?([\s\S]*?)(?=^- \*\*exit_code:\*\*|(?![\s\S]))/m.exec(text)?.[1];
  return {
    command,
    output: (output ?? (command ? text.replace(`$ ${command}`, "") : text)).trim(),
    exitCode: code ? Number(code[1]) : null,
  };
}

/** How long a tool call took, once it ended; `null` while it runs or when its times aren't known. */
export function toolDuration(entry: ToolEntry): number | null {
  const { startedMs, endedMs } = entry;
  return startedMs != null && endedMs != null ? Math.max(0, endedMs - startedMs) : null;
}

export interface TimeRange {
  startMs: number;
  endMs: number | null;
}

/** Earliest start and latest end timestamp across a run of process entries. */
export function runTimeRange(entries: Iterable<AgentEntry>): TimeRange | null {
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  for (const e of entries) {
    if (e.type === "tool") {
      if (e.startedMs != null && (minStart == null || e.startedMs < minStart)) minStart = e.startedMs;
      if (e.endedMs != null && (maxEnd == null || e.endedMs > maxEnd)) maxEnd = e.endedMs;
    } else if (e.type === "thought" && e.startedMs != null) {
      if (minStart == null || e.startedMs < minStart) minStart = e.startedMs;
    }
  }
  if (minStart == null) return maxEnd != null ? { startMs: maxEnd, endMs: maxEnd } : null;
  return { startMs: minStart, endMs: maxEnd != null && maxEnd >= minStart ? maxEnd : null };
}

/** Total elapsed time of a finished run of entries, from earliest start to latest end. */
export function runDuration(entries: Iterable<AgentEntry>): number | null {
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  for (const e of entries) {
    if (e.type === "tool") {
      if (e.startedMs != null && (minStart == null || e.startedMs < minStart)) minStart = e.startedMs;
      if (e.endedMs != null && (maxEnd == null || e.endedMs > maxEnd)) maxEnd = e.endedMs;
    } else if (e.type === "thought" && e.startedMs != null) {
      if (minStart == null || e.startedMs < minStart) minStart = e.startedMs;
    }
  }
  return minStart != null && maxEnd != null && maxEnd >= minStart ? maxEnd - minStart : null;
}

/** Wall-clock timestamp when an entry began (or `null` when untimed / empty agent text). */
export function entryTimestamp(entry: AgentEntry): number | null {
  switch (entry.type) {
    case "user":
      return entry.sentMs ?? null;
    case "agent":
      return entry.text.trim() ? (entry.sentMs ?? null) : null;
    case "thought":
      return entry.startedMs ?? null;
    case "tool":
      return entry.startedMs ?? entry.endedMs ?? null;
    case "subagent":
      return entry.startedMs;
    default:
      return null;
  }
}

/** Wall-clock timestamp when a conversation row began. */
export function rowTimestamp(row: ConversationRow): number | null {
  return row.kind === "process"
    ? (runTimeRange(row.entries.map(({ entry }) => entry))?.startMs ?? null)
    : entryTimestamp(row.entry);
}

/** A user/recovery row that renders its own inline timestamp and anchors subsequent mid-turn gaps. */
function isUserTimeAnchor(entry: AgentEntry): entry is Extract<AgentEntry, { type: "user" }> {
  return entry.type === "user" && (entry.recovery != null || swarmNotice(entry.text) === null);
}

export interface TimeDivider {
  atMs: number;
  prevMs: number;
}

/**
 * Mid-turn time-gap and day-crossing dividers keyed by `row.index`.
 * Seeds from the start of the turn above `rows[0]` using the same row grouping so prepending
 * earlier history never shifts existing dividers.
 */
export function computeTimeDividers(
  entries: readonly AgentEntry[],
  rows: readonly ConversationRow[],
  grouped = true,
  initialAnchorMs: number | null = null,
): Map<number, TimeDivider> {
  const out = new Map<number, TimeDivider>();
  if (!rows.length) return out;
  const firstIndex = rows[0]!.index;
  let lastAnchorMs: number | null = initialAnchorMs;
  const step = (row: ConversationRow, record: boolean) => {
    if (row.kind === "entry" && isUserTimeAnchor(row.entry)) {
      if (row.entry.sentMs != null) lastAnchorMs = row.entry.sentMs;
      return;
    }
    const ts = rowTimestamp(row);
    if (ts == null) return;
    if (lastAnchorMs == null) {
      lastAnchorMs = ts;
      return;
    }
    if (ts > lastAnchorMs && (ts - lastAnchorMs >= TIME_GAP_MS || !sameCalendarDay(lastAnchorMs, ts))) {
      if (record) out.set(row.index, { atMs: ts, prevMs: lastAnchorMs });
      lastAnchorMs = ts;
    }
  };
  if (firstIndex > 0) {
    let seedFrom = 0;
    for (let i = firstIndex - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (isUserTimeAnchor(e) && e.sentMs != null) {
        seedFrom = i;
        break;
      }
    }
    for (const row of conversationRows(entries.slice(0, firstIndex), seedFrom, grouped)) {
      step(row, false);
    }
  }
  for (const row of rows) step(row, true);
  return out;
}

/** Latest persisted activity timestamp among non-prompt entries after `afterIndex` (`-1` scans all). */
export function lastTurnActivityMs(entries: readonly AgentEntry[], afterIndex = -1): number | null {
  let latest: number | null = null;
  const bump = (ms: number | null | undefined) => {
    if (ms != null && (latest == null || ms > latest)) latest = ms;
  };
  for (let i = Math.max(0, afterIndex + 1); i < entries.length; i++) {
    const e = entries[i]!;
    switch (e.type) {
      case "user":
        if (e.steered) bump(e.sentMs);
        break;
      case "agent":
        bump(e.sentMs);
        break;
      case "thought":
        bump(e.startedMs);
        break;
      case "tool":
        bump(e.startedMs);
        bump(e.endedMs);
        break;
      case "subagent":
        bump(e.startedMs);
        bump(e.endedMs);
        break;
    }
  }
  return latest;
}

/**
 * How long each finished thought took, by index: from its start to the start of what came
 * next that keeps time (a tool call, another thought) or else the end of its turn.
 */
export function thoughtDurations(entries: readonly AgentEntry[]): Map<number, number> {
  const out = new Map<number, number>();
  let open: { index: number; started: number } | null = null;
  let turnEnd: number | null = null;
  // An untimed entry (older history) says nothing about when the open thought ended.
  const close = (at: number | null | undefined) => {
    if (at == null) return;
    if (open) out.set(open.index, Math.max(0, at - open.started));
    open = null;
  };
  entries.forEach((e, i) => {
    if (e.type === "user" && !e.steered) {
      close(turnEnd);
      open = null;
      turnEnd = e.doneMs ?? null;
    } else if (e.type === "tool") close(e.startedMs);
    else if (e.type === "thought" && e.startedMs != null) {
      close(e.startedMs);
      open = { index: i, started: e.startedMs };
    }
  });
  close(turnEnd);
  return out;
}
