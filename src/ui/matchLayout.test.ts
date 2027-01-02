import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetKeyboardLayout } from "@/platform/keyboardLayout";
import { createFuzzyMatcher, fuzzyMatch, fuzzyMatchHit, wordMatch } from "./match";

/** Type Russian "зкщв" on the physical P R O D keys, as a keyboard listener sees it. */
function learnProd() {
  for (const [key, code] of [
    ["з", "KeyP"],
    ["к", "KeyR"],
    ["щ", "KeyO"],
    ["в", "KeyD"],
  ] as const) {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, code }));
  }
}

beforeEach(() => resetKeyboardLayout());
afterEach(() => resetKeyboardLayout());

describe("matching typed in another keyboard layout", () => {
  it("finds Latin names through the physical keys and reports the fallback", () => {
    learnProd();
    expect(fuzzyMatch("prod", "зкщв")).toEqual([0, 1, 2, 3]);
    expect(fuzzyMatchHit("prod", "зкщв")).toEqual({ indices: [0, 1, 2, 3], layout: true });
    expect(createFuzzyMatcher("зкщв")("producer")).toEqual([0, 1, 2, 3]);
  });

  it("still matches the query as typed and keeps Latin queries unchanged", () => {
    learnProd();
    expect(fuzzyMatchHit("зкщв-prod", "зкщв")).toEqual({ indices: [0, 1, 2, 3], layout: false });
    expect(fuzzyMatch("prod", "pro")).toEqual([0, 1, 2]);
    // At least one Latin letter: no layout fallback.
    expect(fuzzyMatch("prod", "зpro")).toBeNull();
    expect(wordMatch("prod", "зкщв")).toBeNull();
    expect(fuzzyMatch("prod", "аеи")).toBeNull();
  });
});
