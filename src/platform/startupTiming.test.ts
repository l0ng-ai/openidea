import { expect, it } from "vitest";
import { startupSummary } from "./startupTiming";

it("summarises the start-up milestones with the last one first", () => {
  expect(
    startupSummary([
      { name: "script", at: 101.4 },
      { name: "settings", at: 180.6 },
      { name: "workbench painted", at: 512.2 },
    ]),
  ).toBe("startup: workbench painted 512 ms after the page started loading (script 101 ms, settings 181 ms)");
  expect(startupSummary([{ name: "workbench painted", at: 40 }])).toBe(
    "startup: workbench painted 40 ms after the page started loading",
  );
  expect(startupSummary([])).toBe("");
});
