import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { CONVERSATION_WIDTH_LIMITS, DEFAULT_CONVERSATION_WIDTH } from "./conversationWidth";
import {
  CONVERSATION_WIDTH_STORAGE_KEY,
  loadConversationWidth,
  rememberConversationWidth,
  useRememberedConversationWidth,
} from "./useConversationWidth";

describe("conversation width persistence", () => {
  beforeEach(() => {
    localStorage.removeItem(CONVERSATION_WIDTH_STORAGE_KEY);
  });

  it("falls back to the default when nothing or something unreadable is stored", () => {
    expect(loadConversationWidth()).toBe(DEFAULT_CONVERSATION_WIDTH);
    localStorage.setItem(CONVERSATION_WIDTH_STORAGE_KEY, "{not json");
    expect(loadConversationWidth()).toBe(DEFAULT_CONVERSATION_WIDTH);
    localStorage.setItem(CONVERSATION_WIDTH_STORAGE_KEY, JSON.stringify("720"));
    expect(loadConversationWidth()).toBe(DEFAULT_CONVERSATION_WIDTH);
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new Error("storage disabled");
    });
    expect(loadConversationWidth()).toBe(DEFAULT_CONVERSATION_WIDTH);
    getItem.mockRestore();
  });

  it("remembers a clamped width", () => {
    rememberConversationWidth(120);
    expect(JSON.parse(localStorage.getItem(CONVERSATION_WIDTH_STORAGE_KEY) ?? "null")).toBe(
      CONVERSATION_WIDTH_LIMITS.min,
    );
    expect(loadConversationWidth()).toBe(CONVERSATION_WIDTH_LIMITS.min);
    rememberConversationWidth(1234.6);
    expect(JSON.parse(localStorage.getItem(CONVERSATION_WIDTH_STORAGE_KEY) ?? "null")).toBe(1235);
    expect(loadConversationWidth()).toBe(1235);
  });

  it("keeps the remembered width when storage cannot be written", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => rememberConversationWidth(720)).not.toThrow();
    setItem.mockRestore();
    const { result } = renderHook(() => useRememberedConversationWidth());
    expect(result.current).toBe(720);
    expect(loadConversationWidth()).toBe(DEFAULT_CONVERSATION_WIDTH);
  });
});
