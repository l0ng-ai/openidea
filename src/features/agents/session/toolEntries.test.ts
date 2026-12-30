import { describe, expect, it } from "vitest";
import { pathInTitle } from "./toolEntries";

const span = (title: string, path: string) => {
  const at = pathInTitle(title, path);
  return at && title.slice(at.from, at.to);
};

describe("pathInTitle", () => {
  it("finds the word of the title that names the file", () => {
    expect(span("Read src/index.ts", "/repo/src/index.ts")).toBe("src/index.ts");
    expect(span("Read pom.xml", "/repo/pom.xml")).toBe("pom.xml");
    expect(span("Read src\\index.ts", "C:/repo/src/index.ts")).toBe("src\\index.ts");
    // A line suffix stays part of the link text.
    expect(span("Read src/a.ts (1 - 40)", "/repo/src/a.ts")).toBe("src/a.ts");
    expect(span("Read src/a.ts:12", "/repo/src/a.ts")).toBe("src/a.ts:12");
  });
  it("is null when the title doesn't name the file", () => {
    expect(pathInTitle("Search for foo", "/repo/src/a.ts")).toBeNull();
    expect(pathInTitle("Read", "/")).toBeNull();
  });
  it("matches compacted Claude worktree roots in titles", () => {
    expect(span('grep "foo" wt:agent-ae25bd87', "/repo/.claude/worktrees/agent-ae25bd8706bde6c50")).toBe(
      "wt:agent-ae25bd87",
    );
    expect(
      span(
        "Read wt:agent-ae25bd87/tests/test_web_x.py",
        "/repo/.claude/worktrees/agent-ae25bd8706bde6c50/tests/test_web_x.py",
      ),
    ).toBe("wt:agent-ae25bd87/tests/test_web_x.py");
  });
});
