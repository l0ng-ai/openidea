import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogcatLine } from "@/platform/ipc";
import { LEVEL_CLASS, LEVELS, filterLines, formatLogcatLine, shortTime } from "./model";
import { compileQuery, mineUse, withMine } from "./query";

const line = (level: LogcatLine["level"], tag: string, message: string, pid = 100): LogcatLine => ({
  time: "11-04 12:52:39.123",
  pid,
  tid: pid + 1,
  level,
  tag,
  message,
  processName: null,
});

const lines = [
  line("verbose", "chatty", "starting up"),
  line("info", "ActivityManager", "Displayed com.example/.Main"),
  line("warn", "Glide", "Failed to load bitmap"),
  line("error", "flutter", "IllegalStateException: boom", 4242),
  { ...line("unknown", "", "--------- beginning of main") },
];

describe("filterLines", () => {
  it("keeps everything at the least severe level", () => {
    expect(filterLines(lines, "verbose", "")).toHaveLength(5);
  });

  it("drops lines below the chosen level", () => {
    expect(filterLines(lines, "warn", "").map((l) => l.tag)).toEqual(["Glide", "flutter", ""]);
    expect(filterLines(lines, "error", "").map((l) => l.tag)).toEqual(["flutter", ""]);
  });

  it("matches the tag, the message, and #pid", () => {
    expect(filterLines(lines, "verbose", "glide")).toHaveLength(1);
    expect(filterLines(lines, "verbose", "bitmap")).toHaveLength(1);
    expect(filterLines(lines, "verbose", "#4242").map((l) => l.tag)).toEqual(["flutter"]);
    expect(filterLines(lines, "verbose", "line:glide").map((l) => l.tag)).toEqual(["Glide"]);
    expect(filterLines(lines, "verbose", "line:bitmap").map((l) => l.tag)).toEqual(["Glide"]);
    expect(filterLines(lines, "verbose", "line~:^IllegalState").map((l) => l.tag)).toEqual(["flutter"]);
  });

  it("formats a logcat line for clipboard copy", () => {
    expect(formatLogcatLine(line("warn", "Glide", "Failed to load bitmap", 100))).toBe(
      "12:52:39.123 100 Glide Failed to load bitmap",
    );
  });

  it("combines level and text", () => {
    expect(filterLines(lines, "warn", "boom")).toHaveLength(1);
    expect(filterLines(lines, "error", "bitmap")).toHaveLength(0);
  });
});

describe("filter expressions", () => {
  const tags = (query: string) => filterLines(lines, "verbose", query).map((l) => l.tag);

  it("drops what a negated term matches", () => {
    expect(tags("-message:boom")).toEqual(["chatty", "ActivityManager", "Glide", ""]);
    expect(tags("-tag:glide -tag:flutter")).toEqual(["chatty", "ActivityManager", ""]);
  });

  it("ands adjacent terms and or-s them with |", () => {
    expect(tags("tag:glide message:bitmap")).toEqual(["Glide"]);
    expect(tags("tag:glide|tag:flutter")).toEqual(["Glide", "flutter"]);
    expect(tags("tag:glide | tag:flutter")).toEqual(["Glide", "flutter"]);
  });

  it("or-s terms that repeat a field without an operator", () => {
    expect(tags("tag:glide tag:flutter")).toEqual(["Glide", "flutter"]);
    expect(tags("tag:glide level:warn, tag~:^flu level:info, tag:activity")).toEqual(["ActivityManager", "Glide"]);
    expect(tags("level:error level:warn")).toEqual(["Glide", "flutter"]);
    expect(tags("message:boom msg:bitmap")).toEqual(["Glide", "flutter"]);
    // Operators, negations and parentheses keep their meaning.
    expect(tags("tag:glide & tag:flutter")).toEqual([]);
    expect(tags("tag:glide tag:flutter & level:error")).toEqual(["flutter"]);
    expect(tags("tag:a -tag:activity -tag:chatty")).toEqual([]);
    expect(tags("tag:glide (tag:flutter)")).toEqual([]);
    expect(tags("tag:glide tag:flutter | tag:chatty tag:activity")).toEqual([
      "chatty",
      "ActivityManager",
      "Glide",
      "flutter",
    ]);
    // Bare words are not a field.
    expect(tags("load bitmap")).toEqual(["Glide"]);
    expect(tags("glide flutter")).toEqual([]);
  });

  it("groups, so a negation can apply to either term", () => {
    expect(tags("(tag:glide|tag:flutter) -level:error")).toEqual(["Glide"]);
    expect(tags("-(tag:glide|tag:flutter)")).toEqual(["chatty", "ActivityManager", ""]);
  });

  it("matches a single level as a minimum, while comma lists stay exact", () => {
    expect(tags("level:info")).toEqual(["ActivityManager", "Glide", "flutter"]);
    expect(tags("level:error")).toEqual(["flutter"]);
    expect(tags("level:w,e")).toEqual(["Glide", "flutter"]);
    expect(tags("level:warn,error")).toEqual(["Glide", "flutter"]);
    expect(tags("level:ERROR")).toEqual(["flutter"]);
    expect(tags("level:warn")).toEqual(["Glide", "flutter"]);
    expect(tags("level:warn,")).toEqual(["Glide"]);
    expect(tags("-level:warn")).toEqual(["chatty", "ActivityManager", ""]);
  });

  it("matches pid and tid, and still #pid", () => {
    expect(tags("pid:4242")).toEqual(["flutter"]);
    expect(tags("pid:4243")).toEqual(["flutter"]);
    expect(tags("#4242")).toEqual(["flutter"]);
  });

  it("takes a regular expression after ~", () => {
    expect(tags("message~:^Displayed")).toEqual(["ActivityManager"]);
    expect(tags("tag~:^ACTIVITY")).toEqual(["ActivityManager"]);
  });

  it("reads a quoted value, including an empty one", () => {
    expect(tags('message:"IllegalState boom"')).toEqual([]);
    expect(tags("message:'IllegalStateException: boom'")).toEqual(["flutter"]);
    expect(tags('tag:""')).toEqual([""]);
  });

  it("searches a quoted phrase as text, even when it starts like a field", () => {
    const died = [line("info", "Zygote", "pid: 12 died"), line("info", "Zygote", "battery level: 3 reached")];
    const messages = (query: string) => filterLines(died, "verbose", query).map((l) => l.message);
    expect(messages('"pid: 12 died"')).toEqual(["pid: 12 died"]);
    expect(messages("'level: 3 reached'")).toEqual(["battery level: 3 reached"]);
    expect(messages('-"level: 3"')).toEqual(["pid: 12 died"]);
    expect(messages('message:"pid: 12"')).toEqual(["pid: 12 died"]);
  });

  it("treats an unknown key as plain text", () => {
    expect(tags("color:red")).toEqual([]);
  });

  it("ignores an invalid query and says why", () => {
    expect(compileQuery("tag:((").error).toBeTruthy();
    expect(compileQuery("message~:(").error).toBeTruthy();
    expect(compileQuery("").error).toBeNull();
    expect(tags("tag:((")).toHaveLength(5);
  });
});

describe("is:", () => {
  const matching = (query: string, log: LogcatLine[]) => filterLines(log, "verbose", query).map((l) => l.message);

  it("keeps the lines of Java and native crashes", () => {
    const crash = [
      line("error", "AndroidRuntime", "FATAL EXCEPTION: main"),
      line("error", "AndroidRuntime", "Process: com.example.app, PID: 4242"),
      line("error", "AndroidRuntime", "\tat com.example.app.Main.onCreate(Main.kt:12)"),
      line("fatal", "libc", "Fatal signal 11 (SIGSEGV), code 1 in tid 4242"),
      line("fatal", "DEBUG", "backtrace:"),
    ];
    const other = [
      line("debug", "AndroidRuntime", "Shutting down VM"),
      line("warn", "libc", "Access denied finding property"),
      line("debug", "DEBUG", "an app's own tag"),
      line("fatal", "App", "Log.wtf is no crash"),
      line("error", "App", "java.io.IOException: closed"),
    ];
    expect(matching("is:crash", [...other, ...crash])).toEqual(crash.map((l) => l.message));
    expect(matching("-IS:Crash", [...other, ...crash])).toEqual(other.map((l) => l.message));
  });

  it("keeps the lines of a stack trace at any level", () => {
    const trace = [
      "java.lang.IllegalStateException: boom",
      "com.example.Api$HttpError",
      "\tat com.example.app.Main$load$1.invokeSuspend(Main.kt:12)",
      "    at java.lang.reflect.Method.invoke(Native Method)",
      "\tat a.b.<init>(Unknown Source:2)",
      "\tSuppressed: java.io.IOException: closed",
      "Caused by: java.net.UnknownHostException: api.example.com",
      "\t... 12 more",
    ];
    const other = [
      "Failed to load bitmap",
      "at 10.5 seconds (approx.)",
      "look at com.example.Main.load(Main.kt:12)",
      "Error: no route",
      "... 12 more items",
      "com.example.ErrorReporter: started",
    ];
    const log = [...other, ...trace].map((message) => line("debug", "App", message));
    expect(matching("is:stacktrace", log)).toEqual(trace);
    expect(matching("-is:stacktrace", log)).toEqual(other);
    expect(matching("is:crash is:stacktrace", log)).toEqual(trace);
  });

  it("rejects an unknown value, and still finds the text when quoted", () => {
    expect(compileQuery("is:cras").error).toContain("cras");
    expect(compileQuery("is:constructor").error).toBeTruthy();
    expect(compileQuery("is:").error).toBeTruthy();
    expect(matching('"is:open"', [line("info", "Door", "is:open"), line("info", "Door", "shut")])).toEqual(["is:open"]);
  });
});

describe("package filters", () => {
  const app = (pid: number, processName: string | null, message: string): LogcatLine => ({
    ...line("info", "App", message, pid),
    processName,
  });
  const log = [
    app(4242, "com.example.app", "first run"),
    app(4300, "com.example.app:remote", "sync service"),
    app(4242, "com.example.app", "FATAL EXCEPTION"),
    // The crash's restart: a new PID, the same app.
    app(4350, "com.example.app", "restarted"),
    // PID 4242 reused by another app after the crash.
    app(4242, "com.other.app", "other app"),
    app(1500, "system_server", "Start proc 4350:com.example.app/u0a123"),
    app(900, null, "a process ps could not name"),
    // A debug variant's applicationIdSuffix: another package, not a process of com.example.app.
    app(5000, "com.example.app.debug", "debug build"),
  ];
  const messages = (query: string, mine: string[] = []) =>
    filterLines(log, "verbose", query, mine).map((l) => l.message);

  it("follows every process of a package, whatever its PID", () => {
    expect(messages("package:com.example.app")).toEqual([
      "first run",
      "sync service",
      "FATAL EXCEPTION",
      "restarted",
      "debug build",
    ]);
    expect(messages("package:com.other.app")).toEqual(["other app"]);
    expect(messages("package~:^com\\.example\\.app$")).toEqual([
      "first run",
      "sync service",
      "FATAL EXCEPTION",
      "restarted",
    ]);
  });

  it("takes package:mine from the project's applicationIds, exactly", () => {
    const mine = ["com.example.app"];
    expect(messages("package:mine", mine)).toEqual(["first run", "sync service", "FATAL EXCEPTION", "restarted"]);
    expect(messages("package:mine", ["com.example.app.debug"])).toEqual(["debug build"]);
    expect(messages("package:mine", ["com.example.app", "com.other.app"])).toHaveLength(5);
    expect(messages("-package:mine level:info", mine)).toEqual([
      "other app",
      "Start proc 4350:com.example.app/u0a123",
      "a process ps could not name",
      "debug build",
    ]);
    // No synced Android module: nothing is "mine".
    expect(messages("package:mine")).toEqual([]);
    expect(messages("package:mine | tag:App")).toHaveLength(log.length);
  });

  it("matches the process name with process: and bare words", () => {
    expect(messages("process::remote")).toEqual(["sync service"]);
    expect(messages("system_server")).toEqual(["Start proc 4350:com.example.app/u0a123"]);
    // iOS Simulator lines carry no process name: process: still reads their tag.
    expect(filterLines([line("info", "MyApp (com.example:net)", "x")], "verbose", "process:myapp")).toHaveLength(1);
  });

  it("knows how a query uses package:mine", () => {
    expect(mineUse("package:mine")).toBe("filter");
    expect(mineUse("package:'mine' level:error")).toBe("filter");
    expect(mineUse("tag:x -package:mine")).toBe("negated");
    // Two packages are alternatives, as with `|`.
    expect(mineUse("package:mine package:com.other")).toBe("other");
    expect(mineUse("(package:mine|tag:x)")).toBe("other");
    expect(mineUse("package:minecraft")).toBe("none");
    expect(mineUse("package~:mine")).toBe("none");
    expect(mineUse('message:"see package:mine"')).toBe("none");
    expect(mineUse("tag:(")).toBe("none");
    // Reached through ANDs only.
    expect(mineUse("(package:mine tag:A) level:error")).toBe("filter");
    expect(mineUse("(package:mine | tag:A) level:error")).toBe("other");
  });

  it("restricts a query to the project's app", () => {
    expect(withMine("")).toBe("package:mine");
    expect(withMine("tag:A | tag:B")).toBe("package:mine (tag:A | tag:B)");
    expect(withMine("(package:mine tag:A) level:error")).toBe("(package:mine tag:A) level:error");
    expect(withMine("-package:mine")).toBe("package:mine");
    expect(withMine("tag:A | -(package:mine tag:B)")).toBe("package:mine");
    // Beside another package the rest of the query stays.
    const both = withMine("package:mine package:com.other level:info");
    expect(both).toBe("package:mine (package:mine package:com.other level:info)");
    expect(messages(both, ["com.example.app"])).toEqual(["first run", "sync service", "FATAL EXCEPTION", "restarted"]);
    expect(mineUse(both)).toBe("filter");
    // An unfinished quote is closed before the parenthesis, so the query still parses.
    expect(withMine('message:"boom')).toBe('package:mine (message:"boom")');
    expect(compileQuery(withMine('message:"boom'), ["com.example.app"]).error).toBeNull();
    // A query that does not compile passes every line: the app filter replaces it.
    expect(mineUse("(package:mine tag:A) level:eror")).toBe("other");
    expect(withMine("(package:mine tag:A) level:eror")).toBe("package:mine");
    expect(withMine("tag:A level:eror")).toBe("package:mine");
  });
});

it("orders levels least severe first, with unknown last so it is never hidden", () => {
  expect(LEVELS[0]).toBe("verbose");
  expect(LEVELS.at(-1)).toBe("unknown");
  expect(LEVELS.indexOf("error")).toBeGreaterThan(LEVELS.indexOf("warn"));
  expect(LEVEL_CLASS.error).toBe("levelE");
});

it("shortens a logcat timestamp to the time of day", () => {
  expect(shortTime("11-04 12:52:39.123")).toBe("12:52:39.123");
});

describe("iOS Simulator filters", () => {
  const line = (tag: string): LogcatLine => ({
    time: "",
    pid: 1,
    tid: 1,
    level: "info",
    tag,
    message: "m",
    processName: null,
  });
  const lines = [
    line("MobileSafari (com.apple.defaults:User Defaults)"),
    line("WebContent (com.apple.mobilesafari:net)"),
    line("chatty"),
  ];
  const tags = (query: string) => filterLines(lines, "verbose", query).map((l) => l.tag);

  it("matches the process and the subsystem separately", () => {
    expect(tags("process:mobilesafari")).toEqual(["MobileSafari (com.apple.defaults:User Defaults)"]);
    expect(tags("subsystem:com.apple.mobilesafari")).toEqual(["WebContent (com.apple.mobilesafari:net)"]);
    expect(tags("process:chatty")).toEqual(["chatty"]);
    expect(tags("-subsystem:com.apple")).toEqual(["chatty"]);
  });
});

describe("age:", () => {
  const now = new Date(2026, 10, 4, 12, 0, 0).getTime();
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now }));
  afterEach(() => void vi.useRealTimers());
  const at = (time: string) => ({ ...line("info", "app", time), time });
  const matching = (query: string, times: string[], from = now) =>
    filterLines(times.map(at), "verbose", query, [], from).map((l) => l.time);

  const log = [
    "11-03 11:59:59.999",
    "11-03 12:00:00.000",
    "11-04 09:00:00.000",
    "11-04 11:54:59.999",
    "11-04 11:55:00.000",
    "11-04 11:59:30.000",
  ];

  it("keeps the lines logged within the age, its limit included", () => {
    expect(matching("age:30s", log)).toEqual(log.slice(5));
    expect(matching("age:5m", log)).toEqual(log.slice(4));
    expect(matching("age:3h", log)).toEqual(log.slice(2));
    expect(matching("AGE:1D", log)).toEqual(log.slice(1));
  });

  it("keeps lines logged after the filter was applied", () => {
    vi.setSystemTime(new Date(2026, 10, 9));
    expect(matching("age:5m", ["11-04 12:00:00.001", "11-08 18:00:00.000"])).toHaveLength(2);
  });

  it("combines with other terms, and a repeated age is the longer one", () => {
    expect(matching("-age:5m", log)).toEqual(log.slice(0, 4));
    expect(matching("age:5m tag:other", log)).toEqual([]);
    expect(matching("age:5m | message:09:00", log)).toEqual([log[2], ...log.slice(4)]);
    expect(matching("age:30s age:5m", log)).toEqual(log.slice(4));
  });

  it("counts across New Year, whose lines carry no year", () => {
    const times = ["12-31 23:50:00.000", "12-31 23:58:00.000", "01-01 00:01:00.000"];
    vi.setSystemTime(new Date(2027, 0, 1, 0, 2));
    expect(matching("age:5m", times, Date.now())).toEqual(times.slice(1));
    // Applied before midnight, still on days later.
    vi.setSystemTime(new Date(2027, 0, 5));
    expect(matching("age:5m", times, new Date(2026, 11, 31, 23, 59).getTime())).toEqual(times.slice(1));
  });

  it("takes a line a device logged at boot, before its clock was set, as old", () => {
    expect(matching("age:5m", ["01-01 00:00:05.000"])).toEqual([]);
  });

  it("allows for a device whose clock is ahead", () => {
    expect(matching("age:5m", ["11-04 12:00:40.000"])).toHaveLength(1);
  });

  it("leaves out a line without a time", () => {
    expect(matching("age:1d", [""])).toEqual([]);
  });

  it.each(["age:", "age:5", "age:m", "age:5w", "age:-5m", "age:1.5h", "age:5m3s", "age~:5"])(
    "reports %s as invalid and shows every line",
    (query) => {
      expect(compileQuery(query).error).toMatch(/^age: takes a number/);
      expect(matching(query, log)).toEqual(log);
    },
  );

  it("searches a quoted age as text", () => {
    const lines = [line("info", "app", "cache age:5m"), line("info", "app", "other")];
    expect(filterLines(lines, "verbose", '"age:5m"').map((l) => l.message)).toEqual(["cache age:5m"]);
  });
});
