/** The Commit Changes dialog commits the changelist it showed when Commit was pressed, or nothing. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ commit: vi.fn(), saveAll: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    call: (p: Promise<unknown>) => p,
    commands: { ...real.commands, vcsCommit: mocks.commit, vcsConfigGet: async () => "configured" },
  };
});
vi.mock("../ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops")>()),
  saveAll: mocks.saveAll,
}));
vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { FileStatus, Settings } from "@/bindings";
import { getAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService, registerCommitCheckProvider } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { commitChanges } from "../changeOps";
import { useChangelists } from "../changelists";
import { showCommitDialog } from "../CommitDialog";
import { commitFromContext } from "../commitUi";
import { installDraftRevision } from "../commitSelection";
import { useCommit } from "../commitStore";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const file = (rel: string): FileStatus => ({
  path: `/p/${rel}`,
  relPath: rel,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

const dialog = () => screen.getByRole("dialog", { name: "Commit Changes" });
const press = (name: string) => fireEvent.click(within(dialog()).getByRole("button", { name }));
const choose = (name: string) => {
  press("Changelist");
  fireEvent.click(screen.getByRole("option", { name }));
};
const finished = () => waitFor(() => expect(useCommit.getState().operation).toBeNull());
const committedFiles = () => mocks.commit.mock.calls.map(([, , options]) => (options as { stage: string[] }).stage);

let dispose: () => void;

/** Opens the dialog on Changes (b.ts); Feature (a.ts) is the active list. */
beforeEach(() => {
  localStorage.clear();
  mocks.commit.mockReset().mockResolvedValue({ id: "c1", output: "" });
  mocks.saveAll.mockReset().mockResolvedValue(undefined);
  provideNotificationService({ notify: vi.fn() } as never);
  useProject.setState({ settings: null, project: null });
  useVcs.setState({
    available: false,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    kinds: { "/p": "git" },
    status: [file("a.ts"), file("b.ts")],
    branch: null,
    operations: {},
    heads: {},
  });
  useChangelists.setState({
    state: {
      lists: [
        { id: "default", name: "Changes", comment: "" },
        { id: "feature", name: "Feature", comment: "" },
      ],
      active: "feature",
      files: { "a.ts": "feature", "b.ts": "default" },
    },
  });
  useCommit.setState({
    message: "Fix b",
    amend: false,
    checks: new Map(),
    excludedHunks: new Map(),
    excludedHunkLines: new Map(),
    checkResult: null,
    operation: null,
  });
  dispose = installDraftRevision();
  render(<VcsDialogHost />);
  act(() => showCommitDialog("default"));
});

afterEach(() => {
  for (const cancel of screen.queryAllByRole("button", { name: "Cancel" })) fireEvent.click(cancel);
  dispose();
  cleanup();
  useVcs.setState({ roots: [], root: null, status: [], kinds: {} });
});

/** Presses Commit, and does `change` while the open files are still being saved. */
async function commitAndMeanwhile(change: () => void) {
  const saving = deferred<void>();
  mocks.saveAll.mockReturnValueOnce(saving.promise);
  press("Commit");
  await waitFor(() => expect(mocks.saveAll).toHaveBeenCalled());
  change();
  await act(async () => saving.resolve());
  await finished();
}

it("commits the files of the chosen list", async () => {
  await commitAndMeanwhile(() => {});
  expect(committedFiles()).toEqual([["/p/b.ts"]]);
});

it.each(["before", "after"])(
  "commits just the files chosen when Commit… is pressed again, the list chosen %s an earlier commit ends",
  async (when) => {
    useProject.setState({
      settings: { vcs: { commit: { nonModal: false, includeChangesByDefault: false } } } as Settings,
    });
    act(() => {
      useVcs.setState({ status: [file("a.ts"), file("b.ts"), file("c.ts")] });
      useChangelists.setState((s) => ({ state: { ...s.state, files: { ...s.state.files, "c.ts": "default" } } }));
    });
    const tick = (name: string) =>
      fireEvent.mouseDown(within(dialog()).getByRole("checkbox", { name: `Include ${name} in commit` }));
    const chooseC = () => {
      choose("Changes");
      tick("c.ts");
    };
    tick("b.ts");
    const committing = deferred<{ id: string; output: string }>();
    mocks.commit.mockReturnValueOnce(committing.promise);
    press("Commit");
    await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
    press("Cancel");

    act(() => showCommitDialog());
    tick("a.ts");
    if (when === "before") chooseC();
    act(() => useVcs.setState({ status: [file("a.ts"), file("c.ts")] }));
    await act(async () => committing.resolve({ id: "c1", output: "" }));
    await finished();
    if (when === "after") chooseC();

    act(() => useCommit.setState({ message: "Fix c" }));
    await act(async () => commitFromContext());
    press("Commit");
    await waitFor(() => expect(committedFiles()).toEqual([["/p/b.ts"], ["/p/c.ts"]]));
    await finished();
  },
);

it("does not commit another list chosen while the files are saved", async () => {
  await commitAndMeanwhile(() => choose("Feature"));
  expect(committedFiles()).toEqual([]);
  expect(useCommit.getState().message).toBe("Fix b");
});

it("does not commit the active list when the dialog is closed while the files are saved", async () => {
  await commitAndMeanwhile(() => press("Cancel"));
  expect(committedFiles()).toEqual([]);
});

it.each(["Commit", "Commit and Push…"])("keeps a dialog reopened while %s runs", async (button) => {
  const committing = deferred<{ id: string; output: string }>();
  mocks.commit.mockReturnValueOnce(committing.promise);
  press(button);
  await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
  press("Cancel");
  act(() => showCommitDialog("default"));
  act(() => useCommit.setState({ message: "Second" }));
  await act(async () => committing.resolve({ id: "c1", output: "" }));
  await finished();
  if (button !== "Commit") {
    const push = await screen.findByRole("dialog", { name: /^Push/ });
    fireEvent.click(within(push).getByRole("button", { name: "Cancel" }));
  }

  expect(within(dialog()).getByRole("button", { name: "Changelist" })).toHaveTextContent("Changes");
  expect(useCommit.getState().message).toBe("Second");
  // Commit… focuses this dialog instead of opening another one over it.
  act(() => showCommitDialog());
  expect(screen.getAllByRole("dialog", { name: "Commit Changes" })).toHaveLength(1);

  mocks.commit.mockClear();
  press("Commit");
  await finished();
  expect(committedFiles()).toEqual([["/p/b.ts"]]);
});

describe("a file committed in part while the dialog is reopened", () => {
  const [a, b, c] = [file("a.ts"), file("b.ts"), file("c.ts")];
  const commitFiles = async (...files: FileStatus[]) => {
    act(() => commitFromContext({ arg: files.map(({ path }) => path) }));
    await waitFor(() => expect(dialog()).toBeInTheDocument());
  };
  /** Commits the staged part of b.ts, does `meanwhile` with the dialog closed, then commits again. */
  async function commitAgain(active: string, meanwhile: () => Promise<void>) {
    press("Cancel");
    useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
    useVcs.setState({ status: [a, { ...b, staged: "modified" }, c] });
    useChangelists.setState(({ state }) => ({
      state: { ...state, active, files: { ...state.files, "c.ts": "default" } },
    }));
    await commitFiles(b);
    const committing = deferred<{ id: string; output: string }>();
    mocks.commit.mockReturnValueOnce(committing.promise);
    press("Commit");
    await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
    press("Cancel");
    await meanwhile();
    await act(async () => committing.resolve({ id: "c1", output: "" }));
    await finished();
    act(() => useVcs.setState({ status: [a, b, c] }));
    mocks.commit.mockClear();
    press("Commit");
    await finished();
    return committedFiles();
  }

  describe.each(["default", "feature"])("with %s active", (active) => {
    it.each([
      { chosen: [c], committed: [c.path] },
      { chosen: [b, c], committed: [b.path, c.path] },
      { chosen: [b], committed: [b.path] },
    ])("commits the files chosen again: $committed", async ({ chosen, committed }) => {
      expect(await commitAgain(active, () => commitFiles(...chosen))).toEqual([committed]);
    });

    it("leaves out a file unchecked in the reopened dialog", async () => {
      const files = await commitAgain(active, async () => {
        act(() => showCommitDialog("default"));
        act(() => useCommit.setState({ checks: new Map([[b.path, "none"]]) }));
      });
      expect(files).toEqual([[c.path]]);
    });

    it.each(["blocks", "lines"])("leaves out a file with %s unchecked in the reopened dialog", async (part) => {
      const files = await commitAgain(active, async () => {
        await commitFiles(b, c);
        const checks = new Map(useCommit.getState().checks).set(b.path, "hunks");
        const lines = new Map([["k", { old: new Set<number>(), current: new Set([1]) }]]);
        act(() =>
          useCommit.setState(
            part === "blocks"
              ? { checks, excludedHunks: new Map([[b.path, new Set(["k"])]]) }
              : { checks, excludedHunkLines: new Map([[b.path, lines]]) },
          ),
        );
      });
      expect(files).toEqual([[c.path]]);
      expect(useCommit.getState().excludedHunks.has(b.path)).toBe(false);
      expect(useCommit.getState().excludedHunkLines.has(b.path)).toBe(false);
    });
  });
});

describe("a file whose inclusion changes while it is committed", () => {
  const b = "/p/b.ts";
  async function commitWhile(change: () => void) {
    const committing = deferred<{ id: string; output: string }>();
    mocks.commit.mockReturnValueOnce(committing.promise);
    const done = commitChanges();
    await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
    act(change);
    await act(async () => committing.resolve({ id: "c1", output: "" }));
    await done;
  }
  it("is included again when it was unchecked in the Commit window", async () => {
    press("Cancel");
    act(() => useChangelists.setState(({ state }) => ({ state: { ...state, active: "default" } })));
    await commitWhile(() => useCommit.setState({ checks: new Map([[b, "none"]]) }));
    expect(useCommit.getState().checks.has(b)).toBe(false);
  });

  it("starts over when only another file was unchecked in the dialog", async () => {
    const lines = new Map([["k", { old: new Set<number>(), current: new Set([1]) }]]);
    const excludedHunks = new Map([[b, new Set(["k"])]]);
    act(() => useCommit.setState({ excludedHunks, excludedHunkLines: new Map([[b, lines]]) }));
    await commitWhile(() =>
      useCommit.setState({
        checks: new Map([
          [b, "hunks"],
          ["/p/c.ts", "none"],
        ]),
      }),
    );
    const { checks, excludedHunks: hunks, excludedHunkLines } = useCommit.getState();
    expect([checks.has(b), hunks.has(b), excludedHunkLines.has(b)]).toEqual([false, false, false]);
  });
});

it("checks another list instead of offering to commit it despite the first list's problems", () => {
  act(() => useCommit.setState({ checkResult: { problems: [{ title: "TODO", text: "1 TODO" }], blocked: true } }));
  expect(within(dialog()).getByRole("button", { name: "Commit Anyway" })).toBeEnabled();
  choose("Feature");
  expect(within(dialog()).queryByRole("button", { name: "Commit Anyway" })).toBeNull();
  expect(useCommit.getState().checkResult?.stale).toBe(true);
});

describe("Run Commit Checks from Find Action", () => {
  const checks = vi.fn();
  let unregister: () => void;
  const run = () => getAction("vcs.runCommitChecks")!.run({ ctx: {}, arg: undefined });

  beforeEach(() => {
    press("Cancel");
    checks.mockReset().mockResolvedValue([]);
    const actions = registerVcsActions();
    const provider = registerCommitCheckProvider({
      checks: () => [{ key: "acme/markers", title: "Markers" }],
      run: checks,
    });
    unregister = () => (provider(), actions());
    useProject.setState({ settings: { vcs: { commit: { nonModal: false } } } as Settings });
  });
  afterEach(() => unregister());

  it("checks the list the dialog opens with", async () => {
    // The dialog can open while the files are saved.
    const saving = deferred<void>();
    mocks.saveAll.mockReturnValueOnce(saving.promise);
    const checking = run();
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    await act(async () => saving.resolve());
    await checking;
    expect(checks.mock.calls.map(([selection]) => selection.repositories[0].options.stage)).toEqual([["/p/a.ts"]]);
  });

  it("leaves a project opened while the dialog loads alone", async () => {
    await act(async () => {
      const checking = run();
      useProject.setState({ project: { root: "/second" } as never });
      await checking;
    });
    expect(screen.queryByRole("dialog", { name: "Commit Changes" })).toBeNull();
    expect(useCommit.getState().dialogList).toBeNull();
    expect(mocks.saveAll).not.toHaveBeenCalled();
    expect(checks).not.toHaveBeenCalled();
  });
});
