import { describe, expect, it } from "vitest";
import {
  CONVERSATION_FIT_SNAP,
  CONVERSATION_HANDLE_GAP,
  CONVERSATION_HANDLE_HIT,
  CONVERSATION_WIDTH_LIMITS,
  CONVERSATION_WIDTH_STEP,
  DEFAULT_CONVERSATION_WIDTH,
  clampConversationWidth,
  conversationColumnGeometry,
  conversationColumnWidth,
  conversationPaneMetrics,
  conversationWidthCanResize,
  conversationWidthHandleGeometry,
  minimumConversationWidth,
  resetConversationWidth,
  resizeConversationFromPointer,
  stepConversationWidth,
  type ConversationPaneMetrics,
  type ConversationWidthState,
} from "./conversationWidth";

const pane = (overrides: Partial<ConversationPaneMetrics> = {}): ConversationPaneMetrics => ({
  paneWidth: 1048,
  available: 1000,
  paddingLeft: 12,
  paddingRight: 36,
  navSize: 24,
  ...overrides,
});

describe("conversation width", () => {
  it("clamps, rounds and falls back for non-finite widths", () => {
    expect(clampConversationWidth(640.4)).toBe(640);
    expect(clampConversationWidth(640.6)).toBe(641);
    expect(clampConversationWidth(10)).toBe(CONVERSATION_WIDTH_LIMITS.min);
    expect(clampConversationWidth(99999)).toBe(CONVERSATION_WIDTH_LIMITS.max);
    expect(clampConversationWidth(Number.NaN)).toBe(DEFAULT_CONVERSATION_WIDTH);
    expect(clampConversationWidth(Number.POSITIVE_INFINITY)).toBe(DEFAULT_CONVERSATION_WIDTH);
  });

  it("uses the pane width while fitted and never exceeds the pane otherwise", () => {
    expect(conversationColumnWidth({ width: 640, fit: false }, 1000)).toBe(640);
    expect(conversationColumnWidth({ width: 1200, fit: false }, 1000)).toBe(1000);
    expect(conversationColumnWidth({ width: 640, fit: true }, 1000)).toBe(1000);
    expect(conversationColumnWidth({ width: 640, fit: true }, 0)).toBe(0);
    expect(conversationColumnWidth({ width: 640, fit: false }, -5)).toBe(0);
  });

  it("resizes from either edge by twice the pointer travel and snaps to fit at the pane width", () => {
    const start = { startX: 500, startWidth: 700, available: 1000 };
    expect(resizeConversationFromPointer({ ...start, side: "right", clientX: 550 })).toEqual({
      width: 800,
      fit: false,
    });
    expect(resizeConversationFromPointer({ ...start, side: "left", clientX: 450 })).toEqual({
      width: 800,
      fit: false,
    });
    expect(resizeConversationFromPointer({ ...start, side: "right", clientX: 450 })).toEqual({
      width: 600,
      fit: false,
    });
    expect(resizeConversationFromPointer({ ...start, side: "left", clientX: 550 })).toEqual({
      width: 600,
      fit: false,
    });
    expect(
      resizeConversationFromPointer({
        ...start,
        side: "right",
        clientX: 500 + (1000 - CONVERSATION_FIT_SNAP) / 2,
      }),
    ).toEqual({ width: 1000, fit: true });
    expect(resizeConversationFromPointer({ ...start, side: "right", clientX: 2000 })).toEqual({
      width: 1000,
      fit: true,
    });
  });

  it("clamps drags to the minimum width and lets a drag inward leave the fitted state", () => {
    expect(
      resizeConversationFromPointer({ side: "right", startX: 0, clientX: -1000, startWidth: 700, available: 1000 }),
    ).toEqual({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
    expect(
      resizeConversationFromPointer({ side: "left", startX: 0, clientX: 1000, startWidth: 700, available: 1000 }),
    ).toEqual({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
    expect(
      resizeConversationFromPointer({ side: "right", startX: 0, clientX: -40, startWidth: 1000, available: 1000 }),
    ).toEqual({ width: 920, fit: false });
    expect(
      resizeConversationFromPointer({ side: "left", startX: 0, clientX: 40, startWidth: 1000, available: 1000 }),
    ).toEqual({ width: 920, fit: false });
  });

  it("stays fitted when the pane is narrower than the usual minimum", () => {
    expect(
      resizeConversationFromPointer({ side: "right", startX: 0, clientX: -100, startWidth: 300, available: 300 }),
    ).toEqual({ width: 300, fit: true });
    expect(
      resizeConversationFromPointer({ side: "right", startX: 0, clientX: 0, startWidth: 300, available: 300 }),
    ).toEqual({ width: 300, fit: true });
  });

  it("steps outward on the matching arrow key and ignores outward steps while fitted", () => {
    const custom: ConversationWidthState = { width: 700, fit: false };
    expect(stepConversationWidth(custom, "right", "ArrowRight", 1000)).toEqual({
      width: 700 + CONVERSATION_WIDTH_STEP,
      fit: false,
    });
    expect(stepConversationWidth(custom, "left", "ArrowLeft", 1000)).toEqual({
      width: 700 + CONVERSATION_WIDTH_STEP,
      fit: false,
    });
    expect(stepConversationWidth(custom, "right", "ArrowLeft", 1000)).toEqual({
      width: 700 - CONVERSATION_WIDTH_STEP,
      fit: false,
    });
    expect(stepConversationWidth(custom, "left", "ArrowRight", 1000)).toEqual({
      width: 700 - CONVERSATION_WIDTH_STEP,
      fit: false,
    });
    const fitted: ConversationWidthState = { width: 1000, fit: true };
    expect(stepConversationWidth(fitted, "right", "ArrowRight", 1000)).toBe(fitted);
    expect(stepConversationWidth(fitted, "left", "ArrowLeft", 1000)).toBe(fitted);
    expect(stepConversationWidth(fitted, "right", "ArrowLeft", 1000)).toEqual({
      width: 1000 - CONVERSATION_WIDTH_STEP,
      fit: false,
    });
    expect(
      stepConversationWidth({ width: 1000 - CONVERSATION_WIDTH_STEP, fit: false }, "left", "ArrowLeft", 1000),
    ).toEqual({ width: 1000, fit: true });
    expect(stepConversationWidth({ width: 320, fit: false }, "right", "ArrowLeft", 1000)).toEqual({
      width: 320,
      fit: false,
    });
  });

  it("offers minimum and default reset states and hides handles when the pane cannot shrink", () => {
    expect(minimumConversationWidth()).toEqual({ width: CONVERSATION_WIDTH_LIMITS.min, fit: false });
    expect(resetConversationWidth()).toEqual({ width: DEFAULT_CONVERSATION_WIDTH, fit: false });
    expect(conversationWidthCanResize(CONVERSATION_WIDTH_LIMITS.min)).toBe(false);
    expect(conversationWidthCanResize(CONVERSATION_WIDTH_LIMITS.min + 1)).toBe(true);
  });

  it("reads pane metrics from computed style and falls back to the padding difference for the nav gutter", () => {
    const stream = { clientWidth: 1048 };
    expect(
      conversationPaneMetrics(stream, {
        paddingLeft: "12px",
        paddingRight: "36px",
        getPropertyValue: () => "24px",
      }),
    ).toEqual(pane());
    expect(
      conversationPaneMetrics(stream, {
        paddingLeft: "12px",
        paddingRight: "36px",
        getPropertyValue: () => "",
      }),
    ).toEqual(pane());
    expect(
      conversationPaneMetrics(
        { clientWidth: 20 },
        {
          paddingLeft: "12px",
          paddingRight: "36px",
          getPropertyValue: () => "",
        },
      ),
    ).toEqual({ paneWidth: 20, available: 0, paddingLeft: 12, paddingRight: 36, navSize: 24 });
    expect(
      conversationPaneMetrics(
        { clientWidth: 1024 },
        {
          paddingLeft: "12px",
          paddingRight: "36px",
          getPropertyValue: () => "",
        },
      ),
    ).toEqual({ paneWidth: 1024, available: 976, paddingLeft: 12, paddingRight: 36, navSize: 24 });
  });

  it("places the column where the stream's centred-then-pinned row margins put it", () => {
    expect(conversationColumnGeometry({ width: 600, fit: false }, pane())).toEqual({
      width: 600,
      left: 12 + (1000 - 600 - 24) / 2 + 24,
      right: 12 + 1000 - (1000 - 600 - 24) / 2,
    });
    expect(conversationColumnGeometry({ width: 900, fit: false }, pane())).toEqual({
      width: 900,
      left: 12 + 1000 - 900 - (1000 - 900 - 24) / 2,
      right: 12 + 1000 - (1000 - 900 - 24) / 2,
    });
    expect(conversationColumnGeometry({ width: 1000, fit: true }, pane())).toEqual({
      width: 1000,
      left: 12,
      right: 1012,
    });
    expect(conversationColumnGeometry({ width: 990, fit: false }, pane())).toEqual({
      width: 990,
      left: 22,
      right: 1012,
    });
  });

  it("offsets the handle strips from the column text and pulls them in near the pane edges", () => {
    const metrics = pane();
    const centered = conversationColumnGeometry({ width: 600, fit: false }, metrics);
    expect(centered).toEqual({ width: 600, left: 224, right: 824 });
    expect(conversationWidthHandleGeometry(centered, metrics)).toEqual({
      left: centered.left - CONVERSATION_HANDLE_HIT - CONVERSATION_HANDLE_GAP,
      right: centered.right + CONVERSATION_HANDLE_GAP,
    });
    // Fitted rows span the whole content box, so both strips sit against the column edges.
    const fitted = conversationColumnGeometry({ width: 1000, fit: true }, metrics);
    expect(conversationWidthHandleGeometry(fitted, metrics)).toEqual({ left: 0, right: 1000 });
    // Pinned to the right content edge: the right strip stays inside the column, the left keeps its gap.
    const pinned = conversationColumnGeometry({ width: 990, fit: false }, metrics);
    expect(conversationWidthHandleGeometry(pinned, metrics)).toEqual({
      left: pinned.left - CONVERSATION_HANDLE_HIT - CONVERSATION_HANDLE_GAP,
      right: pinned.right - CONVERSATION_HANDLE_HIT,
    });
    // With only a small left gutter the strip clamps to the pane edge instead of going negative.
    const nearFit = conversationColumnGeometry({ width: 995, fit: false }, metrics);
    expect(nearFit.left).toBe(17);
    expect(conversationWidthHandleGeometry(nearFit, metrics)).toEqual({ left: 0, right: 1000 });
  });
});
