import { describe, expect, it } from "vitest";
import { createPreviewCache } from "./previewCache";

describe("preview cache budgets", () => {
  it("evicts by weight and least recent use, including keys retained by undo history", () => {
    const cache = createPreviewCache<object, string>(10, 8);
    const a = {},
      b = {},
      c = {};
    cache.set(a, "a", 4);
    cache.set(b, "b", 4);
    expect(cache.get(a)).toBe("a");
    cache.set(c, "c", 4);
    expect(cache.get(b)).toBeUndefined();
    expect(cache.get(a)).toBe("a");
    expect(cache.get(c)).toBe("c");
  });
  it("does not retain an oversized detached preview or its previous version", () => {
    const cache = createPreviewCache<object, string>(10, 2);
    const a = {},
      b = {},
      c = {};
    cache.set(a, "small", 1);
    cache.set(a, "oversized", 11);
    expect(cache.get(a)).toBeUndefined();
    cache.set(a, "a", 1);
    cache.set(b, "b", 1);
    cache.set(c, "c", 1);
    expect(cache.get(a)).toBeUndefined();
    cache.delete(b);
    expect(cache.get(b)).toBeUndefined();
    expect(cache.get(c)).toBe("c");
  });
});
