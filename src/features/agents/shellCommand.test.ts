import { describe, expect, it } from "vitest";
import { commandPreview, commandProgram, splitLeadingCd } from "./shellCommand";

describe("splitLeadingCd", () => {
  it("takes the folder off the front", () => {
    expect(splitLeadingCd("cd /repo && git status")).toEqual({ command: "git status", dir: "/repo" });
    expect(splitLeadingCd(`cd "/my repo/" ; ls`)).toEqual({ command: "ls", dir: "/my repo" });
    expect(splitLeadingCd("cd /tmp")).toEqual({ command: "cd /tmp", dir: null });
  });
});

describe("commandProgram", () => {
  it.each<[string, string | null]>([
    ["cd /tmp/example\nMODE='test; value'\npython3 -c 'print(1)'\ncurl example.com", "python3"],
    ['cd "my project" && CI=1 pnpm test && git status', "pnpm"],
    ["rg cache src | sort", "rg"],
    ["/usr/bin/git status", "git"],
    ["if test -f package.json; then pnpm test; fi", null],
    ["cd /tmp", null],
    ["MODE=cache", null],
    ["$PYTHON script.py", null],
  ])("labels %s", (command, expected) => {
    expect(commandProgram(command)).toBe(expected);
  });
});

describe("commandPreview", () => {
  it.each([
    ['ls; ls crates; for f in docs/*.md; do cat "$f"; done', "ls …"],
    ['for f in docs/{ROADMAP,TESTING}.md; do cat "$f"; done', "for f in …"],
    ["git status --short", "git status --short"],
    ["git log --format='%h|%s' | head", "git log --format='%h|%s' …"],
    ["rg 'a;b' src", "rg 'a;b' src"],
    ["python3 -c 'print(1)'\ngit status", "python3 -c 'print(1)' …"],
    ["sed -n '/## first phase/,$p' docs/ROADMAP.md; cat Cargo.toml", "sed …"],
  ])("previews %s", (script, expected) => expect(commandPreview(script)).toBe(expected));
});
