import { describe, expect, it } from "vitest";
import type { SvnBranchLayout } from "@/bindings";
import {
  branchesIn,
  intersectingChanges,
  isAncestorOrSame,
  mergeCommitMessage,
  mergesFromSelf,
  sameLocalPath,
  sourceUrlIn,
  urlTail,
} from "../svnMergeFromModel";

const repo = "https://svn.example.com/repo";

function layout(currentUrl: string, extra: Partial<SvnBranchLayout> = {}): SvnBranchLayout {
  return {
    currentUrl,
    repositoryRoot: repo,
    trunkUrl: `${repo}/trunk`,
    branchLocations: [`${repo}/branches`, `${repo}/tags`],
    branches: [
      { name: "feat", url: `${repo}/branches/feat`, kind: "branch", revision: 7, timeMs: 0 },
      { name: "v1", url: `${repo}/tags/v1`, kind: "tag", revision: 9, timeMs: 0 },
    ],
    ...extra,
  };
}

describe("urls", () => {
  it("takes the decoded last segment", () => {
    expect(urlTail(`${repo}/trunk`)).toBe("trunk");
    expect(urlTail(`${repo}/branches/`)).toBe("branches");
    expect(urlTail(`${repo}/branches/my%20branch`)).toBe("my branch");
    expect(urlTail(`${repo}/branches/100%`)).toBe("100%");
  });

  it("tells ancestors from names that only share a prefix", () => {
    expect(isAncestorOrSame(`${repo}/trunk`, `${repo}/trunk`)).toBe(true);
    expect(isAncestorOrSame(`${repo}/trunk/`, `${repo}/trunk/app`)).toBe(true);
    expect(isAncestorOrSame(`${repo}/trunk`, `${repo}/trunk2`)).toBe(false);
    expect(isAncestorOrSame(`${repo}/trunk/app`, `${repo}/trunk`)).toBe(false);
  });

  it("refuses to merge from itself, above it or below it, not from a sibling", () => {
    expect(mergesFromSelf(`${repo}/trunk`, `${repo}/trunk`)).toBe(true);
    expect(mergesFromSelf(`${repo}/trunk`, `${repo}/trunk/app`)).toBe(true);
    expect(mergesFromSelf(`${repo}/trunk/app`, `${repo}/trunk`)).toBe(true);
    expect(mergesFromSelf(`${repo}/branches/feat`, `${repo}/trunk`)).toBe(false);
    expect(mergesFromSelf(`${repo}/trunk2`, `${repo}/trunk`)).toBe(false);
  });
});

describe("sourceUrlIn", () => {
  it("merges from the chosen branch root when the working copy is a branch root", () => {
    expect(sourceUrlIn(layout(`${repo}/trunk`), `${repo}/branches/feat`)).toBe(`${repo}/branches/feat`);
  });

  it("keeps the working copy's folder below the branch", () => {
    expect(sourceUrlIn(layout(`${repo}/trunk/app/core`), `${repo}/branches/feat`)).toBe(
      `${repo}/branches/feat/app/core`,
    );
    expect(sourceUrlIn(layout(`${repo}/branches/feat/app`), `${repo}/trunk`)).toBe(`${repo}/trunk/app`);
  });

  it("ignores trailing slashes", () => {
    expect(sourceUrlIn(layout(`${repo}/trunk/app/`), `${repo}/branches/feat/`)).toBe(`${repo}/branches/feat/app`);
  });

  it("uses the longest branch that holds the working copy", () => {
    const nested = layout(`${repo}/branches/feat/sub/app`, {
      branches: [
        { name: "feat", url: `${repo}/branches/feat`, kind: "branch", revision: null, timeMs: 0 },
        { name: "sub", url: `${repo}/branches/feat/sub`, kind: "branch", revision: null, timeMs: 0 },
      ],
    });
    expect(sourceUrlIn(nested, `${repo}/trunk`)).toBe(`${repo}/trunk/app`);
  });

  it("does not take a branch that only shares a name prefix", () => {
    expect(sourceUrlIn(layout(`${repo}/trunk2/app`), `${repo}/branches/feat`)).toBe(`${repo}/branches/feat`);
  });

  it("merges from the branch itself when the working copy is in none", () => {
    expect(sourceUrlIn(layout(`${repo}/elsewhere/app`, { trunkUrl: null }), `${repo}/branches/feat`)).toBe(
      `${repo}/branches/feat`,
    );
  });
});

describe("branchesIn", () => {
  it("lists what one location holds", () => {
    const l = layout(`${repo}/trunk`);
    expect(branchesIn(l, `${repo}/branches`).map((b) => b.name)).toEqual(["feat"]);
    expect(branchesIn(l, `${repo}/tags/`).map((b) => b.name)).toEqual(["v1"]);
    expect(branchesIn(l, `${repo}/other`)).toEqual([]);
  });

  it("does not list what is deeper than the location's children", () => {
    const l = layout(`${repo}/trunk`, {
      branches: [{ name: "a/b", url: `${repo}/branches/a/b`, kind: "branch", revision: null, timeMs: 0 }],
    });
    expect(branchesIn(l, `${repo}/branches`)).toEqual([]);
  });
});

describe("mergeCommitMessage", () => {
  it("is only the source when nothing is listed", () => {
    expect(mergeCommitMessage("trunk", [])).toBe("Merged from trunk");
  });

  it("adds each revision's message and number, oldest first", () => {
    expect(
      mergeCommitMessage("trunk", [
        { revision: 4990, message: "second\n" },
        { revision: 4987, message: "  first  " },
      ]),
    ).toBe("Merged from trunk\nfirst [from revision 4,987]\nsecond [from revision 4,990]");
  });

  it("keeps a multi-line message and writes small numbers plainly", () => {
    expect(mergeCommitMessage("feat", [{ revision: 12, message: "a\nb" }])).toBe(
      "Merged from feat\na\nb [from revision 12]",
    );
  });

  it("leaves a revision without a message as just its number", () => {
    expect(mergeCommitMessage("trunk", [{ revision: 5, message: "" }])).toBe("Merged from trunk\n [from revision 5]");
  });
});

describe("intersectingChanges", () => {
  const local = ["/wc/a.txt", "/wc/src/b.txt", "C:\\wc\\c.txt"];

  it("is every local change when everything is merged", () => {
    expect(intersectingChanges(local, null)).toEqual(local);
  });

  it("keeps only the changes on files the merge changes", () => {
    expect(intersectingChanges(local, ["/wc/src/b.txt", "/wc/new.txt"])).toEqual(["/wc/src/b.txt"]);
  });

  it("reads Windows separators and trailing slashes alike", () => {
    expect(intersectingChanges(local, ["C:/wc/c.txt", "/wc/a.txt/"])).toEqual(["/wc/a.txt", "C:\\wc\\c.txt"]);
  });

  it("is empty when nothing is shared or nothing is changed locally", () => {
    expect(intersectingChanges(local, ["/wc/other.txt"])).toEqual([]);
    expect(intersectingChanges([], ["/wc/a.txt"])).toEqual([]);
    expect(intersectingChanges(local, [])).toEqual([]);
  });
});

describe("sameLocalPath", () => {
  it("is the same place whatever the separators and a trailing slash", () => {
    expect(sameLocalPath("/wc", "/wc/")).toBe(true);
    expect(sameLocalPath("C:\\wc\\src", "C:/wc/src")).toBe(true);
    expect(sameLocalPath("/wc", "/wc2")).toBe(false);
    expect(sameLocalPath("/wc/a", "/wc")).toBe(false);
  });
});
