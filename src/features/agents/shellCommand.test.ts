import { describe, expect, it } from "vitest";
import { commandPreview, commandProgram, splitLeadingCd } from "./shellCommand";
import { shellSummary } from "./shellSummary";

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
    'ls; ls crates; for f in docs/*.md; do cat "$f"; done',
    'for f in docs/{ROADMAP,TESTING}.md; do cat "$f"; done',
    "git log --format='%h|%s' | head",
    "sed -n '/## first phase/,$p' docs/ROADMAP.md; cat Cargo.toml",
    "python3 -c 'print(1)'\ngit status",
  ])("keeps the arguments and later commands in %s", (script) => expect(commandPreview(script)).toBe(script));

  it("starts at the script after standalone setup lines", () => {
    expect(commandPreview("cd /tmp\nMODE='cache'\npython3 check.py")).toBe("python3 check.py");
    expect(commandPreview("MODE=test python3 check.py")).toBe("MODE=test python3 check.py");
  });
});

describe("shellSummary", () => {
  it.each([
    [
      'ls; ls crates; for f in docs/{A,B}.md; do echo ==== $f; wc -l "$f"; done',
      "List current folder, crates · Count lines in docs/A.md +1",
    ],
    ["for f in docs/{A,B}.md; do grep -E '^#' \"$f\" | head -85; done", "Search docs/A.md +1"],
    [
      "sed -n '/## later/,$p' docs/ROADMAP.md; sed -n '1,8p' docs/COMPAT.md | head",
      "Read docs/ROADMAP.md, docs/COMPAT.md",
    ],
    [
      'cat docs/ARCHITECTURE.md; for f in docs/{ROADMAP,TESTING,COMPAT,BENCHMARKS,AGENTS-GUIDE}.md; do echo ==== $f; head -65 "$f"; done; ls crates',
      "Read docs/ARCHITECTURE.md \u00b7 Read first 65 lines of docs/ROADMAP.md +4 \u00b7 List crates",
    ],
    [
      'for f in docs/{ROADMAP,TESTING,COMPAT,BENCHMARKS,AGENTS-GUIDE}.md; do printf \'\\n--- %s\\n\' "$f"; head -35 "$f"; done; ls crates; git status --short',
      "Read first 35 lines of docs/ROADMAP.md +4 \u00b7 List crates \u00b7 Check Git status",
    ],
    [
      'for file in "doc one.md" doc2.md; do\n printf "%s" "$file"\n head -n 2 "${file}"\ndone',
      "Read first 2 lines of doc one.md +1",
    ],
    [
      'for f in docs/{ROADMAP,TESTING,COMPAT,BENCHMARKS,AGENTS-GUIDE}.md; do printf "%s" "$f"; custom-reader "$f"; done',
      "Run custom-reader",
    ],
    [
      'for f in docs/{ROADMAP,TESTING,COMPAT,BENCHMARKS,AGENTS-GUIDE}.md; do head -35 "$f"; rm "$f"; done',
      "Run head, rm",
    ],
    ["ls\ncat 'file name.md'", "List current folder · Read file name.md"],
    ["sed -i 's/a/b/' file; ls", undefined],
    ["cat input > output; ls", undefined],
    ["cat notes.md; rm copy.md", undefined],
    ["cat notes.md | tee copy.md", undefined],
    ['for f in docs/{A,B}.md; do rm "$f"; done', undefined],
    ["python3 check.py", undefined],
  ])("describes %s", (script, expected) => expect(shellSummary(script!)).toBe(expected));
});
