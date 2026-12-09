import { describe, expect, it } from "vitest";
import { commandProgram, splitLeadingCd } from "./shellCommand";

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
