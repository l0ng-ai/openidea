import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ round: vi.fn(), plan: vi.fn(), dialog: vi.fn() }));
vi.mock("../ops", async (original) => ({
  ...(await original<typeof import("../ops")>()),
  runRemoteRound: mocks.round,
  saveAll: async () => {},
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsProjectUpdatePlan: mocks.plan } };
});
vi.mock("../dialogs", async (original) => ({
  ...(await original<typeof import("../dialogs")>()),
  openDialog: mocks.dialog,
}));

import { useProject } from "@/platform/project";
import { showUpdateDialog } from "../remoteUi";
import { useVcs } from "../store";

const project = { root: "/p", name: "p", trusted: true } as never;

function roots(kinds: Record<string, "git" | "subversion">) {
  useProject.setState({ project });
  useVcs.setState({ roots: Object.keys(kinds), kinds, root: "/p", repo: Object.keys(kinds)[0] ?? null });
}

afterEach(() => {
  vi.clearAllMocks();
  useVcs.setState({ roots: [], kinds: {}, repo: null });
});

/** ⌘T (Update Project) goes to each root's own system. */
describe("Update Project", () => {
  it("updates a Subversion working copy at once: no Git options, no Git plan", async () => {
    roots({ "/p": "subversion" });
    showUpdateDialog({});
    await vi.waitFor(() => expect(mocks.round).toHaveBeenCalled());
    expect(mocks.dialog).not.toHaveBeenCalled();
    expect(mocks.plan).not.toHaveBeenCalled();
    expect(mocks.round.mock.calls[0]![0]).toEqual([{ repo: "/p", op: { op: "updateProjectBranch", rebase: false } }]);
  });

  it("plans the Git repositories and updates the working copies of a mixed project", async () => {
    roots({ "/p/git": "git", "/p/wc": "subversion" });
    mocks.plan.mockResolvedValue({ status: "ok", data: [{ root: "/p/git", parent: null, detachedSubmodule: false }] });
    // Straight to the update, as with Confirmation › Show options before Update off.
    showUpdateDialog({ repo: "/p/wc" });
    await vi.waitFor(() => expect(mocks.round).toHaveBeenCalled());
    expect(mocks.plan).not.toHaveBeenCalled();
    expect(mocks.round.mock.calls[0]![0]).toEqual([
      { repo: "/p/wc", op: { op: "updateProjectBranch", rebase: false } },
    ]);

    // With the options dialog on, a mixed project asks Git's question first.
    mocks.round.mockClear();
    showUpdateDialog({});
    expect(mocks.dialog).toHaveBeenCalledTimes(1);
    expect(mocks.round).not.toHaveBeenCalled();
    useProject.setState({ project, settings: { vcs: { confirmation: { showUpdateOptions: false } } } as never });
    showUpdateDialog({});
    await vi.waitFor(() => expect(mocks.round).toHaveBeenCalled());
    expect(mocks.plan).toHaveBeenCalledWith(["/p/git"]);
    expect(mocks.round.mock.calls[0]![0]).toEqual([
      { repo: "/p/git", parent: null, op: { op: "updateProjectBranch", rebase: false } },
      { repo: "/p/wc", op: { op: "updateProjectBranch", rebase: false } },
    ]);
  });
});
