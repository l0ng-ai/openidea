/** Goal mode: a task-level objective that keeps the agent working across rounds until achieved. */
import type { AgentEntry } from "@/bindings";

export const DEFAULT_GOAL_MAX_ROUNDS = 20;
export const GOAL_COMPLETE_MARKER = "<!-- openidea:goal-complete -->";

export type GoalStatus = "active" | "paused" | "completed";

export interface TaskGoal {
  objective: string;
  status: GoalStatus;
  /** Rounds already started, including the first prompt. */
  rounds: number;
  /** Maximum rounds; 0 means unlimited. */
  maxRounds: number;
  startedAtMs: number;
  updatedAtMs: number;
}

const START_HEADER = "You are in goal mode. Work autonomously toward this goal until it is fully achieved:";
const START_FOOTER = `\n\nKeep going until the goal is fully achieved and verified. When the goal is complete, end your reply with this exact marker on its own line:\n${GOAL_COMPLETE_MARKER}`;
const CONTINUE_HEADER = "Continue working toward the goal:";
const CONTINUE_FOOTER = START_FOOTER;

export function goalStartPrompt(objective: string): string {
  return `${START_HEADER}\n\n${objective.trim()}${START_FOOTER}`;
}

export function goalContinuationPrompt(goal: Pick<TaskGoal, "objective">): string {
  const done = goal.objective.trim();
  return `${CONTINUE_HEADER} ${done}\n\nReview what you have done and what remains.${CONTINUE_FOOTER}`;
}

/** The goal objective wrapped by `goalStartPrompt`, or null for another prompt. */
export function goalObjectiveFromPrompt(text: string): string | null {
  const start = `${START_HEADER}\n\n`;
  if (!text.startsWith(start) || !text.endsWith(START_FOOTER)) return null;
  return text.slice(start.length, text.length - START_FOOTER.length).trim();
}

/** The concise user-facing text for a goal prompt, or null for an ordinary message. */
export function goalPromptDisplayText(text: string): string | null {
  if (text.startsWith(`${CONTINUE_HEADER} `) && text.endsWith(CONTINUE_FOOTER))
    return "Continue working toward the goal.";
  return goalObjectiveFromPrompt(text);
}

/** Whether an agent reply carries the completion marker for goal mode. */
export function hasGoalCompleteMarker(text: string): boolean {
  return text.includes(GOAL_COMPLETE_MARKER);
}

/** The current turn's agent reply completed the goal. */
export function currentTurnCompletedGoal(entries: readonly AgentEntry[] | null | undefined): boolean {
  if (!entries?.length) return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === "user" && !entry.steered) return false;
    if (entry.type === "agent" && entry.text.trim()) return hasGoalCompleteMarker(entry.text);
  }
  return false;
}

export type GoalCommand =
  | { kind: "objective"; objective: string }
  | { kind: "action"; action: "pause" | "resume" | "clear" | "status" };

/** Parses a leading `/goal <objective>` command, or `/goal pause|resume|clear|status`. */
export function parseGoalCommand(text: string): GoalCommand | null {
  const trimmed = text.trim();
  if (!/^\/goal(?:\s|$)/i.test(trimmed)) return null;
  const rest = trimmed.slice(5).trim();
  if (!rest) return { kind: "action", action: "status" };
  const lower = rest.toLowerCase();
  if (lower === "pause" || lower === "resume" || lower === "clear" || lower === "status") {
    return { kind: "action", action: lower };
  }
  return { kind: "objective", objective: rest };
}

export function createGoal(objective: string, maxRounds = DEFAULT_GOAL_MAX_ROUNDS, now = Date.now()): TaskGoal {
  return {
    objective: objective.trim(),
    status: "active",
    rounds: 1,
    maxRounds,
    startedAtMs: now,
    updatedAtMs: now,
  };
}

export function goalRoundLabel(goal: Pick<TaskGoal, "rounds" | "maxRounds">): string {
  return goal.maxRounds > 0 ? `${goal.rounds}/${goal.maxRounds}` : `${goal.rounds}/∞`;
}

export function isGoalRecord(value: unknown): value is TaskGoal {
  if (!value || typeof value !== "object") return false;
  const g = value as Record<string, unknown>;
  return (
    typeof g.objective === "string" &&
    !!g.objective.trim() &&
    (g.status === "active" || g.status === "paused" || g.status === "completed") &&
    typeof g.rounds === "number" &&
    Number.isFinite(g.rounds) &&
    typeof g.maxRounds === "number" &&
    Number.isFinite(g.maxRounds) &&
    typeof g.startedAtMs === "number" &&
    typeof g.updatedAtMs === "number"
  );
}
