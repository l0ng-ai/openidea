import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      svnRepositoryInfo: (root: string) =>
        Promise.resolve(
          root === "/p/antd"
            ? { status: "error", error: { kind: "unavailable", message: "E155036: upgrade the working copy" } }
            : {
                status: "ok",
                data: {
                  url: "https://svn.example/svn/serp/boot/trunk",
                  rootUrl: "https://svn.example/svn/serp",
                  uuid: "u",
                  revision: 22487,
                  depth: "infinity",
                  format: "1.8",
                },
              },
        ),
    },
  };
});
const execute = vi.hoisted(() => vi.fn());
vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: execute,
}));

import { gitTabs } from "../gitTabs";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";
import { SvnWorkingCopies } from "../SvnWorkingCopies";

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {}, repo: null });
  useGitLog.setState({ filters: emptyFilters() });
  execute.mockReset();
});

// Issue #7433: no way to see a working copy's URL, or to act on one working copy of several
// from the version control tool window.
describe("Subversion Working Copies Information", () => {
  it("is a tab of the version control tool window when the project has a working copy", () => {
    const base = { modal: false, combine: false, logTabs: [], shelfCount: 0, stashCount: 0, tab: "log", noGit: true };
    expect(gitTabs(base).map((t) => t.id)).toEqual(["log", "console"]);
    expect(gitTabs({ ...base, workingCopies: true }).map((t) => t.id)).toEqual(["log", "console", "svnInfo"]);
  });

  it("shows every working copy with its URL, and acts on the one chosen", async () => {
    useVcs.setState({
      roots: ["/p/app", "/p/boot", "/p/antd"],
      kinds: { "/p/app": "git", "/p/boot": "subversion", "/p/antd": "subversion" },
      repo: "/p/app",
    });
    render(<SvnWorkingCopies />);
    const boot = await screen.findByRole("region", { name: "/p/boot" });
    expect(await screen.findByText("https://svn.example/svn/serp/boot/trunk")).toBeInTheDocument();
    expect(boot.textContent).toContain("r22487");
    expect(boot.textContent).toContain("infinity");
    expect(boot.textContent).toContain("1.8");
    expect(await screen.findByRole("alert")).toHaveTextContent("E155036");
    expect(screen.queryByRole("region", { name: "/p/app" })).toBeNull();

    fireEvent.click(within(boot).getByRole("button", { name: "Update Project…" }));
    expect(execute).toHaveBeenCalledWith("vcs.update", { repo: "/p/boot" });
    fireEvent.click(within(boot).getByRole("button", { name: "Show Log" }));
    expect(useGitLog.getState().filters.repositories).toEqual(["/p/boot"]);
    expect(useGitLog.getState().tab).toBe("log");
  });
});
