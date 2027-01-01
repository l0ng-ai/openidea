import type { AgentEntry, AgentToolDiff } from "@/bindings";
import { basename } from "@/platform/project";
import { isHiddenPermission } from "../permission";

export type ToolEntryData = Extract<AgentEntry, { type: "tool" }>;

/** An entry and its index in the whole conversation (not in the painted tail). */
export type IndexedEntry = { index: number; entry: AgentEntry };

/** A row of the conversation: an entry, or a run of reasoning/tool calls folded together. */
export type ConversationRow = { index: number; previews?: AgentToolDiff[] } & (
  | { kind: "entry"; entry: AgentEntry }
  | { kind: "process"; entries: IndexedEntry[] }
);

export type ProcessRow = Extract<ConversationRow, { kind: "process" }>;

export const liveTool = (entry: AgentEntry) =>
  entry.type === "tool" && (entry.status === "running" || entry.status === "pending");

/**
 * Reasoning and tool calls fold together, running calls included: the run keeps its place while
 * a call finishes, and its summary line says what is running. Direct `!` shell commands stay on
 * their own row, as do edits with a preview to review inline and compactions of the conversation.
 */
export const isProcessEntry = (entry: AgentEntry) =>
  entry.type === "thought" ||
  entry.type === "plan" ||
  (entry.type === "tool" && !entry.compaction && !entry.id.startsWith("shell-") && !entry.diffs.some((d) => d.preview));

// Older snapshots only stored a file list. Prefer a command and its following
// explanation that both name the file, ahead of a command that only lists it.
function turnPreviews(entries: readonly AgentEntry[], start: number, diffs?: AgentToolDiff[]) {
  if (!diffs?.some((diff) => !diff.afterToolId)) return diffs;
  return diffs.map((diff) => {
    if (diff.afterToolId) return diff;
    const name = basename(diff.path);
    let first: string | undefined;
    let named: string | undefined;
    for (let i = start + 1; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.type === "user" && !entry.steered) break;
      if (
        entry.type !== "tool" ||
        entry.status !== "completed" ||
        entry.diffs.length ||
        !["execute", "other", "edit", "delete", "move"].includes(entry.kind)
      )
        continue;
      first ??= entry.id;
      if (!(entry.command ?? entry.title).includes(name)) continue;
      named ??= entry.id;
      const next = entries[i + 1];
      if (next?.type === "agent" && next.text.includes(name)) return { ...diff, afterToolId: entry.id };
    }
    return { ...diff, afterToolId: named ?? first };
  });
}

/**
 * The conversation's rows from `from`: a run of reasoning and tool calls becomes one folded row
 * (the work behind a decision), so messages and decisions stay readable.
 */
export function conversationRows(entries: readonly AgentEntry[], from: number, group = true): ConversationRow[] {
  let pending: AgentToolDiff[] | undefined;
  for (let i = Math.min(from, entries.length) - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === "user" && !entry.steered) {
      pending = turnPreviews(entries, i, entry.turnDiffs);
      break;
    }
  }
  const rows: ConversationRow[] = [];
  let run: IndexedEntry[] = [];
  const flush = () => {
    if (run.length > 1) rows.push({ kind: "process", index: run[0]!.index, entries: run });
    else if (run.length === 1) rows.push({ kind: "entry", ...run[0]! });
    run = [];
  };
  entries.slice(from).forEach((entry, i) => {
    if (isHiddenPermission(entry)) return;
    if (group && isProcessEntry(entry)) run.push({ index: from + i, entry });
    else {
      flush();
      rows.push({ kind: "entry", index: from + i, entry });
    }
    if (entry.type === "user" && !entry.steered) pending = turnPreviews(entries, from + i, entry.turnDiffs);
    if (entry.type !== "tool" || !pending?.length) return;
    // A preview ends the run here. Later commands form a new run below the card.
    const previews = pending.filter((diff) => diff.afterToolId === entry.id);
    if (!previews.length) return;
    flush();
    rows[rows.length - 1]!.previews = previews;
    pending = pending.filter((diff) => !previews.includes(diff));
  });
  flush();
  return rows;
}

/** The entries a row paints, in order. */
export function rowEntries(row: ConversationRow): AgentEntry[] {
  return row.kind === "process" ? row.entries.map(({ entry }) => entry) : [row.entry];
}

/** Streamed text replaces individual entries without changing the grouping or indices. */
export function streamedRow(row: ConversationRow, entries: readonly AgentEntry[]): ConversationRow {
  if (row.kind === "entry") {
    const entry = entries[row.index]!;
    return entry === row.entry ? row : { ...row, entry };
  }
  if (row.entries.every(({ index, entry }) => entries[index] === entry)) return row;
  return { ...row, entries: row.entries.map(({ index }) => ({ index, entry: entries[index]! })) };
}

/** Whether two rows paint the same entries. */
export function sameRow(a: ConversationRow, b: ConversationRow): boolean {
  if (a === b) return true;
  if (
    a.index !== b.index ||
    a.previews?.length !== b.previews?.length ||
    a.previews?.some((preview, i) => preview !== b.previews?.[i])
  )
    return false;
  switch (a.kind) {
    case "entry":
      return b.kind === "entry" && a.entry === b.entry;
    case "process":
      return (
        b.kind === "process" &&
        a.entries.length === b.entries.length &&
        a.entries.every(({ entry }, i) => entry === b.entries[i]!.entry)
      );
  }
}
