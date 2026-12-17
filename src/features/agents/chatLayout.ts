/** Conversation layout settings → CSS variables on the session root (see `Session.module.css`). */
import type { CSSProperties } from "react";
import {
  DEFAULT_AGENT_CHAT_LINE_HEIGHT,
  DEFAULT_AGENT_CHAT_SPACING,
  type ResolvedAgentSettings,
} from "@/platform/agentSettings";

type ChatLayoutSettings = Pick<ResolvedAgentSettings, "chatLineHeight" | "chatSpacing">;

/** Pixel metrics a spacing setting gives the conversation; `DEFAULT_AGENT_CHAT_SPACING` matches the stylesheet fallbacks. */
export interface ChatSpacingMetrics {
  /** Between conversation rows (turns and their parts). */
  rowGap: number;
  /** Between consecutive process blocks of a turn. */
  processGap: number;
  /** Between paragraphs and blocks inside a reply. */
  blockGap: number;
  /** Between items of a list. */
  listGap: number;
  /** Around the conversation inside the stream. */
  streamPadding: number;
  bubblePaddingY: number;
  bubblePaddingX: number;
  codePaddingY: number;
  codePaddingX: number;
  /** Between a message's author/time header and its body. */
  headGap: number;
  /** Between the parts of an agent message (reply, footer). */
  agentGap: number;
}

/**
 * Spacing metrics for a base gap between messages in pixels. The gaps between messages and around
 * the stream follow it directly; paragraphs, code blocks, list items and padding scale with it.
 */
export function chatSpacingMetrics(spacing: number): ChatSpacingMetrics {
  const half = Math.round(spacing / 2);
  return {
    rowGap: spacing,
    processGap: half + 2,
    blockGap: half + 2,
    listGap: Math.max(0, Math.round((spacing - DEFAULT_AGENT_CHAT_SPACING) / 4)),
    streamPadding: spacing,
    bubblePaddingY: half,
    bubblePaddingX: half + 4,
    codePaddingY: half + 2,
    codePaddingX: half + 4,
    headGap: Math.round(spacing / 4) + 1,
    agentGap: Math.round(spacing / 4) + 1,
  };
}

/** Phones render text 0.15 taller than desktop (1.55 vs 1.4); keep that offset when the setting changes. */
const PHONE_LINE_HEIGHT_OFFSET = 0.15;

/**
 * CSS variables for the conversation layout settings. Only values that differ from the defaults
 * are emitted: the stylesheet's fallbacks are the defaults, so an untouched layout renders exactly
 * as it did before these settings existed (and the phone form factor keeps its own line height).
 */
export function chatLayoutStyle(settings: ChatLayoutSettings): CSSProperties {
  const style: Record<string, string> = {};
  const lineHeight = settings.chatLineHeight ?? DEFAULT_AGENT_CHAT_LINE_HEIGHT;
  if (lineHeight !== DEFAULT_AGENT_CHAT_LINE_HEIGHT) {
    style["--agent-chat-line-height"] = String(lineHeight);
    style["--agent-chat-line-height-phone"] = String(Math.round((lineHeight + PHONE_LINE_HEIGHT_OFFSET) * 1e4) / 1e4);
  }
  const spacing = settings.chatSpacing ?? DEFAULT_AGENT_CHAT_SPACING;
  if (spacing !== DEFAULT_AGENT_CHAT_SPACING) {
    const m = chatSpacingMetrics(spacing);
    style["--agent-chat-row-gap"] = `${m.rowGap}px`;
    style["--agent-chat-process-gap"] = `${m.processGap}px`;
    style["--agent-chat-block-gap"] = `${m.blockGap}px`;
    style["--agent-chat-list-gap"] = `${m.listGap}px`;
    style["--agent-chat-stream-padding"] = `${m.streamPadding}px`;
    style["--agent-chat-bubble-padding-y"] = `${m.bubblePaddingY}px`;
    style["--agent-chat-bubble-padding-x"] = `${m.bubblePaddingX}px`;
    style["--agent-chat-code-padding-y"] = `${m.codePaddingY}px`;
    style["--agent-chat-code-padding-x"] = `${m.codePaddingX}px`;
    style["--agent-chat-head-gap"] = `${m.headGap}px`;
    style["--agent-chat-agent-gap"] = `${m.agentGap}px`;
  }
  return style as CSSProperties;
}

/** Everything that changes a conversation row's laid-out height: fit width, line height, spacing. */
export function chatRowLayoutKey(settings: ChatLayoutSettings & { fitWindowWidth: boolean }): string {
  return [settings.fitWindowWidth, settings.chatLineHeight, settings.chatSpacing].join(":");
}
