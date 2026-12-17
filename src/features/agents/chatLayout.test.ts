import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SETTINGS } from "@/platform/agentSettings";
import { chatLayoutStyle, chatRowLayoutKey, chatSpacingMetrics } from "./chatLayout";

const defaults = {
  chatLineHeight: DEFAULT_AGENT_SETTINGS.chatLineHeight,
  chatSpacing: DEFAULT_AGENT_SETTINGS.chatSpacing,
};

describe("chatSpacingMetrics", () => {
  it("matches the stylesheet fallbacks at the default spacing", () => {
    expect(chatSpacingMetrics(DEFAULT_AGENT_SETTINGS.chatSpacing)).toEqual({
      rowGap: 12,
      processGap: 8,
      blockGap: 8,
      listGap: 0,
      streamPadding: 12,
      bubblePaddingY: 6,
      bubblePaddingX: 10,
      codePaddingY: 8,
      codePaddingX: 10,
      headGap: 4,
      agentGap: 4,
    });
  });

  it("grows every metric with the spacing", () => {
    const values = [4, 8, 12, 16, 20, 28, 40];
    const metrics = values.map(chatSpacingMetrics);
    const keys = Object.keys(metrics[0]!) as (keyof ReturnType<typeof chatSpacingMetrics>)[];
    for (const key of keys) {
      for (let i = 1; i < metrics.length; i++) {
        expect(metrics[i]![key], `${key} at ${values[i]}`).toBeGreaterThanOrEqual(metrics[i - 1]![key]);
      }
    }
    expect(metrics.map((m) => m.rowGap)).toEqual(values);
    expect(metrics.map((m) => m.streamPadding)).toEqual(values);
    expect(metrics.map((m) => m.listGap)).toEqual([0, 0, 0, 1, 2, 4, 7]);
  });
});

describe("chatLayoutStyle", () => {
  it("emits nothing for the defaults, so the stylesheet fallbacks keep today's layout", () => {
    expect(chatLayoutStyle(defaults)).toEqual({});
  });

  it("emits line height and spacing variables for non-default values", () => {
    const style = chatLayoutStyle({ chatLineHeight: 1.7, chatSpacing: 20 });
    expect(style).toEqual({
      "--agent-chat-line-height": "1.7",
      "--agent-chat-line-height-phone": "1.85",
      "--agent-chat-row-gap": "20px",
      "--agent-chat-process-gap": "12px",
      "--agent-chat-block-gap": "12px",
      "--agent-chat-list-gap": "2px",
      "--agent-chat-stream-padding": "20px",
      "--agent-chat-bubble-padding-y": "10px",
      "--agent-chat-bubble-padding-x": "14px",
      "--agent-chat-code-padding-y": "12px",
      "--agent-chat-code-padding-x": "14px",
      "--agent-chat-head-gap": "6px",
      "--agent-chat-agent-gap": "6px",
    });
  });

  it("keeps phones 0.15 taller than desktop, so raising the line height never tightens phone text", () => {
    const phone = (chatLineHeight: number) => {
      const style = chatLayoutStyle({ ...defaults, chatLineHeight }) as unknown as Record<string, string>;
      return Number(style["--agent-chat-line-height-phone"] ?? 1.55);
    };
    expect(phone(1.4)).toBe(1.55);
    expect(phone(1.45)).toBe(1.6);
    expect(phone(1.7)).toBe(1.85);
    expect(phone(2.2)).toBe(2.35);
    expect(phone(1.45)).toBeGreaterThan(phone(1.4));
  });
});

describe("chatRowLayoutKey", () => {
  it("changes with every setting that can alter a row's laid-out height", () => {
    const base = chatRowLayoutKey({ ...defaults, fitWindowWidth: false });
    expect(chatRowLayoutKey({ ...defaults, fitWindowWidth: false })).toBe(base);
    expect(chatRowLayoutKey({ ...defaults, fitWindowWidth: true })).not.toBe(base);
    expect(chatRowLayoutKey({ ...defaults, fitWindowWidth: false, chatLineHeight: 1.8 })).not.toBe(base);
    expect(chatRowLayoutKey({ ...defaults, fitWindowWidth: false, chatSpacing: 20 })).not.toBe(base);
  });
});
