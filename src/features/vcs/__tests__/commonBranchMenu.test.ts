import { describe, expect, it } from "vitest";
import type { Branch } from "@/bindings";
import type { MenuItem } from "@/ui";
import { commonBranchMenu, mergedBranchMenu } from "../branchMenu";
import type { CommonBranch } from "../repoBranches";

const common = (name: string, opts: Partial<CommonBranch> = {}): CommonBranch => ({
  name,
  remote: false,
  current: false,
  favorite: false,
  upstream: false,
  ...opts,
});
const labels = (items: MenuItem[]) => items.flatMap((i) => ("label" in i && i.label ? [i.label] : []));

describe("commonBranchMenu", () => {
  it("offers Rename for local branches, current or not, and not for remote ones", () => {
    expect(labels(commonBranchMenu(common("feature"), ["/a", "/b"], "main"))).toContain("Rename…");
    expect(labels(commonBranchMenu(common("main", { current: true }), ["/a", "/b"], "main"))).toContain("Rename…");
    expect(labels(commonBranchMenu(common("origin/main", { remote: true }), ["/a", "/b"], "main"))).not.toContain(
      "Rename…",
    );
  });

  it("offers Checkout and Rebase only while the repositories share a current branch", () => {
    const roots = ["/a", "/b"];
    const rebase = (items: MenuItem[]) => labels(items).filter((l) => l.startsWith("Checkout and Rebase"));
    expect(rebase(commonBranchMenu(common("feature"), roots, "main"))).toEqual(["Checkout and Rebase onto 'main'"]);
    expect(rebase(commonBranchMenu(common("feature"), roots, null))).toEqual([]);
    expect(rebase(commonBranchMenu(common("main", { current: true }), roots, "main"))).toEqual([]);
  });

  it("offers Delete for a common remote branch", () => {
    expect(labels(commonBranchMenu(common("origin/feature", { remote: true }), ["/a", "/b"]))).toContain("Delete");
  });

  it("offers both ways to pull a common remote branch into the current branches", () => {
    const roots = ["/a", "/b"];
    const feature = common("origin/feature", { remote: true });
    expect(labels(commonBranchMenu(feature, roots, "main"))).toEqual(
      expect.arrayContaining(["Pull into 'main' Using Rebase", "Pull into 'main' Using Merge"]),
    );
    expect(labels(commonBranchMenu(feature, roots))).toEqual(
      expect.arrayContaining(["Pull into Current Branch Using Rebase", "Pull into Current Branch Using Merge"]),
    );
    expect(labels(commonBranchMenu(common("feature"), roots, "main")).some((label) => label.startsWith("Pull"))).toBe(
      false,
    );
  });

  it("offers a working-tree diff for common branches when the repositories share a current branch", () => {
    const roots = ["/a", "/b"];
    const feature = common("origin/feature", { remote: true });
    expect(labels(commonBranchMenu(feature, roots, "main"))).toContain("Show Diff with Working Tree");
    expect(labels(commonBranchMenu(feature, roots, null))).not.toContain("Show Diff with Working Tree");
    expect(labels(commonBranchMenu(common("main", { current: true }), roots, "main"))).toContain(
      "Show Diff with Working Tree",
    );
  });
});

describe("mergedBranchMenu", () => {
  const branch = (name: string, opts: Partial<Branch> = {}): Branch => ({
    name,
    remote: false,
    current: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    lastCommitMs: 0,
    commit: "",
    ...opts,
  });
  const roots = ["/a", "/b"];
  const dev = branch("dev");
  const own = roots.map((repo) => ({ repo, branch: dev }));

  it("acts in every repository that has the branch, with favorites and history", () => {
    const items = labels(mergedBranchMenu(dev, common("dev"), roots, "main", own));
    expect(items).toEqual(
      expect.arrayContaining(["Merge 'dev' into Current", "Add to Favorites", "Show History", "Update"]),
    );
    expect(items.filter((l) => l === "Delete")).toHaveLength(1);
  });

  it("offers only selection-wide actions when several branches are selected", () => {
    const selected = [...own, { repo: "/a", branch: branch("solo") }];
    const items = labels(mergedBranchMenu(dev, common("dev"), roots, "main", selected));
    expect(items).toEqual(
      expect.arrayContaining(["Compare Branches", "Show File Differences", "Update Selected", "Delete"]),
    );
    expect(items).not.toContain("Update");
    expect(items).not.toContain("Checkout");
    expect(items).not.toContain("Merge 'dev' into Current");
    expect(items.filter((l) => l === "Delete")).toHaveLength(1);
  });

  it("deletes a remote branch in each repository", () => {
    const origin = branch("origin/dev", { remote: true });
    const items = labels(
      mergedBranchMenu(
        origin,
        common("origin/dev", { remote: true }),
        roots,
        "main",
        roots.map((repo) => ({ repo, branch: origin })),
      ),
    );
    expect(items.filter((label) => label === "Delete")).toHaveLength(1);
    expect(items).toContain("Copy Branch Name");
  });

  it("offers Copy Branch Name for local, current, and remote branches (#9903)", () => {
    const localItems = labels(commonBranchMenu(common("feature/a"), roots, "main"));
    expect(localItems).toContain("Copy Branch Name");
    const currentItems = labels(commonBranchMenu(common("main", { current: true }), roots, "main"));
    expect(currentItems).toContain("Copy Branch Name");
    const remoteItems = labels(commonBranchMenu(common("origin/feature/a", { remote: true }), roots, "main"));
    expect(remoteItems).toContain("Copy Branch Name");
  });
});
