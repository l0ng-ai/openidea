import { firstTurn } from "./historyPage";
import { writeClipboardText } from "@/platform/clipboard";
import type { Action } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { confirm } from "@/workbench/messages";
import { notifications } from "@/workbench/contributions";
import { fileCheckpointExpired, replyOperations, replyTurns, turnNumbers } from "./model";
import { toggleReadAloud } from "./readAloud";
import { forkTask, quoteInComposer, rerunFrom, rollBackTo, useAgents } from "./store";
import { isExternalWorktreeTask } from "./worktreePath";

export interface CopyReply {
  text: string;
  onCopied?: () => void;
}

export const copyReplyAction: Action = {
  id: "agents.copyReplyMarkdown",
  title: "Copy Markdown",
  category: "Agents",
  icon: "copy",
  hidden: true,
  run: async ({ arg }) => {
    const reply = arg as CopyReply | undefined;
    if (!reply || typeof reply.text !== "string" || !reply.text.trim()) return;
    try {
      await writeClipboardText(reply.text);
      reply.onCopied?.();
    } catch (e) {
      notifications().notify({ level: "error", title: "Couldn't copy the reply", body: String(e) });
    }
  },
};

interface ReplyTarget {
  task: string;
  turn: number;
}

function resolveReply(arg: unknown) {
  const target = arg as ReplyTarget | undefined;
  if (!target || typeof target.task !== "string" || !Number.isInteger(target.turn)) return null;
  const task = useAgents.getState().tasks.get(target.task);
  const entries = useAgents.getState().entries.get(target.task);
  if (!task || !entries) return null;
  const reply = [...replyTurns(entries).values()].find((r) => r.turn === target.turn);
  if (!reply) return null;
  const projectRoot = useProject.getState().project?.root ?? null;
  return {
    task,
    reply,
    operations: replyOperations(task, reply, firstTurn(entries) + turnNumbers(entries).size, projectRoot),
  };
}

const pending = new Set<string>();
async function runReplyOperation(task: string, title: string, run: () => Promise<unknown>) {
  if (pending.has(task)) return;
  pending.add(task);
  try {
    await run();
  } catch (e) {
    notifications().notify({ level: "error", title, body: String(e) });
  } finally {
    pending.delete(task);
  }
}

/** Reads a reply aloud with the system's voices, or stops it if it is the one being read. */
export const readReplyAloudAction: Action = {
  id: "agents.readReplyAloud",
  title: "Read Aloud",
  category: "Agents",
  icon: "speaker",
  hidden: true,
  keywords: ["speak", "speech", "voice", "text to speech", "tts", "listen"],
  run: ({ arg }) => {
    const reply = arg as { text?: unknown } | undefined;
    if (typeof reply?.text === "string" && reply.text.trim()) return toggleReadAloud(reply.text);
  },
};

export const replyActions: Action[] = [
  copyReplyAction,
  readReplyAloudAction,
  {
    id: "agents.jumpToLatest",
    title: "Jump to Latest",
    category: "Agents",
    icon: "scroll-to-end",
    hidden: true,
    run: ({ arg }) => {
      const target = arg as { onJump?: () => void } | undefined;
      target?.onJump?.();
    },
  },
  {
    id: "agents.rollBackToMessage",
    title: "Roll Back to Here",
    category: "Agents",
    icon: "diff-revert",
    hidden: true,
    run: ({ arg }) => {
      const target = arg as ReplyTarget | undefined;
      if (!target || typeof target.task !== "string" || !Number.isInteger(target.turn)) return;
      const task = useAgents.getState().tasks.get(target.task);
      const entries = useAgents.getState().entries.get(target.task);
      if (!task || !entries || task.status === "archived" || !task.capabilities?.rollback) return;
      if (isExternalWorktreeTask(task, useProject.getState().project?.root ?? null)) return;
      if (fileCheckpointExpired(task, target.turn)) return;
      const turns = turnNumbers(entries);
      const index = [...turns].find(([, turn]) => turn === target.turn)?.[0];
      const prompt = index === undefined ? undefined : entries[index];
      if (prompt?.type !== "user") return;
      return runReplyOperation(task.id, "Couldn't roll back", async () => {
        if (
          !(await confirm({
            title: "Roll Back to Here",
            message: tx(
              "This message and the ones after it are removed, and the files the agent changed since go back to how they were before it was sent. The message returns to the composer.",
            ),
            ok: "Roll Back",
            icon: "warning",
          }))
        )
          return;
        await rollBackTo(task.id, target.turn, prompt.text, prompt.images ?? []);
      });
    },
  },
  {
    id: "agents.quoteReply",
    title: "Quote Reply",
    category: "Agents",
    icon: "quote",
    hidden: true,
    run: ({ arg }) => {
      const target = arg as { task: string; text: string } | undefined;
      if (!target || typeof target.text !== "string" || !target.text.trim()) return;
      const task = useAgents.getState().tasks.get(target.task);
      if (task && task.status !== "archived") quoteInComposer(task.id, target.text);
    },
  },
  {
    id: "agents.regenerateReply",
    title: "Regenerate Response",
    category: "Agents",
    icon: "refresh",
    hidden: true,
    run: ({ arg }) => {
      const resolved = resolveReply(arg);
      if (!resolved?.operations.regenerate) return;
      const { task, reply } = resolved;
      return runReplyOperation(task.id, "Couldn't regenerate the response", () =>
        rerunFrom(task.id, reply.turn, reply.prompt.text, reply.prompt.images ?? [], {
          title: "Regenerate Response",
        }),
      );
    },
  },
  {
    id: "agents.forkReply",
    title: "Fork Conversation from Here",
    category: "Agents",
    icon: "branch",
    hidden: true,
    run: ({ arg }) => {
      const resolved = resolveReply(arg);
      if (!resolved?.operations.fork) return;
      const { task, reply } = resolved;
      return runReplyOperation(task.id, "Couldn't fork the task", () => forkTask(task.id, reply.turn + 1));
    },
  },
];
