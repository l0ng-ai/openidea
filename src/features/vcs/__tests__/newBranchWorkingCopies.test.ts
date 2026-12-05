import { afterEach, describe, expect, it, vi } from "vitest";

const created = vi.hoisted(() => vi.fn());
vi.mock("../svn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../svn")>()),
  createSvnLine: (repo: string | null) => created(repo),
}));

import { newBranchInRepos } from "../branchOps";
import { useVcs } from "../store";

afterEach(() => useVcs.setState({ roots: [], kinds: {}, repo: null }));

describe("New Branch in a project of several Subversion working copies (Review #3 Medium 15)", () => {
  it("opens the selected working copy's Create Branch or Tag instead of doing nothing", async () => {
    useVcs.setState({
      roots: ["/p/wc1", "/p/wc2"],
      kinds: { "/p/wc1": "subversion", "/p/wc2": "subversion" },
      repo: "/p/wc2",
    });
    await newBranchInRepos(["/p/wc1", "/p/wc2"]);
    expect(created).toHaveBeenCalledWith("/p/wc2");
  });
});
