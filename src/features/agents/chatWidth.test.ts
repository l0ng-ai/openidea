import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearChatWidth,
  defaultChatWidth,
  resolveChatWidth,
  setChatWidth,
  setDefaultChatWidth,
  trackChatWidthsElsewhere,
  useChatWidths,
  type ChatWidths,
} from "./chatWidth";

const KEY = "openidea.agents.chatWidth.v1";
const widthOf = (id: string, createdMs: number | null, fit = false) =>
  resolveChatWidth(useChatWidths.getState(), { id, createdMs }, fit);
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "null") as ChatWidths | null;

beforeEach(() => {
  localStorage.clear();
  useChatWidths.setState({ byTask: {}, defaults: [] });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const chooseAt = (ms: number, id: string, width: "normal" | "wide" | "full") => {
  vi.setSystemTime(ms);
  setChatWidth(id, width);
};

it("follows the setting until a width was chosen, and in chats older than the first choice", () => {
  expect(widthOf("a", 50)).toBe("normal");
  expect(widthOf("a", 50, true)).toBe("full");
  chooseAt(100, "b", "wide");
  expect(widthOf("a", 50)).toBe("normal");
  expect(widthOf("a", 50, true)).toBe("full");
  expect(widthOf("a", null, true)).toBe("full");
});

it("keeps in each chat the default it was created under", () => {
  chooseAt(100, "a", "wide");
  chooseAt(200, "a", "full");
  chooseAt(300, "b", "normal");
  expect(widthOf("a", 50)).toBe("full");
  expect(widthOf("between", 150)).toBe("wide");
  expect(widthOf("later", 200)).toBe("full");
  expect(widthOf("newest", 301, true)).toBe("normal");
});

it("records the default only when it changes", () => {
  chooseAt(100, "a", "wide");
  chooseAt(200, "b", "wide");
  expect(stored()?.defaults).toEqual([{ width: "wide", sinceMs: 100 }]);
  expect(stored()?.byTask).toEqual({ a: "wide", b: "wide" });
});

it("sets the default alone, for the next chat", () => {
  expect(defaultChatWidth(useChatWidths.getState(), false)).toBe("normal");
  expect(defaultChatWidth(useChatWidths.getState(), true)).toBe("full");
  vi.setSystemTime(100);
  setDefaultChatWidth("wide");
  expect(stored()).toEqual({ byTask: {}, defaults: [{ width: "wide", sinceMs: 100 }] });
  expect(defaultChatWidth(useChatWidths.getState(), true)).toBe("wide");
  expect(widthOf("older", 50)).toBe("normal");
  expect(widthOf("next", 101)).toBe("wide");
});

it("restores the saved widths after a restart and drops damaged ones", async () => {
  localStorage.setItem(
    KEY,
    JSON.stringify({
      byTask: { a: "wide", b: "huge" },
      defaults: [{ width: "full", sinceMs: 100 }, null, { width: "wide" }, { width: "x", sinceMs: 1 }],
    }),
  );
  vi.resetModules();
  const fresh = await import("./chatWidth");
  expect(fresh.useChatWidths.getState()).toEqual({
    byTask: { a: "wide" },
    defaults: [{ width: "full", sinceMs: 100 }],
  });
  localStorage.setItem(KEY, "{not json");
  vi.resetModules();
  expect((await import("./chatWidth")).useChatWidths.getState()).toEqual({ byTask: {}, defaults: [] });
});

it("forgets a deleted chat but keeps the default it set", () => {
  chooseAt(100, "a", "wide");
  clearChatWidth("a");
  expect(stored()).toEqual({ byTask: {}, defaults: [{ width: "wide", sinceMs: 100 }] });
  expect(widthOf("new", 150)).toBe("wide");
});

it("follows and keeps what another window chose", () => {
  const stop = trackChatWidthsElsewhere();
  localStorage.setItem(KEY, JSON.stringify({ byTask: { a: "full" }, defaults: [{ width: "full", sinceMs: 10 }] }));
  window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  expect(widthOf("a", 1)).toBe("full");
  stop();
  localStorage.setItem(KEY, JSON.stringify({ byTask: { a: "full", c: "wide" }, defaults: [] }));
  chooseAt(100, "b", "wide");
  expect(stored()?.byTask).toEqual({ a: "full", b: "wide", c: "wide" });
});

it("keeps a choice for the session when storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("denied");
  });
  chooseAt(100, "a", "wide");
  chooseAt(200, "b", "full");
  expect(widthOf("a", 1)).toBe("wide");
  expect(widthOf("b", 1)).toBe("full");
});
