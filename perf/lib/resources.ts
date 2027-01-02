/**
 * Process-level resource sampling for the performance harness (Node side).
 * Reads one `ps` snapshot and sums the browser's process tree (browser + renderers + GPU).
 * Windows has no portable `ps`; callers get `null` and report only renderer metrics.
 */
import { execFileSync } from "node:child_process";

export interface ProcessEntry {
  pid: number;
  ppid: number;
  rssKb: number;
  cpuSeconds: number;
}

export interface ProcessTreeSample {
  pids: number[];
  processCount: number;
  rssMb: number;
  /** Cumulative CPU time of the process tree since start (user + system). */
  cpuSeconds: number;
}

/** `[[dd-]hh:]mm:ss[.cc]` as printed by `ps -o time=` → seconds. */
export function parseCpuTime(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return NaN;
  const dash = trimmed.indexOf("-");
  const days = dash >= 0 ? Number(trimmed.slice(0, dash)) : 0;
  const clock = dash >= 0 ? trimmed.slice(dash + 1) : trimmed;
  const parts = clock.split(":").map(Number);
  if (!Number.isFinite(days) || !parts.length || parts.some((p) => !Number.isFinite(p))) return NaN;
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return days * 86_400 + seconds;
}

/** Parses `ps -A -o pid=,ppid=,rss=,time=` output; malformed lines are skipped. */
export function parseProcessTable(output: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of output.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const pid = Number(cols[0]);
    const ppid = Number(cols[1]);
    const rssKb = Number(cols[2]);
    const cpuSeconds = parseCpuTime(cols.slice(3).join(" "));
    if (![pid, ppid, rssKb, cpuSeconds].every(Number.isFinite)) continue;
    entries.push({ pid, ppid, rssKb, cpuSeconds });
  }
  return entries;
}

/** Sums RSS and CPU time for `rootPid` and all of its descendants. */
export function summarizeProcessTree(entries: readonly ProcessEntry[], rootPid: number): ProcessTreeSample | null {
  const byPid = new Map(entries.map((e) => [e.pid, e]));
  if (!byPid.has(rootPid)) return null;
  const children = new Map<number, ProcessEntry[]>();
  for (const e of entries) {
    const list = children.get(e.ppid);
    if (list) list.push(e);
    else children.set(e.ppid, [e]);
  }
  const pids: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
    for (const child of children.get(pid) ?? []) queue.push(child.pid);
  }
  let rssKb = 0;
  let cpuSeconds = 0;
  for (const pid of pids) {
    const entry = byPid.get(pid)!;
    rssKb += entry.rssKb;
    cpuSeconds += entry.cpuSeconds;
  }
  return { pids: pids.sort((a, b) => a - b), processCount: pids.length, rssMb: rssKb / 1024, cpuSeconds };
}

function readProcessTable(): string {
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

/** Samples the process tree rooted at `rootPid`; `null` when unavailable (e.g. Windows or exited). */
export function sampleProcessTree(
  rootPid: number | null | undefined,
  read: () => string = readProcessTable,
): ProcessTreeSample | null {
  if (rootPid == null || process.platform === "win32") return null;
  try {
    return summarizeProcessTree(parseProcessTable(read()), rootPid);
  } catch {
    return null;
  }
}

/** CPU share of the process tree between two samples (percent of one core). */
export function cpuPercentBetween(
  before: Pick<ProcessTreeSample, "cpuSeconds">,
  after: Pick<ProcessTreeSample, "cpuSeconds">,
  wallMs: number,
): number {
  if (!(wallMs > 0)) return NaN;
  return ((after.cpuSeconds - before.cpuSeconds) / (wallMs / 1000)) * 100;
}
