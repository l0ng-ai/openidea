/**
 * Issue #7433: the Commit Changes dialog of the modal commit interface works on one changelist
 * at a time, as IDEA's (MultipleLocalChangeListsBrowser): the Changelist chooser starts at the
 * active list, the tree and the commit hold that list and the unversioned files only, and the
 * included changes are counted under the tree (CommitLegendComponent).
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn(async () => null) };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { ChangelistState, FileStatus, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { showCommitDialog } from "../CommitDialog";
import { commitLegend } from "../commitLegend";
import { initialChangelists, useChangelists } from "../changelists";
import { currentPlan } from "../commitSelection";
import { useCommit } from "../commitStore";
import { commitFromContext } from "../commitUi";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const file = (rel: string, unstaged: FileStatus["unstaged"] = "modified", staged: FileStatus["staged"] = null) => ({
  path: `/p/${rel}`,
  relPath: rel,
  staged,
  unstaged,
  renamedFrom: null,
});

const status = [file("a.ts"), file("gone.ts", "deleted"), file("b.ts"), file("new.txt", "untracked")];

// "Feature" is the active list; "Changes" holds b.ts.
const twoLists: ChangelistState = {
  lists: [
    { id: "default", name: "Changes", comment: "" },
    { id: "feature", name: "Feature", comment: "" },
  ],
  active: "feature",
  files: { "a.ts": "feature", "gone.ts": "feature", "b.ts": "default" },
};

const included = () => currentPlan().included.map((f) => f.relPath);
const dialog = () => screen.getByRole("dialog", { name: "Commit Changes" });
const shown = (name: string) => within(dialog()).queryByText(name, { exact: true }) !== null;
const legend = () => within(dialog()).queryByRole("status", { name: "Included changes" })?.textContent ?? "";

function open(lists: ChangelistState, kind: "git" | "subversion", preferredList: string | null = null) {
  useChangelists.setState({ state: lists });
  useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], heads: {}, status, kinds: { "/p": kind } });
  render(<VcsDialogHost />);
  act(() => showCommitDialog(preferredList));
}

function choose(name: string) {
  fireEvent.click(within(dialog()).getByRole("button", { name: "Changelist" }));
  fireEvent.click(screen.getByRole("option", { name }));
}

beforeEach(() => {
  localStorage.clear();
  useCommit.setState({ groupByDir: false, checks: new Map(), selection: [], dialogList: null });
});

describe.each(["git", "subversion"] as const)("the Commit Changes dialog in a %s project", (kind) => {
  afterEach(() => {
    act(() => fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" })));
    expect(useCommit.getState().dialogList).toBeNull();
    useVcs.setState({ roots: [], root: null, status: [], kinds: {} });
    useProject.setState({ settings: null });
  });

  it("shows and commits the chosen list only, starting at the active one", () => {
    open(twoLists, kind);
    expect(within(dialog()).getByRole("button", { name: "Changelist" }).textContent).toContain("Feature");
    expect([shown("a.ts"), shown("gone.ts"), shown("b.ts")]).toEqual([true, true, false]);
    expect(included()).toEqual(["a.ts", "gone.ts"]);

    choose("Changes");
    expect(useCommit.getState().dialogList).toBe("default");
    expect([shown("a.ts"), shown("b.ts")]).toEqual([false, true]);
    // The chosen list's changes are included by default, though it is not the active list.
    expect(included()).toEqual(["b.ts"]);
    // Unversioned files are offered with every list.
    expect(shown("Unversioned Files")).toBe(true);
  });

  it("opens on the list of the files Commit was invoked on, not the active one (#8540)", () => {
    open(twoLists, kind, "default");
    expect(within(dialog()).getByRole("button", { name: "Changelist" }).textContent).toContain("Changes");
    expect([shown("a.ts"), shown("b.ts")]).toEqual([false, true]);
    expect(included()).toEqual(["b.ts"]);
  });

  it.each([
    { selection: "/p/folder/", expected: ["folder/first.ts", "folder/nested/second.ts"] },
    { selection: ["/p/folder/first.ts", "/p/a.ts"], expected: ["folder/first.ts"] },
  ])("opens Changes with the selected changes for $selection", async ({ selection, expected }) => {
    useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
    useChangelists.setState({
      state: {
        ...twoLists,
        files: { ...twoLists.files, "folder/first.ts": "default", "folder/nested/second.ts": "default" },
      },
    });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      heads: {},
      status: [...status, file("folder/first.ts"), file("folder/nested/second.ts")],
      kinds: { "/p": kind },
    });
    render(<VcsDialogHost />);
    commitFromContext({ arg: selection });
    const commitDialog = await screen.findByRole("dialog", { name: "Commit Changes" });
    expect(within(commitDialog).getByRole("button", { name: "Changelist" })).toHaveTextContent("Changes");
    expect(included()).toEqual(expected);
  });

  it("leaves out a file ticked in another list", () => {
    useCommit.setState({ checks: new Map([["/p/b.ts", "all"]]) });
    open(twoLists, kind);
    expect(included()).toEqual(["a.ts", "gone.ts"]);
  });

  it("counts the included changes under the tree, and keeps them current", () => {
    open(twoLists, kind);
    expect(legend()).toBe("1 modified1 deleted");
    act(() => useCommit.setState({ checks: new Map([["/p/new.txt", "all"]]) }));
    expect(legend()).toBe("1 added1 modified1 deleted");
    act(() =>
      useCommit.setState({
        checks: new Map([
          ["/p/a.ts", "none"],
          ["/p/gone.ts", "none"],
        ]),
      }),
    );
    expect(within(dialog()).queryByRole("status", { name: "Included changes" })).toBeNull();
  });

  it("lays the options out beside both the changes and the message, as IDEA's dialog (#7433)", () => {
    open(twoLists, kind);
    const options = within(dialog()).getByRole("group", { name: "Commit Options" });
    const row = options.parentElement!;
    expect(row.contains(within(dialog()).getByRole("textbox", { name: "Commit message" }))).toBe(true);
    expect(row.contains(within(dialog()).getByRole("tree", { name: "Changes" }))).toBe(true);
  });

  it("works with a single list", () => {
    open(initialChangelists(), kind);
    expect(within(dialog()).getByRole("button", { name: "Changelist" }).textContent).toContain("Changes");
    expect([shown("a.ts"), shown("b.ts")]).toEqual([true, true]);
    expect(included()).toEqual(["a.ts", "gone.ts", "b.ts"]);
    expect(within(dialog()).getByRole("button", { name: "Commit" })).toBeEnabled();
  });
});

describe("the included-changes legend", () => {
  it("words the counts as IDEA does, new and unversioned files together", () => {
    const files = [
      file("n.ts", "modified", "added"),
      file("u.txt", "untracked"),
      file("v.txt", "untracked"),
      file("m.ts"),
      file("d.ts", "deleted"),
    ];
    expect(commitLegend(files).map((c) => c.text)).toEqual(["1+2 added", "1 modified", "1 deleted"]);
    expect(commitLegend(files.slice(1, 3)).map((c) => c.text)).toEqual(["2 added"]);
    expect(commitLegend(files).map((c) => c.compact)).toEqual(["+1+2", "*1", "-1"]);
    expect(commitLegend([])).toEqual([]);
  });
});

describe("the Commit Changes dialog's size", () => {
  afterEach(() => {
    act(() => fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" })));
    useVcs.setState({ roots: [], root: null, status: [], kinds: {} });
  });

  it("can be resized and reopens at the size it was last resized to", () => {
    open(twoLists, "git");
    expect(dialog().querySelector("[data-resize]")).not.toBeNull();
    expect(dialog().hasAttribute("data-resized")).toBe(false);
    act(() => fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" })));

    localStorage.setItem("openidea.vcs.commitDialogSize", JSON.stringify({ w: 900, h: 700 }));
    act(() => showCommitDialog());
    expect(dialog().hasAttribute("data-resized")).toBe(true);
  });
});
