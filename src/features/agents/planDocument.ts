/** Plan documents: locating the plan a turn produced and opening it in its own editor tab. */
import type { AgentEntry } from "@/bindings";
import { editorService, type OpenOptions } from "@/workbench/contributions";
import { PLAN_MODE_PROMPT } from "./composerModel";
import { PLAN_KIND, planKey } from "./model";

export interface PlanDocument {
  /** Markdown plan file written by the agent (Qoder, Claude, Codex and others use agent-local plans dirs). */
  path: string | null;
  /** Markdown for plans kept in the conversation (prompt-level plan mode, plan entries). */
  markdown: string;
  /** Changes whenever a new plan turn or plan update is recorded. */
  fingerprint: string;
  /** The turn's prompt carried the prompt-level plan-mode instructions. */
  fromPlanPrompt: boolean;
  hasPlanFile: boolean;
  hasPlanItems: boolean;
}

/** A recognizable plan artifact location; add a rule here for a new agent-specific layout. */
export interface PlanFilePathRule {
  name: string;
  matches: (path: string) => boolean;
}

/**
 * Plan artifact locations for every supported agent. Keep agent-specific extensions as data in this
 * list so adding a new native plan path never needs another branch in the matching logic.
 */
export const PLAN_FILE_LOCATIONS: readonly PlanFilePathRule[] = [
  {
    name: "plans-directory",
    matches: (path) => /(?:^|[\\/])plans[\\/][^\\/]+\.md$/i.test(path),
  },
  {
    name: "agent-config-plan-file",
    matches: (path) => /(?:^|[\\/])\.[^\\/]+[\\/][^\\/]*plan[^\\/]*\.md$/i.test(path),
  },
];

export function isPlanFilePath(path: string): boolean {
  return PLAN_FILE_LOCATIONS.some((rule) => rule.matches(path));
}

function pathFromTitle(title: string): string | null {
  for (const token of title.split(/\s+/)) {
    const path = token.replace(/^["'([{<]+|[\]})>"',.:;]+$/g, "");
    if (isPlanFilePath(path)) return path;
  }
  return null;
}

function planPathInEntries(entries: readonly AgentEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "tool") continue;
    for (const location of entry.locations) {
      if (isPlanFilePath(location)) return location;
    }
    for (const diff of entry.diffs) {
      if (isPlanFilePath(diff.path)) return diff.path;
    }
    const fromTitle = pathFromTitle(entry.title);
    if (fromTitle) return fromTitle;
  }
  return null;
}

function planMarkdown(items: { content: string; status: string }[], reply: string): string {
  const steps = items.length
    ? `# Plan\n\n${items.map((item) => `- [${item.status === "completed" ? "x" : " "}] ${item.content}`).join("\n")}`
    : "";
  return [steps, reply.trim()].filter(Boolean).join("\n\n");
}

function turnPlanDocument(
  entries: readonly AgentEntry[],
  from: number,
  to: number,
  fingerprintBase: string,
): PlanDocument | null {
  const turn = entries.slice(from, to);
  const path = planPathInEntries(turn);
  let items: { content: string; status: string }[] = [];
  let reply = "";
  for (const entry of turn) {
    if (entry.type === "plan" && entry.items.length) items = entry.items;
    if (entry.type === "agent" && entry.text.trim()) reply = entry.text;
  }
  const user = entries[from];
  const fromPlanPrompt = user?.type === "user" && !user.steered && user.text.trimStart().startsWith(PLAN_MODE_PROMPT);
  if (!path && items.length === 0 && !fromPlanPrompt) return null;
  const markdown = planMarkdown(items, reply);
  return {
    path,
    markdown,
    fingerprint: `${fingerprintBase}:${from}:${to}:${path ?? ""}:${markdown}`,
    fromPlanPrompt,
    hasPlanFile: !!path,
    hasPlanItems: items.length > 0,
  };
}

/** The plan of the conversation's latest turn, when that turn produced one. */
export function currentPlanDocument(entries: readonly AgentEntry[] | null): PlanDocument | null {
  if (!entries?.length) return null;
  let start = entries.findLastIndex((entry) => entry.type === "user" && !entry.steered);
  if (start < 0) start = 0;
  return turnPlanDocument(entries, start, entries.length, "current");
}

/** The most recent plan in the conversation, for reopening its tab without the card's snapshot. */
export function latestPlanDocument(entries: readonly AgentEntry[] | null): PlanDocument | null {
  if (!entries?.length) return null;
  const starts: number[] = [];
  entries.forEach((entry, i) => {
    if (entry.type === "user" && !entry.steered) starts.push(i);
  });
  if (!starts.length) return turnPlanDocument(entries, 0, entries.length, "latest");
  for (let i = starts.length - 1; i >= 0; i--) {
    const doc = turnPlanDocument(entries, starts[i]!, starts[i + 1] ?? entries.length, "latest");
    if (doc) return doc;
  }
  return null;
}

/** Shows the task's Plan tab, in a new tab or to the side. */
export function openTaskPlan(
  task: string,
  doc?: Pick<PlanDocument, "path" | "markdown"> | null,
  options: OpenOptions = {},
) {
  const data = {
    task,
    ...(doc?.path && { path: doc.path }),
    ...(doc?.markdown && { markdown: doc.markdown }),
  };
  void editorService().openInput(
    { kind: PLAN_KIND, key: planKey(task), data },
    { focus: true, singleton: true, refreshData: true, ...options },
  );
}
