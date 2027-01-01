/** A Fixup… / Squash Into… target belongs to the one commit it was prepared for. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ commit: vi.fn(), push: vi.fn(), branchInfo: vi.fn(), log: vi.fn() }));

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
      vcsBranchInfo: mocks.branchInfo,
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
vi.mock("../commitUi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commitUi")>()),
  pushAfterCommit: mocks.push,
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  refreshNow: async () => {},
}));
vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  showError: vi.fn(async () => undefined),
}));

import type { Commit, FileStatus, Settings } from "@/bindings";
import { IpcError } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { deferred } from "@/test/deferred";
import { provideNotificationService, provideToolWindowService } from "@/workbench/contributions";
import { initialChangelists, useChangelists } from "../changelists";
import { installDraftRevision } from "../commitSelection";
import { installCommitMessages, useCommit } from "../commitStore";
import { CommitToolWindow } from "../CommitView";
import { VcsDialogHost } from "../dialogs";
import { prepareFixup } from "../rebase";
import { useVcs } from "../store";

const target = { id: "t", summary: "Add parser", parents: ["b"] } as Commit;
const other = { id: "o", summary: "Add lexer", parents: ["t"] } as Commit;
const button = (name: string) => screen.queryByRole("button", { name });
const rebaseOffered = () => !!button("Commit and Rebase");
const settled = () => waitFor(() => expect(useCommit.getState().operation).toBeNull());

let dispose: (() => void)[];

async function open(roots: string[], nonModal = true) {
  useProject.setState({ settings: { vcs: { commit: { nonModal } } } as Settings, project: null });
  useVcs.setState({
    available: true,
    root: "/p",
    repo: roots[0]!,
    roots,
    kinds: Object.fromEntries(roots.map((root) => [root, "git"])),
    status: roots.map((root): FileStatus => ({
      path: `${root}/a.ts`,
      relPath: `${root}/a.ts`.slice("/p/".length),
      staged: null,
      unstaged: "modified",
      renamedFrom: null,
    })),
  });
  dispose = [installCommitMessages(), installDraftRevision()];
  render(
    <>
      {nonModal && <CommitToolWindow />}
      <VcsDialogHost />
    </>,
  );
  await act(() => prepareFixup(target, "fixup"));
  expect(useCommit.getState().fixupTarget).toEqual(target);
  if (nonModal) expect(rebaseOffered()).toBe(true);
}

beforeEach(() => {
  localStorage.clear();
  mocks.commit.mockReset().mockResolvedValue("c1");
  mocks.push.mockReset();
  mocks.log.mockReset().mockResolvedValue([]);
  mocks.branchInfo.mockReset().mockResolvedValue({ head: "main", headCommit: "c1", upstream: null, operation: null });
  provideNotificationService({ notify: vi.fn() } as never);
  provideToolWindowService({ show: vi.fn(), hide: vi.fn(), toggle: vi.fn(), isVisible: () => false });
  useChangelists.setState({ root: "/p", loaded: true, state: initialChangelists() });
  useVcs.setState({ branch: null, operations: {}, heads: {}, remoteBusy: null });
  useCommit.setState({
    message: "",
    amend: false,
    amendPreview: null,
    author: "",
    authorDate: null,
    fixupTarget: null,
    checks: new Map(),
    checkResult: null,
    operation: null,
  });
});

afterEach(() => {
  for (const cancel of screen.queryAllByRole("button", { name: "Cancel" })) fireEvent.click(cancel);
  for (const off of dispose) off();
  cleanup();
  useVcs.setState({ root: null, repo: null, roots: [], kinds: {}, status: [], available: false });
  useProject.setState({ settings: null });
});

for (const roots of [["/p"], ["/p/one", "/p/two"]]) {
  it(`Commit takes the target with it (${roots.length} repositories)`, async () => {
    await open(roots);
    fireEvent.click(button("Commit")!);
    await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(roots.length));
    await settled();
    // The message stays for the next commit, which is not a fixup of the target any more.
    expect(useCommit.getState().message).toBe("fixup! Add parser");
    expect(rebaseOffered()).toBe(false);
    fireEvent.click(button("Commit and Push…")!);
    await waitFor(() => expect(mocks.push).toHaveBeenCalledOnce());
  });

  it.each(["Commit", "Commit and Push…"])(
    `%s in the Commit dialog takes it too (${roots.length} repositories)`,
    async (name) => {
      await open(roots, false);
      fireEvent.click(within(screen.getByRole("dialog", { name: "Commit Changes" })).getByRole("button", { name }));
      await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(roots.length));
      await settled();
      expect(mocks.push).toHaveBeenCalledTimes(name === "Commit" ? 0 : 1);
      // Back to the non-modal interface.
      useProject.setState({ settings: { vcs: { commit: { nonModal: true } } } as Settings });
      render(<CommitToolWindow />);
      expect(rebaseOffered()).toBe(false);
    },
  );
}

it.each([
  ["a hook rejects the commit", new IpcError({ kind: "internal", message: "pre-commit hook failed" })],
  ["the commit is cancelled", new IpcError({ kind: "cancelled", message: "Cancelled" })],
])("keeps the target when %s", async (_, error) => {
  await open(["/p"]);
  mocks.commit.mockRejectedValue(error);
  fireEvent.click(button("Commit")!);
  await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
  await settled();
  expect(rebaseOffered()).toBe(true);
});

it.each([
  ["Commit", "another commit", other, "fixup"],
  ["Commit", "the same commit", target, "squash"],
  ["Commit", "the same commit", target, "fixup"],
  ["Commit and Rebase", "another commit", other, "fixup"],
  ["Commit and Rebase", "the same commit", target, "squash"],
] as const)("%s keeps the target prepared meanwhile for %s (%#)", async (name, _, next, kind) => {
  await open(["/p"]);
  const committing = deferred<string>();
  mocks.commit.mockReturnValueOnce(committing.promise);
  fireEvent.click(button(name)!);
  await waitFor(() => expect(mocks.commit).toHaveBeenCalled());
  await act(() => prepareFixup(next, kind));
  await act(async () => committing.resolve("c1"));
  await settled();
  // The rebase is the committed target's.
  const rebased = expect.objectContaining({ range: "b..c1" });
  if (name === "Commit and Rebase") await waitFor(() => expect(mocks.log).toHaveBeenCalledWith("/p", rebased));
  else expect(mocks.log).not.toHaveBeenCalledWith("/p", rebased);
  expect(useCommit.getState()).toMatchObject({ message: `${kind}! ${next.summary}`, fixupTarget: next });
  expect(rebaseOffered()).toBe(true);
});
