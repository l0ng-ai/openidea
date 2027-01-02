import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "@/bindings";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), openInput: vi.fn(), showCompareRevisions: vi.fn() }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.execute,
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openInput: mocks.openInput }),
}));
vi.mock("../ops", async (original) => ({
  ...(await original<typeof import("../ops")>()),
  saveAll: async () => {},
}));
vi.mock("../operations", async (original) => ({
  ...(await original<typeof import("../operations")>()),
  showCompareRevisions: mocks.showCompareRevisions,
}));

import { getAction, isActionKeyEnabled } from "@/platform/actions";
import { registerLogPaneActions, useBranchesPane } from "../logPaneActions";
import type { MenuItem } from "@/ui";
import { branchMenu, mergedBranchMenu } from "../branchMenu";
import { BRANCH_COMPARISON_KIND, showCompareBranches } from "../CompareBranches";
import { useVcs } from "../store";

const branch = (name: string, opts: Partial<Branch> = {}): Branch => ({
  name,
  remote: false,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: null,
  ...opts,
});
const target = (b: Branch, repo?: string) => ({ ref: b.name, repo, branch: b });

const main = branch("main", { current: true });
const topic = branch("topic");
const release = branch("release");
const remoteTopic = branch("origin/topic", { remote: true });

const find = (items: MenuItem[], label: string) => items.find((i) => "label" in i && i.label === label);
const compareItem = (items: MenuItem[]) => find(items, "Compare Branches");
const run = (item: MenuItem | undefined) => {
  if (!item || !("run" in item) || !item.run) throw new Error("no Compare Branches item");
  item.run();
};

beforeEach(() => {
  mocks.execute.mockReset();
  mocks.openInput.mockReset();
  mocks.showCompareRevisions.mockReset();
  useVcs.setState({ root: "/p", roots: ["/p", "/p/lib"], repo: "/p", heads: {}, branches: [], branch: null });
});

describe("Compare with Current shortcut", () => {
  beforeEach(() => {
    const dispose = registerLogPaneActions();
    return () => {
      useBranchesPane.setState({ selected: [] });
      dispose();
    };
  });

  const ctx = { vcsAvailable: true, vcsLogBranchesFocus: true };

  it("opens the selected remote branch against its own repository's current branch", async () => {
    const action = getAction("vcs.log.compareBranches")!;
    useVcs.setState({ heads: { "/p/lib": { head: "main", headCommit: "1234" } } as never });
    useBranchesPane.setState({ selected: [target(remoteTopic, "/p/lib")] });
    expect(action.keymap).toBe(true);
    expect(isActionKeyEnabled(action, { vcsAvailable: true })).toBe(false);
    expect(isActionKeyEnabled(action, ctx)).toBe(true);
    await action.run({ ctx });
    expect(mocks.openInput).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          branch: { name: "origin/topic", rev: "refs/remotes/origin/topic" },
          current: { name: "main", rev: "refs/heads/main" },
          repositories: ["/p/lib"],
        },
      }),
    );
  });

  it("compares a merged local branch only where it is not already current", async () => {
    const action = getAction("vcs.log.compareBranches")!;
    useBranchesPane.setState({ selected: [target(topic, "/p"), target({ ...topic, current: true }, "/p/lib")] });
    await action.run({ ctx });
    expect(mocks.openInput).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ branch: { name: "topic", rev: "refs/heads/topic" }, repositories: ["/p"] }),
      }),
    );
  });

  it("ignores empty, current, tag and multiple selections", () => {
    const action = getAction("vcs.log.compareBranches")!;
    for (const selected of [[], [target(main)], [{ ref: "v1" }], [target(topic), target(release)]]) {
      useBranchesPane.setState({ selected });
      expect(isActionKeyEnabled(action, ctx)).toBe(false);
    }
  });
});

describe("Compare Branches in the Branches pane", () => {
  it("compares the second selected branch with the first in their repository", () => {
    const selected = [target(topic, "/p"), target(release, "/p")];
    run(compareItem(branchMenu(release, "main", undefined, { selected, repo: "/p" })));
    expect(mocks.execute).toHaveBeenCalledWith("vcs.log.compareBranches", {
      name: "release",
      rev: "refs/heads/release",
      base: { name: "topic", rev: "refs/heads/topic" },
      repositories: ["/p"],
    });
  });

  it("is offered on the current branch and tells a local branch from its remote namesake", () => {
    const selected = [target(main, "/p"), target(remoteTopic, "/p"), target(topic, "/p")];
    expect(compareItem(branchMenu(main, "main", undefined, { selected, repo: "/p" }))).toBeUndefined();

    const pair = [target(remoteTopic, "/p"), target(topic, "/p")];
    run(compareItem(branchMenu(topic, "main", undefined, { selected: pair, repo: "/p" })));
    expect(mocks.execute).toHaveBeenCalledWith("vcs.log.compareBranches", {
      name: "topic",
      rev: "refs/heads/topic",
      base: { name: "origin/topic", rev: "refs/remotes/origin/topic" },
      repositories: ["/p"],
    });

    mocks.execute.mockReset();
    run(compareItem(branchMenu(main, "main", undefined, { selected: [target(main, "/p"), target(topic, "/p")] })));
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.log.compareBranches",
      expect.objectContaining({ name: "topic", base: { name: "main", rev: "refs/heads/main" } }),
    );
  });

  it("is not offered for one branch, or for one branch selected in two repositories", () => {
    expect(compareItem(branchMenu(topic, "main"))).toBeUndefined();
    expect(compareItem(branchMenu(topic, "main", undefined, { selected: [target(topic, "/p")] }))).toBeUndefined();
    const twice = [target(topic, "/p"), target(topic, "/p/lib")];
    expect(compareItem(branchMenu(topic, "main", undefined, { selected: twice }))).toBeUndefined();
  });

  it("uses the menu's repository for selections that carry none", () => {
    const selected = [target(topic), target(release)];
    run(compareItem(branchMenu(release, "main", undefined, { selected, repo: "/p/lib" })));
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.log.compareBranches",
      expect.objectContaining({ repositories: ["/p/lib"] }),
    );

    mocks.execute.mockReset();
    run(compareItem(branchMenu(release, "main", undefined, { selected: [target(topic), target(release, "/p")] })));
    expect(mocks.execute).toHaveBeenCalledWith(
      "vcs.log.compareBranches",
      expect.objectContaining({ repositories: ["/p"] }),
    );
  });

  it("is not offered when a tag is part of the selection", () => {
    const selected = [target(topic, "/p"), target(release, "/p"), { ref: "v1", repo: "/p" }];
    expect(compareItem(branchMenu(release, "main", undefined, { selected, repo: "/p" }))).toBeUndefined();
  });

  it("is disabled for branches picked in different repositories", () => {
    const selected = [target(topic, "/p"), target(release, "/p/lib")];
    const item = compareItem(branchMenu(release, "main", undefined, { selected, repo: "/p/lib" }));
    expect(item).toMatchObject({ disabled: true, hint: "Select branches from the same repository" });
  });

  it("compares merged branches in the repositories both were picked in", () => {
    const common = { name: "release", remote: false, current: false, favorite: false, upstream: false };
    const selected = [target(topic, "/p"), target(topic, "/p/lib"), target(release, "/p/lib"), target(release, "/p/x")];
    run(compareItem(mergedBranchMenu(release, common, ["/p/lib", "/p/x"], null, selected)));
    expect(mocks.execute).toHaveBeenCalledWith("vcs.log.compareBranches", {
      name: "release",
      rev: "refs/heads/release",
      base: { name: "topic", rev: "refs/heads/topic" },
      repositories: ["/p/lib"],
    });
  });
});

describe("Show File Differences in the Branches pane", () => {
  const diffItem = (items: MenuItem[]) => find(items, "Show File Differences");

  it("compares the second selected branch with the first in their repository", () => {
    const selected = [target(topic, "/p"), target(release, "/p")];
    run(diffItem(branchMenu(release, "main", undefined, { selected, repo: "/p" })));
    expect(mocks.showCompareRevisions).toHaveBeenCalledWith(
      "refs/heads/release",
      "refs/heads/topic",
      "release",
      "topic",
      "/p",
    );
  });

  it("is disabled for branches picked in different repositories", () => {
    const selected = [target(topic, "/p"), target(release, "/p/lib")];
    const item = diffItem(branchMenu(release, "main", undefined, { selected, repo: "/p/lib" }));
    expect(item).toMatchObject({ disabled: true, hint: "Select branches from the same repository" });
  });
});

describe("multi-selection menu in the Branches pane", () => {
  const labels = (items: MenuItem[]) => items.flatMap((i) => ("label" in i && i.label ? [i.label] : []));

  it("offers only actions that apply to the whole selection, as IDEA does", () => {
    const selected = [target(main, "/p"), target(topic, "/p")];
    const items = labels(branchMenu(topic, "main", undefined, { selected, repo: "/p" }));
    expect(items).toEqual(
      expect.arrayContaining(["Compare Branches", "Show File Differences", "Update Selected", "Delete"]),
    );
    for (const single of ["Checkout", "Checkout and Update", "New Branch from 'topic'…", "Rename…", "Push…"]) {
      expect(items).not.toContain(single);
    }
    expect(items.some((label) => label.startsWith("Merge '"))).toBe(false);
    expect(items.some((label) => label.startsWith("Rebase "))).toBe(false);
  });

  it("disables Delete while the current branch is part of the selection", () => {
    const selected = [target(main, "/p"), target(topic, "/p")];
    const items = branchMenu(topic, "main", undefined, { selected, repo: "/p" });
    expect(find(items, "Delete")).toMatchObject({ disabled: true });
  });

  it("keeps the single-branch menu when one branch is selected in several repositories", () => {
    const selected = [target(topic, "/p"), target(topic, "/p/lib")];
    const items = labels(branchMenu(topic, "main", undefined, { selected, repo: "/p" }));
    expect(items).toContain("Checkout");
    expect(items).not.toContain("Compare Branches");
  });
});

describe("showCompareBranches", () => {
  it("compares with the given base instead of the current branch", async () => {
    useVcs.setState({ heads: { "/p": { head: "main", headCommit: "1234" } } as never });
    await showCompareBranches({
      name: "release",
      rev: "refs/heads/release",
      base: { name: "topic", rev: "refs/heads/topic" },
      repositories: ["/p"],
    });
    expect(mocks.openInput).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: BRANCH_COMPARISON_KIND,
        data: {
          branch: { name: "release", rev: "refs/heads/release" },
          current: { name: "topic", rev: "refs/heads/topic" },
          repositories: ["/p"],
        },
      }),
    );

    await showCompareBranches({ name: "release", rev: "refs/heads/release", repositories: ["/p"] });
    expect(mocks.openInput).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ current: { name: "main", rev: "refs/heads/main" } }) }),
    );
  });
});
