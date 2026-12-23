import type { AgentCapabilities, AgentEntry, AgentTask } from "@/bindings";
import { usePaneShown } from "@/ui/paneShown";
import { useEffect, useMemo, useState } from "react";
import { commandPreview, splitLeadingCd } from "../shellCommand";
import { shellSummary } from "../shellSummary";
import { useAgents } from "../store";

export function providerName(id: string) {
  return useAgents.getState().providers.find((p) => p.id === id)?.name ?? id;
}

/** `Date.now()`, updated every `interval` ms while the pane is shown. */
export function useNow(interval: number): number {
  const shown = usePaneShown();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!shown) return;
    // Shown again after a while: don't keep the old time for another interval.
    const catchUp = setTimeout(() => setNow((last) => (Date.now() - last >= interval ? Date.now() : last)));
    const t = setInterval(() => setNow(Date.now()), interval);
    return () => {
      clearTimeout(catchUp);
      clearInterval(t);
    };
  }, [interval, shown]);
  return now;
}

export type UserEntry = Extract<AgentEntry, { type: "user" }>;

/** The fields conversation rows read: usage, queue and settings updates must not render every row again. */
export type RowTask = Pick<
  AgentTask,
  "id" | "provider" | "cwd" | "status" | "error" | "isolation" | "branch" | "base" | "expiredCheckpoints"
> & {
  projectRoot?: AgentTask["projectRoot"];
  capabilities?: Pick<AgentCapabilities, "fork" | "rollback">;
};

export function useRowTask(task: AgentTask): RowTask {
  const { id, provider, cwd, projectRoot, status, error, isolation, branch, base } = task;
  const expiredTurns = task.expiredCheckpoints?.turns;
  const expiredBaseline = task.expiredCheckpoints?.baseline;
  const { fork, rollback } = task.capabilities ?? {};
  return useMemo(
    () => ({
      id,
      provider,
      cwd,
      projectRoot,
      status,
      error,
      isolation,
      branch,
      base,
      expiredCheckpoints: expiredTurns === undefined ? undefined : { turns: expiredTurns, baseline: !!expiredBaseline },
      capabilities: { fork, rollback },
    }),
    [
      id,
      provider,
      cwd,
      projectRoot,
      status,
      error,
      isolation,
      branch,
      base,
      expiredTurns,
      expiredBaseline,
      fork,
      rollback,
    ],
  );
}

/** A Windows path (`C:\\…`, `\\\\server\\…`): separators and letter case don't tell paths apart. */
const windowsPath = (path: string) => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** Matches `dir` followed by a separator; on Windows either separator and any letter case. */
function folderPrefix(dir: string): RegExp | null {
  const trimmed = dir.replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  if (!windowsPath(trimmed)) return new RegExp(`${escape(trimmed)}/`, "g");
  const parts = trimmed.split(/[\\/]+/).map((part) => escape(part));
  return new RegExp(`${parts.join("[\\\\/]+")}[\\\\/]`, "gi");
}

/** Whether `a` and `b` name the same folder (Windows: either separator, any letter case). */
export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => (windowsPath(p) ? p.replace(/[\\/]+/g, "/").toLowerCase() : p).replace(/\/+$/, "");
  return norm(a) === norm(b);
}

/** Agent-written titles with the task's own folder dropped from paths. */
export function shortTitle(task: Pick<AgentTask, "cwd">, title: string): string {
  const prefix = task.cwd ? folderPrefix(task.cwd) : null;
  return prefix ? title.replace(prefix, "") : title;
}

/**
 * A command's title without the `cd <dir> &&` agents put before every call, and the folder it
 * moved to when that is not the task's own: the command is what tells calls apart.
 */
export function commandTitle(
  task: Pick<AgentTask, "cwd">,
  title: string | null | undefined,
  fallbackTitle = "",
): { title: string; dir: string | null } {
  if (!title) return { title: shortTitle(task, fallbackTitle), dir: null };
  const { command, dir } = splitLeadingCd(title);
  const preview = commandPreview(shortTitle(task, command));
  return {
    title: shellSummary(preview) ?? preview,
    dir: dir === "." || (dir !== null && sameFolder(dir, task.cwd)) ? null : dir,
  };
}

/**
 * `memo`'s comparison for props rebuilt with every render without changing: a prop named in
 * `by` is equal when its rule says so, any other prop when it is the same value.
 */
export function samePropsExcept<P extends object>(by: { [K in keyof P]?: (a: P, b: P) => boolean }) {
  return (a: P, b: P) => {
    const keys = Object.keys(a) as Array<keyof P>;
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      const rule = by[key];
      if (!(rule ? rule(a, b) : Object.is(a[key], b[key]))) return false;
    }
    return true;
  };
}
