import { expect, it } from "vitest";
import { charAround } from "./codePoints";

it("reads the whole surrogate pair from either half", () => {
  const text = "a𠮷b";
  expect([0, 1, 2, 3].map((i) => charAround(text, i))).toEqual(["a", "𠮷", "𠮷", "b"]);
  expect(charAround(text, -1)).toBe("");
  expect(charAround(text, 4)).toBe("");
  // Lone surrogates stay as they are.
  expect(charAround("\ud842x", 0)).toBe("\ud842");
  expect(charAround("x\udfb7", 1)).toBe("\udfb7");
});
