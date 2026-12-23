import type { Branch, BranchInfo } from "@/bindings";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repoBranches = vi.hoisted(() => new Map<string, Branch[]>());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranches: async (root: string) => ({ status: "ok", data: repoBranches.get(root) ?? [] }),
      vcsTags: async () => ({ status: "ok", data: [] }),
      vcsLog: async () => ({ status: "ok", data: [] }),
      vcsConfigGet: async () => ({ status: "ok", data: null }),
    },
  };
});

import { useProject } from "@/platform/project";
import { BranchesPanel } from "../log/BranchesPanel";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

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

const REPOS = [
  "/work/competition.modules",
  "/work/IBB-restapi",
  "/work/ams-data",
  "/work/competition-admin",
  "/work/competition-web",
];
const NAMES = ["competition.modules", "IBB-restapi", "ams-data", "competition-admin", "competition-web"];
/** Present in every repository but the last, so the pane lists the ones that have it. */
const WITH_REPOS = REPOS.slice(0, -1);
const WITH_NAMES = NAMES.slice(0, -1);
/** The repository list a merged branch shows, as `branchDetail` renders it. */
const LIST = WITH_NAMES.join(", ");

const head: BranchInfo = {
  head: "main",
  headCommit: "1",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("openidea.vcs.branchesPane.groupByDirectory", "false");
  repoBranches.clear();
  REPOS.forEach((root, i) =>
    repoBranches.set(
      root,
      i < WITH_REPOS.length
        ? [branch("main", { current: i === 0 }), branch("release/2.6.20")]
        : [branch("main", { current: false })],
    ),
  );
  useProject.setState({
    project: { name: "p", root: "/work", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useVcs.setState({
    available: true,
    root: "/work",
    repo: REPOS[0],
    roots: REPOS,
    branches: repoBranches.get(REPOS[0]!)!,
    branchesLoaded: true,
    heads: Object.fromEntries(REPOS.map((r) => [r, head])),
    branch: head,
  });
  useGitLog.setState({ filters: emptyFilters() });
});

describe("branches pane width (#11799)", () => {
  it("scrolls the merged branch's repository list horizontally instead of clipping it", async () => {
    render(<BranchesPanel />);
    // A branch present in several repositories renders once with its repository list.
    await screen.findAllByText("release/2.6.20");
    const repos = await screen.findByText(LIST, { exact: false });
    expect(repos.textContent).toContain("competition-admin");
    expect(repos.textContent).not.toContain("competition-web");
    const tree = screen.getByRole("tree", { name: "Branches" });
    // The rows keep their natural width and the tree tracks the widest one for its scroll range.
    expect(tree.querySelector("[data-content-width]")).not.toBeNull();
    const row = repos.closest("[data-row]") as HTMLElement;
    expect(row.className).toMatch(/wideRow/);
  });
});
