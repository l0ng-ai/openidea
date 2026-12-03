import { describe, expect, it } from "vitest";
import { checkoutDirName, cloneDirName } from "../clone";
import { svnLineError, svnLineName, svnPropertyChanges } from "../svn";

describe("Subversion helpers", () => {
  it("names the line New Branch creates", () => {
    expect(svnLineName("feature")).toBe("branches/feature");
    expect(svnLineName(" branches/x ")).toBe("branches/x");
    expect(svnLineName("tags/v1.0")).toBe("tags/v1.0");
    expect(svnLineError("feature")).toBeNull();
    expect(svnLineError("tags/v1.0")).toBeNull();
    expect(svnLineError("with space")).not.toBeNull();
    expect(svnLineError("tags/")).not.toBeNull();
  });

  it("sets changed properties and deletes removed ones", () => {
    const before = [
      { name: "svn:ignore", value: "*.o\n" },
      { name: "review", value: "yes" },
      { name: "gone", value: "x" },
    ];
    const after = [
      { name: "svn:ignore", value: "*.o\n*.tmp\n" },
      { name: "review", value: "yes" },
      { name: "new", value: "1" },
    ];
    expect(svnPropertyChanges(before, after)).toEqual([
      { name: "gone", value: null },
      { name: "svn:ignore", value: "*.o\n*.tmp\n" },
      { name: "new", value: "1" },
    ]);
    expect(svnPropertyChanges(before, before)).toEqual([]);
  });

  it("checks a project out into its own folder, not `trunk`", () => {
    expect(checkoutDirName("https://svn.example.com/repos/project/trunk")).toBe("project");
    expect(checkoutDirName("svn://host/project/branches/feature/")).toBe("project");
    expect(checkoutDirName("file:///srv/svn/tool")).toBe("tool");
    expect(cloneDirName("https://example.com/user/repo.git")).toBe("repo");
  });
});
