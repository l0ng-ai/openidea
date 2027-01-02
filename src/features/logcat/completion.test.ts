import { describe, expect, it } from "vitest";
import type { LogcatLine } from "@/platform/ipc";
import { applyLogcatCompletion, logcatCompletions } from "./completion";

const entry = (tag: string, processName: string | null, message = "ok"): LogcatLine => ({
  time: "11-04 12:52:39.123",
  pid: 100,
  tid: 101,
  level: "info",
  tag,
  message,
  processName,
});

const sampleLines: LogcatLine[] = [
  entry("ActivityManager", "com.example.app"),
  entry("Glide", "com.example.app:remote"),
  entry("My Custom Tag", "com.other.pkg"),
  entry("Glide", "com.example.app"),
  entry("MyApp (com.apple.net:http)", null),
];

describe("logcatCompletions", () => {
  it("suggests filter keys for typed prefixes and stays quiet when empty unless explicit", () => {
    expect(logcatCompletions("", 0, sampleLines, [])).toEqual([]);
    expect(logcatCompletions("", 0, sampleLines, [], true).map((c) => c.label)).toEqual(
      expect.arrayContaining(["tag:", "package:", "line:", "message:", "level:", "is:"]),
    );
    expect(logcatCompletions("ta", 2, sampleLines, []).map((c) => c.label)).toEqual([
      "tag:",
      "tag~:",
      "-tag:",
      "-tag~:",
    ]);
    expect(logcatCompletions("lev", 3, sampleLines, []).map((c) => c.label)).toEqual(["level:", "-level:"]);
    expect(logcatCompletions("level:error pa", 14, sampleLines, []).map((c) => c.label)).toContain("package:");
  });

  it("completes a negated key after its minus and marks what was typed", () => {
    const items = logcatCompletions("-li", 3, sampleLines, []);
    expect(items.map((c) => c.label)).toEqual(["-line:", "-line~:"]);
    expect(items[0]!.indices).toEqual([1, 2]);
    expect(applyLogcatCompletion("-li", items[1]!)).toEqual({ query: "-line~:", cursor: 7 });
    expect(logcatCompletions("-", 1, sampleLines, []).map((c) => c.label)).toContain("-package:");
    const negated = logcatCompletions("pack", 4, sampleLines, []).find((c) => c.label === "-package~:")!;
    expect(applyLogcatCompletion("pack", negated)).toEqual({ query: "-package~:", cursor: 10 });
    expect(logcatCompletions("tag:custom", 10, sampleLines, [])[0]!.indices).toEqual([3, 4, 5, 6, 7, 8]);
  });

  it("suggests recent tags and quotes tags that contain spaces", () => {
    const items = logcatCompletions("tag:", 4, sampleLines, []);
    expect(items.map((c) => c.label)).toEqual([
      "MyApp (com.apple.net:http)",
      "Glide",
      "My Custom Tag",
      "ActivityManager",
    ]);
    const custom = items.find((c) => c.label === "My Custom Tag")!;
    expect(custom.insert).toBe('"My Custom Tag"');
    expect(applyLogcatCompletion("tag:", custom)).toEqual({ query: 'tag:"My Custom Tag" ', cursor: 20 });
  });

  it("suggests package:mine when app modules exist alongside observed packages", () => {
    const items = logcatCompletions("package:", 8, sampleLines, ["com.example.app"]);
    expect(items.map((c) => c.label)).toEqual(["mine", "com.example.app", "com.other.pkg"]);
    expect(items[0]?.detail).toBe("com.example.app");
  });

  it("suggests level lists, is:, age:, and subsystem values", () => {
    expect(logcatCompletions("level:warn,e", 12, sampleLines, []).map((c) => c.label)).toEqual(["error"]);
    const levelApplied = applyLogcatCompletion(
      "level:warn,e",
      logcatCompletions("level:warn,e", 12, sampleLines, [])[0]!,
    );
    expect(levelApplied).toEqual({ query: "level:warn,error ", cursor: 17 });
    expect(logcatCompletions("is:", 3, sampleLines, []).map((c) => c.label)).toEqual(["crash", "stacktrace"]);
    expect(logcatCompletions("subsystem:net", 13, sampleLines, []).map((c) => c.label)).toEqual(["com.apple.net:http"]);
  });

  it("keeps caret right after colon when completing a key and ignores standalone quoted phrases", () => {
    const keyItem = logcatCompletions("ta", 2, sampleLines, [])[0]!;
    expect(applyLogcatCompletion("ta", keyItem)).toEqual({ query: "tag:", cursor: 4 });
    expect(logcatCompletions('"tag', 4, sampleLines, [])).toEqual([]);
  });
});
