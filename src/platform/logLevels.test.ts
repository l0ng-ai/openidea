import { describe, expect, it } from "vitest";
import { LEVELS, headerLevel, opensDotnetEntry } from "./logLevels";

/** The original whole-line patterns, as the equivalence oracle. */
const STAMP = "[+-]?\\d[\\d:.,+/TZ-]{0,40}";
const LEADING_STAMP = `^(?:\\[?${STAMP}\\]?\\s+){0,4}`;
const DOTNET = `${LEADING_STAMP}(trce|dbug|info|warn|fail|crit)(?=: \\S+\\[-?\\d+\\]`;
const DOTNET_ENTRY_RE = new RegExp(`${DOTNET}$)`);
const HEADERS = [
  new RegExp(`${DOTNET}(?:\\s|$))`),
  new RegExp(`${LEADING_STAMP}\\[(?:${STAMP}\\s+)*(VRB|DBG|INF|WRN|ERR|FTL)(?=\\])`),
  new RegExp(`${LEADING_STAMP}\\[\\d[^\\]]*\\] [^\\s[\\]]+\\.(${LEVELS}|EMERGENCY)(?=:(?:\\s|$))`),
];

function reference(text: string) {
  for (const re of HEADERS) {
    const m = re.exec(text);
    if (m) return { word: m[1]!, at: m[0].length - m[1]!.length };
  }
  return null;
}

const STAMPS = [
  "",
  "00:50:27 ",
  "[00:50:27] ",
  "2026-12-24 00:50:27.789 +03:00 ",
  "2026-12-24T00:50:27.123456789Z ",
  "[2026-12-24] [00:50:27] [+03:00] ",
  "[00:50:27][00:50:28] ",
  "[2026-12-24 00:50:27] ",
];

describe("headerLevel", () => {
  it("matches the whole-line reference patterns on headers and non-headers", () => {
    const lines: string[] = [];
    for (const stamp of STAMPS) {
      for (const word of ["trce", "dbug", "info", "warn", "fail", "crit"]) {
        lines.push(`${stamp}${word}: Shop.Api.Program[0]`, `${stamp}${word}: Shop.Api.Program[-7] done`);
      }
      for (const word of ["VRB", "DBG", "INF", "WRN", "ERR", "FTL"]) {
        lines.push(`${stamp}[00:50:27 ${word}] done`, `${stamp}[${word}] done`, `${stamp}[${word} done]`);
      }
      lines.push(
        `${stamp}[2026-12-24 00:50:27] local.ERROR: boom`,
        `${stamp}[2026-12-24 00:50:27] app.EMERGENCY: down`,
        `${stamp}[2026-12-24 00:50:27] local.ERROR_CODE: 5`,
        `${stamp}plain output`,
        `${stamp}fail: could not open the file`,
      );
    }
    for (const line of lines) expect(headerLevel(line), line).toEqual(reference(line));
    expect(headerLevel("WRN done")).toBeNull();
  });

  it("agrees with the reference on .NET entry headers", () => {
    const lines = [
      "fail: Shop.Api[0]",
      "00:50:27 info: Shop.Api[0]",
      "[2026-12-24] [00:50:27] warn: Shop.Api[-7]",
      "info: Shop.Api[0] done",
      "info: see notes[draft]",
      "fail: could not open the file",
    ];
    for (const line of lines) expect(opensDotnetEntry(line), line).toBe(DOTNET_ENTRY_RE.test(line));
  });
});
