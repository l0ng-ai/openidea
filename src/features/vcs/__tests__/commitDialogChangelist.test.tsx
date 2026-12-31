/**
 * Issue #7433: the Commit Changes dialog of the modal commit interface works on one changelist
 * at a time, as IDEA's (MultipleLocalChangeListsBrowser): the Changelist chooser starts at the
 * active list, the tree and the commit hold that list and the unversioned files only, and the
 * included changes are counted under the tree (CommitLegendComponent).
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn(async () => null) };
});

vi.mock("../DiffEditor", () => ({
  DiffEditor: ({ input }: { input: { path: string } }) => <div data-testid="preview">{input.path}</div>,
}));

import type { ChangelistState, FileStatus, Settings } from "@/bindings";
import { setContext } from "@/platform/context";
import { commands } from "@/platform/ipc";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { ContextMenuHost } from "@/ui";
import * as contributions from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { showCommitDialog } from "../CommitDialog";
import { commitLegend } from "../commitLegend";
import { initialChangelists, useChangelists } from "../changelists";
import { currentPlan } from "../commitSelection";
import { commitDialogTreeSelection } from "../commitDialogSelection";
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
  useVcs.setState({
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    heads: {},
    status,
    statusError: null,
    kinds: { "/p": kind },
  });
  render(<VcsDialogHost />);
  act(() => showCommitDialog(preferredList));
}

function choose(name: string) {
  fireEvent.click(within(dialog()).getByRole("button", { name: "Changelist" }));
  fireEvent.click(screen.getByRole("option", { name }));
}

beforeEach(() => {
  localStorage.clear();
  useCommit.setState({ groupByDir: false, groupByStaging: false, checks: new Map(), selection: [], dialogList: null });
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

  describe("with Commit… or Commit and Push… pressed again", () => {
    const disposers: (() => void)[] = [];

    beforeEach(() => {
      useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
      usePlatform.setState({ os: "macos" });
      useKeymap.setState({ preset: "intellij-macos", overrides: {} });
      setContext("vcsAvailable", true);
      setContext("vcsKind", kind);
      setContext("vcsAnyGit", kind === "git");
      disposers.push(registerVcsActions(), installKeyboardDispatcher(window));
    });
    afterEach(() => {
      for (const dispose of disposers.splice(0)) dispose();
      setContext("vcsAvailable", false);
      setContext("vcsKind", "git");
      setContext("vcsAnyGit", true);
    });

    // Commit and Push… is Git's.
    it.each([
      { name: "Commit…", altKey: false },
      ...(kind === "git" ? [{ name: "Commit and Push…", altKey: true }] : []),
    ])("keeps the unchecked files and focuses the message on $name", async ({ altKey }) => {
      open(twoLists, kind, "feature");
      fireEvent.mouseDown(within(dialog()).getByRole("checkbox", { name: "Include a.ts in commit" }));
      expect(included()).toEqual(["gone.ts"]);
      const chooser = within(dialog()).getByRole("button", { name: "Changelist" });
      act(() => chooser.focus());

      fireEvent.keyDown(chooser, { key: "k", code: "KeyK", metaKey: true, altKey });
      await waitFor(() => expect(within(dialog()).getByRole("textbox", { name: "Commit message" })).toHaveFocus());
      expect(included()).toEqual(["gone.ts"]);
    });

    it("stays closed when cancelled right after Commit…", async () => {
      open(twoLists, kind, "feature");
      await act(async () => {
        fireEvent.keyDown(dialog(), { key: "k", code: "KeyK", metaKey: true });
        fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
      });
      await act(() => vi.dynamicImportSettled());
      expect(screen.queryByRole("dialog")).toBeNull();
      act(() => showCommitDialog()); // For the shared cleanup, which cancels it.
    });

    it("takes the chosen files of the dialog's list", async () => {
      open(twoLists, kind, "feature");
      await act(async () => commitFromContext({ arg: "/p/a.ts" }));
      expect(included()).toEqual(["a.ts"]);
    });
  });

  it("leaves out a file ticked in another list", () => {
    useCommit.setState({ checks: new Map([["/p/b.ts", "all"]]) });
    open(twoLists, kind);
    expect(included()).toEqual(["a.ts", "gone.ts"]);
  });

  describe("the selection", () => {
    const preview = () => within(dialog()).queryByTestId("preview")?.textContent ?? null;
    const row = (name: string) => within(dialog()).getAllByText(name, { selector: "[role=treeitem] *" }).at(-1)!;
    const treeSelection = () => {
      act(() => within(dialog()).getByRole("tree", { name: "Changes" }).focus());
      return commitDialogTreeSelection()?.paths;
    };

    it.each([false, true])("is empty in another changelist, by staging state: %s", (groupByStaging) => {
      useCommit.setState({ groupByStaging });
      open(twoLists, kind);
      fireEvent.mouseDown(row("a.ts"));
      expect([preview(), treeSelection()]).toEqual(["/p/a.ts", ["/p/a.ts"]]);
      choose("Changes");
      expect([preview(), treeSelection()]).toEqual([null, []]);
      fireEvent.mouseDown(row("b.ts"));
      expect([preview(), treeSelection()]).toEqual(["/p/b.ts", ["/p/b.ts"]]);
      choose("Feature");
      expect([preview(), treeSelection()]).toEqual([null, []]);
    });

    it("takes a file that turns up in the selected group", () => {
      open(twoLists, kind);
      fireEvent.mouseDown(row("Unversioned Files"));
      expect(treeSelection()).toEqual(["/p/new.txt"]);
      act(() => useVcs.setState({ status: [...status, file("newer.txt", "untracked")] }));
      expect(treeSelection()).toEqual(["/p/new.txt", "/p/newer.txt"]);
    });

    it("starts the preview with the file selected in Local Changes, and leaves it to Commit… there", async () => {
      useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
      useCommit.setState({ selection: ["/p/a.ts"] });
      open(twoLists, kind);
      expect(preview()).toBe("/p/a.ts");
      choose("Changes");
      expect(preview()).toBeNull();
      fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
      const tree = document.body.appendChild(document.createElement("button"));
      tree.dataset.changesTree = "local";
      tree.focus();
      act(() => commitFromContext());
      tree.remove();
      await waitFor(() => expect(dialog()).toBeInTheDocument());
      expect(included()).toEqual(["a.ts"]);
    });

    it("previews no file selected in Local Changes that is in another changelist", () => {
      useCommit.setState({ selection: ["/p/b.ts"] });
      open(twoLists, kind);
      expect(preview()).toBeNull();
      choose("Changes");
      expect(preview()).toBeNull();
    });

    describe("for the toolbar's Rollback", () => {
      const group = kind === "git" ? "Unstaged Changes" : "Changes";
      const rollback = async () => {
        const button = within(dialog()).getByRole("button", { name: /^Rollback/ });
        act(() => button.focus());
        fireEvent.click(button);
        const confirm = await screen.findByRole("dialog", { name: /^Rollback/ });
        const names = ["a.ts", "b.ts", "gone.ts"].filter((name) => within(confirm).queryByText(name, { exact: true }));
        fireEvent.click(within(confirm).getByRole("button", { name: "Close" }));
        return names;
      };
      beforeEach(() => {
        vi.spyOn(commands, "vcsDiffEntries").mockResolvedValue(null as never);
        const stop = registerVcsActions();
        setContext("vcsAvailable", true);
        const byPath = new Map(status.map((f) => [f.path, f]));
        useVcs.setState({ available: true, byPath });
        onTestFinished(() => {
          stop();
          setContext("vcsAvailable", false);
          vi.restoreAllMocks();
        });
      });

      it("offers the shown list's changes when nothing is selected", async () => {
        open(twoLists, kind);
        expect(await rollback()).toEqual(["a.ts", "gone.ts"]);
        choose("Changes");
        expect(await rollback()).toEqual(["b.ts"]);
      });

      it.each([
        ["a.ts", false],
        [group, true],
      ])("offers no change of the list left with %s selected", async (name, groupByStaging) => {
        useCommit.setState({ groupByStaging });
        open(twoLists, kind);
        fireEvent.mouseDown(row(name));
        choose("Changes");
        expect(await rollback()).toEqual(["b.ts"]);
      });

      it("offers the file in the editor only in its own list", async () => {
        const service = vi.spyOn(contributions, "maybeEditorService");
        service.mockReturnValue({ activePath: () => "/p/a.ts" } as contributions.EditorService);
        open(twoLists, kind);
        expect(await rollback()).toEqual(["a.ts"]);
        choose("Changes");
        expect(await rollback()).toEqual(["b.ts"]);
      });

      it("offers the selected file, or the selected group's files", async () => {
        useCommit.setState({ groupByStaging: true });
        open(twoLists, kind);
        fireEvent.mouseDown(row("a.ts"));
        expect(await rollback()).toEqual(["a.ts"]);
        fireEvent.mouseDown(row(group));
        expect(await rollback()).toEqual(["a.ts", "gone.ts"]);
      });
    });
  });

  it("saves unsaved edits before Refresh reads the status", async () => {
    let saved = () => {};
    const saveAll = vi.fn(() => new Promise<void>((resolve) => (saved = resolve)));
    vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      saveAll,
    } as unknown as contributions.EditorService);
    onTestFinished(() => void vi.restoreAllMocks());
    open(twoLists, kind);
    useVcs.setState({ available: true });
    const read = vi.spyOn(commands, "vcsRoots").mockResolvedValue([] as never);
    vi.spyOn(commands, "vcsBranchInfo").mockResolvedValue(null as never);
    vi.spyOn(commands, "vcsStatus").mockResolvedValue([] as never);
    fireEvent.click(within(dialog()).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(saveAll).toHaveBeenCalled());
    expect(read).not.toHaveBeenCalled();
    saved();
    await waitFor(() => expect(read).toHaveBeenCalled());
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

  it("keeps the other lists' changes included when a file is unticked before choosing them", () => {
    open(twoLists, kind);
    const untick = (name: string) =>
      fireEvent.mouseDown(within(dialog()).getByRole("checkbox", { name: `Include ${name} in commit` }));
    untick("a.ts");
    expect(included()).toEqual(["gone.ts"]);
    choose("Changes");
    expect(included()).toEqual(["b.ts"]);
    choose("Feature");
    expect(included()).toEqual(["gone.ts"]);
  });

  it("works with a single list", () => {
    open(initialChangelists(), kind);
    expect(within(dialog()).getByRole("button", { name: "Changelist" }).textContent).toContain("Changes");
    expect([shown("a.ts"), shown("b.ts")]).toEqual([true, true]);
    expect(included()).toEqual(["a.ts", "gone.ts", "b.ts"]);
    expect(within(dialog()).getByRole("button", { name: "Commit" })).toBeEnabled();
  });
});

describe("Rollback in the Commit Changes dialog grouped by staging state", () => {
  const partial = file("src/partial.ts", "modified", "modified");
  const other = file("src/other.ts");
  const staged = file("src/staged.ts", null, "modified");
  const rows = (name: string) =>
    within(dialog())
      .getAllByRole("treeitem")
      .filter((item) => within(item).queryByText(name, { exact: true }));
  const inStaged = (name: string) => rows(name)[0]!;
  const inUnstaged = (name: string) => rows(name).at(-1)!;
  const tree = () => within(dialog()).getByRole("tree", { name: "Changes" });

  beforeEach(() => {
    vi.spyOn(commands, "vcsDiffEntries").mockResolvedValue(null as never);
    usePlatform.setState({ os: "macos" });
    useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
    const disposers = [registerVcsActions(), installKeyboardDispatcher()];
    useCommit.setState({ groupByDir: true, groupByStaging: true });
    const files = [partial, other, staged];
    useChangelists.setState({ state: initialChangelists() });
    useVcs.setState({
      available: true,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      heads: {},
      status: files,
      byPath: new Map(files.map((f) => [f.path, f])),
      kinds: { "/p": "git" },
    });
    setContext("vcsAvailable", true);
    render(
      <>
        <VcsDialogHost />
        <ContextMenuHost />
      </>,
    );
    act(() => showCommitDialog());
    onTestFinished(() => {
      for (const dispose of disposers) dispose();
      setContext("vcsAvailable", false);
      useVcs.setState({ available: false, roots: [], root: null, status: [], byPath: new Map(), kinds: {} });
      useProject.setState({ settings: null });
      vi.restoreAllMocks();
    });
  });
  afterEach(() => act(() => fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }))));

  const shortcut = (target: HTMLElement) => {
    act(() => target.focus());
    fireEvent.keyDown(target, { key: "z", code: "KeyZ", metaKey: true, altKey: true });
  };
  const entries: Record<string, (target: HTMLElement) => void> = {
    shortcut: () => shortcut(tree()),
    "shortcut in the commit message": () => shortcut(within(dialog()).getByRole("textbox", { name: "Commit message" })),
    toolbar: () => {
      const button = within(dialog()).getByRole("button", { name: /^Rollback/ });
      act(() => button.focus());
      fireEvent.click(button);
    },
    menu: (target) => {
      fireEvent.contextMenu(target);
      fireEvent.click(screen.getByRole("menuitem", { name: /^Rollback/ }));
    },
  };
  const working = "Rollback Unstaged Changes";
  const whole = "Rollback Changes";
  const cases: [string, () => HTMLElement[], string, string[]][] = [
    ["the unstaged row", () => [inUnstaged("partial.ts")], working, ["partial.ts"]],
    ["the staged row", () => [inStaged("partial.ts")], whole, ["partial.ts"]],
    ["both rows of a file", () => [inStaged("partial.ts"), inUnstaged("partial.ts")], whole, ["partial.ts"]],
    [
      "a staged and an unstaged file",
      () => [inStaged("staged.ts"), inUnstaged("other.ts")],
      whole,
      ["other.ts", "staged.ts"],
    ],
    ["the unstaged folder", () => [inUnstaged("src")], working, ["other.ts", "partial.ts"]],
    ["the Unstaged Changes group", () => [rows("Unstaged Changes")[0]!], working, ["other.ts", "partial.ts"]],
  ];

  const rollBack = async (entry: string, target: HTMLElement) => {
    entries[entry]!(target);
    const confirm = await screen.findByRole("dialog", { name: /^Rollback/ });
    const offered = [
      confirm.getAttribute("aria-label") ??
        document.getElementById(confirm.getAttribute("aria-labelledby")!)!.textContent,
      ["other.ts", "partial.ts", "staged.ts"].filter((name) => within(confirm).queryByText(name, { exact: true })),
    ];
    fireEvent.click(within(confirm).getByRole("button", { name: "Close" }));
    await screen.findByRole("dialog", { name: "Commit Changes" });
    return offered;
  };

  describe.each(Object.keys(entries))("from the %s", (entry) => {
    it.each(cases)("takes the shown side of %s", async (_name, select, title, names) => {
      const targets = select();
      targets.forEach((target, i) => fireEvent.mouseDown(target, { metaKey: i > 0 }));
      expect(await rollBack(entry, targets.at(-1)!)).toEqual([title, names]);
    });

    it("leaves out a selected row that the tree no longer shows", async () => {
      fireEvent.mouseDown(inStaged("staged.ts"));
      fireEvent.mouseDown(inUnstaged("partial.ts"), { metaKey: true });
      act(() =>
        useVcs.setState({ status: [partial, other], byPath: new Map([partial, other].map((f) => [f.path, f])) }),
      );
      expect(await rollBack(entry, inUnstaged("partial.ts"))).toEqual([working, ["partial.ts"]]);
    });

    it("leaves out a selected folder once the tree is not grouped by directory", async () => {
      fireEvent.mouseDown(inStaged("src"));
      fireEvent.mouseDown(inUnstaged("partial.ts"), { metaKey: true });
      act(() => useCommit.setState({ groupByDir: false }));
      expect(await rollBack(entry, inUnstaged("partial.ts"))).toEqual([working, ["partial.ts"]]);
    });
  });

  it.each(["shortcut", "shortcut in the commit message"])(
    "does nothing on the %s once the selected row's group is gone",
    async (entry) => {
      fireEvent.mouseDown(inUnstaged("partial.ts"));
      act(() => useCommit.setState({ groupByStaging: false }));
      await act(async () => entries[entry]!(tree()));
      expect(screen.queryByRole("dialog", { name: /^Rollback/ })).toBeNull();
    },
  );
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
