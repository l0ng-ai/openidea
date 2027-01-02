import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ShelvedChangeList } from "@/bindings";

const mocks = vi.hoisted(() => ({ execute: vi.fn(), shelves: vi.fn(), diff: vi.fn() }));
vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.execute,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: (value: unknown) => value,
    commands: { ...real.commands, vcsShelves: mocks.shelves, vcsShelfDiff: mocks.diff },
  };
});

import { savedChangesActions } from "../ops";
import { syncShelves } from "../shelfLoading";
import { useShelf } from "../shelfState";

const shelf = (id: string): ShelvedChangeList => ({ id, name: id, timeMs: 0, branch: null, repo: null, files: [] });

beforeEach(() => {
  vi.clearAllMocks();
  useShelf.setState({ shelves: [], loaded: false, diffs: {} });
  mocks.diff.mockResolvedValue([]);
});

// #11913: an update that failed after putting the local changes aside left them out of sight.
describe("local changes an operation could not bring back", () => {
  it("offers to show the shelf or the stash that holds them", () => {
    const shelved = savedChangesActions([
      "cannot pull with rebase\nLocal changes were not restored. Your uncommitted changes were saved to the shelf.",
    ]);
    expect(shelved.map((a) => a.label)).toEqual(["Show Shelf"]);
    shelved[0]!.run();
    expect(mocks.execute).toHaveBeenCalledWith("vcs.showShelf");

    const stashed = savedChangesActions([
      "Local changes were not restored. Your uncommitted changes were saved to the Git stash.",
    ]);
    expect(stashed.map((a) => a.label)).toEqual(["Show Stash"]);
    expect(savedChangesActions(["Authentication failed"])).toEqual([]);
  });

  it("picks up a shelf created by the operation without reloading unchanged shelves", async () => {
    mocks.shelves.mockResolvedValue([shelf("before-update")]);
    await syncShelves();
    expect(useShelf.getState().shelves.map((s) => s.id)).toEqual(["before-update"]);
    expect(mocks.diff).toHaveBeenCalledOnce();

    await syncShelves();
    expect(mocks.diff).toHaveBeenCalledOnce();
  });
});
