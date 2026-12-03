import type { Commit, PatchSource } from "@/bindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createPatch: vi.fn(),
  writeClipboardText: vi.fn(),
  openDialog: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsCreatePatch: (repo: string | null, source: PatchSource, base: string | null) =>
        mocks.createPatch(repo, source, base),
    },
  };
});
vi.mock("@/platform/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/clipboard")>()),
  writeClipboardText: mocks.writeClipboardText,
}));
vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  openDialog: mocks.openDialog,
}));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));

import { EMPTY_TREE, toLogChanges } from "../logChanges";
import { copyLogChangesAsPatch } from "../patches";
import { useVcs } from "../store";

const commit = (id: string, parents: string[], timeMs: number): Commit => ({
  id: id.repeat(40),
  shortId: id.repeat(8),
  parents,
  author: "A",
  email: "a@example.com",
  timeMs,
  summary: `Commit ${id}`,
  message: `Commit ${id}`,
  refs: [],
});

const originalVcs = useVcs.getState();

beforeEach(() => {
  mocks.createPatch.mockReset();
  mocks.writeClipboardText.mockReset();
  mocks.openDialog.mockReset();
  mocks.notify.mockReset();
  mocks.writeClipboardText.mockResolvedValue(undefined);
  useVcs.setState({ root: "/repo", repo: "/repo", roots: ["/repo"] });
});

afterEach(() => useVcs.setState(originalVcs));

describe("Git Log changed-file patches", () => {
  it("copies exactly the selected revision/path ranges, with both names of a rename", async () => {
    const older = commit("a", ["9".repeat(40)], 1);
    const newer = commit("b", [older.id], 2);
    const changes = [
      ...toLogChanges([{ path: "added.ts", kind: "added", oldPath: null }], older, "/repo"),
      ...toLogChanges([{ path: "edited.ts", kind: "modified", oldPath: null }], newer, "/repo"),
      ...toLogChanges([{ path: "new.ts", kind: "renamed", oldPath: "old.ts" }], newer, "/repo"),
    ];
    mocks.createPatch.mockImplementation(async (_repo: string, source: PatchSource) => ({
      status: "ok" as const,
      data: source.from === "revisions" ? `patch ${source.before} ${source.after} ${source.paths.join(",")}\n` : "",
    }));
    await copyLogChangesAsPatch(changes);

    expect(mocks.createPatch.mock.calls).toEqual([
      ["/repo", { from: "revisions", before: EMPTY_TREE, after: older.id, paths: ["added.ts"] }, null],
      [
        "/repo",
        {
          from: "revisions",
          before: older.id,
          after: newer.id,
          paths: ["edited.ts", "new.ts", "old.ts"],
        },
        null,
      ],
    ]);
    expect(mocks.writeClipboardText).toHaveBeenCalledExactlyOnceWith(
      `patch ${EMPTY_TREE} ${older.id} added.ts\npatch ${older.id} ${newer.id} edited.ts,new.ts,old.ts\n`,
    );
    expect(mocks.openDialog).not.toHaveBeenCalled();
  });

  it("does not touch the clipboard for empty, mixed-repository or external read-only selections", async () => {
    const c = commit("c", ["9".repeat(40)], 1);
    const files = toLogChanges([{ path: "a.ts", kind: "modified", oldPath: null }], c, "/repo");
    await copyLogChangesAsPatch([]);
    await copyLogChangesAsPatch([files[0]!, { ...files[0]!, repo: "/other" }]);
    await copyLogChangesAsPatch([{ ...files[0]!, repo: "/external", readOnly: true }]);
    expect(mocks.createPatch).not.toHaveBeenCalled();
    expect(mocks.writeClipboardText).not.toHaveBeenCalled();
  });

  it("leaves the clipboard untouched when Git returns an empty patch", async () => {
    const c = commit("c", ["9".repeat(40)], 1);
    const files = toLogChanges([{ path: "a.ts", kind: "modified", oldPath: null }], c, "/repo");
    mocks.createPatch.mockResolvedValue({ status: "ok", data: "" });
    await copyLogChangesAsPatch(files);
    expect(mocks.writeClipboardText).not.toHaveBeenCalled();
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ group: "vcs", level: "info", title: "No changes to create a patch from" }),
    );
  });
});
