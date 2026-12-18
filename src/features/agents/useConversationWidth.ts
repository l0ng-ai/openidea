/** Conversation column width preference with a live preview while a handle is dragged. */
import { useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { DEFAULT_AGENT_SETTINGS, useAgentSettings } from "@/platform/agentSettings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { clampConversationWidth, DEFAULT_CONVERSATION_WIDTH, type ConversationWidthState } from "./conversationWidth";

/** localStorage key of the custom column width, remembered across sessions like the side tabs width. */
export const CONVERSATION_WIDTH_STORAGE_KEY = "openidea.agents.conversationWidth";

/** The remembered custom width, clamped; the default when unset or unreadable. */
export function loadConversationWidth(): number {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CONVERSATION_WIDTH_STORAGE_KEY) ?? "null");
    return typeof value === "number" && Number.isFinite(value)
      ? clampConversationWidth(value)
      : DEFAULT_CONVERSATION_WIDTH;
  } catch {
    return DEFAULT_CONVERSATION_WIDTH;
  }
}

const useConversationWidthStore = create<{ width: number }>(() => ({ width: loadConversationWidth() }));

/** The persisted custom width; changes on commit, not while a handle is dragged. */
export function useRememberedConversationWidth(): number {
  return useConversationWidthStore((state) => state.width);
}

/** Remember the custom width for this client, for every mounted session. */
export function rememberConversationWidth(width: number): void {
  const clamped = clampConversationWidth(width);
  useConversationWidthStore.setState({ width: clamped });
  try {
    localStorage.setItem(CONVERSATION_WIDTH_STORAGE_KEY, JSON.stringify(clamped));
  } catch {
    // Storage unavailable: the width lasts for this session.
  }
}

export interface ConversationWidthController {
  width: number;
  fit: boolean;
  preview: (next: ConversationWidthState) => void;
  cancelPreview: () => void;
  commit: (next: ConversationWidthState) => void;
}

export function useConversationWidth(): ConversationWidthController {
  const { fitWindowWidth } = useAgentSettings();
  const storedWidth = useConversationWidthStore((state) => state.width);
  const [previewState, setPreviewState] = useState<ConversationWidthState | null>(null);
  const saveSeq = useRef(0);
  const saveChain = useRef(Promise.resolve());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const preview = useCallback((next: ConversationWidthState) => {
    saveSeq.current += 1;
    setPreviewState(next);
  }, []);

  const cancelPreview = useCallback(() => {
    saveSeq.current += 1;
    setPreviewState(null);
  }, []);

  const commit = useCallback((next: ConversationWidthState) => {
    const target = { width: clampConversationWidth(next.width), fit: next.fit };
    const token = ++saveSeq.current;
    setPreviewState(target);
    saveChain.current = saveChain.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const agents = useProject.getState().settings?.agents;
          const currentFit = agents?.fitWindowWidth ?? DEFAULT_AGENT_SETTINGS.fitWindowWidth;
          if (target.fit !== currentFit) {
            const settings = await call(
              commands.settingsSet("global", "agents.fitWindowWidth", JSON.stringify(target.fit)),
            );
            if (!target.fit) rememberConversationWidth(target.width);
            useProject.setState({ settings });
          } else if (!target.fit) {
            rememberConversationWidth(target.width);
          }
        } catch (error) {
          notifications().notify({
            level: "error",
            title: tx("Cannot save conversation width"),
            body: error instanceof Error ? error.message : String(error),
          });
        } finally {
          if (mounted.current && saveSeq.current === token) setPreviewState(null);
        }
      });
  }, []);

  return {
    width: previewState?.width ?? storedWidth,
    fit: previewState?.fit ?? fitWindowWidth,
    preview,
    cancelPreview,
    commit,
  };
}
