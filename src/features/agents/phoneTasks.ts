import { createContext } from "react";
import type { AgentEntry, AgentSwarm, AgentTask } from "@/bindings";
import { isWorktreeSession } from "./worktreePath";
import type { TaskTarget, Workspace } from "@/platform/phoneWorkspace";
import { tx } from "@/platform/i18n";

export type Request = NonNullable<TaskTarget["request"]>;
export type Decision = Extract<AgentEntry, { type: "permission" | "question" }>;

export function isOpenRequest(entry: AgentEntry): entry is Decision {
  return (entry.type === "permission" || entry.type === "question") && entry.chosen == null;
}

export function sameRequest(a: Request | undefined, b: Request | undefined) {
  return !!a && !!b && a.type === b.type && a.id === b.id;
}

export function requestLabel(request: Request | Decision) {
  return request.type === "question" ||
    ("questions" in request && !!request.questions?.length) ||
    ("form" in request && request.form)
    ? tx("Question")
    : tx("Approval");
}

/** For a remote agent, task.cwd is the coordinator's mirror, not the execution directory. */
export function execution(
  task: AgentTask,
  swarm: AgentSwarm | undefined,
  workspace: Workspace | null,
  head?: string | null,
) {
  const member = swarm?.members.find((m) => m.task === task.id);
  const machine = task.remote?.label || member?.machineLabel || task.remote?.machine || member?.machine;
  const moving = !!member?.machine && !!task.remote && task.remote.machine !== member.machine;
  const unknown = moving || (task.swarm && task.swarm.member !== "coordinator" && !member && !machine);
  return {
    host: unknown ? null : machine || workspace?.hostName,
    remote: !!machine || !!unknown,
    cwd: task.remote?.cwd ?? (machine || unknown ? null : task.cwd),
    branch:
      task.branch ||
      (machine || unknown || isWorktreeSession(task, workspace?.path) ? null : head || workspace?.branch),
  };
}

export const PhoneSession = createContext<{
  workspace: Workspace;
  target: TaskTarget | null;
  pick: () => void;
  select: (target: TaskTarget) => void;
  returned: boolean;
  returnTo?: { name: string; run: (answered: boolean) => void };
} | null>(null);
