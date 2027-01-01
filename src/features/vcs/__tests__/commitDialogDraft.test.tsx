/** The message and author in the Commit Changes dialog belong to the changelist it commits. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ commit: vi.fn(), log: vi.fn() }));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: {
      ...real.commands,
      vcsCommit: mocks.commit,
      vcsLog: mocks.log,
      vcsCommitFiles: async () => [],
      vcsConfigGet: async () => "configured",
    },
  };
});
vi.mock("../ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops")>()),
  saveAll: async () => undefined,
}));
vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { ChangelistState, Commit, FileStatus, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { commitChanges } from "../changeOps";
import { useChangelists } from "../changelists";
import { showCommitDialog } from "../CommitDialog";
import { commitFromContext } from "../commitUi";
import { currentPlan, installDraftRevision } from "../commitSelection";
import { flushDraft, installCommitMessages, savedDraft, setAmend, setCommitAuthor, useCommit } from "../commitStore";
import { VcsDialogHost } from "../dialogs";
import { toggleBlock } from "../hunkInclusion";
import { prepareFixup } from "../rebase";
import { useVcs } from "../store";

const ROOT = "/p";
const file = (rel: string): FileStatus => ({
  path: `${ROOT}/${rel}`,
  relPath: rel,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});
/** a1.ts and a2.ts are in Changes, the active list; b1.ts and b2.ts in Feature. */
const lists: ChangelistState = {
  lists: [
    { id: "default", name: "Changes", comment: "" },
    { id: "feature", name: "Feature", comment: "" },
  ],
  active: "default",
  files: { "a1.ts": "default", "a2.ts": "default", "b1.ts": "feature", "b2.ts": "feature" },
};

const dialog = () => screen.getByRole("dialog", { name: "Commit Changes" });
const press = (name: string) => fireEvent.click(within(dialog()).getByRole("button", { name }));
const choose = (name: string) => {
  press("Changelist");
  fireEvent.click(screen.getByRole("option", { name }));
};
const type = (message: string) => act(() => useCommit.setState({ message }));
const message = () => useCommit.getState().message;
const included = () => currentPlan().included.map((f) => f.relPath);
const tick = (name: string) =>
  fireEvent.mouseDown(within(dialog()).getByRole("checkbox", { name: `Include ${name} in commit` }));

let dispose: (() => void)[];

beforeEach(() => {
  localStorage.clear();
  mocks.commit.mockReset().mockResolvedValue("c1");
  mocks.log.mockReset().mockResolvedValue([{ id: "head", message: "Last commit\n" }]);
  provideNotificationService({ notify: vi.fn() } as never);
  useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings, project: null });
  useVcs.setState({
    available: false,
    root: ROOT,
    repo: ROOT,
    roots: [ROOT],
    kinds: { [ROOT]: "git" },
    status: ["a1.ts", "a2.ts", "b1.ts", "b2.ts"].map(file),
    branch: null,
    operations: {},
    heads: {},
  });
  useChangelists.setState({ root: ROOT, loaded: true, state: lists });
  useCommit.setState({
    message: "",
    messageChangelist: "default",
    amend: false,
    amendPreview: null,
    author: "",
    authorDate: null,
    fixupTarget: null,
    checks: new Map(),
    excludedHunks: new Map(),
    excludedHunkLines: new Map(),
    checkResult: null,
    operation: null,
  });
  dispose = [installCommitMessages(), installDraftRevision()];
  render(<VcsDialogHost />);
});

afterEach(() => {
  for (const cancel of screen.queryAllByRole("button", { name: "Cancel" })) fireEvent.click(cancel);
  for (const off of dispose) off();
  cleanup();
  useVcs.setState({ roots: [], root: null, status: [], byPath: new Map(), kinds: {} });
  useProject.setState({ settings: null });
});

it("keeps a message and author for each changelist chosen in the dialog", () => {
  act(() => showCommitDialog());
  type("Fix a");
  act(() => setCommitAuthor({ author: "Ann <ann@example.com>" }));
  choose("Feature");
  expect(message()).not.toBe("Fix a");
  expect(useCommit.getState().author).toBe("");
  type("Fix b");
  choose("Changes");
  expect(message()).toBe("Fix a");
  expect(useCommit.getState().author).toBe("Ann <ann@example.com>");
  choose("Feature");
  expect(message()).toBe("Fix b");
  flushDraft();
  expect([savedDraft(ROOT, "default"), savedDraft(ROOT, "feature")]).toEqual(["Fix a", "Fix b"]);
});

it("commits the chosen changelist with its own message", async () => {
  act(() => showCommitDialog());
  type("Fix a");
  choose("Feature");
  type("Fix b");
  choose("Changes");
  press("Commit");
  await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
  await waitFor(() => expect(useCommit.getState().operation).toBeNull());
  const [, text, options] = mocks.commit.mock.calls[0]!;
  expect([text, options.stage]).toEqual(["Fix a", ["/p/a1.ts", "/p/a2.ts"]]);
  expect(savedDraft(ROOT, "feature")).toBe("Fix b");
});

it("shows the message of the changelist it opens on, whichever file comes first", async () => {
  type("Fix parser");
  act(() => useVcs.setState({ status: ["b1.ts", "a1.ts"].map(file) }));
  act(() => commitFromContext({ arg: ["/p/a1.ts", "/p/b1.ts"] }));
  await waitFor(() => expect(dialog()).toBeInTheDocument());
  expect(included()).toEqual(["a1.ts"]);
  expect(message()).toBe("Fix parser");
});

it("unchecks only the file clicked in a changelist that is not active", () => {
  act(() => showCommitDialog("feature"));
  expect(included()).toEqual(["b1.ts", "b2.ts"]);
  tick("b1.ts");
  expect(included()).toEqual(["b2.ts"]);
  choose("Changes");
  expect(included()).toEqual(["a1.ts", "a2.ts"]);
});

it("keeps the Fixup… message when the dialog opens on another changelist", async () => {
  act(() =>
    useCommit.setState({
      checks: new Map([
        ["/p/a1.ts", "none"],
        ["/p/a2.ts", "none"],
        ["/p/b1.ts", "all"],
      ]),
    }),
  );
  expect(useCommit.getState().messageChangelist).toBe("feature");
  const target = { id: "t", summary: "Add parser" } as Commit;
  await act(async () => prepareFixup(target, "fixup"));
  await waitFor(() => expect(dialog()).toBeInTheDocument());
  expect(message()).toBe("fixup! Add parser");
  expect(useCommit.getState().fixupTarget).toEqual(target);
});

it("leaves out only the block unchecked in the diff of a changelist that is not active", () => {
  useVcs.setState({ byPath: new Map([["/p/b1.ts", file("b1.ts")]]) });
  act(() => showCommitDialog("feature"));
  act(() => toggleBlock("/p/b1.ts", ["first", "second"], "first"));
  expect(useCommit.getState().excludedHunks.get("/p/b1.ts")).toEqual(new Set(["first"]));
  expect(included()).toEqual(["b1.ts", "b2.ts"]);
  // Its diff can stay open while another list is chosen, whose commit does not have the file.
  choose("Changes");
  act(() => toggleBlock("/p/b1.ts", ["first", "second"], "second"));
  expect(useCommit.getState().excludedHunks.get("/p/b1.ts")).toEqual(new Set(["first"]));
});

describe("with Amend on over a draft and an author in both changelists", () => {
  const ANN = "Ann <ann@example.com>";
  const BOB = "Bob <bob@example.com>";
  const field = () => [message(), useCommit.getState().author];
  const amending = () => [useCommit.getState().amend, ...field(), included()];
  const A = ["a1.ts", "a2.ts"];
  const B = ["b1.ts", "b2.ts"];
  const draftsOf = (list: string) => {
    act(() => showCommitDialog(list));
    return field();
  };
  /** Presses Amend Commit, and does `meanwhile` before the commit ends. */
  async function amendAndMeanwhile(meanwhile: () => unknown) {
    const committing = deferred<string>();
    mocks.commit.mockReturnValueOnce(committing.promise);
    press("Amend Commit");
    await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
    await meanwhile();
    await act(async () => committing.resolve("c1"));
    await waitFor(() => expect(useCommit.getState().operation).toBeNull());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Commit Changes" })).toBeNull());
  }

  /** Amend is on in Changes, the active list. */
  beforeEach(async () => {
    localStorage.setItem(`openidea.vcs.changelistDraft:${JSON.stringify([ROOT, "feature"])}`, "Fix b");
    localStorage.setItem(
      `openidea.vcs.commitAuthor:${JSON.stringify([ROOT, "feature"])}`,
      JSON.stringify({ author: BOB }),
    );
    act(() => showCommitDialog());
    type("Fix a");
    act(() => setCommitAuthor({ author: ANN }));
    await act(() => setAmend(true));
  });

  describe("choosing another list changes only the files", () => {
    it("keeps the edited message and author", () => {
      type("Edited");
      act(() => setCommitAuthor({ author: "Eve <eve@example.com>" }));
      choose("Feature");
      expect(amending()).toEqual([true, "Edited", "Eve <eve@example.com>", B]);
      act(() => useVcs.setState({ status: [...useVcs.getState().status] }));
      expect(amending()).toEqual([true, "Edited", "Eve <eve@example.com>", B]);
      choose("Changes");
      expect(amending()).toEqual([true, "Edited", "Eve <eve@example.com>", A]);
    });

    it("keeps Amend when the dialog is closed and opened again", async () => {
      choose("Feature");
      type("Edited");
      press("Cancel");
      await act(async () => commitFromContext());
      await waitFor(() => expect(dialog()).toBeInTheDocument());
      expect(amending()).toEqual([true, "Edited", "", A]);
    });

    it.each([
      ["another list is chosen", () => choose("Feature")],
      ["the dialog is closed", () => press("Cancel")],
      ["another list is chosen and the dialog closed", () => (choose("Feature"), press("Cancel"))],
    ])("ends Amend with its commit when %s meanwhile", async (_, meanwhile) => {
      await amendAndMeanwhile(meanwhile);
      expect([useCommit.getState().amend, ...field()]).toEqual([false, "Last commit", ""]);
    });

    it("ends Amend checked again in another list while its commit ran", async () => {
      await amendAndMeanwhile(async () => {
        choose("Feature");
        await act(() => setAmend(false));
        await act(() => setAmend(true));
      });
      expect(useCommit.getState().amend).toBe(false);
    });

    it("keeps an author set for the first list while its commit ran", async () => {
      await amendAndMeanwhile(async () => {
        await act(() => setAmend(false));
        act(() => setCommitAuthor({ author: "Carol <carol@example.com>" }));
        choose("Feature");
      });
      expect(draftsOf("default")[1]).toBe("Carol <carol@example.com>");
    });
  });

  describe("with a repository for each list", () => {
    const repositories = (kind: "git" | "subversion") => {
      useVcs.setState({
        roots: ["/p/x", "/p/y"],
        repo: "/p/x",
        kinds: { "/p/x": "git", "/p/y": kind },
        status: ["x/a.ts", "y/b.ts"].map(file),
      });
      useChangelists.setState({ state: { ...lists, files: { "x/a.ts": "default", "y/b.ts": "feature" } } });
    };

    it("commits the other list with its own message after every file was unchecked", async () => {
      await act(() => setAmend(false));
      act(() => repositories("git"));
      tick("a.ts");
      await act(() => setAmend(true));
      choose("Feature");
      press("Commit");
      await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
      const [repo, text, options] = mocks.commit.mock.calls[0]!;
      expect([repo, text, options.amend, options.author, options.stage]).toEqual([
        "/p/y",
        "Fix b",
        false,
        BOB,
        ["/p/y/b.ts"],
      ]);
      await waitFor(() => expect(useCommit.getState().operation).toBeNull());
    });

    it.each([
      ["the last commit's message is empty", false],
      ["files are checked again after Amend", true],
    ])("keeps Amend and what was typed when %s", async (_, unchecked) => {
      await act(() => setAmend(false));
      act(() => repositories("git"));
      mocks.log.mockResolvedValue([{ id: "head", message: "" }]);
      if (unchecked) tick("a.ts");
      await act(() => setAmend(true));
      if (unchecked) tick("a.ts");
      type("Edited");
      act(() => setCommitAuthor({ author: ANN }));
      choose("Feature");
      expect(amending().slice(0, 3)).toEqual([true, "Edited", ANN]);
      choose("Changes");
      expect(amending()).toEqual([true, "Edited", ANN, ["x/a.ts"]]);
    });

    it("keeps Amend and what was typed when the dialog is closed with every file unchecked", async () => {
      await act(() => setAmend(false));
      act(() => repositories("git"));
      choose("Feature");
      tick("b.ts");
      await act(() => setAmend(true));
      type("Edited");
      press("Cancel");
      expect(amending().slice(0, 2)).toEqual([true, "Edited"]);
    });

    it("does not commit a Subversion list with the amended message", async () => {
      act(() => repositories("subversion"));
      choose("Feature");
      expect(amending()).toEqual([true, "Last commit", "", ["y/b.ts"]]);
      expect(within(dialog()).getByRole("button", { name: "Amend Commit" })).toBeDisabled();
      await act(() => commitChanges());
      expect(mocks.commit).not.toHaveBeenCalled();
    });
  });

  it("shows the chosen list's draft once Amend is unchecked", async () => {
    choose("Feature");
    await act(() => setAmend(false));
    expect(field()).toEqual(["Fix b", BOB]);
    choose("Changes");
    expect(field()).toEqual(["Fix a", ANN]);
  });

  it("keeps an edited Amend message with the list Amend was checked in", async () => {
    type("Edited");
    choose("Feature");
    await act(() => setAmend(false));
    expect(field()).toEqual(["Fix b", BOB]);
    choose("Changes");
    expect(field()).toEqual(["Edited", ANN]);
  });

  it("keeps Amend checked in a list that is not active when the dialog opens again", async () => {
    await act(() => setAmend(false));
    choose("Feature");
    await act(() => setAmend(true));
    type("Edited");
    press("Cancel");
    await act(async () => commitFromContext());
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    expect(amending()).toEqual([true, "Edited", "", A]);
    await act(() => setAmend(false));
    expect(field()).toEqual(["Fix a", ANN]);
  });

  it("keeps the other list's draft after the commit", async () => {
    await amendAndMeanwhile(() => choose("Feature"));
    expect(draftsOf("feature")).toEqual(["Fix b", BOB]);
  });
});
