/** Search in past conversations: the query behind "In Conversations", and jumping to a message it found. */
import { useEffect, useState } from "react";
import { create } from "zustand";
import type {
  AgentHistorySearchResult,
  AgentSearchHighlight,
  AgentSearchHit,
  AgentSearchHitKind,
  AgentTaskSearchResult,
} from "@/bindings";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { openTask } from "./store";

const DEBOUNCE_MS = 150;
/** While conversations are still being indexed, the search runs again after this. */
const INDEXING_RETRY_MS = 700;
const TASK_LIMIT = 30;
const TASK_HIT_LIMIT = 50;
/** One letter matches nearly everything, but one CJK character can be a word. */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export const isSearchQueryActive = (query: string): boolean => {
  const text = query.trim();
  return text.length > 1 || CJK.test(text);
};

interface ConversationJump {
  task: string;
  subagent: string | null;
  entryIndex: number;
  seq: number;
}

/** The message to show once its conversation is open, and per task the query for Find in Conversation. */
export const useConversationJump = create<{ jump: ConversationJump | null; queries: Record<string, string> }>(() => ({
  jump: null,
  queries: {},
}));

let lastJump = 0;

/** For a host that opens the task itself, like the phone's page stack. */
export function setConversationJump(task: string, hit: AgentSearchHit, query: string) {
  const jump = { task, subagent: hit.subagentId, entryIndex: hit.entryIndex, seq: ++lastJump };
  useConversationJump.setState((s) => ({ jump, queries: { ...s.queries, [task]: query.trim() } }));
}

export function jumpToHistoryHit(task: string, hit: AgentSearchHit, query: string, options: { focus?: boolean } = {}) {
  setConversationJump(task, hit, query);
  openTask(task, options);
}

export function clearConversationJump(seq: number) {
  useConversationJump.setState((s) => (s.jump?.seq === seq ? { jump: null } : s));
}

/** The highlighted characters as `HighlightedText` takes them. */
export const highlightRangesToIndices = (highlights: readonly AgentSearchHighlight[]): number[] =>
  highlights.flatMap(({ start, end }) => Array.from({ length: end - start }, (_, i) => start + i));

export const hitKindLabel = (kind: AgentSearchHitKind): string => (kind === "user" ? "You" : "Agent");

const EMPTY: AgentHistorySearchResult = { results: [], indexing: false };

/** The tasks whose messages match `query`. The last results stay while a changed query runs. */
export function useHistorySearch(query: string, enabled: boolean): AgentHistorySearchResult {
  const [found, setFound] = useState(EMPTY);
  const text = query.trim();
  const active = enabled && (text.length > 1 || CJK.test(text));

  useEffect(() => {
    if (!active) return;
    let request: number | null = null;
    let disposed = false;
    const search = async () => {
      request = nextRequestId();
      try {
        const next = await call(commands.agentSearchHistory(request, text, TASK_LIMIT));
        if (disposed) return;
        setFound(next);
        if (next.indexing) timer = setTimeout(() => void search(), INDEXING_RETRY_MS);
      } catch (error) {
        if (disposed || isCancelled(error)) return;
        console.warn("searching conversations failed", error);
        setFound(EMPTY);
      } finally {
        request = null;
      }
    };
    let timer = setTimeout(() => void search(), DEBOUNCE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (request !== null) void commands.cancelRequest(request).catch(() => {});
    };
  }, [active, text]);

  return active ? found : EMPTY;
}

export interface TaskSearchState extends AgentTaskSearchResult {
  /** Trimmed query that produced the current hits (empty while stale or inactive). */
  settledQuery: string;
}

const EMPTY_TASK: TaskSearchState = { matchCount: 0, hits: [], indexing: false, settledQuery: "" };

/** Ranked messages matching `query` inside one task and its subagents. */
export function useTaskSearch(taskId: string | undefined, query: string, enabled: boolean): TaskSearchState {
  const [found, setFound] = useState<TaskSearchState>(EMPTY_TASK);
  const text = query.trim();
  const active = enabled && Boolean(taskId) && isSearchQueryActive(text);

  useEffect(() => {
    if (!active || !taskId || typeof commands.agentSearchTask !== "function") return;
    let request: number | null = null;
    let disposed = false;
    const search = async () => {
      request = nextRequestId();
      try {
        const next = await call(commands.agentSearchTask(request, taskId, text, TASK_HIT_LIMIT));
        if (disposed) return;
        setFound({ ...next, settledQuery: text });
        if (next.indexing) timer = setTimeout(() => void search(), INDEXING_RETRY_MS);
      } catch (error) {
        if (disposed || isCancelled(error)) return;
        setFound({ ...EMPTY_TASK, settledQuery: text });
      } finally {
        request = null;
      }
    };
    let timer = setTimeout(() => void search(), DEBOUNCE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (request !== null) void commands.cancelRequest(request).catch(() => {});
    };
  }, [active, taskId, text]);

  return active ? found : EMPTY_TASK;
}
