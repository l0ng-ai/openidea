import { afterEach, describe, expect, it, vi } from "vitest";

const renamed = vi.hoisted(() => vi.fn());
vi.mock("../branchOps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../branchOps")>()),
  renameInRepos: (name: string, roots: readonly string[]) => renamed(name, [...roots]),
}));

import type { MenuItem } from "@/ui";
import { commonBranchMenu } from "../branchMenu";
import { useVcs } from "../store";

afterEach(() => useVcs.setState({ roots: [], kinds: {} }));

describe("a common branch's menu in a project with a Subversion working copy (Review #3 High 3)", () => {
  it("acts in the Git repositories only", () => {
    useVcs.setState({ roots: ["/p/a", "/p/b", "/p/wc"], kinds: { "/p/wc": "subversion" } });
    const branch = { name: "feature", remote: false, current: false, favorite: false, upstream: false };
    const items = commonBranchMenu(branch, ["/p/a", "/p/b", "/p/wc"], "main");
    const rename = items.find(
      (i): i is Extract<MenuItem, { run?: () => void }> => "label" in i && i.label === "Rename…",
    );
    rename!.run!();
    expect(renamed).toHaveBeenCalledWith("feature", ["/p/a", "/p/b"]);
  });
});
