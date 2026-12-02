import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const branches = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsBranches: branches } };
});

import { branchesByRepo } from "../multiRoot";
import { loadBranches, otherSystemLines, useVcs } from "../store";

const ok = (data: unknown) => ({ status: "ok", data });
const line = (name: string) => ({ name, remote: false, commit: "1" });

beforeEach(() => {
  branches.mockReset();
  branches.mockImplementation(async (root: string) =>
    ok(root === "/p/wc" ? [line("trunk"), line("branches/b")] : [line("main")]),
  );
  otherSystemLines.clear();
  useVcs.setState({
    root: "/p",
    roots: ["/p/wc", "/p/app"],
    kinds: { "/p/wc": "subversion", "/p/app": "git" },
    repo: "/p/wc",
  });
});

afterEach(() => useVcs.setState({ roots: [], kinds: {}, repo: null }));

describe("lines of a working copy in lists refreshed with the status (second review of #7266)", () => {
  it("shares an in-flight login and leaves retries to a user opening the branch list", async () => {
    let cancelLogin!: (error: Error) => void;
    branches.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          cancelLogin = reject;
        }),
    );
    const initial = loadBranches(false).catch(() => []);
    const refreshed = branchesByRepo(["/p/wc"]);
    expect(branches).toHaveBeenCalledTimes(1);
    cancelLogin(new Error("Cancelled"));
    await expect(initial).resolves.toEqual([]);
    await expect(refreshed).resolves.toEqual({ "/p/wc": [] });
    await expect(branchesByRepo(["/p/wc"])).resolves.toEqual({ "/p/wc": [] });
    expect(branches).toHaveBeenCalledTimes(1);
    await expect(loadBranches()).resolves.toEqual([line("trunk"), line("branches/b")]);
    expect(branches).toHaveBeenCalledTimes(2);
  });

  it("are read from the server once, Git's branches every time, and anew when the user opens a list", async () => {
    // The log's filters and the branch popup's repositories reload on every status refresh.
    for (let i = 0; i < 3; i++) {
      // oxlint-disable-next-line no-await-in-loop -- refreshes come one after another
      const all = await branchesByRepo(["/p/wc", "/p/app"]);
      expect(all["/p/wc"]?.map((b) => b.name)).toEqual(["trunk", "branches/b"]);
    }
    const asked = (root: string) => branches.mock.calls.filter(([r]) => r === root).length;
    expect(asked("/p/wc")).toBe(1);
    expect(asked("/p/app")).toBe(3);
    // Opening the branch list reads them anew, and the lists show what it read.
    branches.mockImplementation(async () => ok([line("trunk"), line("branches/new")]));
    await loadBranches();
    expect(asked("/p/wc")).toBe(2);
    const all = await branchesByRepo(["/p/wc"]);
    expect(all["/p/wc"]?.map((b) => b.name)).toEqual(["trunk", "branches/new"]);
    expect(asked("/p/wc")).toBe(2);
  });
});
