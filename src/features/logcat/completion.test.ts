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
    expect(logcatCompletions("-li", 3, sampleLines, []).map((c) => c.label)).toEqual([
      "-line:",
      "-line~:",
      "line:",
      "line~:",
    ]);
    expect(logcatCompletions("level:error pa", 14, sampleLines, []).map((c) => c.label)).toEqual([
      "package:",
      "package~:",
      "-package:",
      "-package~:",
    ]);
  });

  it("offers negated and regex key forms with the typed part highlighted", () => {
    const positive = logcatCompletions("package", 7, sampleLines, []);
    expect(positive.map((c) => c.label)).toEqual(["package:", "package~:", "-package:", "-package~:"]);
    expect(positive.map((c) => c.highlight)).toEqual([
      { start: 0, length: 7 },
      { start: 0, length: 7 },
      { start: 1, length: 7 },
      { start: 1, length: 7 },
    ]);
    const negative = logcatCompletions("-package", 8, sampleLines, []);
    expect(negative.map((c) => c.label)).toEqual(["-package:", "-package~:", "package:", "package~:"]);
    expect(negative.map((c) => c.highlight)).toEqual([
      { start: 0, length: 8 },
      { start: 0, length: 8 },
      { start: 0, length: 7 },
      { start: 0, length: 7 },
    ]);
    expect(logcatCompletions("package~", 8, sampleLines, []).map((c) => c.label)).toEqual(["package~:", "-package~:"]);
  });

  it("highlights the matched part of value completions and keeps a negated field", () => {
    const tags = logcatCompletions("tag:li", 6, sampleLines, []);
    expect(tags.map((c) => [c.label, c.highlight])).toEqual([["Glide", { start: 1, length: 2 }]]);
    const packages = logcatCompletions("package:ex", 10, sampleLines, []);
    expect(packages.map((c) => [c.label, c.highlight])).toEqual([["com.example.app", { start: 4, length: 2 }]]);
    const negated = logcatCompletions("-tag:Gli", 8, sampleLines, []);
    expect(negated.map((c) => [c.label, c.highlight])).toEqual([["Glide", { start: 0, length: 3 }]]);
    expect(applyLogcatCompletion("-tag:Gli", negated[0]!)).toEqual({ query: "-tag:Glide ", cursor: 11 });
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
