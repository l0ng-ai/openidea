/**
 * Issue #7433: Working Copies Information › Merge From… follows IntelliJ's Quick Merge: a popup of
 * trunk and branch locations, the merge variant, the revisions to merge, the check against local
 * changes, then `svn merge` and the Commit dialog with the message IntelliJ proposes.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SvnBranchLayout, SvnWorkingCopyInfo } from "@/bindings";
import { useLspPopup } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { showCommitDialog } from "../CommitDialog";
import { messageHistory, useCommit } from "../commitStore";
import { confirmDialog, VcsDialogHost } from "../dialogs";
import * as vcsOps from "../ops";
import { shelveSilently } from "../shelf";
import { refreshNow, useVcs } from "../store";
import { startSvnMergeFrom } from "../svnMergeFrom";

const notify = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
vi.mock("@/platform/actions", async (orig) => ({
  ...(await orig<typeof import("@/platform/actions")>()),
  executeAction: vi.fn(),
}));
vi.mock("../CommitDialog", () => ({ showCommitDialog: vi.fn() }));
vi.mock("../shelf", async (orig) => ({ ...(await orig<typeof import("../shelf")>()), shelveSilently: vi.fn() }));
vi.mock("../dialogs", async (orig) => ({
  ...(await orig<typeof import("../dialogs")>()),
  confirmDialog: vi.fn(),
}));
vi.mock("../store", async (orig) => ({
  ...(await orig<typeof import("../store")>()),
  refreshNow: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      svnBranchLayout: vi.fn(),
      svnWorkingCopyInfo: vi.fn(),
      svnEligibleRevisions: vi.fn(),
      svnRemoteLog: vi.fn(),
      svnSourceRevisions: vi.fn(),
      svnMerge: vi.fn(),
    },
  };
});

const repo = "https://svn.example.com/repo";
const ok = <T,>(data: T) => ({ status: "ok" as const, data });

const layout = (currentUrl = `${repo}/branches/test`): SvnBranchLayout => ({
  currentUrl,
  repositoryRoot: repo,
  trunkUrl: `${repo}/trunk`,
  branchLocations: [`${repo}/branches`, `${repo}/tags`],
  branches: [
    { name: "test", url: `${repo}/branches/test`, kind: "branch", revision: 5, timeMs: 0 },
    { name: "feat", url: `${repo}/branches/feat`, kind: "branch", revision: 8, timeMs: 0 },
    { name: "v1", url: `${repo}/tags/v1`, kind: "tag", revision: 9, timeMs: 0 },
  ],
});

const copy = (extra: Partial<SvnWorkingCopyInfo> = {}): SvnWorkingCopyInfo => ({
  root: "/wc",
  url: `${repo}/branches/test`,
  repositoryRoot: repo,
  uuid: "u",
  revision: 10,
  lastChangedRev: 10,
  lastChangedAuthor: "a",
  lastChangedTimeMs: 0,
  depth: "infinity",
  format: "31",
  isSwitched: false,
  isWcRoot: true,
  isExternal: false,
  error: null,
  formats: [],
  ...extra,
});

const mergeResult = (extra: { conflicted?: number; updated?: number } = {}) =>
  ok({ updated: extra.updated ?? 1, added: 0, deleted: 0, conflicted: extra.conflicted ?? 0, output: ["U    a.txt"] });

/** The folder that holds the mergeinfo, as `svn status` lists it once its property changed. */
const mergeInfoFolder = () =>
  ({ path: "/wc", relPath: "", staged: null, unstaged: "modified", renamedFrom: null, dir: true }) as never;

const modified = (rel: string) =>
  ({ path: `/wc/${rel}`, relPath: rel, staged: null, unstaged: "modified", renamedFrom: null }) as never;

/** The rows of the popup Merge From… opened. */
const popupLabels = () => {
  const popup = useLspPopup.getState().popup;
  return popup?.kind === "list" ? popup.items.map((i) => i.label) : [];
};
const popupItem = (label: string) => {
  const popup = useLspPopup.getState().popup;
  const item = popup?.kind === "list" ? popup.items.find((i) => i.label === label) : undefined;
  if (!item) throw new Error(`no popup row ${label}: ${popupLabels().join(", ")}`);
  return item;
};
const popupTitle = () => {
  const popup = useLspPopup.getState().popup;
  return popup?.kind === "list" ? popup.title : "";
};

async function start() {
  render(<VcsDialogHost />);
  await act(async () => startSvnMergeFrom("/wc"));
}
const pickTrunkOrBranch = async (label: string) => act(async () => popupItem(label).run());
const variantButton = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

describe("Merge From… (IntelliJ's Quick Merge)", () => {
  // The dialog stack outlives a test: close what a test left open.
  const closeOpenDialogs = async (left = 6): Promise<void> => {
    const button = screen.queryAllByRole("button", { name: /^(Cancel|Close)$/ })[0];
    if (!button || left === 0) return;
    await act(async () => fireEvent.click(button));
    await closeOpenDialogs(left - 1);
  };
  afterEach(() => closeOpenDialogs());

  beforeEach(() => {
    vi.clearAllMocks();
    useLspPopup.setState({ popup: null });
    useVcs.setState({ roots: ["/wc"], repo: "/wc", status: [], kinds: { "/wc": "subversion" } });
    vi.spyOn(vcsOps, "saveAll").mockResolvedValue();
    vi.mocked(confirmDialog).mockResolvedValue(true);
    vi.mocked(commands.svnBranchLayout).mockResolvedValue(ok(layout()));
    vi.mocked(commands.svnWorkingCopyInfo).mockResolvedValue(ok([copy()]));
    vi.mocked(commands.svnMerge).mockResolvedValue(mergeResult());
    vi.mocked(commands.svnSourceRevisions).mockResolvedValue(ok([]));
  });

  describe("the branch popup", () => {
    it("lists trunk, each branch location, then Configure Branches…", async () => {
      await start();
      expect(popupTitle()).toBe("Select Branch");
      expect(popupLabels()).toEqual(["trunk (trunk)", "branches…", "tags…", "Configure Branches…"]);
    });

    it("lists only the branches of the chosen location, and Refresh", async () => {
      await start();
      await pickTrunkOrBranch("branches…");
      expect(popupTitle()).toBe("branches");
      expect(popupLabels()).toEqual(["test", "feat", "Refresh"]);
      await pickTrunkOrBranch("Refresh");
      expect(commands.svnBranchLayout).toHaveBeenCalledTimes(2);
      expect(popupLabels()).toEqual(["test", "feat", "Refresh"]);
    });

    it("has only Configure Branches… when no branch is configured", async () => {
      vi.mocked(commands.svnBranchLayout).mockResolvedValue(
        ok({ ...layout(), trunkUrl: null, branchLocations: [], branches: [] }),
      );
      await start();
      expect(popupLabels()).toEqual(["Configure Branches…"]);
    });

    it("reports a repository that cannot be read", async () => {
      vi.mocked(commands.svnBranchLayout).mockResolvedValue({
        status: "error",
        error: { kind: "internal", message: "E170013: Unable to connect" },
      } as never);
      await start();
      expect(useLspPopup.getState().popup).toBeNull();
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", title: "Merge From failed" }));
    });
  });

  describe("before the merge", () => {
    it("refuses to merge from itself", async () => {
      vi.mocked(commands.svnBranchLayout).mockResolvedValue(ok(layout(`${repo}/trunk/app`)));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", title: "Cannot merge from self" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("asks about switched paths and stops when declined", async () => {
      vi.mocked(commands.svnWorkingCopyInfo).mockResolvedValue(
        ok([copy(), copy({ root: "/wc/sub", isSwitched: true })]),
      );
      vi.mocked(confirmDialog).mockResolvedValue(false);
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      expect(confirmDialog).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Merge from trunk", message: expect.stringContaining("switched paths") }),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("does not ask about a switched working copy that is not inside this one", async () => {
      vi.mocked(commands.svnWorkingCopyInfo).mockResolvedValue(
        ok([copy(), copy({ root: "/wc2/sub", isSwitched: true })]),
      );
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      expect(confirmDialog).not.toHaveBeenCalled();
      expect(await screen.findByRole("dialog", { name: "Select Merge Variant" })).toBeTruthy();
    });

    it("offers the three variants, and Cancel ends it", async () => {
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      const dialog = await screen.findByRole("dialog", { name: "Select Merge Variant" });
      for (const name of ["Merge All", "Quick Manual Select", "Select With Pre-Filter", "Cancel"])
        expect(within(dialog).getByRole("button", { name })).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(commands.svnMerge).not.toHaveBeenCalled();
    });

    it("merges everything at once from a working copy older than 1.5, which has no mergeinfo to choose from", async () => {
      vi.mocked(commands.svnWorkingCopyInfo).mockResolvedValue(ok([copy({ format: "8" })]));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
      expect(screen.queryByRole("dialog", { name: "Select Merge Variant" })).toBeNull();
    });
  });

  describe("Merge All", () => {
    it("merges the source below the working copy's folder and proposes the commit message", async () => {
      vi.mocked(commands.svnBranchLayout).mockResolvedValue(ok(layout(`${repo}/branches/test/app`)));
      useVcs.setState({ status: [] });
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      // The merge changes a file, so there is something to commit.
      vi.mocked(commands.svnMerge).mockImplementationOnce(async () => {
        useVcs.setState({ status: [modified("a.txt")] });
        return mergeResult();
      });
      await variantButton("Merge All");
      await waitFor(() => expect(showCommitDialog).toHaveBeenCalled());
      expect(commands.svnMerge).toHaveBeenCalledWith(
        "/wc",
        expect.any(Number),
        { sourceUrl: `${repo}/trunk/app`, revisions: null },
        expect.anything(),
      );
      expect(useCommit.getState().message).toBe("Merged from trunk");
    });

    it("says everything is up to date when the merge changed nothing", async () => {
      vi.mocked(commands.svnMerge).mockResolvedValueOnce(mergeResult({ updated: 0 }));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Merge All");
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Everything is up to date" })),
      );
      expect(showCommitDialog).not.toHaveBeenCalled();
    });

    it("opens the Commit dialog for a merge that only recorded mergeinfo", async () => {
      vi.mocked(commands.svnMerge).mockImplementationOnce(async () => {
        useVcs.setState({ status: [mergeInfoFolder()] });
        return mergeResult({ updated: 0 });
      });
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Merge All");
      await waitFor(() => expect(showCommitDialog).toHaveBeenCalled());
      expect(useCommit.getState().message).toBe("Merged from trunk");
    });

    it("keeps a draft already in the Commit window in the message history, as the merge message replaces it", async () => {
      useVcs.setState({ root: "/wc" });
      useCommit.setState({ message: "my own draft" });
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Merge All");
      await waitFor(() => expect(showCommitDialog).toHaveBeenCalled());
      expect(useCommit.getState().message).toBe("Merged from trunk");
      expect(messageHistory("/wc")).toContain("my own draft");
    });

    it("opens the conflict resolver, not the Commit dialog, when the merge conflicts", async () => {
      vi.mocked(commands.svnMerge).mockImplementationOnce(async () => {
        useVcs.setState({ status: [modified("a.txt")] });
        return mergeResult({ conflicted: 2 });
      });
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Merge All");
      await waitFor(() =>
        expect(executeAction).toHaveBeenCalledWith("vcs.resolveConflicts", { repositories: ["/wc"] }),
      );
      expect(showCommitDialog).not.toHaveBeenCalled();
    });

    it("reports a merge that fails, and does not open the Commit dialog", async () => {
      vi.mocked(commands.svnMerge).mockResolvedValue({
        status: "error",
        error: { kind: "internal", message: "E195016: Reintegrate can only be used if revisions" },
      } as never);
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Merge All");
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({ level: "error", title: expect.stringContaining("failed") }),
        ),
      );
      expect(showCommitDialog).not.toHaveBeenCalled();
    });

    describe("when another project is opened meanwhile", () => {
      const open = (root: string) =>
        act(() => {
          useProject.setState({ project: { root } as never });
          useVcs.setState({ root, status: [] });
        });
      const switchProject = () => {
        open("/other");
        useCommit.setState({ message: "typed in the other project" });
        vi.mocked(refreshNow).mockClear();
      };
      const leavesItAlone = () => {
        expect(useCommit.getState().message).toBe("typed in the other project");
        expect(messageHistory("/other")).toEqual([]);
        expect(showCommitDialog).not.toHaveBeenCalled();
        expect(executeAction).not.toHaveBeenCalled();
        expect(refreshNow).not.toHaveBeenCalled();
      };
      const mergeAll = async () => {
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Merge All");
      };
      /** Runs the merge up to `svn merge`, opens another project, then ends the merge. */
      const switchDuringMerge = async (result: Awaited<ReturnType<typeof commands.svnMerge>>) => {
        const running = deferred<typeof result>();
        vi.mocked(commands.svnMerge).mockReturnValueOnce(running.promise);
        await mergeAll();
        await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
        switchProject();
        await act(async () => running.resolve(result));
        // The Commit dialog is loaded on demand after the merge.
        await act(async () => new Promise((done) => setTimeout(done, 20)));
      };

      beforeEach(() => {
        localStorage.clear();
        open("/wc");
      });
      afterEach(() => {
        useProject.setState({ project: null });
        useVcs.setState({ root: null });
      });

      it("keeps the merge message in the history of the merged project", async () => {
        await switchDuringMerge(mergeResult());
        leavesItAlone();
        expect(messageHistory("/wc")).toEqual(["Merged from trunk"]);
      });

      it("does not open the conflict resolver there", async () => {
        await switchDuringMerge(mergeResult({ conflicted: 2 }));
        leavesItAlone();
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Merge finished with 2 conflicts" }));
        expect(messageHistory("/wc")).toEqual([]);
      });

      it("still reports a failed merge", async () => {
        await switchDuringMerge({ status: "error", error: { kind: "internal", message: "E155015" } } as never);
        leavesItAlone();
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "E155015" }));
      });

      it("does not offer its branches there", async () => {
        const reading = deferred<Awaited<ReturnType<typeof commands.svnBranchLayout>>>();
        vi.mocked(commands.svnBranchLayout).mockReturnValue(reading.promise);
        const started = startSvnMergeFrom("/wc");
        switchProject();
        await act(async () => {
          reading.resolve(ok(layout()));
          await started;
        });
        expect(useLspPopup.getState().popup).toBeNull();
      });

      it("does not merge a branch picked from a popup left open", async () => {
        await start();
        const trunk = popupItem("trunk (trunk)");
        switchProject();
        await act(async () => trunk.run());
        expect(vcsOps.saveAll).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
        leavesItAlone();
      });

      it("does not merge when the project changed before the merge started", async () => {
        const reading = deferred<void>();
        vi.mocked(refreshNow).mockReturnValueOnce(reading.promise);
        await mergeAll();
        await waitFor(() => expect(refreshNow).toHaveBeenCalled());
        switchProject();
        await act(async () => reading.resolve());
        expect(commands.svnMerge).not.toHaveBeenCalled();
        leavesItAlone();
      });
    });

    describe("with local changes", () => {
      beforeEach(() => useVcs.setState({ status: [modified("mine.txt")] }));

      it("asks first: Shelve Changes, Continue Merge or Cancel", async () => {
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Merge All");
        const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
        expect(within(dialog).getByText(/can potentially intersect/)).toBeTruthy();
        expect(within(dialog).queryByRole("button", { name: "Inspect Changes" })).toBeNull();
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(commands.svnMerge).not.toHaveBeenCalled();
        expect(shelveSilently).not.toHaveBeenCalled();
      });

      it("shelves the local changes, then merges", async () => {
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Merge All");
        await variantButton("Shelve Changes");
        await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
        expect(shelveSilently).toHaveBeenCalledWith(["/wc/mine.txt"]);
      });

      it("merges over them on Continue Merge", async () => {
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Merge All");
        await variantButton("Continue Merge");
        await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
        expect(shelveSilently).not.toHaveBeenCalled();
      });

      it("says everything is up to date when a merge that changed nothing runs over local changes", async () => {
        vi.mocked(commands.svnMerge).mockResolvedValueOnce(mergeResult({ updated: 0 }));
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Merge All");
        await variantButton("Continue Merge");
        await waitFor(() =>
          expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Everything is up to date" })),
        );
        expect(showCommitDialog).not.toHaveBeenCalled();
      });
    });
  });

  describe("Select With Pre-Filter", () => {
    const eligible = (revs: [number, string][]) =>
      ok({
        items: revs.map(([revision, message]) => ({ revision, author: "bob", timeMs: 1, message })),
        hasMore: false,
        total: revs.length,
      });

    it("lists the not merged revisions, all ticked, and merges the ticked ones", async () => {
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(
        eligible([
          [4990, "third\nmore"],
          [4988, "second"],
          [4987, "first"],
        ]),
      );
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      const rows = await within(dialog).findAllByRole("listitem");
      expect(rows.map((r) => r.textContent)).toEqual([
        expect.stringContaining("r4990"),
        expect.stringContaining("r4988"),
        expect.stringContaining("r4987"),
      ]);
      expect(within(dialog).getByRole("checkbox", { name: "r4988" })).toHaveProperty("checked", true);
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "r4988" }));
      vi.mocked(commands.svnMerge).mockImplementationOnce(async () => {
        useVcs.setState({ status: [modified("a.txt")] });
        return mergeResult();
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Merge Selected" }));
      await waitFor(() => expect(showCommitDialog).toHaveBeenCalled());
      expect(commands.svnMerge).toHaveBeenCalledWith(
        "/wc",
        expect.any(Number),
        { sourceUrl: `${repo}/trunk`, revisions: "4987,4990" },
        expect.anything(),
      );
      expect(useCommit.getState().message).toBe(
        "Merged from trunk\nfirst [from revision 4,987]\nthird\nmore [from revision 4,990]",
      );
    });

    it("offers Merge All, and cannot merge nothing selected", async () => {
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(eligible([[7, "only"]]));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      await within(dialog).findAllByRole("listitem");
      fireEvent.click(within(dialog).getByRole("button", { name: "Unselect All" }));
      expect(within(dialog).getByRole("button", { name: "Merge Selected" })).toHaveProperty("disabled", true);
      fireEvent.click(within(dialog).getByRole("button", { name: "Select All" }));
      expect(within(dialog).getByRole("button", { name: "Merge Selected" })).toHaveProperty("disabled", false);
      fireEvent.click(within(dialog).getByRole("button", { name: "Merge All" }));
      await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
      expect(vi.mocked(commands.svnMerge).mock.calls[0]?.[2]).toEqual({ sourceUrl: `${repo}/trunk`, revisions: null });
    });

    it("says so when every revision is merged already", async () => {
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(eligible([]));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      expect(await within(dialog).findByText("No revisions to merge")).toBeTruthy();
    });

    it("reads every page of not merged revisions", async () => {
      vi.mocked(commands.svnEligibleRevisions)
        .mockResolvedValueOnce(
          ok({ items: [{ revision: 9, author: "a", timeMs: 1, message: "n" }], hasMore: true, total: 2 }),
        )
        .mockResolvedValueOnce(
          ok({ items: [{ revision: 3, author: "a", timeMs: 1, message: "o" }], hasMore: false, total: 2 }),
        );
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      expect((await within(dialog).findAllByRole("listitem")).length).toBe(2);
      expect(vi.mocked(commands.svnEligibleRevisions).mock.calls[1]?.[3]).toBe(9);
    });

    it("shows the error when the revisions cannot be read", async () => {
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue({
        status: "error",
        error: { kind: "internal", message: "E170013: Unable to connect" },
      } as never);
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      expect(await within(dialog).findByText(/E170013/)).toBeTruthy();
    });

    it("lists the files of the revision clicked", async () => {
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(eligible([[7, "only"]]));
      vi.mocked(commands.svnSourceRevisions).mockResolvedValue(
        ok([
          {
            root: "/wc",
            revision: 7,
            author: "bob",
            timeMs: 1,
            message: "only",
            paths: [{ action: "M", path: "/trunk/src/app.txt", local: "/wc/src/app.txt", kind: "file" }],
          },
        ] as never),
      );
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Select With Pre-Filter");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      fireEvent.click((await within(dialog).findAllByRole("listitem"))[0]!);
      expect(await within(dialog).findByText("/trunk/src/app.txt")).toBeTruthy();
      // Clicking the row shows its files; it does not change what is ticked.
      expect(within(dialog).getByRole("checkbox", { name: "r7" })).toHaveProperty("checked", true);
      expect(commands.svnSourceRevisions).toHaveBeenCalledWith(expect.any(Number), "/wc", `${repo}/trunk`, [7]);
    });

    describe("with local changes", () => {
      const revisionFiles = (local: string | null) =>
        ok([
          {
            root: "/wc",
            revision: 7,
            author: "bob",
            timeMs: 1,
            message: "only",
            paths: [{ action: "M", path: "/trunk/mine.txt", local, kind: "file" }],
          },
        ] as never);

      beforeEach(() => {
        useVcs.setState({ status: [modified("mine.txt")] });
        vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(eligible([[7, "only"]]));
      });

      const mergeSelected = async () => {
        await start();
        await pickTrunkOrBranch("trunk (trunk)");
        await variantButton("Select With Pre-Filter");
        const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
        await within(dialog).findAllByRole("listitem");
        fireEvent.click(within(dialog).getByRole("button", { name: "Merge Selected" }));
      };

      it("asks, with Inspect Changes, when the merge changes a file that has local changes", async () => {
        vi.mocked(commands.svnSourceRevisions).mockResolvedValue(revisionFiles("/wc/mine.txt"));
        await mergeSelected();
        const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
        expect(within(dialog).getByText(/will intersect/)).toBeTruthy();
        fireEvent.click(within(dialog).getByRole("button", { name: "Inspect Changes" }));
        const list = await screen.findByRole("dialog", { name: "Merge from trunk, Local Changes Intersection" });
        expect(within(list).getByText("/wc/mine.txt")).toBeTruthy();
        expect(commands.svnMerge).not.toHaveBeenCalled();
      });

      it("does not ask when the merge changes other files", async () => {
        vi.mocked(commands.svnSourceRevisions).mockResolvedValue(revisionFiles("/wc/other.txt"));
        await mergeSelected();
        await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
        expect(screen.queryByRole("dialog")).toBeNull();
      });

      it("does not ask about a path of the revision that has no place in the working copy", async () => {
        vi.mocked(commands.svnSourceRevisions).mockResolvedValue(revisionFiles(null));
        await mergeSelected();
        await waitFor(() => expect(commands.svnMerge).toHaveBeenCalled());
      });
    });
  });

  describe("Quick Manual Select", () => {
    const log = (revs: number[]) =>
      ok(
        revs.map((r) => ({
          id: String(r),
          shortId: String(r),
          author: "bob",
          timeMs: 1,
          message: `msg ${r}`,
          summary: `msg ${r}`,
        })) as never,
      );

    it("lists the latest revisions with none ticked, marks the merged ones, and has no Merge All", async () => {
      vi.mocked(commands.svnRemoteLog).mockResolvedValue(log([12, 11, 10]));
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(
        ok({ items: [{ revision: 12, author: "bob", timeMs: 1, message: "msg 12" }], hasMore: false, total: 1 }),
      );
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Quick Manual Select");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      const rows = await within(dialog).findAllByRole("listitem");
      expect(rows.length).toBe(3);
      expect(await within(rows[1]!).findByText("already merged")).toBeTruthy();
      expect(within(rows[0]!).queryByText("already merged")).toBeNull();
      expect(within(dialog).getByRole("checkbox", { name: "r12" })).toHaveProperty("checked", false);
      expect(within(dialog).queryByRole("button", { name: "Merge All" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: "Merge Selected" })).toHaveProperty("disabled", true);
      expect(commands.svnRemoteLog).toHaveBeenCalledWith(expect.any(Number), `${repo}/trunk`, null, 100);
    });

    it("lists the revisions at once, without waiting for the merged marks", async () => {
      vi.mocked(commands.svnRemoteLog).mockResolvedValue(log([12, 11]));
      // `svn mergeinfo` is still reading: the list must not wait for it.
      vi.mocked(commands.svnEligibleRevisions).mockReturnValue(new Promise(() => {}) as never);
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Quick Manual Select");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      expect((await within(dialog).findAllByRole("listitem")).length).toBe(2);
      expect(within(dialog).queryByText("already merged")).toBeNull();
      fireEvent.click(within(dialog).getByRole("checkbox", { name: "r11" }));
      expect(within(dialog).getByRole("button", { name: "Merge Selected" })).toHaveProperty("disabled", false);
    });

    it("loads older revisions on Load +100 and stops offering it at the end of the history", async () => {
      const first = Array.from({ length: 100 }, (_, i) => 200 - i);
      vi.mocked(commands.svnRemoteLog)
        .mockResolvedValueOnce(log(first))
        .mockResolvedValueOnce(log([100, 99]));
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue(ok({ items: [], hasMore: false, total: 0 }));
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Quick Manual Select");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      await within(dialog).findAllByRole("listitem");
      fireEvent.click(within(dialog).getByRole("button", { name: "Load +100" }));
      await waitFor(() => expect(within(dialog).getAllByRole("listitem").length).toBe(102));
      expect(commands.svnRemoteLog).toHaveBeenLastCalledWith(expect.any(Number), `${repo}/trunk`, "100", 100);
      expect(within(dialog).queryByRole("button", { name: "Load +100" })).toBeNull();
    });

    it("still lists the revisions when the merged ones cannot be told apart", async () => {
      vi.mocked(commands.svnRemoteLog).mockResolvedValue(log([3, 2]));
      vi.mocked(commands.svnEligibleRevisions).mockResolvedValue({
        status: "error",
        error: { kind: "internal", message: "E200009" },
      } as never);
      await start();
      await pickTrunkOrBranch("trunk (trunk)");
      await variantButton("Quick Manual Select");
      const dialog = await screen.findByRole("dialog", { name: "Merge from trunk" });
      expect((await within(dialog).findAllByRole("listitem")).length).toBe(2);
      expect(within(dialog).queryByText("already merged")).toBeNull();
    });
  });
});
