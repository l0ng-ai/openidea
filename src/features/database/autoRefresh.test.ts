import { describe, expect, it } from "vitest";
import { autoRefreshLabel, parseAutoRefreshSeconds } from "./autoRefresh";

describe("a custom Auto-Refresh interval", () => {
  it.each([
    ["7", 7],
    [" 90 ", 90],
    ["2147483", 2147483],
    // A longer timer would fire at once.
    ["2147484", null],
    ["0", null],
    ["1.5", null],
    ["ten", null],
    ["", null],
  ])("reads %o as %o seconds", (text, seconds) => {
    expect(parseAutoRefreshSeconds(text)).toBe(seconds);
  });

  it("is named in minutes when it is a whole number of them", () => {
    expect([0, 1, 60, 90, 300].map(autoRefreshLabel)).toEqual([
      "Disabled",
      "1 second",
      "1 minute",
      "90 seconds",
      "5 minutes",
    ]);
  });
});
