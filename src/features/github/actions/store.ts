/**
 * The GitHub Actions tool window's data: workflow runs of the connected repository (the
 * current branch's, or every branch's), their jobs, the selection and the re-runs.
 */
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { notifications } from "@/workbench/contributions";
import { errorMessage, repoPath, rest, restText } from "../api/client";
import { connectedRoot, useGhRepository } from "../data/repository";
import { canRerun, canRerunFailed, isActive, runsEndpoint, type WorkflowJob, type WorkflowRun } from "./model";

interface ActionsState {
  /** Only the current branch's runs (else every branch's). */
  branchOnly: boolean;
  branch: string | null;
  runs: WorkflowRun[];
  /** Run id → its jobs (latest attempt), once loaded. */
  jobs: Record<number, WorkflowJob[]>;
  loading: boolean;
  error: string | null;
  /** `run:<id>` or `job:<id>`. */
  selected: string | null;
}

const EMPTY = { branch: null, runs: [], jobs: {}, loading: false, error: null, selected: null };

export const useGhActions = create<ActionsState>(() => ({ branchOnly: true, ...EMPTY }));

let seq = 0;

/** Another repository (or none): forget the runs shown and drop the answers still on their way. */
export function resetActions() {
  seq++;
  useGhActions.setState(EMPTY);
}

export async function loadJobs(runId: number): Promise<void> {
  try {
    const r = await rest<{ jobs: WorkflowJob[] }>("GET", `${repoPath()}/actions/runs/${runId}/jobs?per_page=100`);
    useGhActions.setState((s) => ({ jobs: { ...s.jobs, [runId]: r.jobs } }));
  } catch (e) {
    useGhActions.setState({ error: errorMessage(e) });
  }
}

/** Reloads the runs, and the jobs already shown. */
export async function refreshRuns(): Promise<void> {
  if (!useGhRepository.getState().connection) return;
  const n = ++seq;
  useGhActions.setState({ loading: true });
  try {
    const info = await call(commands.vcsBranchInfo(connectedRoot())).catch(() => null);
    const branch = info?.head ?? null;
    const { branchOnly } = useGhActions.getState();
    const r = await rest<{ workflow_runs: WorkflowRun[] }>("GET", runsEndpoint(repoPath(), branchOnly ? branch : null));
    if (n !== seq) return;
    const loaded = Object.keys(useGhActions.getState().jobs).map(Number);
    const ids = new Set(r.workflow_runs.map((run) => run.id));
    useGhActions.setState((s) => ({
      branch,
      runs: r.workflow_runs,
      jobs: Object.fromEntries(Object.entries(s.jobs).filter(([id]) => ids.has(Number(id)))),
      loading: false,
      error: null,
    }));
    await Promise.all(loaded.filter((id) => ids.has(id)).map(loadJobs));
  } catch (e) {
    if (n === seq) useGhActions.setState({ loading: false, error: errorMessage(e) });
  }
}

export function setBranchOnly(branchOnly: boolean) {
  useGhActions.setState({ branchOnly, selected: null });
  void refreshRuns();
}

/** Something still runs: worth polling. */
export const anyActive = (s: ActionsState) =>
  s.runs.some(isActive) || Object.values(s.jobs).some((jobs) => jobs.some(isActive));

/** The selected run (or the selected job's run) and job. */
export function selection(s: ActionsState = useGhActions.getState()): {
  run: WorkflowRun | null;
  job: WorkflowJob | null;
} {
  const [kind, id] = (s.selected ?? ":").split(":");
  if (kind === "run") return { run: s.runs.find((r) => r.id === Number(id)) ?? null, job: null };
  if (kind === "job")
    for (const [runId, jobs] of Object.entries(s.jobs)) {
      const job = jobs.find((j) => j.id === Number(id));
      if (job) return { run: s.runs.find((r) => r.id === Number(runId)) ?? null, job };
    }
  return { run: null, job: null };
}

async function rerun(endpoint: string, what: string) {
  try {
    await rest("POST", `${repoPath()}/actions/${endpoint}`);
  } catch (e) {
    notifications().notify({ group: "vcs", level: "error", title: tx("Couldn't re-run"), body: errorMessage(e) });
    return;
  }
  notifications().notify({ group: "vcs", level: "info", title: tx`Re-run of ${what} requested`, key: "github-rerun" });
  await refreshRuns();
}

export function rerunFailedJobs() {
  const { run } = selection();
  if (run && canRerunFailed(run)) return rerun(`runs/${run.id}/rerun-failed-jobs`, `#${run.run_number}`);
}

export function rerunAllJobs() {
  const { run } = selection();
  if (run && canRerun(run)) return rerun(`runs/${run.id}/rerun`, `#${run.run_number}`);
}

export function rerunJob() {
  const { job } = selection();
  if (job && canRerun(job)) return rerun(`jobs/${job.id}/rerun`, job.name);
}

export function openSelectedInBrowser() {
  const { run, job } = selection();
  const url = job?.html_url ?? run?.html_url;
  if (url) void openExternalUrl(url);
}

/** The job's log as plain text (gh follows the redirect to the log file). */
export function jobLog(jobId: number): Promise<string> {
  return restText("GET", `${repoPath()}/actions/jobs/${jobId}/logs`);
}
