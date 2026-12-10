import type { AgentEntry, AgentTask } from "@/bindings";
import { isBusy, isInterrupted } from "./model";

export const MAX_COMPARE_ATTEMPTS = 8;

export interface CompareAttemptTarget {
  id: string;
  provider: string;
  config: Record<string, string>;
}

export interface CompareJudgeTarget {
  provider: string;
  config: Record<string, string>;
}

export type JudgeCheckState = "passed" | "failed" | "notRun";

export interface JudgeAttemptVerdict {
  attempt: number;
  solution: string;
  comparison: string;
  validation: string;
  codeQuality: string;
  checks: {
    tests: JudgeCheckState;
    build: JudgeCheckState;
    lint: JudgeCheckState;
  };
}

export interface ParsedJudgeScorecard {
  recommendedAttempt: number | null;
  headline: string;
  summary: string;
  attempts: JudgeAttemptVerdict[];
  trailingNotes: string;
}

/** Collects non-archived (or all, when `includeArchived` is true) attempts and the active judge for `batchId`. */
export function collectBatchTasks(
  tasks: Iterable<AgentTask>,
  batchId: string,
  includeArchived = false,
): { attempts: AgentTask[]; judge: AgentTask | null; title: string } {
  const attempts: AgentTask[] = [];
  let judge: AgentTask | null = null;
  for (const t of tasks) {
    const b = t.batch;
    if (!b || b.id !== batchId) continue;
    if (!includeArchived && t.status === "archived") continue;
    if (b.role === "judge") {
      if (!judge || (t.createdMs ?? 0) >= (judge.createdMs ?? 0)) judge = t;
    } else {
      attempts.push(t);
    }
  }
  attempts.sort((a, b) => (a.batch?.index ?? 0) - (b.batch?.index ?? 0));
  const title =
    attempts.find((a) => a.title.trim())?.title ??
    attempts[0]?.title ??
    (judge ? judge.title.replace(/^Judge:\s*/, "") : "");
  return { attempts, judge, title };
}

/** Counts attempt states in a parallel comparison batch. */
export function summarizeBatchCounts(attempts: readonly AgentTask[], judge: AgentTask | null) {
  let working = 0;
  let needsInput = 0;
  let failed = 0;
  let ready = 0;
  for (const t of attempts) {
    if (t.status === "needsInput") needsInput++;
    else if (isBusy(t.status)) working++;
    else if (t.status === "failed" || t.status === "limited" || isInterrupted(t)) failed++;
    else if (t.status === "ready") ready++;
  }
  const judgeBusy = !!judge && isBusy(judge.status);
  return { working, needsInput, failed, ready, judgeBusy };
}

/** Concise label for an attempt within a comparison (falls back to provider + model). */
/** Key of a comparison row in the Agents list: unique per section, ending in its batch id. */
export const comparisonRowKey = (sectionKey: string, batchId: string) => `cmp:${sectionKey}\0${batchId}`;

export function comparisonBatchIdFromKey(key: string): string | null {
  if (!key.startsWith("cmp:")) return null;
  const sep = key.indexOf("\0");
  return sep >= 0 && sep + 1 < key.length ? key.slice(sep + 1) : null;
}

export function attemptDisplayLabel(task: AgentTask, fallbackIndex?: number): string {
  const fromBatch = task.batch?.label?.trim();
  if (fromBatch) return fromBatch;
  const parts = [task.provider];
  if (task.model) parts.push(task.model);
  if (fallbackIndex !== undefined) parts.push(`#${fallbackIndex + 1}`);
  return parts.join(" · ");
}

/** Total active turn time of a conversation from its User entries (`doneMs - sentMs`). */
export function taskActiveDurationMs(entries: readonly AgentEntry[] | null | undefined, nowMs = Date.now()): number {
  if (!entries?.length) return 0;
  let total = 0;
  for (const e of entries) {
    if (e.type !== "user" || e.sentMs == null) continue;
    const end = e.doneMs ?? nowMs;
    if (end > e.sentMs) total += end - e.sentMs;
  }
  return total;
}

/** Formats milliseconds into a compact human duration (`18s`, `2m 05s`, `1h 12m`). */
export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const totalSecs = Math.max(1, Math.round(ms / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

/** Formats token counts compactly (`840`, `14.2K`, `1.14M`). */
export function formatTokensShort(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const k = tokens / 1000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return `${Number((tokens / 1_000_000).toFixed(2))}M`;
}

function normalizeCheckState(v: unknown): JudgeCheckState {
  if (v === "passed" || v === "failed" || v === "notRun") return v;
  return "notRun";
}

const SCORECARD_FENCE = /```openidea-judge-scorecard\s*([\s\S]*?)```/;

/** Parses the structured `openidea-judge-scorecard` JSON fence emitted by the Judge agent. */
export function parseJudgeScorecard(
  entries: readonly AgentEntry[] | null | undefined,
  _revision = 0,
): ParsedJudgeScorecard | null {
  if (!entries?.length) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "agent" || !entry.text) continue;
    const match = SCORECARD_FENCE.exec(entry.text);
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1].trim()) as Record<string, unknown>;
      const rec = parsed.recommendedAttempt;
      const recommendedAttempt = typeof rec === "number" && Number.isInteger(rec) && rec >= 1 ? rec : null;
      const headline = typeof parsed.headline === "string" ? parsed.headline.trim() : "";
      const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
      const rawAttempts = Array.isArray(parsed.attempts) ? parsed.attempts : [];
      const attempts: JudgeAttemptVerdict[] = rawAttempts.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const obj = item as Record<string, unknown>;
        const attempt = typeof obj.attempt === "number" ? obj.attempt : NaN;
        if (!Number.isInteger(attempt) || attempt < 1) return [];
        const checksObj = obj.checks && typeof obj.checks === "object" ? (obj.checks as Record<string, unknown>) : {};
        return [
          {
            attempt,
            solution: typeof obj.solution === "string" ? obj.solution.trim() : "",
            comparison: typeof obj.comparison === "string" ? obj.comparison.trim() : "",
            validation: typeof obj.validation === "string" ? obj.validation.trim() : "",
            codeQuality: typeof obj.codeQuality === "string" ? obj.codeQuality.trim() : "",
            checks: {
              tests: normalizeCheckState(checksObj.tests),
              build: normalizeCheckState(checksObj.build),
              lint: normalizeCheckState(checksObj.lint),
            },
          },
        ];
      });
      const trailingNotes = entry.text.slice(match.index + match[0].length).trim();
      return { recommendedAttempt, headline, summary, attempts, trailingNotes };
    } catch {
      return null;
    }
  }
  return null;
}
