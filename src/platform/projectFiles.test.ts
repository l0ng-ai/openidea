import { expect, it } from "vitest";
import { canHoldJvmBuild, canHoldProject, isSkippedProject } from "./projectFiles";

it("offers build files outside output, dependencies and test data", () => {
  expect(["a/b/c/d", "src/api", "src/main/resources/webapp"].every(canHoldProject)).toBe(true);
  expect(["web/node_modules/x", "a/dist", ".cache/x", "src/test/resources/x"].some(canHoldProject)).toBe(false);
  expect(canHoldJvmBuild("src/services/mail")).toBe(true);
  expect(canHoldJvmBuild("src/main/resources/archetype")).toBe(false);
  expect(isSkippedProject("a/b", ["a"])).toBe(true);
  expect(isSkippedProject("ab", ["a"])).toBe(false);
});
