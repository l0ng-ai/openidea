/**
 * GitHub Actions workflow runs and jobs (REST `actions/runs`, `actions/jobs`): how they
 * show and which re-runs apply, plus the job log as the tool window prints it.
 */
import type { LogLine } from "@/ui/LogPane";
import type { StatusIcon } from "../details/model";

export interface WorkflowRun {
  id: number;
  name: string | null;
  display_title: string;
  run_number: number;
  run_attempt?: number;
  event: string;
  status: string | null;
  conclusion: string | null;
  head_branch: string | null;
  head_sha: string;
  html_url: string;
  created_at: string;
  pull_requests?: Array<{ number: number }>;
}

export interface WorkflowJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
}

/** Runs of `branch` (every branch when null), newest first; `branch` includes its pull request runs. */
export function runsEndpoint(repoPath: string, branch: string | null): string {
  const q = branch ? `&branch=${encodeURIComponent(branch)}` : "";
  return `${repoPath}/actions/runs?per_page=30${q}`;
}

export const isActive = (s: { status: string | null }) => s.status !== null && s.status !== "completed";

const FAILED = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);

/** `STATUS_ICON` key of a run or job. */
export function statusIcon(s: { status: string | null; conclusion: string | null }): StatusIcon {
  if (isActive(s)) return "pending";
  if (s.conclusion === "success") return "success";
  if (s.conclusion && FAILED.has(s.conclusion)) return "failed";
  if (s.conclusion === "action_required") return "warning";
  return "skipped";
}

/** GitHub offers "Re-run failed jobs" for a finished run that failed or was cancelled. */
export const canRerunFailed = (run: WorkflowRun) => !isActive(run) && FAILED.has(run.conclusion ?? "");
export const canRerun = (s: { status: string | null }) => !isActive(s);

/** `5m 03s`, `1h 02m`, `12s` between two timestamps. */
export function duration(from: string | null, to: string | null, now = Date.now()): string {
  if (!from) return "";
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : now) - Date.parse(from)) / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  return `${s}s`;
}

const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/**
 * A job log as printed: without the runner's per-line timestamps and `##[group]` /
 * `##[endgroup]` markers; `##[error]` lines go to stderr (red).
 */
export function logLines(text: string): LogLine[] {
  const out: LogLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(TIMESTAMP, "");
    if (line.startsWith("##[endgroup]")) continue;
    if (line.startsWith("##[group]")) out.push({ stderr: false, text: `▾ ${line.slice(9)}` });
    else if (line.startsWith("##[error]")) out.push({ stderr: true, text: line.slice(9) });
    else if (line.startsWith("##[warning]")) out.push({ stderr: false, text: line.slice(11) });
    else out.push({ stderr: false, text: line });
  }
  while (out.length && !out[out.length - 1]!.text) out.pop();
  return out;
}
