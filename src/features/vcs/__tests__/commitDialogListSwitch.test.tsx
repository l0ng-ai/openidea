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
import { useChangelists } from "../changelists";
import { showCommitDialog } from "../CommitDialog";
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
  mocks.commit.mockReset().mockResolvedValue("c1");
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
  useCommit.setState({ message: "Fix b", amend: false, checks: new Map(), checkResult: null, operation: null });
  dispose = installDraftRevision();
  render(<VcsDialogHost />);
  act(() => showCommitDialog("default"));
});

afterEach(() => {
  if (screen.queryByRole("dialog", { name: "Commit Changes" })) press("Cancel");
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

it("does not commit another list chosen while the files are saved", async () => {
  await commitAndMeanwhile(() => choose("Feature"));
  expect(committedFiles()).toEqual([]);
  expect(useCommit.getState().message).toBe("Fix b");
});

it("does not commit the active list when the dialog is closed while the files are saved", async () => {
  await commitAndMeanwhile(() => press("Cancel"));
  expect(committedFiles()).toEqual([]);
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
