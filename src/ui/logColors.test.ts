import { describe, expect, it } from "vitest";
import { logLineColor } from "./logColors";

const C = {
  enabled: true,
  error: "var(--ansi-red)",
  warn: "var(--ansi-yellow)",
  info: "var(--ansi-green)",
  debug: "var(--ansi-cyan)",
  trace: "var(--ansi-magenta)",
};

describe("logLineColor", () => {
  it("matches the common line formats", () => {
    expect(logLineColor("2026-11-05 10:42:39.123  INFO 4242 --- [nio-8080-exec-1] c.a.S : x", "stdout", C)).toBe(
      "var(--ansi-green)",
    );
    expect(logLineColor("main ERROR com.foo.Bar - log4j line", "stdout", C)).toBe("var(--ansi-red)");
    expect(logLineColor("[ERROR] Failed to execute goal org.apache...", "stdout", C)).toBe("var(--ansi-red)");
    expect(logLineColor("[warn] lowercase marker", "stdout", C)).toBe("var(--ansi-yellow)");
    expect(logLineColor("<Info> log4j2 style", "stdout", C)).toBe("var(--ansi-green)");
    expect(logLineColor('ts=2026-11-05 level=debug msg="hi"', "stdout", C)).toBe("var(--ansi-cyan)");
    expect(logLineColor('{"level":"error","msg":"boom"}', "stdout", C)).toBe("var(--ansi-red)");
    expect(logLineColor('{"severity":"ERROR","message":"gcp"}', "stdout", C)).toBe("var(--ansi-red)");
    expect(logLineColor("SEVERE: javax.servlet - JUL", "stdout", C)).toBe("var(--ansi-red)");
    expect(logLineColor("WARNING: deprecated", "stdout", C)).toBe("var(--ansi-yellow)");
    expect(logLineColor("TRACE detailed", "stdout", C)).toBe("var(--ansi-magenta)");
    expect(logLineColor("FINEST jul fine", "stdout", C)).toBe("var(--ansi-magenta)");
  });

  it("prefers the explicit level field over a later bare word", () => {
    expect(logLineColor('level=debug msg="ERROR fallback"', "stdout", C)).toBe("var(--ansi-cyan)");
  });

  it("reads the levels of the .NET console formatter", () => {
    const levels = { trce: C.trace, dbug: C.debug, info: C.info, warn: C.warn, fail: C.error, crit: C.error };
    for (const [word, color] of Object.entries(levels)) {
      for (const stamp of ["", "00:50:27 ", "[00:50:27] ", "2026-12-24 00:50:27.777 +03:00 "]) {
        expect(logLineColor(`${stamp}${word}: Shop.Api.Program[0]`, "stdout", C)).toBe(color);
        expect(logLineColor(`${stamp}${word}: Shop.Api.Program[-7] done`, "stdout", C)).toBe(color);
      }
    }
  });

  it("reads Serilog's three-letter levels", () => {
    const levels = { VRB: C.trace, DBG: C.debug, INF: C.info, WRN: C.warn, ERR: C.error, FTL: C.error };
    for (const [word, color] of Object.entries(levels)) {
      expect(logLineColor(`[00:50:27 ${word}] done`, "stdout", C)).toBe(color);
      expect(logLineColor(`2026-12-24 00:50:27.789 +03:00 [${word}] done`, "stdout", C)).toBe(color);
    }
  });

  it("reads the level after a Monolog channel", () => {
    expect(logLineColor("[2026-12-24 00:50:27] local.ERROR: boom", "stderr", C)).toBe(C.error);
    expect(logLineColor("[2026-12-24T00:50:27.123456+00:00] my-app.http.WARNING: slow [] []", "stderr", C)).toBe(
      C.warn,
    );
    expect(logLineColor("[2026-12-24 00:50:27] production.EMERGENCY: down", "stderr", C)).toBe(C.error);
  });

  it("reads those levels after a container log's timestamp", () => {
    const stamp = "2026-12-24T00:50:27.123456789Z ";
    expect(logLineColor(`${stamp}fail: Shop.Api[0]`, "stdout", C)).toBe(C.error);
    expect(logLineColor(`${stamp}[00:50:27 WRN] slow`, "stdout", C)).toBe(C.warn);
    expect(logLineColor(`${stamp}[2026-12-24 00:50:27] local.ERROR: boom`, "stdout", C)).toBe(C.error);
  });

  it("takes the logger's level over level words in the message", () => {
    expect(logLineColor("[2026-12-24 00:50:27] local.INFO: retry after ERROR", "stdout", C)).toBe(C.info);
    expect(logLineColor("info: Shop.Api[0] upstream said level=error", "stdout", C)).toBe(C.info);
    expect(logLineColor("[00:50:27 DBG] [ERROR] in the reply", "stdout", C)).toBe(C.debug);
  });

  it("ignores those level words anywhere else", () => {
    for (const text of [
      "fail: could not open the file",
      "info: see notes[draft]",
      "please warn: Shop.Api[0]",
      "- warn: items[0]",
      "FAIL: Shop.Api[0]",
      "options [INF] apply",
      "[00:50:27 wrn] done",
      "[00:50:27 WRN done]",
      "WRN done",
      "[main] local.ERROR: boom",
      "[2026-12-24 00:50:27] local.ERROR_CODE: 5",
      "[2026-12-24 00:50:27] see app.ERROR for more",
    ]) {
      expect(logLineColor(text, "stdout", C), text).toBeUndefined();
    }
  });

  it("stays plain for prose and identifiers", () => {
    expect(logLineColor("information about the error", "stdout", C)).toBeUndefined();
    expect(logLineColor("an error occurred", "stdout", C)).toBeUndefined();
    expect(logLineColor("error-prone checks", "stdout", C)).toBeUndefined();
    expect(logLineColor("ERROR_CODES must not match", "stdout", C)).toBeUndefined();
    expect(logLineColor("GET /api/info 200", "stdout", C)).toBeUndefined();
    expect(logLineColor("my-app.INFO tail", "stdout", C)).toBeUndefined();
    expect(logLineColor("User info panel", "stdout", C)).toBeUndefined();
  });

  it("colours stdout and stderr only, and only when enabled", () => {
    expect(logLineColor("ERROR x", "stderr", C)).toBe("var(--ansi-red)");
    expect(logLineColor("INFO x", "system", C)).toBeUndefined();
    expect(logLineColor("INFO x", "input", C)).toBeUndefined();
    expect(logLineColor("INFO x", "result", C)).toBeUndefined();
    expect(logLineColor("INFO x", "stdout", { ...C, enabled: false })).toBeUndefined();
    expect(logLineColor("plain", "stdout", C)).toBeUndefined();
  });
});
