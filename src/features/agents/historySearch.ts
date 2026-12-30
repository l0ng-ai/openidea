/** Layer 2 conversation-history search hook, deep-link jump state, and snippet highlight helpers. */
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type {
  AgentHistorySearchResult,
  AgentSearchHighlight,
  AgentSearchHit,
  AgentSearchHitKind,
  AgentSearchTaskResult,
  RequestId,
} from "@/bindings";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { openTask } from "./store";

const SEARCH_DEBOUNCE_MS = 120;
const INDEXING_RETRY_MS = 700;
const DEFAULT_LIMIT = 30;
/** Matches CJK Unified Ideographs, Hiragana, Katakana, or Hangul syllables (WebKit-safe, no lookbehind). */
const HAS_CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export interface ConversationJump {
  task: string;
  subagent: string | null;
  entryIndex: number;
  findQuery: string;
  seq: number;
}

interface ConversationJumpStore {
  jump: ConversationJump | null;
  lastQueryByTask: Record<string, string>;
}

export const useConversationJump = create<ConversationJumpStore>(() => ({
  jump: null,
  lastQueryByTask: {},
}));

let nextJumpSeq = 1;

/** Records a pending entry jump without opening the task (for hosts that own navigation, e.g. phone stack). */
export function setConversationJump(
  taskId: string,
  hit: Pick<AgentSearchHit, "subagentId" | "entryIndex">,
  plainQuery: string,
) {
  const seq = nextJumpSeq++;
  const findQuery = plainQuery.trim();
  useConversationJump.setState((s) => ({
    jump: {
      task: taskId,
      subagent: hit.subagentId ?? null,
      entryIndex: hit.entryIndex,
      findQuery,
      seq,
    },
    lastQueryByTask: findQuery ? { ...s.lastQueryByTask, [taskId]: findQuery } : s.lastQueryByTask,
  }));
}

/** Opens `taskId` and navigates straight to the matched conversation entry (including inside a subagent). */
export function jumpToHistoryHit(
  taskId: string,
  hit: Pick<AgentSearchHit, "subagentId" | "entryIndex">,
  plainQuery: string,
  options: { focus?: boolean } = {},
) {
  setConversationJump(taskId, hit, plainQuery);
  openTask(taskId, options);
}

export function clearConversationJump(seq: number) {
  useConversationJump.setState((s) => (s.jump?.seq === seq ? { jump: null } : s));
}

/** Converts UTF-16 `[start, end)` highlight spans into character indices for `<HighlightedText>`. */
export function highlightRangesToIndices(highlights: readonly AgentSearchHighlight[]): number[] {
  const out: number[] = [];
  for (const { start, end } of highlights) {
    for (let i = start; i < end; i++) out.push(i);
  }
  return out;
}

/** Short localized catalog key for a matched conversation entry kind. */
export function hitKindLabel(kind: AgentSearchHitKind): string {
  switch (kind) {
    case "user":
      return "You";
    case "agent":
      return "Agent";
    case "subagent":
      return "Subagent";
    case "tool":
      return "Tool";
    case "thought":
      return "Thought";
    case "plan":
      return "Plan";
    case "question":
      return "Question";
  }
}

export function shouldRunHistorySearch(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  return trimmed.length >= 2 || trimmed.includes(":") || HAS_CJK.test(trimmed);
}

export interface HistorySearchBackend {
  search: (
    request: RequestId,
    query: string,
    includeTools: boolean,
    limit: number,
  ) => Promise<AgentHistorySearchResult>;
  cancel: (request: RequestId) => void;
}

const defaultBackend: HistorySearchBackend = {
  search: (request, query, includeTools, limit) => {
    if (typeof commands.agentSearchHistory !== "function") {
      return Promise.resolve({ results: [], indexing: false, plainQuery: query });
    }
    return call(commands.agentSearchHistory(request, query, includeTools, limit));
  },
  cancel: (request) => {
    if (typeof commands.cancelRequest === "function") {
      void commands.cancelRequest(request).catch(() => undefined);
    }
  },
};

export interface HistorySearchState {
  results: AgentSearchTaskResult[];
  indexing: boolean;
  plainQuery: string;
  searching: boolean;
}

const EMPTY_HISTORY: HistorySearchState = {
  results: [],
  indexing: false,
  plainQuery: "",
  searching: false,
};

/**
 * Debounced, cancellable Layer 2 full-text search across persisted conversation history.
 * Never blocks Layer 1 task-title filtering; automatically soft-refreshes while background
 * indexing is still committing chunks.
 */
export function useHistorySearch(
  query: string,
  includeTools: boolean,
  enabled = true,
  backend: HistorySearchBackend = defaultBackend,
): HistorySearchState {
  const [state, setState] = useState<HistorySearchState>(EMPTY_HISTORY);
  const activeReqRef = useRef<RequestId | null>(null);
  const trimmed = query.trim();
  const active = enabled && shouldRunHistorySearch(trimmed);

  useEffect(() => {
    if (!active) {
      if (activeReqRef.current != null) {
        backend.cancel(activeReqRef.current);
        activeReqRef.current = null;
      }
      return;
    }

    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;

    const runQuery = () => {
      if (disposed) return;
      if (activeReqRef.current != null) {
        backend.cancel(activeReqRef.current);
      }
      const req = nextRequestId();
      activeReqRef.current = req;
      setState((prev) => ({ ...prev, searching: true }));
      backend
        .search(req, trimmed, includeTools, DEFAULT_LIMIT)
        .then((res) => {
          if (disposed || activeReqRef.current !== req) return;
          activeReqRef.current = null;
          setState({
            results: res.results,
            indexing: res.indexing,
            plainQuery: res.plainQuery,
            searching: false,
          });
          if (res.indexing && retryCount < 6) {
            retryCount++;
            retryTimer = setTimeout(runQuery, INDEXING_RETRY_MS);
          }
        })
        .catch((err) => {
          if (disposed || activeReqRef.current !== req) return;
          activeReqRef.current = null;
          if (isCancelled(err)) return;
          setState((prev) => ({ ...prev, searching: false, indexing: false }));
        });
    };

    const debounceTimer = setTimeout(runQuery, SEARCH_DEBOUNCE_MS);
    return () => {
      disposed = true;
      clearTimeout(debounceTimer);
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (activeReqRef.current != null) {
        backend.cancel(activeReqRef.current);
        activeReqRef.current = null;
      }
    };
  }, [active, trimmed, includeTools, backend]);

  return active ? state : EMPTY_HISTORY;
}
