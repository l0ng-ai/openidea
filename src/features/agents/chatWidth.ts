/** Column width of each chat: chosen in the chat's header, the last choice being the default for new chats. */
import { create } from "zustand";
import type { AgentTask } from "@/bindings";
import { useAgentSettings } from "@/platform/agentSettings";
import { load, save } from "./storePersistence";

export type ChatWidth = "normal" | "wide" | "full";

const WIDTHS: readonly unknown[] = ["normal", "wide", "full"] satisfies ChatWidth[];
const STORAGE_KEY = "openidea.agents.chatWidth.v1";

export interface ChatWidths {
  /** Widths chosen in a chat, by task id. */
  byTask: Record<string, ChatWidth>;
  /**
   * Every change of the default, oldest first. A chat keeps the default it was created under, so
   * dropping an entry would change the width of the chats created while it applied.
   */
  defaults: { width: ChatWidth; sinceMs: number }[];
}

const isWidth = (value: unknown): value is ChatWidth => WIDTHS.includes(value);

/** What this computer saved; `null` when there is nothing, or storage is unavailable. */
function saved(): ChatWidths | null {
  const raw = load<Partial<ChatWidths> | null>(STORAGE_KEY, null);
  if (!raw || typeof raw !== "object") return null;
  const byTask = raw.byTask && typeof raw.byTask === "object" ? raw.byTask : {};
  const defaults = Array.isArray(raw.defaults) ? raw.defaults : [];
  return {
    byTask: Object.fromEntries(Object.entries(byTask).filter(([, width]) => isWidth(width))),
    defaults: defaults.filter((d) => isWidth(d?.width) && typeof d.sinceMs === "number"),
  };
}

const EMPTY: ChatWidths = { byTask: {}, defaults: [] };

export const useChatWidths = create<ChatWidths>(() => saved() ?? EMPTY);

/** Changes the widths on top of what another window may have saved meanwhile. */
function update(change: (widths: ChatWidths) => ChatWidths) {
  const next = change(saved() ?? useChatWidths.getState());
  useChatWidths.setState(next);
  save(STORAGE_KEY, next);
}

/** The width a chat created now would get. */
export function defaultChatWidth({ defaults }: ChatWidths, fitWindowWidth: boolean): ChatWidth {
  return defaults.at(-1)?.width ?? (fitWindowWidth ? "full" : "normal");
}

export function useDefaultChatWidth(): ChatWidth {
  const { fitWindowWidth } = useAgentSettings();
  return useChatWidths((widths) => defaultChatWidth(widths, fitWindowWidth));
}

/** The chat's own width, else the default when it was created, else the setting. */
export function resolveChatWidth(
  { byTask, defaults }: ChatWidths,
  task: Pick<AgentTask, "id" | "createdMs">,
  fitWindowWidth: boolean,
): ChatWidth {
  const own = byTask[task.id];
  if (own) return own;
  const created = task.createdMs;
  if (created !== null) {
    for (let i = defaults.length - 1; i >= 0; i--) {
      if (defaults[i]!.sinceMs <= created) return defaults[i]!.width;
    }
  }
  return fitWindowWidth ? "full" : "normal";
}

export function useChatWidth(task: AgentTask | undefined): ChatWidth {
  const { fitWindowWidth } = useAgentSettings();
  return useChatWidths((widths) => resolveChatWidth(widths, task ?? { id: "", createdMs: null }, fitWindowWidth));
}

const withDefault = (defaults: ChatWidths["defaults"], width: ChatWidth) =>
  defaults.at(-1)?.width === width ? defaults : [...defaults, { width, sinceMs: Date.now() }];

/** Sets the default for chats created from now on, without changing any chat. */
export function setDefaultChatWidth(width: ChatWidth) {
  update(({ byTask, defaults }) => ({ byTask, defaults: withDefault(defaults, width) }));
}

/** Sets the width of one chat, and the default for chats created from now on. */
export function setChatWidth(taskId: string, width: ChatWidth) {
  update(({ byTask, defaults }) => ({
    byTask: { ...byTask, [taskId]: width },
    defaults: withDefault(defaults, width),
  }));
}

export function clearChatWidth(taskId: string) {
  if (!(saved() ?? useChatWidths.getState()).byTask[taskId]) return;
  update(({ byTask, defaults }) => {
    const { [taskId]: _removed, ...rest } = byTask;
    return { byTask: rest, defaults };
  });
}

export function trackChatWidthsElsewhere(): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) useChatWidths.setState(saved() ?? EMPTY);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
