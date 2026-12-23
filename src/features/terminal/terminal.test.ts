import { afterEach, describe, expect, it, vi } from "vitest";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { sshItems } from "./TerminalView";
import { FIT_SETTLE_MS, PROCESS_RESIZE_DELAY_MS, fitScheduler, settledResize } from "./fit";
import { isAllowedIdeAction, isAllowedIdeShortcut, terminalKeyAction } from "./keys";
import { matchCounter } from "./FindBar";
import { buildSearchDecorations } from "./theme";
import { findTerminalLinks, resolvePath, trimUrl } from "./links";
import {
  layoutGroups,
  localizeTabName,
  nextTabName,
  removeFromLayout,
  reorderTabs,
  splitLayout,
  tabFullTitle,
  tabTitle,
  type TerminalTab,
} from "./store";
import { trimMiddle } from "./cli";
import type { SessionSnapshot } from "./session";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import type { Settings } from "@/bindings";
import { buildTheme, mix, parseColor, terminalFont, toHex } from "./theme";

describe("theme", () => {
  it("parses colour formats", () => {
    expect(parseColor("#0f1012")).toEqual([15, 16, 18, 1]);
    expect(parseColor("#fff")).toEqual([255, 255, 255, 1]);
    expect(parseColor("#00000080")?.[3]).toBeCloseTo(0.5, 2);
    expect(parseColor("rgb(1, 2, 3)")).toEqual([1, 2, 3, 1]);
    expect(parseColor("rgba(1 2 3 / 50%)")).toEqual([1, 2, 3, 0.5]);
    expect(parseColor("color(srgb 1 0 0.5)")).toEqual([255, 0, 127.5, 1]);
    expect(parseColor("var(--x)")).toBeNull();
  });

  it("mixes and formats", () => {
    expect(toHex(mix([0, 0, 0, 1], [255, 255, 255, 1], 0.5))).toBe("#808080");
  });

  it("derives a full palette from tokens", () => {
    const tokens: Record<string, string> = {
      "--bg-app": "#0f1012",
      "--fg": "#b9bbc1",
      "--fg-strong": "#e2e3e6",
      "--accent": "#8fa5d6",
      "--danger": "#c97a6f",
      "--success": "#8fae7e",
      "--warning": "#c9a35f",
      "--syn-keyword": "#8fa5d6",
      "--syn-annotation": "#a89bc4",
      "--syn-string": "#9fb88a",
      "--fg-subtle": "#6d7076",
      "--control-off": "#3a3b3f",
    };
    const theme = buildTheme((n) => tokens[n] ?? "");
    expect(theme.background).toBe("#0f1012");
    expect(theme.foreground).toBe("#b9bbc1");
    expect(theme.cursor).toBe("#8fa5d6");
    expect(theme.red).toBe("#c97a6f");
    expect(theme.brightWhite).toBe("#e2e3e6");
    for (const key of ["black", "cyan", "brightRed", "brightCyan", "selectionBackground"] as const) {
      expect(theme[key]).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(theme.brightRed).not.toBe(theme.red);
  });

  it("falls back when tokens are missing", () => {
    const theme = buildTheme(() => "");
    expect(theme.background).toBe("#0f1012");
    expect(theme.red).toMatch(/^#/);
  });
});

describe("terminal links", () => {
  it("finds URLs and file locations", () => {
    const links = findTerminalLinks("see https://example.com/x). error at src/main.rs:10:5 and ./a/b.ts:3");
    expect(links.map((l) => l.text)).toEqual(["https://example.com/x", "src/main.rs:10:5", "./a/b.ts:3"]);
    const file = links[1]!;
    expect(file.kind === "file" && [file.path, file.line, file.col]).toEqual(["src/main.rs", 10, 5]);
  });

  it("supports paren locations and absolute paths", () => {
    const [l] = findTerminalLinks("/Users/me/p/App.tsx(14,3): error");
    expect(l?.kind === "file" && [l.path, l.line, l.col]).toEqual(["/Users/me/p/App.tsx", 14, 3]);
  });

  it("keeps the directories and drive of Windows paths", () => {
    const loc = (text: string) =>
      findTerminalLinks(text).map((l) => (l.kind === "file" ? [l.text, l.path, l.line, l.col] : l.text));
    expect(loc("  --> src\\bin\\main.rs:10:5")).toEqual([["src\\bin\\main.rs:10:5", "src\\bin\\main.rs", 10, 5]]);
    expect(loc("    at run (C:\\p\\web\\index.js:3:7)")).toEqual([
      ["C:\\p\\web\\index.js:3:7", "C:\\p\\web\\index.js", 3, 7],
    ]);
    expect(loc("C:\\p\\Program.cs(10,5): error CS1002")).toEqual([
      ["C:\\p\\Program.cs(10,5)", "C:\\p\\Program.cs", 10, 5],
    ]);
    expect(loc(".\\main.go:5:2: undefined: x")).toEqual([[".\\main.go:5:2", ".\\main.go", 5, 2]]);
    expect(loc("D:/p/a/b.ts:4")).toEqual([["D:/p/a/b.ts:4", "D:/p/a/b.ts", 4, undefined]]);
  });

  it("keeps non-ASCII folder and file names in file locations", () => {
    const loc = (text: string) =>
      findTerminalLinks(text).map((l) => (l.kind === "file" ? [l.text, l.path, l.line, l.col] : l.text));
    expect(loc("error at src/组件/App.tsx:12:5")).toEqual([["src/组件/App.tsx:12:5", "src/组件/App.tsx", 12, 5]]);
    expect(loc("/home/me/проект/main.go:3")).toEqual([
      ["/home/me/проект/main.go:3", "/home/me/проект/main.go", 3, undefined],
    ]);
    expect(loc("C:\\Users\\José\\app\\index.js:7:1")).toEqual([
      ["C:\\Users\\José\\app\\index.js:7:1", "C:\\Users\\José\\app\\index.js", 7, 1],
    ]);
    expect(loc("~/项目/a.py:3")).toEqual([["~/项目/a.py:3", "~/项目/a.py", 3, undefined]]);
    expect(loc("「docs/说明.md:8」")).toEqual([["docs/说明.md:8", "docs/说明.md", 8, undefined]]);
    // The first name stays ASCII: CJK text runs into a path without a space.
    expect(loc("在src/a.ts:3行")).toEqual([["src/a.ts:3", "src/a.ts", 3, undefined]]);
    expect(loc("ファイルsrc/main.ts:10でエラー")).toEqual([["src/main.ts:10", "src/main.ts", 10, undefined]]);
    expect(loc("见main.go:12")).toEqual([["main.go:12", "main.go", 12, undefined]]);
    expect(loc("①src/a.ts:1")).toEqual([["src/a.ts:1", "src/a.ts", 1, undefined]]);
    expect(loc("错误：src/a.ts:3，请检查")).toEqual([["src/a.ts:3", "src/a.ts", 3, undefined]]);
  });

  it.each([
    "./app/[id]/page.tsx",
    "app/(shop)/cart/page.tsx",
    "/w/app/[[...slug]]/page.tsx",
    "src/app/@modal/(..)(..)photo/[id]/page.tsx",
    "src/routes/[year=integer]-[slug]/+page.ts",
    "app/(home,search)/[user].tsx",
    "pages/posts/[...slug].vue",
    "app\\(shop)\\[id]\\page.tsx",
    "C:\\w\\app\\[id]\\page.tsx",
    "app/[编号]/page.tsx",
  ])("keeps brackets in the folder and file names of %s", (path) => {
    const start = "    at Page (".length;
    expect(findTerminalLinks(`${path}:3:5`)).toMatchObject([{ kind: "file", start: 0, path, line: 3, col: 5 }]);
    expect(findTerminalLinks(`    at Page (${path}:3:5)`)).toMatchObject([{ start, path, line: 3, col: 5 }]);
    expect(findTerminalLinks(`${path}(3,5): error TS2322: no`)).toMatchObject([{ path, line: 3, col: 5 }]);
  });

  it("keeps brackets around or against a path out of it", () => {
    const paths = (text: string) => findTerminalLinks(text).map((l) => l.kind === "file" && l.path);
    for (const text of [
      "(src/a.ts:1:2)",
      "[src/a.ts:1:2]",
      "[vite]src/a.ts:1:2",
      "x(src/a.ts:1:2)",
      "docs/[a](src/a.ts:1:2)",
    ]) {
      expect(paths(text)).toEqual(["src/a.ts"]);
    }
    for (const text of ["[ERROR]/w/a.ts:1:2", "ok)/w/a.ts:1:2", "a/b(/w/a.ts:1:2", "a/(b]/w/a.ts:1:2"]) {
      expect(paths(text)).toEqual(["/w/a.ts"]);
    }
    for (const label of [
      "turbopack:///[project]",
      "webpack-internal:///(rsc)",
      "webpack://(rsc)",
      "webpack://_N_E/(rsc)",
      "webpack://@acme/web/(rsc)",
    ]) {
      expect(paths(`    at Page (${label}/app/[id]/page.tsx:1:2)`)).toEqual(["/app/[id]/page.tsx"]);
    }
    expect(paths("webpack-internal:///./app/(shop)/page.tsx:1:2")).toEqual(["/page.tsx"]);
    expect(paths("src/a.cs(10,5)src/b.cs(3,1)")).toEqual(["src/a.cs", "src/b.cs"]);
    expect(paths("src/a.cs(10)-src/b.cs(3)")).toEqual(["src/a.cs", "-src/b.cs"]);
  });

  it.each([
    ['  File "/w/app.py", line 12, in g', 'File "/w/app.py", line 12', "/w/app.py", 12],
    ['  File "/w/my dir/mod.py", line 2 in f', 'File "/w/my dir/mod.py", line 2', "/w/my dir/mod.py", 2],
    ['    |   File "rel.py", line 1', 'File "rel.py", line 1', "rel.py", 1],
    ['  File "C:\\my dir\\a.py", line 3, in <module>', 'File "C:\\my dir\\a.py", line 3', "C:\\my dir\\a.py", 3],
    ["Warning: Undefined variable $x in /w/b.php on line 2", "/w/b.php on line 2", "/w/b.php", 2],
    ["  thrown in /w/my dir/b.php on line 5", "/w/my dir/b.php on line 5", "/w/my dir/b.php", 5],
    ["Warning: Undefined variable $q in /w/tool on line 3", "/w/tool on line 3", "/w/tool", 3],
    ['Parse error: unexpected token ";" in src/bad.php on line 7', "src/bad.php on line 7", "src/bad.php", 7],
    ["Warning: x in C:\\my dir\\b.php on line 4", "C:\\my dir\\b.php on line 4", "C:\\my dir\\b.php", 4],
    [
      "Warning: x in /w/work in progress/b.php on line 5",
      "/w/work in progress/b.php on line 5",
      "/w/work in progress/b.php",
      5,
    ],
    ["error in /w/a.php: bad include in b.php on line 6", "b.php on line 6", "b.php", 6],
  ])("reads the line named after the path in %s", (output, text, path, line) => {
    expect(findTerminalLinks(output)).toEqual([
      { kind: "file", start: output.indexOf(text), end: output.indexOf(text) + text.length, text, path, line },
    ]);
  });

  it("reads each location of a line that has several", () => {
    const locations = (text: string) => findTerminalLinks(text).map((l) => l.kind === "file" && [l.path, l.line]);
    expect(locations("string given, called in /w/b.php on line 6 and defined in /w/c.php:5")).toEqual([
      ["/w/b.php", 6],
      ["/w/c.php", 5],
    ]);
    expect(locations("called in /w/b.php on line 6 and defined in /w/c.php on line 5")).toEqual([
      ["/w/b.php", 6],
      ["/w/c.php", 5],
    ]);
    expect(locations("Undefined variable $x in /w/b.php(3) : eval()'d code on line 1")).toEqual([["/w/b.php", 3]]);
  });

  it.each([
    '  File "<string>", line 1, in <module>',
    '  File "<frozen importlib._bootstrap>", line 1360, in _find_and_load',
    "Warning: Undefined variable $z in Command line code on line 1",
    "Parse error in Standard input code on line 1",
    "a mistake in the file on line 3",
    "syntax error in /etc/app.conf near 'x' on line 3",
    "syntax error in /etc/app.conf near foo.bar on line 3",
    "syntax error in /etc/app.conf, foo.bar on line 3",
    "syntax error in /etc/app.conf: unexpected end on line 3",
    "in main.c line 3",
    "Error in phar:///w/tool.phar/src/a.php on line 3",
    "see /w/b.php on line",
  ])("finds no file location in %s", (output) => {
    expect(findTerminalLinks(output)).toEqual([]);
  });

  it("ignores plain numbers and URL ports", () => {
    expect(findTerminalLinks("12:30 http://localhost:3000").map((l) => l.kind)).toEqual(["url"]);
  });

  it("opens file:// URLs as file locations", () => {
    const line = "[ERROR] file:///develop/mc/src/main/kotlin/top/A%20B.kt:15:56 Unresolved reference 'x'.";
    expect(findTerminalLinks(line)).toEqual([
      expect.objectContaining({ kind: "file", path: "/develop/mc/src/main/kotlin/top/A B.kt", line: 15, col: 56 }),
    ]);
    expect(findTerminalLinks("see file:///C:/work/a.kt:3")).toEqual([
      expect.objectContaining({ kind: "file", path: "C:/work/a.kt", line: 3, col: undefined }),
    ]);
    expect(findTerminalLinks("file://host/srv/x.txt")).toEqual([
      expect.objectContaining({ kind: "file", path: "/srv/x.txt", line: undefined }),
    ]);
  });

  it("ends a URL at CJK punctuation, which text puts after it without a space", () => {
    const texts = (line: string) => findTerminalLinks(line).map((l) => l.text);
    expect(texts("本地地址：http://localhost:5173/，按 Ctrl+C 退出")).toEqual(["http://localhost:5173/"]);
    expect(texts("请访问（https://a.dev/x?y=1）。")).toEqual(["https://a.dev/x?y=1"]);
    expect(texts("「https://a.dev/x」を開く、https://b.dev。")).toEqual(["https://a.dev/x", "https://b.dev"]);
    // Letters stay part of the path, and a file name may hold any punctuation.
    expect(texts("http://localhost:8080/文档/a.html")).toEqual(["http://localhost:8080/文档/a.html"]);
    expect(texts("file:///p/说明（新）.md:3")).toEqual(["file:///p/说明（新）.md:3"]);
  });

  it("trims trailing punctuation from URLs", () => {
    expect(trimUrl("https://a.dev/x.")).toBe("https://a.dev/x");
    expect(trimUrl("https://a.dev/(x)")).toBe("https://a.dev/(x)");
    expect(trimUrl("https://a.dev/x)")).toBe("https://a.dev/x");
  });

  it("finds a file location after a long build token without stalling", () => {
    const prefix = "a".repeat(14_000) + " ";
    findTerminalLinks("src/main.rs:10:5"); // Warm up the matcher.
    const t0 = performance.now();
    const links = findTerminalLinks(prefix + "src/main.rs:10:5");
    // Scanning the entire line took over 300 ms; skipping the first token takes under 1 ms.
    expect(performance.now() - t0).toBeLessThan(50);
    expect(links).toMatchObject([{ kind: "file", start: prefix.length, path: "src/main.rs", line: 10, col: 5 }]);
  });

  it("resolves paths against the cwd", () => {
    expect(resolvePath("src/a.ts", "/p")).toBe("/p/src/a.ts");
    expect(resolvePath("../b.ts", "/p/web")).toBe("/p/b.ts");
    expect(resolvePath("/abs/c.ts", "/p")).toBe("/abs/c.ts");
    expect(resolvePath("~/d.ts", "/p", "/Users/me")).toBe("/Users/me/d.ts");
  });

  it("resolves paths against a Windows cwd (#705)", () => {
    expect(resolvePath("a/main.php", "C:\\Users\\me\\proj")).toBe("C:/Users/me/proj/a/main.php");
    expect(resolvePath("a\\main.php", "C:/Users/me/proj")).toBe("C:/Users/me/proj/a/main.php");
    expect(resolvePath("C:\\abs\\d.ts", "C:/p")).toBe("C:/abs/d.ts");
    expect(resolvePath("~/e.ts", "C:/p", "C:\\Users\\me")).toBe("C:/Users/me/e.ts");
    expect(resolvePath("../f.ts", "C:/p/web")).toBe("C:/p/f.ts");
  });
});

describe("terminal keys", () => {
  const key = (k: Partial<KeyboardEvent>) =>
    ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...k }) as KeyboardEvent;

  it("sends Ctrl+letter to the shell instead of IDE shortcuts", () => {
    expect(terminalKeyAction(key({ key: "r", code: "KeyR", ctrlKey: true }), false)).toEqual({
      kind: "send",
      data: "\x12",
    });
    expect(terminalKeyAction(key({ key: "d", code: "KeyD", ctrlKey: true }), false)).toEqual({
      kind: "send",
      data: "\x04",
    });
    expect(terminalKeyAction(key({ key: "c", code: "KeyC", ctrlKey: true }), false)).toEqual({
      kind: "send",
      data: "\x03",
    });
    expect(terminalKeyAction(key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }), true)).toEqual({
      kind: "copy",
    });
    // Without a selection it reaches the shell as nothing, but a program tracking the mouse
    // (Claude Code) keeps its own selection and copies it on ^C.
    const ctrlShiftC = key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });
    expect(terminalKeyAction(ctrlShiftC, false)).toEqual({ kind: "pass" });
    expect(terminalKeyAction(ctrlShiftC, false, true)).toEqual({ kind: "send", data: "\x03" });
    expect(terminalKeyAction(ctrlShiftC, true, true)).toEqual({ kind: "copy" });
    expect(terminalKeyAction(key({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true }), false)).toEqual({
      kind: "paste",
    });
    // Ctrl+Shift+T is New Tab in the IDE keymap; Ctrl+T still goes to the shell.
    expect(terminalKeyAction(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true }), false)).toEqual({
      kind: "pass",
    });
    expect(terminalKeyAction(key({ key: "t", code: "KeyT", ctrlKey: true }), false)).toEqual({
      kind: "send",
      data: "\x14",
    });
    // AZERTY: the key typing "z" is physically KeyW; Ctrl+Z must send ^Z (SIGTSTP), not ^W.
    expect(terminalKeyAction(key({ key: "z", code: "KeyW", ctrlKey: true }), false)).toEqual({
      kind: "send",
      data: "\x1a",
    });
    // Non-QWERTY Ctrl+Shift+C / V / T match the typed letter, not the physical key.
    expect(terminalKeyAction(key({ key: "C", code: "KeyI", ctrlKey: true, shiftKey: true }), true)).toEqual({
      kind: "copy",
    });
    expect(terminalKeyAction(key({ key: "V", code: "KeyPeriod", ctrlKey: true, shiftKey: true }), false)).toEqual({
      kind: "paste",
    });
    expect(terminalKeyAction(key({ key: "T", code: "KeyK", ctrlKey: true, shiftKey: true }), false)).toEqual({
      kind: "pass",
    });
    expect(terminalKeyAction(key({ key: "J", code: "KeyC", ctrlKey: true, shiftKey: true }), true)).toEqual({
      kind: "send",
      data: "\x0a",
    });
  });

  it.each([
    { key: "c", code: "KeyC", ctrlKey: true },
    { key: "c", code: "KeyI", ctrlKey: true },
    { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true },
    { key: "c", code: "KeyC", metaKey: true },
  ])("copies terminal selections with %o", (stroke) => {
    usePlatform.setState({ os: "windows" });
    try {
      expect(terminalKeyAction(key(stroke), true)).toEqual({ kind: "copy" });
    } finally {
      usePlatform.setState({ os: "macos" });
    }
  });

  it("pastes on plain Ctrl+V only on Windows", () => {
    const ctrlV = key({ key: "v", code: "KeyV", ctrlKey: true });
    try {
      usePlatform.setState({ os: "windows" });
      expect(terminalKeyAction(ctrlV, false)).toEqual({ kind: "paste" });
      usePlatform.setState({ os: "linux" });
      expect(terminalKeyAction(ctrlV, false)).toEqual({ kind: "send", data: "\x16" });
    } finally {
      usePlatform.setState({ os: "macos" });
    }
    expect(terminalKeyAction(ctrlV, false)).toEqual({ kind: "send", data: "\x16" });
  });

  it("keeps Ctrl+C as interrupt on macOS even with a selection", () => {
    usePlatform.setState({ os: "macos" });
    expect(terminalKeyAction(key({ key: "c", code: "KeyC", ctrlKey: true }), true)).not.toEqual({ kind: "copy" });
  });

  it("implements macOS conveniences", () => {
    expect(terminalKeyAction(key({ key: "c", metaKey: true }), true)).toEqual({ kind: "copy" });
    expect(terminalKeyAction(key({ key: "c", metaKey: true }), false)).toEqual({ kind: "pass" });
    expect(terminalKeyAction(key({ key: "k", metaKey: true }), false)).toEqual({ kind: "clear" });
    expect(terminalKeyAction(key({ key: "t", metaKey: true }), false)).toEqual({ kind: "pass" });
    expect(terminalKeyAction(key({ key: "v", metaKey: true }), false)).toEqual({ kind: "paste" });
    expect(terminalKeyAction(key({ key: "f", metaKey: true }), false)).toEqual({ kind: "find" });
    expect(terminalKeyAction(key({ key: "ArrowLeft", altKey: true }), false)).toEqual({ kind: "send", data: "\x1bb" });
    expect(terminalKeyAction(key({ key: "Escape" }), false)).toEqual({ kind: "send", data: "\x1b" });
  });

  it("leaves other IDE shortcuts alone", () => {
    expect(terminalKeyAction(key({ key: "F12", altKey: true }), false)).toEqual({ kind: "pass" });
    expect(terminalKeyAction(key({ key: "1", metaKey: true }), false)).toEqual({ kind: "pass" });
    expect(terminalKeyAction(key({ key: "a" }), false)).toEqual({ kind: "pass" });
  });

  it("sends Shift+Enter as Esc+Return, a newline for Claude Code instead of submitting", () => {
    expect(terminalKeyAction(key({ key: "Enter", code: "Enter", shiftKey: true }), false)).toEqual({
      kind: "send",
      data: "\x1b\r",
    });
    expect(terminalKeyAction(key({ key: "Enter", code: "NumpadEnter", shiftKey: true }), true)).toEqual({
      kind: "send",
      data: "\x1b\r",
    });
    expect(terminalKeyAction(key({ key: "Enter", code: "Enter" }), false)).toEqual({ kind: "pass" });
    for (const mod of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      expect(terminalKeyAction(key({ key: "Enter", code: "Enter", shiftKey: true, ...mod }), false)).toEqual({
        kind: "pass",
      });
    }
  });

  it("clears a selection with Escape before sending it", () => {
    expect(terminalKeyAction(key({ key: "Escape" }), true)).toEqual({ kind: "clearSelection" });
    expect(terminalKeyAction(key({ key: "Escape", shiftKey: true }), true)).toEqual({ kind: "send", data: "\x1b" });
  });

  it("lets shortcuts of IDEA's allowed actions reach the IDE", () => {
    const bindings: Array<[string, string]> = [
      ["Ctrl+Shift+A", "navigate.findAction"],
      ["Ctrl+N", "navigate.gotoClass"],
      ["Ctrl+E", "navigate.recentFiles"],
      ["Ctrl+K", "vcs.commit"],
      ["Ctrl+Shift+K", "vcs.push"],
      ["Shift+Escape", "toolwindow.hideActive"],
      ["Ctrl+W Ctrl+F", "terminal.find"],
      ["Ctrl+T", "terminal.newInEditor"],
      ["Ctrl+N", "terminal.new"],
    ];
    expect(isAllowedIdeShortcut("Ctrl+Shift+A", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+N", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+Shift+K", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Shift+Escape", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+W", bindings)).toBe(true);
    // terminal.newInEditor only escapes in an editor terminal tab, and terminal.new only in the tool window.
    expect(isAllowedIdeShortcut("Ctrl+T", bindings, false)).toBe(false);
    expect(isAllowedIdeShortcut("Ctrl+T", bindings, true)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+N", [["Ctrl+N", "terminal.new"]], false)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+N", [["Ctrl+N", "terminal.new"]], true)).toBe(false);
    // Ctrl+E (end of line) and actions outside the list stay with the shell.
    expect(isAllowedIdeShortcut("Ctrl+E", bindings)).toBe(false);
    expect(isAllowedIdeShortcut("Ctrl+K", bindings)).toBe(false);
    expect(isAllowedIdeShortcut("Ctrl+R", bindings)).toBe(false);
    // The key reaches only the allowed action, not another one bound to it (#7889).
    expect(isAllowedIdeAction("terminal.new", "Ctrl+Shift+T")).toBe(true);
    expect(isAllowedIdeAction("editor.reopenClosedTab", "Ctrl+Shift+T")).toBe(false);
  });

  it("lets Next / Previous Tab switch terminal tabs, except on the shell's Alt+Left / Alt+Right", () => {
    const bindings: Array<[string, string]> = [
      ["Ctrl+Right", "editor.nextTab"],
      ["Meta+Shift+]", "editor.nextTab"],
      ["Ctrl+Left", "editor.prevTab"],
      ["Alt+Right", "editor.nextTab"],
      ["Alt+Left", "editor.prevTab"],
    ];
    expect(isAllowedIdeShortcut("Ctrl+Right", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Meta+Shift+]", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Ctrl+Left", bindings)).toBe(true);
    expect(isAllowedIdeShortcut("Alt+Right", bindings)).toBe(false);
    expect(isAllowedIdeShortcut("Alt+Left", bindings)).toBe(false);
  });
});

describe("tab names", () => {
  it("numbers duplicates like IDEA", () => {
    expect(nextTabName([])).toBe("Local");
    expect(nextTabName(["Local"])).toBe("Local (2)");
    expect(nextTabName(["Local", "Local (2)"])).toBe("Local (3)");
    expect(nextTabName(["Local"], "api")).toBe("api");
  });

  it("localizes a default name but not its duplicate counter", () => {
    const zh = (text: string) => (text === "Local" ? "本地" : text);
    expect(localizeTabName("Local", zh)).toBe("本地");
    expect(localizeTabName("Local (2)", zh)).toBe("本地 (2)");
    expect(localizeTabName("Local (12)", zh)).toBe("本地 (12)");
    expect(localizeTabName("app (2)", zh)).toBe("app (2)");
    expect(localizeTabName("My Tab (2) Name", zh)).toBe("My Tab (2) Name");
  });
});

describe("tab order", () => {
  const ids = (tabs: { id: string }[]) => tabs.map((t) => t.id).join("");
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("moves a dragged tab to the insertion index", () => {
    expect(ids(reorderTabs(tabs, "a", 3))).toBe("bca");
    expect(ids(reorderTabs(tabs, "a", 2))).toBe("bac");
    expect(ids(reorderTabs(tabs, "c", 0))).toBe("cab");
    expect(ids(reorderTabs(tabs, "b", 1))).toBe("abc");
    expect(ids(reorderTabs(tabs, "b", 2))).toBe("abc");
  });

  it("ignores unknown tabs", () => expect(ids(reorderTabs(tabs, "x", 0))).toBe("abc"));
});

describe("terminal find", () => {
  it("formats the match counter", () => {
    expect(matchCounter(null, "x")).toBe("");
    expect(matchCounter({ index: 2, count: 12 }, "x")).toBe("3/12");
    expect(matchCounter({ index: -1, count: 2000 }, "x")).toBe("2000+");
    expect(matchCounter({ index: -1, count: 0 }, "x")).toBe("0 results");
    expect(matchCounter({ index: 0, count: 3 }, "")).toBe("");
  });

  it("builds #rrggbb search decorations from tokens", () => {
    const d = buildSearchDecorations((n) => (n === "--match" ? "#8fa5d6" : n === "--bg-app" ? "#000000" : ""));
    for (const v of Object.values(d)) expect(v).toMatch(/^#[0-9a-f]{6}$/);
    expect(d.matchOverviewRuler).toBe("#8fa5d6");

    const fromSearchTokens = buildSearchDecorations((n) => {
      if (n === "--bg-app") return "#191a1c";
      if (n === "--bg-search-match") return "#ba9752";
      if (n === "--bg-search-match-current") return "#f2c55c";
      return "";
    });
    expect(fromSearchTokens.matchBackground).toBe("#ba9752");
    expect(fromSearchTokens.activeMatchBackground).toBe("#f2c55c");
    expect(fromSearchTokens.activeMatchBorder).toBe("#f2c55c");
  });
});

describe("split layout", () => {
  it("nests a split when the orientation changes", () => {
    let l = splitLayout("a", "a", "b", "vertical", "g1");
    expect(l).toEqual({ id: "g1", orientation: "vertical", children: ["a", "b"] });
    l = splitLayout(l, "b", "c", "horizontal", "g2");
    expect(l).toEqual({
      id: "g1",
      orientation: "vertical",
      children: ["a", { id: "g2", orientation: "horizontal", children: ["b", "c"] }],
    });
    l = splitLayout(l, "a", "d", "vertical", "g3");
    expect(layoutGroups(l)).toEqual(["a", "d", "b", "c"]);
  });

  it("collapses single-child splits on removal", () => {
    const l = splitLayout(splitLayout("a", "a", "b", "vertical", "g1"), "b", "c", "horizontal", "g2");
    expect(removeFromLayout(l, "a")).toEqual({ id: "g2", orientation: "horizontal", children: ["b", "c"] });
    expect(removeFromLayout(l, "c")).toEqual({ id: "g1", orientation: "vertical", children: ["a", "b"] });
    expect(removeFromLayout("a", "a")).toBeNull();
  });
});

describe("terminalFont", () => {
  const BASE = '"JetBrains Mono", "JetBrains Mono Variable", ui-monospace, Menlo, monospace';
  const t = {
    useEditorFont: true,
    fontFamily: "JetBrains Mono",
    fontSize: 10,
    lineHeight: 1,
    fallbackFontFamily: "",
    columnWidth: 1,
  };
  const editor = { fontFamily: "JetBrains Mono", fontSize: 10, lineHeight: 12 };
  const head = (family: string) => family.slice(0, family.indexOf('"Symbols Nerd Font"'));

  it.each([
    // #26: "Use editor font" with the default family must reach the bundled face, not the system monospace.
    [
      "editor font, default family",
      t,
      editor,
      `"JetBrains Mono", "JetBrains Mono Variable", ${BASE.replace(", monospace", "")}, `,
    ],
    [
      "editor font, no editor settings",
      t,
      undefined,
      `"JetBrains Mono", "JetBrains Mono Variable", ${BASE.replace(", monospace", "")}, `,
    ],
    [
      "editor font, custom family",
      t,
      { ...editor, fontFamily: "Fira Code" },
      `"Fira Code", ${BASE.replace(", monospace", "")}, `,
    ],
    [
      "editor font, editor fallback",
      t,
      { ...editor, fallbackFont: "PingFang SC" },
      `"JetBrains Mono", "JetBrains Mono Variable", "PingFang SC", ${BASE.replace(", monospace", "")}, `,
    ],
    [
      "own font, default family",
      { ...t, useEditorFont: false },
      editor,
      `"JetBrains Mono", "JetBrains Mono Variable", ${BASE.replace(", monospace", "")}, `,
    ],
    [
      "own font, custom + fallback",
      { ...t, useEditorFont: false, fontFamily: "Hack", fallbackFontFamily: "PingFang SC" },
      editor,
      `"Hack", "PingFang SC", ${BASE.replace(", monospace", "")}, `,
    ],
  ])("%s resolves through the bundled stack", (_, settings, ed, expected) => {
    const font = terminalFont(settings, ed, BASE);
    expect(head(font.family)).toBe(expected);
    expect(font.family.endsWith(", monospace")).toBe(true);
    expect(font.family).not.toContain("var(");
  });

  it("resolves bundled Inter in inherited, independent and fallback selections", () => {
    expect(terminalFont(t, { ...editor, fontFamily: "Inter" }, BASE).family).toMatch(/^"Inter", "Inter Variable",/);
    expect(terminalFont({ ...t, useEditorFont: false, fontFamily: "Inter" }, editor, BASE).family).toMatch(
      /^"Inter", "Inter Variable",/,
    );
    expect(terminalFont({ ...t, fallbackFontFamily: "Inter" }, editor, BASE).family).toContain(
      '"Inter", "Inter Variable"',
    );
    expect(terminalFont(t, { ...editor, fallbackFont: "Inter" }, BASE).family).toContain('"Inter", "Inter Variable"');
  });

  it("prefers the terminal's fallback over the editor's", () => {
    const font = terminalFont(
      { ...t, fallbackFontFamily: "Sarasa Mono SC" },
      { ...editor, fallbackFont: "Source Code Pro" },
      BASE,
    );
    expect(font.family).toContain('"Sarasa Mono SC"');
    // The CJK faces are always named (see the test below), so the editor's pick must not be one.
    expect(font.family).not.toContain("Source Code Pro");
  });

  it("follows the editor's Typography Settings weights with Use editor font", () => {
    const f = terminalFont(t, { ...editor, fontWeight: 300, boldFontWeight: 600 }, BASE);
    expect([f.weight, f.boldWeight]).toEqual([300, 600]);
    const d = terminalFont(t, editor, BASE);
    expect([d.weight, d.boldWeight]).toEqual([400, 700]);
  });

  it("keeps regular / bold for the terminal's own font", () => {
    const f = terminalFont({ ...t, useEditorFont: false }, { ...editor, fontWeight: 300, boldFontWeight: 600 }, BASE);
    expect([f.weight, f.boldWeight]).toEqual([400, 700]);
  });

  it("keeps the terminal's line height with Use editor font", () => {
    expect(terminalFont(t, { ...editor, lineHeight: 21 }, BASE).lineHeight).toBe(1);
    expect(terminalFont({ ...t, lineHeight: 1.2 }, editor, BASE).lineHeight).toBe(1.2);
  });

  it("prefers full-width Nerd Font fallbacks ahead of shrunk Mono variants", () => {
    const { family } = terminalFont(t, editor, BASE);
    expect(family.indexOf('"Symbols Nerd Font"')).toBeLessThan(family.indexOf('"Symbols Nerd Font Mono"'));
    expect(family.indexOf('"JetBrainsMono Nerd Font"')).toBeLessThan(family.indexOf('"JetBrainsMono Nerd Font Mono"'));
  });

  it("turns the column width into letter spacing", () => {
    expect(terminalFont({ ...t, useEditorFont: false }, editor, BASE).letterSpacing).toBe(0);
    expect(terminalFont({ ...t, useEditorFont: false, columnWidth: 1.5 }, editor, BASE).letterSpacing).toBe(3);
  });
  it("names CJK faces after the icon fonts so a wide character keeps two cells", () => {
    const { family } = terminalFont(t, editor, BASE);
    // After the icon fonts: they must win their own glyphs, and only CJK falls through to these.
    expect(family.indexOf('"Microsoft YaHei"')).toBeGreaterThan(family.indexOf('"Symbols Nerd Font"'));
    expect(family).toContain('"PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"');
    expect(family.endsWith(', "Source Han Sans SC", monospace')).toBe(true);
  });
  it("names Latin monospace faces before the CJK ones, whose Latin glyphs are proportional", () => {
    // A Linux box without the chosen font: Latin must stop at a monospace face, not Noto Sans CJK.
    for (const font of [
      terminalFont(t, editor, BASE),
      terminalFont({ ...t, useEditorFont: false, fontFamily: "Missing Mono" }, editor, BASE),
    ]) {
      const at = (face: string) => font.family.indexOf(`"${face}"`);
      expect(at("DejaVu Sans Mono")).toBeGreaterThan(at("Symbols Nerd Font"));
      expect(at("Consolas")).toBeLessThan(at("Microsoft YaHei"));
      expect(at("DejaVu Sans Mono")).toBeLessThan(at("Noto Sans CJK SC"));
    }
  });
});

describe("new session menu", () => {
  it("lists each saved SSH connection that has a host, by name or user@host", () => {
    const config = (id: string, name: string, host: string) =>
      ({ id, name, host, user: "deploy", port: null }) as unknown as SshConfigValid;
    const items = sshItems([config("a", "Build box", "b1"), config("b", "", "b2"), config("c", "Draft", "")]);
    expect(items).toMatchObject([
      { action: "ssh.startSession", arg: "a", label: "Build box" },
      { action: "ssh.startSession", arg: "b", label: "deploy@b2" },
    ]);
    expect(items).toHaveLength(2);
  });
});

describe("terminal tab titles", () => {
  const tab: TerminalTab = {
    id: "t1",
    name: "Local",
    generatedName: true,
    customName: null,
    shell: null,
    session: "s1",
    group: "g1",
  };
  const snap = (appTitle: string | null, commandRunning = true): Record<string, SessionSnapshot> => ({
    s1: {
      status: "running",
      exitCode: null,
      title: "zsh",
      appTitle,
      commandRunning,
      progress: null,
      working: commandRunning,
      cwd: "/p",
      unseenDone: false,
    },
  });

  it("shows the default name at the prompt, whatever title the shell sets", () => {
    expect(tabTitle(tab, snap("thomas@mac: ~/repo", false))).toBe("Local");
    expect(tabFullTitle(tab, snap("thomas@mac: ~/repo", false))).toBe("Local");
  });

  it("follows the title the running program sets, else the default name", () => {
    expect(tabTitle(tab, snap(null))).toBe("Local");
    expect(tabTitle(tab, snap("Local"), () => "本地")).toBe("Local");
    expect(tabTitle(tab, snap("vim notes.md"))).toBe("vim notes.md");
    const long = "ssh deploy@build-server-01.internal.example.com";
    expect(tabTitle(tab, snap(long))).toHaveLength(30);
    expect(tabTitle(tab, snap(long))).toBe(trimMiddle(long, 30));
    expect(tabFullTitle(tab, snap(long))).toBe(long);
  });

  it("can keep an SSH connection's name over the remote host's title", () => {
    const ssh = snap("deploy@build-01: ~");
    ssh.s1!.ssh = true;
    expect(tabTitle(tab, ssh)).toBe("deploy@build-01: ~");
    useProject.setState({
      settings: { terminal: { keepSshTabName: true, appTitleAsTabName: "always" } } as unknown as Settings,
    });
    try {
      expect(tabTitle(tab, ssh)).toBe("Local");
      expect(tabFullTitle(tab, ssh)).toBe("Local");
      expect(tabTitle(tab, snap("vim notes.md"))).toBe("vim notes.md");
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("uses the program's title always or never, per Settings › Terminal", () => {
    const set = (appTitleAsTabName: string) =>
      useProject.setState({ settings: { terminal: { appTitleAsTabName } } as unknown as Settings });
    try {
      set("always");
      expect(tabTitle(tab, snap("claude", false))).toBe("claude");
      set("off");
      expect(tabTitle(tab, snap("vim notes.md"))).toBe("Local");
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("keeps a name the user gave the tab", () => {
    const renamed = { ...tab, customName: "Server" };
    expect(tabTitle(renamed, snap("top"))).toBe("Server");
    expect(tabFullTitle(renamed, snap("top"))).toBe("Server");
  });

  it("elides the middle", () => {
    expect(trimMiddle("abcdefghij", 5)).toBe("ab…ij");
    expect(trimMiddle("abc", 5)).toBe("abc");
  });
});

describe("fit scheduling", () => {
  afterEach(() => vi.useRealTimers());

  it("fits an idle terminal on the next frame, and a resizing one once it settles", () => {
    vi.useFakeTimers();
    const fit = vi.fn();
    const f = fitScheduler(fit);
    f.schedule();
    f.schedule();
    vi.advanceTimersToNextFrame();
    expect(fit).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 30; i++) {
      f.schedule();
      vi.advanceTimersByTime(16);
    }
    expect(fit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(FIT_SETTLE_MS);
    expect(fit).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(FIT_SETTLE_MS);
    f.schedule();
    f.cancel();
    vi.advanceTimersByTime(FIT_SETTLE_MS * 2);
    expect(fit).toHaveBeenCalledTimes(2);
  });

  it("keeps a new terminal on the frame schedule until it can measure its grid", () => {
    vi.useFakeTimers();
    const fit = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const scheduler = fitScheduler(fit);
    scheduler.schedule();
    vi.advanceTimersToNextFrame();
    scheduler.schedule();
    scheduler.schedule();
    vi.advanceTimersToNextFrame();
    expect(fit).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fits a lone second request after it settles without needing another request", () => {
    vi.useFakeTimers();
    const fit = vi.fn();
    const f = fitScheduler(fit);
    f.schedule();
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(40);
    f.schedule();
    vi.advanceTimersByTime(FIT_SETTLE_MS - 1);
    expect(fit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(fit).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fits without animation frames in a background window", () => {
    vi.useFakeTimers();
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    const fit = vi.fn();
    try {
      fitScheduler(fit).schedule();
      vi.advanceTimersByTime(100);
      expect(fit).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      frame.mockRestore();
    }
  });

  it.each([false, true])("cancels all pending work after repeated requests: %s", (repeated) => {
    vi.useFakeTimers();
    const fit = vi.fn();
    const f = fitScheduler(fit);
    f.schedule();
    if (repeated) f.schedule();
    f.cancel();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(FIT_SETTLE_MS * 2);
    expect(fit).not.toHaveBeenCalled();
  });

  it("flushes a deferred fit immediately and leaves no delayed duplicate", () => {
    vi.useFakeTimers();
    const fit = vi.fn();
    const f = fitScheduler(fit);
    f.schedule();
    f.schedule();
    f.flush();
    expect(fit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(FIT_SETTLE_MS * 2);
    expect(fit).toHaveBeenCalledOnce();
  });

  it("reports only the size the terminal settles on", () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const r = settledResize(report);
    r.resized(80, 20);
    vi.advanceTimersByTime(PROCESS_RESIZE_DELAY_MS / 2);
    r.resized(80, 24);
    vi.advanceTimersByTime(PROCESS_RESIZE_DELAY_MS);
    expect(report).toHaveBeenCalledExactlyOnceWith(80, 24);
  });
});
