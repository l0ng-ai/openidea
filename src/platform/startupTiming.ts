/**
 * Start-up milestones of a workbench window, logged once it has painted so a slow start shows where
 * the time went (the backend logs process start → first IPC; this covers the page itself).
 */
import { commands, isTauri } from "./ipc";

interface StartupMark {
  name: string;
  /** Milliseconds since the page started loading (`performance.now()`). */
  at: number;
}

const marks: StartupMark[] = [];

export function markStartup(name: string, at = performance.now()): void {
  marks.push({ name, at });
}

/** `startup: <last> N ms after the page started loading (<earlier> N ms, …)`. */
export function startupSummary(entries: readonly StartupMark[] = marks): string {
  const last = entries.at(-1);
  if (!last) return "";
  const earlier = entries
    .slice(0, -1)
    .map((m) => `${m.name} ${Math.round(m.at)} ms`)
    .join(", ");
  return `startup: ${last.name} ${Math.round(last.at)} ms after the page started loading${earlier ? ` (${earlier})` : ""}`;
}

/** Logs the milestones after the first frame that includes the mounted workbench. */
export function logStartupAfterFirstPaint(): void {
  if (!isTauri()) return;
  requestAnimationFrame(() =>
    setTimeout(() => {
      markStartup("workbench painted");
      void commands.logFrontend("info", startupSummary()).catch(() => {});
    }),
  );
}
