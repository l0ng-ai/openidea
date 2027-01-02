import { describe, expect, it, vi } from "vitest";
import {
  fileHref,
  findAll,
  findRangeFilter,
  findRanges,
  findWordRanges,
  formatClockTooltip,
  formatDuration,
  formatIdleAge,
  formatSentAt,
  formatTimeDivider,
  formatTimeRange,
  isLongTurn,
  pathLink,
  quoteText,
  sameCalendarDay,
  symbolRef,
  TIME_GAP_MS,
  userMessageText,
  webUrl,
  withQuote,
} from "./conversation";

it("shows async replies as readable question/answer pairs without losing malformed user text", () => {
  const wire = `<send_user_message_question_reply>\n${JSON.stringify([
    { questionItemId: "q1", question: "Which?", answer: "One" },
    { questionItemId: "q2", question: "Why?", answer: "Because" },
  ])}\n</send_user_message_question_reply>`;
  expect(userMessageText(wire)).toBe("Which?\nOne\n\nWhy?\nBecause");
  for (const text of [
    "normal",
    "<send_user_message_question_reply>bad</send_user_message_question_reply>",
    "<send_user_message_question_reply>[{}]</send_user_message_question_reply>",
  ])
    expect(userMessageText(text)).toBe(text);
});

describe("quoting", () => {
  it("quotes each line and leaves a line to type on", () => {
    expect(quoteText("one\n\ntwo\n")).toBe("> one\n>\n> two\n\n");
  });
  it("adds the quote after a draft", () => {
    expect(withQuote("", "x")).toBe("> x\n\n");
    expect(withQuote("Why?  ", "x")).toBe("Why?\n\n> x\n\n");
  });
});

describe("pathLink", () => {
  it("reads Windows paths: with a drive, and with backslashes in a Windows folder", () => {
    const ssl = { path: "C:/Python/Lib/ssl.py", line: 464 };
    expect(pathLink(String.raw`C:\Python\Lib\ssl.py:465-472`, "D:/repo")).toEqual(ssl);
    expect(pathLink("C:/Python/Lib/ssl.py:465", "D:/repo")).toEqual(ssl);
    expect(pathLink(String.raw`.venv\Lib\site-packages\urllib3\util.py`, "D:/repo")).toEqual({
      path: "D:/repo/.venv/Lib/site-packages/urllib3/util.py",
    });
    expect(pathLink(String.raw`src\a.ts`, "/repo")).toBeNull();
    expect(pathLink("C:/", "D:/repo")).toBeNull();
  });

  const cwd = "/repo";
  it("resolves relative paths with a line and column", () => {
    expect(pathLink("src/lib.rs", cwd)).toEqual({ path: "/repo/src/lib.rs" });
    expect(pathLink("./src/main.rs:12", cwd)).toEqual({ path: "/repo/src/main.rs", line: 11 });
    expect(pathLink("a/b.ts:3:5", cwd)).toEqual({ path: "/repo/a/b.ts", line: 2, col: 4 });
    expect(pathLink("Cargo.toml", cwd)).toEqual({ path: "/repo/Cargo.toml" });
    expect(pathLink("/abs/x.py#L7", cwd)).toEqual({ path: "/abs/x.py", line: 6 });
    expect(pathLink("~/.freehand/skills/demo/SKILL.md:4", cwd, "/Users/alice")).toEqual({
      path: "/Users/alice/.freehand/skills/demo/SKILL.md",
      line: 3,
    });
    expect(pathLink("~/.freehand/skills/demo/SKILL.md", cwd)).toBeNull();
  });
  it.each([
    ["src/a.ts:10-20", 9, undefined],
    ["src/a.ts:10:3-20:5", 9, 2],
    ["src/a.ts#L10-L20", 9, undefined],
    ["src/a.ts#L10-20", 9, undefined],
    ["src/a.ts#L10C3", 9, 2],
    ["src/a.ts#L10C3-L20C5", 9, 2],
  ])("opens a range of lines at its start: %s", (text, line, col) => {
    const at = { line, ...(col === undefined ? {} : { col }) };
    expect(pathLink(text, cwd)).toEqual({ path: "/repo/src/a.ts", ...at });
    expect(pathLink(`/abs/${text}`, cwd)).toEqual({ path: "/abs/src/a.ts", ...at });
    expect(pathLink(`~/${text}`, cwd, "/Users/alice")).toEqual({ path: "/Users/alice/src/a.ts", ...at });
    expect(fileHref(text, cwd)).toEqual({ path: "/repo/src/a.ts", ...at });
  });
  it.each(["src/a.ts:10-", "src/a.ts:-20", "src/a.ts#L10-", "src/a.ts#L10-x", "src/a.ts-20"])(
    "doesn't read a range that isn't one: %s",
    (text) => expect(pathLink(text, cwd)).toBeNull(),
  );
  it("ignores code that isn't a path", () => {
    for (const t of [
      "foo()",
      "cargo test",
      "https://x.dev/a.md",
      "inventory",
      "1.5",
      "v2.0",
      "a.b()",
      "failing-tests",
      "tests/",
    ]) {
      expect(pathLink(t, cwd)).toBeNull();
    }
  });
});

describe("webUrl", () => {
  it.each([
    ["https://status.example.org", "https://status.example.org"],
    ["  https://staging.example.org/app  ", "https://staging.example.org/app"],
    ["http://localhost:5173/docs?tab=api#links", "http://localhost:5173/docs?tab=api#links"],
    ["http://localhost", "http://localhost"],
    ["http://127.0.0.1:8080/health", "http://127.0.0.1:8080/health"],
    ["http://[::1]:8080/metrics", "http://[::1]:8080/metrics"],
    ["https://my-host:8443/path", "https://my-host:8443/path"],
    [
      "https://github.com/example/repo/compare/main...feature",
      "https://github.com/example/repo/compare/main...feature",
    ],
    [
      "https://en.wikipedia.org/wiki/Help:Contents_(overview)",
      "https://en.wikipedia.org/wiki/Help:Contents_(overview)",
    ],
    ["https://graph.example.org/v1/users?$top=5&filter[x]=1", "https://graph.example.org/v1/users?$top=5&filter[x]=1"],
  ])("recognizes an inline-code http(s) URL: %s", (input, expected) => {
    expect(webUrl(input)).toBe(expected);
  });

  it.each([
    "curl https://status.example.org",
    "https://status.example.org --verbose",
    "https://a.example.org https://b.example.org",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "mailto:user@example.org",
    "ws://localhost:8080",
    "//status.example.org/app",
    "status.example.org/app",
    "https://",
    "https://host",
    "https://...",
    "https://.example.org",
    "https://example.org.",
    "https://a..b.org",
    "https://$HOST.example.org/api",
    "https://<host>/api",
    "https://api.example.org/users/{id}",
    "https://${HOST}/api",
    "https://*.example.org",
    "https://example.org/*",
    "https://example.org/...",
    "https://example.org/a/.../b",
    "https://example.org/…",
    "https://example.org:PORT/api",
    "https://[host]/api",
    "https://user:pass@example.org",
    "https://example.org\\foo",
    "https://example.org/a\x00b",
  ])("leaves non-URLs, templates, and unsafe schemes plain: %s", (input) => {
    expect(webUrl(input)).toBeNull();
  });
});

describe("symbolRef", () => {
  it("reads the forms a reply names a symbol in", () => {
    expect(symbolRef("FooView")).toMatchObject({ name: "FooView", kinds: expect.arrayContaining(["class"]) });
    expect(symbolRef("load()")).toMatchObject({ name: "load", kinds: ["function", "method", "constructor"] });
    expect(symbolRef("validate(input)")).toMatchObject({ name: "validate" });
    expect(symbolRef("has_header")).toMatchObject({ name: "has_header", kinds: ["function", "method", "constructor"] });
    expect(symbolRef("loadConfig")).toMatchObject({ name: "loadConfig" });
    expect(symbolRef("Config.load")).toMatchObject({ name: "load", container: "Config" });
    expect(symbolRef("Config::load()")).toMatchObject({ name: "load", container: "Config" });
    expect(symbolRef("lib.rs::has_header")).toMatchObject({ name: "has_header", file: "lib.rs" });
    expect(symbolRef("src/a.ts#load")).toMatchObject({ name: "load", file: "src/a.ts" });
  });
  it("leaves words, keywords, literals, commands and code plain", () => {
    for (const text of [
      "true",
      "null",
      "inventory",
      "None",
      "False",
      "Self",
      "Some(x)",
      "None.value",
      "42",
      "1.5",
      "cargo test",
      "git log --oneline",
      "x = 1",
      "a && b",
      "$HOME",
      "foo(bar(1))",
      "TODO",
      "src/",
    ]) {
      expect(symbolRef(text)).toBeNull();
    }
  });
});

describe("fileHref", () => {
  const cwd = "C:/repo";
  it.each([
    ["E:/work/notes.md:773", "E:/work/notes.md", 772, undefined],
    ["e:/work/my%20notes.md#L7", "e:/work/my notes.md", 6, undefined],
    ["E:\\work\\notes.md:3:5", "E:/work/notes.md", 2, 4],
    ["E%3A%2Fwork%2Fnotes.md", "E:/work/notes.md", undefined, undefined],
    ["/E:/work/spec.md", "E:/work/spec.md", undefined, undefined],
    ["/E:/work/my%20notes.md#L7", "E:/work/my notes.md", 6, undefined],
    ["%2FE:%5Cwork%5Cnotes.md:3:5", "E:/work/notes.md", 2, 4],
    ["file:///E:/work/notes.md", "E:/work/notes.md", undefined, undefined],
    ["file:///E:/work/my%20notes.md#L7", "E:/work/my notes.md", 6, undefined],
    ["file://localhost/E:/work/notes.md:3:5", "E:/work/notes.md", 2, 4],
  ])("opens an absolute Windows path: %s", (href, path, line, col) => {
    expect(fileHref(href, cwd)).toEqual({
      path,
      ...(line === undefined ? {} : { line }),
      ...(col === undefined ? {} : { col }),
    });
  });
  it.each([
    ["file:///Users/alice/src/App.java#L10-L20", "/Users/alice/src/App.java", 9, undefined],
    ["file:///Users/alice/my%20file.java:3:5", "/Users/alice/my file.java", 2, 4],
    ["file://localhost/Users/alice/src/App.java", "/Users/alice/src/App.java", undefined, undefined],
  ])("opens a local file:// URL: %s", (href, path, line, col) => {
    expect(fileHref(href, cwd)).toEqual({
      path,
      ...(line === undefined ? {} : { line }),
      ...(col === undefined ? {} : { col }),
    });
  });
  it.each([
    "E:notes.md",
    "javascript:alert(1)",
    "file://evil/share/notes.md",
    "file:relative.md",
    "file%3A%2F%2F%2Fabs/notes.md",
    "https%3A%2F%2Fexample.com/a.md",
  ])("does not treat a scheme or drive-relative path as an absolute file: %s", (href) =>
    expect(fileHref(href, cwd)).toBeNull(),
  );
  it("resolves a link against the task folder", () => {
    expect(fileHref("docs/my%20notes.md:3", cwd)).toEqual({ path: "C:/repo/docs/my notes.md", line: 2 });
    expect(fileHref("/abs/x.py#L7", cwd)).toEqual({ path: "/abs/x.py", line: 6 });
    expect(fileHref("Makefile#L10-L20", cwd)).toEqual({ path: "C:/repo/Makefile", line: 9 });
    expect(fileHref("docs/my%20notes.md:3-8", cwd)).toEqual({ path: "C:/repo/docs/my notes.md", line: 2 });
    for (const name of ["logs/2026-12-23", "logs/2026-12-23T10:15:30-0500", "logs/run-10:30-45"])
      expect(fileHref(name, cwd)).toEqual({ path: `C:/repo/${name}` });
    expect(fileHref("https://x.dev/a.md", cwd)).toBeNull();
    expect(fileHref("#top", cwd)).toBeNull();
  });
  // On Windows, opening `//server/share` signs in to that server with the user's credentials.
  it("names no network share, however the link spells it", () => {
    for (const href of [
      "//evil/share/x.md",
      "%2F%2Fevil/share/x.md",
      "/%2Fevil/share/x.md",
      "/\\evil/share/x.md",
      "/%5Cevil/share/x.md",
      "%5C%5Cevil%5Cshare%5Cx.md",
      "//E:/work/spec.md",
      "/%2FE:/work/spec.md",
      "file://evil/share/x.md",
      "file:////evil/share/x.md",
      "file:///%2Fevil/share/x.md",
      "file:///%5Cevil/share/x.md",
    ]) {
      expect(fileHref(href, cwd), href).toBeNull();
    }
    expect(fileHref("%5Cevil/share/x.md", ""), "no task folder").toBeNull();
  });
  it("follows links in a task that is on a share", () => {
    expect(fileHref("docs/a.md", "//nas/work/app")).toEqual({ path: "//nas/work/app/docs/a.md" });
  });
  it("expands tilde-prefixed paths against home instead of joining onto cwd", () => {
    expect(fileHref("~/.freehand/skills/demo/SKILL.md:5:2", cwd, "/Users/alice")).toEqual({
      path: "/Users/alice/.freehand/skills/demo/SKILL.md",
      line: 4,
      col: 1,
    });
    expect(fileHref("~/notes.md", cwd, "C:\\Users\\alice")).toEqual({
      path: "C:/Users/alice/notes.md",
    });
    expect(fileHref("~/.freehand/skills/demo/SKILL.md", cwd)).toBeNull();
    expect(fileHref("~/", cwd, "/Users/alice")).toBeNull();
  });
});

describe("formatDuration", () => {
  it("scales the unit", () => {
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(12_400)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 05s");
    expect(formatDuration(2 * 3600_000 + 3 * 60_000)).toBe("2h 03m");
  });
});

describe("long-run timing formatting", () => {
  const local = (day: number, h: number, m: number, s = 0) => new Date(2026, 11, day, h, m, s).getTime();

  it("detects long turns across the 15-minute threshold or midnight", () => {
    expect(isLongTurn(local(22, 10, 0), local(22, 10, 14))).toBe(false);
    expect(isLongTurn(local(22, 10, 0), local(22, 10, 0) + TIME_GAP_MS)).toBe(true);
    expect(isLongTurn(local(22, 23, 59), local(23, 0, 1))).toBe(true);
    expect(isLongTurn(local(22, 10, 5), local(22, 10, 0))).toBe(false);
    expect(sameCalendarDay(local(22, 23, 59), local(23, 0, 0))).toBe(false);
    expect(sameCalendarDay(local(23, 0, 0), local(23, 23, 59))).toBe(true);
  });

  it("formats same-day and midnight-crossing ranges without duplicating dates", () => {
    const now = local(23, 14, 0);
    const sameToday = formatTimeRange(local(23, 9, 10), local(23, 11, 45), now);
    expect(sameToday).toBe(`${formatSentAt(local(23, 9, 10), now)} – ${formatSentAt(local(23, 11, 45), now)}`);

    const earlierDay = formatTimeRange(local(22, 9, 10), local(22, 11, 45), now);
    const datePart = new Date(local(22, 9, 10)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(earlierDay.split(datePart).length - 1).toBe(1);

    const acrossMidnight = formatTimeRange(local(22, 23, 24), local(23, 2, 40), now);
    const dec23 = new Date(local(23, 2, 40)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(acrossMidnight).toContain(datePart);
    expect(acrossMidnight).toContain(dec23);
  });

  it("includes the date on time dividers only when crossing a day boundary", () => {
    const sameDay = formatTimeDivider(local(22, 23, 44), local(22, 23, 24));
    const dec22 = new Date(local(22, 23, 44)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(sameDay).not.toContain(dec22);

    const nextDay = formatTimeDivider(local(23, 0, 8), local(22, 23, 44));
    const dec23 = new Date(local(23, 0, 8)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(nextDay).toContain(dec23);
  });

  it("formats idle ages and clock tooltips", () => {
    expect(formatIdleAge(60_000)).toBe("1m");
    expect(formatIdleAge(4 * 60_000 + 50_000)).toBe("4m");
    expect(formatIdleAge(60 * 60_000)).toBe("1h");
    expect(formatIdleAge(125 * 60_000)).toBe("2h 05m");

    const s = local(22, 23, 24, 5);
    const e = local(22, 23, 24, 25);
    expect(formatClockTooltip(s)).toBe(new Date(s).toLocaleString());
    expect(formatClockTooltip(s, e)).toBe(`${new Date(s).toLocaleString()} – ${new Date(e).toLocaleTimeString()}`);
    const next = local(23, 0, 8, 0);
    expect(formatClockTooltip(s, next)).toBe(`${new Date(s).toLocaleString()} – ${new Date(next).toLocaleString()}`);
  });
});

describe("finding", () => {
  it("finds every occurrence, ignoring case", () => {
    expect(findAll("Abc abc ABC", "abc")).toEqual([0, 4, 8]);
    expect(findAll("aaa", "")).toEqual([]);
  });
  it("keeps literal matches in the original text after a dotted capital I", () => {
    const root = document.createElement("div");
    root.textContent = "İstanbul A+B a+b";
    expect(findRanges(root, "a+b").map((range) => range.toString())).toEqual(["A+B", "a+b"]);
  });
  it("maps matches to DOM ranges", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>one <code>two</code> one</p>";
    expect(findRanges(root, "one").map((r) => r.toString())).toEqual(["one", "one"]);
    expect(findRanges(root, "TWO")).toHaveLength(1);
  });
  it("skips user-select:none chrome, buttons, svgs and mermaid source, and hides ranges in closed <details>", () => {
    const root = document.createElement("div");
    root.innerHTML = [
      '<details><summary style="user-select: none">Confirming summary</summary><div>hidden confirm body</div></details>',
      "<details><summary>stop_bash confirm</summary><pre>tool confirm output</pre></details>",
      "<button>confirm button</button>",
      "<svg><text>confirm svg</text></svg>",
      '<div data-mermaid-state="ok"><pre><code>graph TD; confirm</code></pre></div>',
      "<p>Visible confirm</p>",
    ].join("");
    const ranges = findRanges(root, "confirm");
    expect(ranges.map((r) => r.startContainer.parentElement?.tagName)).toEqual(["DIV", "SUMMARY", "PRE", "P"]);

    // Simulate WebKit's content-visibility: hidden on closed <details>, where getClientRects() stays non-empty.
    for (const r of ranges) r.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    expect(ranges.filter(findRangeFilter(root)).map((r) => r.startContainer.parentElement?.tagName)).toEqual([
      "SUMMARY",
      "P",
    ]);

    for (const d of root.querySelectorAll("details")) d.open = true;
    expect(ranges.filter(findRangeFilter(root)).map((r) => r.startContainer.parentElement?.tagName)).toEqual([
      "DIV",
      "SUMMARY",
      "PRE",
      "P",
    ]);
  });
  it("asks for styles only around the matches, once per element", () => {
    const root = document.createElement("div");
    root.innerHTML = `${"<p>other <code>text</code></p>".repeat(50)}<p>${"match <b>match</b> ".repeat(20)}</p>`;
    const style = vi.spyOn(window, "getComputedStyle");
    expect(findRanges(root, "match")).toHaveLength(40);
    expect(style).toHaveBeenCalledTimes(21);
    style.mockRestore();
  });
  it("highlights individual query words across word, camelCase, snake_case and CJK boundaries", () => {
    const root = document.createElement("div");
    root.innerHTML =
      "<p>The cache sizing pass hit <code>retryBackoff</code>, <code>retry_backoff_ms</code> and a 30s timeout; feedback ignored; 登录超时已修复</p><button>timeout</button>";
    expect(findWordRanges(root, "cache sizing timeout").map((r) => r.toString())).toEqual([
      "cache",
      "sizing",
      "timeout",
    ]);
    expect(findWordRanges(root, "backoff 超时").map((r) => r.toString())).toEqual(["Backoff", "backoff", "超时"]);
    expect(findWordRanges(root, "back").map((r) => r.toString())).toEqual(["Back", "back"]);
  });
});
