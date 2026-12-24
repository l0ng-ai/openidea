/** An ephemeral turn, cancelled on abort or timeout and deleted after reading its reply. */
import type { AgentConfigChoice, AgentEntry, AgentTask } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { isBusy } from "./model";
import { cancelTask, deleteTask, denyPendingPermissions, runQuietly, useAgents } from "./store";

const TIMEOUT_MS = 180_000;

/** Resolves when the task's turn ends; rejects when it can't produce an answer. */
function turnEnd(task: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const denied = new Set<number>();
    const off = useAgents.subscribe(check);
    const timer = setTimeout(
      () =>
        settle(
          useAgents.getState().tasks.get(task)?.status === "needsInput"
            ? tx("The agent asked for permission to continue")
            : tx("The agent did not answer in time"),
        ),
      TIMEOUT_MS,
    );
    const abort = () => settle("cancelled");
    signal.addEventListener("abort", abort);
    function settle(error?: string) {
      signal.removeEventListener("abort", abort);
      off();
      clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(new Error(error));
    }
    function check() {
      const current = useAgents.getState().tasks.get(task);
      if (!current) return settle(tx("The agent task was removed"));
      switch (current.status) {
        case "ready":
          return settle(current.interrupted ? tx("The agent stopped") : undefined);
        case "failed":
          return settle(current.error ?? tx("The agent stopped"));
        case "limited":
          return settle(tx("The agent's usage limit was reached"));
        case "needsInput":
          // Nobody sees this task: refuse what it asks for and let it answer without.
          void denyPendingPermissions(task, denied).then((asksPerson) => {
            if (asksPerson) settle(tx("The agent asked for permission to continue"));
          });
          return;
        case "archived":
          return settle(tx("The agent task was archived"));
      }
    }
    if (signal.aborted) abort();
    else check();
  });
}

/** The agent's answer to the last message: its final reply. */
export function lastReply(entries: readonly AgentEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type === "user") break;
    if (entry.type === "agent" && entry.text.trim()) return entry.text;
  }
  return "";
}

/** Runs `prompt` as one hidden turn of `provider` and returns the agent's final reply. */
export async function runOneShot({
  prompt,
  provider,
  config,
  projectRoot,
  signal,
}: {
  projectRoot: string;
  signal: AbortSignal;
  prompt: string;
  provider: string;
  config: AgentConfigChoice[];
}): Promise<string> {
  let task: AgentTask | undefined;
  let release = () => {};
  try {
    const created = await call(
      commands.agentCreate({
        projectRoot,
        promptOptimization: true,
        prompt: { text: prompt, files: [], images: [] },
        provider,
        config,
        isolation: "local",
        base: null,
        ephemeral: true,
      }),
    );
    task = created;
    release = runQuietly(created.id);
    // Its events can arrive before this reply: keep the newer state they carried.
    useAgents.setState((s) => ({
      tasks: s.tasks.has(created.id) ? s.tasks : new Map(s.tasks).set(created.id, created),
    }));
    await turnEnd(created.id, signal);
    return lastReply(await call(commands.agentEntries(created.id, null)));
  } finally {
    if (task) {
      const status = useAgents.getState().tasks.get(task.id)?.status;
      if (status && isBusy(status)) await cancelTask(task.id).catch(() => {});
      await deleteTask(task.id, false).catch(() => {});
    }
    release();
  }
}
