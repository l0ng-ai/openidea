import { describe, expect, it } from "vitest";
import { byScore, createTextMatcher, matchText } from "../common/rank";
import { resetKeyboardLayout } from "@/platform/keyboardLayout";

describe("matchText", () => {
  it("ranks exact > prefix > substring > humps", () => {
    const exact = matchText("Order", "order")!.score;
    const prefix = matchText("OrderService", "order")!.score;
    const sub = matchText("NewOrderService", "order")!.score;
    const hump = matchText("OptimizeImports", "oi")!.score;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(sub);
    expect(sub).toBeGreaterThan(hump);
  });

  it("matches multi-word queries token by token", () => {
    const m = matchText("Optimize Imports", "imp opt");
    expect(m).not.toBeNull();
    expect(m!.indices).toEqual([0, 1, 2, 9, 10, 11]);
    expect(matchText("Optimize Imports", "imp xyz")).toBeNull();
  });

  it("a prepared matcher gives the same matches as matchText for every candidate", () => {
    const query = "imp opt";
    const match = createTextMatcher(query, { wordAligned: true });
    for (const text of ["Optimize Imports", "Imports Optimized", "Import Export", "Unrelated"])
      expect(match(text)).toEqual(matchText(text, query, { wordAligned: true }));
  });

  it("matches through the keyboard layout after the query as typed", () => {
    resetKeyboardLayout();
    try {
      for (const [key, code] of [
        ["з", "KeyP"],
        ["к", "KeyR"],
        ["щ", "KeyO"],
        ["в", "KeyD"],
      ] as const)
        window.dispatchEvent(new KeyboardEvent("keydown", { key, code }));
      const typed = matchText("зкщв", "зкщв");
      const viaLayout = matchText("prod", "зкщв");
      expect(typed).not.toBeNull();
      expect(viaLayout).not.toBeNull();
      expect(viaLayout!.indices).toEqual([0, 1, 2, 3]);
      expect(byScore([viaLayout!, typed!])[0]).toBe(typed);
    } finally {
      resetKeyboardLayout();
    }
  });

  it("byScore is stable", () => {
    const items = [
      { id: "a", score: 1 },
      { id: "b", score: 2 },
      { id: "c", score: 1 },
    ];
    expect(byScore(items).map((i) => i.id)).toEqual(["b", "a", "c"]);
  });
});
