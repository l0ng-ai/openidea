import type { AgentEntry, Conversation, IdeError } from "@/bindings";

type Reply<T> = { status: "ok"; data: T } | { status: "error"; error: IdeError };

/** `agentConversation` of a mocked IPC module, answered by its `agentEntries`. */
export const conversationOf =
  (entries: (task: string, subagent: string | null) => unknown) =>
  async (task: string, subagent: string | null): Promise<Reply<Conversation>> => {
    const reply = (await entries(task, subagent)) as Reply<AgentEntry[]>;
    return reply.status === "ok" ? { status: "ok", data: { entries: reply.data, images: [] } } : reply;
  };
