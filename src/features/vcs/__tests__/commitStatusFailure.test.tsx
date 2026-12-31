/** Commit takes its files from the last Git status: after a failed read that list proves nothing. */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const git = vi.hoisted(() => ({
  commit: vi.fn(),
  status: vi.fn(),
  branchInfo: vi.fn(),
  roots: vi.fn(),
  config: vi.fn(),
}));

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
      vcsRoots: git.roots,
      vcsStatus: git.status,
      vcsStatusPaths: git.status,
      vcsBranchInfo: git.branchInfo,
      vcsCommit: git.commit,
      vcsConfigGet: git.config,
      vcsLog: async () => [],
    },
  };
});
vi.mock("../ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ops")>()),
  saveAll: async () => undefined,
}));
vi.mock("../commitUi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commitUi")>()),
  pushAfterCommit: vi.fn(),
}));
vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import type { FileStatus } from "@/bindings";
import { useProject } from "@/platform/project";
import { usePlatform } from "@/platform/platformInfo";
import { deferred } from "@/test/deferred";
import { provideNotificationService } from "@/workbench/contributions";
import { checkCommitChanges, commitChanges } from "../changeOps";
import { registerCommitCheck } from "../commitCheckRegistry";
import { showCommitDialog } from "../CommitDialog";
import { installDraftRevision } from "../commitSelection";
import { useCommit } from "../commitStore";
import { CommitToolWindow } from "../CommitView";
import { VcsDialogHost } from "../dialogs";
import { refreshNow, useVcs } from "../store";

const file = (root: string, name: string, staged = false): FileStatus => ({
  path: `${root}/${name}`,
  relPath: name,
  staged: staged ? "modified" : null,
  unstaged: staged ? null : "modified",
  renamedFrom: null,
});
const denied = new Error("Permission denied");
const notify = vi.fn();

async function open(roots: string[], stagingArea = false, unreadable = false) {
  const files = roots.flatMap((root) => [file(root, "a.ts", stagingArea), file(root, "b.ts", stagingArea)]);
  if (unreadable) git.status.mockRejectedValue(denied);
  else git.status.mockResolvedValue(files);
  git.roots.mockResolvedValue(
    roots.map((root) => ({ root, branchRoot: root, kind: "git", head: "main", headCommit: "c0", operation: null })),
  );
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: { vcs: { git: { stagingArea }, commit: { nonModal: true, analyzeCode: false } } } as never,
  });
  useVcs.setState({ ...useVcs.getInitialState(), available: true, root: "/p" }, true);
  await refreshNow();
  return files;
}

const NOT_LOADED = "Could not load local changes";
const RELOADED = "Local changes were reloaded. Review the commit selection and try again.";
const titles = () => notify.mock.calls.map(([n]) => n.title);

const button = (name: string) => screen.getByRole("button", { name });
const field = () => screen.getByRole("textbox", { name: "Commit message" });
const row = () => screen.getAllByText("a.ts")[0]!.closest('[role="treeitem"]')!;
const enter = (target: Element, altKey = false) =>
  void fireEvent.keyDown(target, { key: "Enter", code: "Enter", metaKey: true, altKey });
const pushAction = () => commitChanges(undefined, { requireSyncChecks: true });
const routes: [string, () => unknown][] = [
  ["the Commit button", () => fireEvent.click(button("Commit"))],
  ["Cmd+Enter in the changes", () => enter(row())],
  ["Cmd+Enter in the message", () => enter(field())],
  ["the Commit and Push button", () => fireEvent.click(button("Commit and Push…"))],
  ["Alt+Cmd+Enter in the changes", () => enter(row(), true)],
  ["the Commit and Push action", pushAction],
];

/** Runs the route and waits until the commit operation it may have started is over. */
async function press(route: () => unknown) {
  await act(async () => {
    await route();
    await vi.waitFor(() => expect(useCommit.getState().operation).toBeNull());
  });
}

beforeEach(() => {
  localStorage.clear();
  usePlatform.setState({ os: "macos" });
  notify.mockReset();
  provideNotificationService({ notify, expire: vi.fn() } as never);
  git.commit.mockReset().mockResolvedValue("c1");
  git.status.mockReset();
  git.config.mockReset().mockResolvedValue("configured");
  git.branchInfo.mockReset().mockResolvedValue({ head: "main", headCommit: "c0", ahead: 0, behind: 0 });
  useCommit.setState({
    message: "Fix it",
    checks: new Map(),
    excludedStagedRepos: new Set(),
    groupByRepo: false,
    amend: false,
    amendPreview: null,
    checkResult: null,
    operation: null,
    dialogList: null,
  });
});

afterEach(() => {
  cleanup();
  useVcs.setState(useVcs.getInitialState(), true);
  useProject.setState(useProject.getInitialState(), true);
});

describe.each([
  ["checked", false],
  ["staged", true],
])("committing the %s files", (_, stagingArea) => {
  it.each(routes)("stops at a failed read and works again after Retry: %s", async (_name, route) => {
    const files = await open(["/p"], stagingArea);
    const checks = new Map(stagingArea ? [] : [[files[1]!.path, "none" as const]]);
    useCommit.setState({ checks });
    render(<CommitToolWindow />);
    git.status.mockRejectedValue(denied);

    await press(route);
    expect(git.commit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ level: "error", title: NOT_LOADED, body: "Permission denied" }),
    );
    // The old list and everything prepared for the commit stay.
    expect(useVcs.getState().status).toEqual(files);
    expect(useCommit.getState()).toMatchObject({ message: "Fix it", checks });
    expect(button("Commit")).toBeDisabled();
    expect(button("Commit and Push…")).toBeDisabled();

    git.status.mockResolvedValue(files);
    await act(async () => void fireEvent.click(button("Retry")));
    await vi.waitFor(() => expect(button("Commit")).toBeEnabled());
    expect(useCommit.getState().checks).toEqual(checks);
    await press(route);
    expect(git.commit).toHaveBeenCalledOnce();
    expect(git.commit.mock.calls[0]![1]).toBe("Fix it");
  });

  it("stops when only the read after saving fails", async () => {
    const files = await open(["/p"], stagingArea);
    // The staging area has one read, after saving; the checkboxes also one before it.
    if (!stagingArea) git.status.mockResolvedValueOnce(files);
    git.status.mockRejectedValue(denied);
    await commitChanges();
    expect(git.commit).not.toHaveBeenCalled();
  });

  it("stops when the read queued behind a slower one fails", async () => {
    const files = await open(["/p"], stagingArea);
    const slow = deferred<FileStatus[]>();
    git.status.mockReturnValueOnce(slow.promise).mockRejectedValue(denied);
    const running = refreshNow();
    const committing = commitChanges();
    slow.resolve(files);
    await Promise.all([running, committing]);
    expect(git.commit).not.toHaveBeenCalled();
  });

  it("still commits when only the branch lookup fails", async () => {
    await open(["/p"], stagingArea);
    git.branchInfo.mockRejectedValue(new Error("Could not read the upstream commit"));
    await commitChanges();
    expect(git.commit).toHaveBeenCalledOnce();
  });
});

it("never commits in a press made on a list known to be old", async () => {
  await open(["/p"]);
  git.status.mockRejectedValue(denied);
  await refreshNow();
  await pushAction();
  expect(titles()).toEqual([NOT_LOADED]);

  // Changed meanwhile: the new list is shown before anything is committed from it.
  git.status.mockResolvedValue([file("/p", "a.ts"), file("/p", "secret.ts")]);
  await pushAction();
  expect(titles()).toEqual([NOT_LOADED, RELOADED]);
  expect(git.commit).not.toHaveBeenCalled();
  await pushAction();
  expect(git.commit).toHaveBeenCalledOnce();
});

describe("a read that fails after the files to commit were chosen", () => {
  /** Fails a background read while the commit waits for `held`, then lets the commit go on. */
  async function failMeanwhile(name: string, held: { resolve: (value: never) => void }, started: () => void) {
    fireEvent.click(button(name));
    await vi.waitFor(started);
    git.status.mockRejectedValue(denied);
    await act(() => refreshNow());
    await press(() => held.resolve(null as never));
    expect(git.commit).not.toHaveBeenCalled();
    expect(titles()).toEqual([NOT_LOADED]);
  }

  async function retry(files: FileStatus[]) {
    git.status.mockResolvedValue(files);
    fireEvent.click(button("Retry"));
    await vi.waitFor(() => expect(screen.queryByRole("status", { name: NOT_LOADED })).toBeNull());
  }

  it("stops the commit after its checks, and runs them again for the next one", async () => {
    const files = await open(["/p"]);
    const checks = new Map([[files[1]!.path, "none" as const]]);
    useCommit.setState({ checks });
    const held = deferred<null>();
    const run = vi.fn(async () => null).mockReturnValueOnce(held.promise);
    onTestFinished(registerCommitCheck({ id: "test.held", title: "Held", run }));
    render(<CommitToolWindow />);

    await failMeanwhile("Commit", held, () => expect(run).toHaveBeenCalledOnce());
    expect(useCommit.getState()).toMatchObject({ message: "Fix it", checks, checkResult: null, operation: null });

    await retry(files);
    await press(() => fireEvent.click(button("Commit")));
    expect(run).toHaveBeenCalledTimes(2);
    expect(git.commit).toHaveBeenCalledOnce();
    expect(git.commit.mock.calls[0]![2].stage).toEqual([files[0]!.path]);
  });

  it("stops Commit Anyway at the identity lookup, and still offers it after Retry", async () => {
    const files = await open(["/p"]);
    onTestFinished(installDraftRevision());
    const run = vi.fn(async () => ({ severity: "error" as const, text: "Too long" }));
    onTestFinished(registerCommitCheck({ id: "test.blocking", title: "Blocking", run }));
    render(<CommitToolWindow />);
    await press(() => fireEvent.click(button("Commit")));
    const { checkResult } = useCommit.getState();
    expect(checkResult?.blocked).toBe(true);

    const held = deferred<string>();
    git.config.mockReturnValueOnce(held.promise);
    const lookups = git.config.mock.calls.length;
    await failMeanwhile("Commit Anyway", { resolve: () => held.resolve("configured") }, () =>
      expect(git.config.mock.calls.length).toBeGreaterThan(lookups),
    );

    await retry(files);
    expect(useCommit.getState().checkResult).toBe(checkResult);
    await press(() => fireEvent.click(button("Commit Anyway")));
    expect(run).toHaveBeenCalledOnce();
    expect(git.commit).toHaveBeenCalledOnce();
  });
});

it("commits to none of several repositories, and keeps the one left out", async () => {
  const files = await open(["/p/one", "/p/two"], true);
  const excludedStagedRepos = new Set(["/p/two"]);
  useCommit.setState({ groupByRepo: true, excludedStagedRepos });
  git.status.mockRejectedValue(denied);
  await commitChanges();
  expect(git.commit).not.toHaveBeenCalled();
  git.status.mockResolvedValue(files);
  await refreshNow();
  expect(useCommit.getState().excludedStagedRepos).toBe(excludedStagedRepos);
  await commitChanges();
  expect(git.commit.mock.calls.map(([root]) => root)).toEqual(["/p/one"]);
});

it("stops when the repositories cannot be read", async () => {
  await open(["/p"]);
  git.roots.mockRejectedValue(denied);
  await commitChanges();
  expect(git.commit).not.toHaveBeenCalled();
});

it("stops when the selected repository is gone and the read of the rest fails", async () => {
  await open(["/p/one", "/p/two"], true);
  useVcs.setState({ repo: "/p/one" });
  git.roots.mockResolvedValue([
    { root: "/p/two", branchRoot: "/p/two", kind: "git", head: "main", headCommit: "c0", operation: null },
  ]);
  git.status.mockResolvedValueOnce([file("/p/two", "b.ts", true)]).mockRejectedValue(denied);
  await commitChanges();
  expect(git.commit).not.toHaveBeenCalled();
});

it("does not amend before any status was read", async () => {
  await open(["/p"], false, true);
  useCommit.setState({ amend: true });
  await commitChanges();
  expect(git.commit).not.toHaveBeenCalled();
  expect(useCommit.getState().amend).toBe(true);
});

it("runs no commit checks on an old list, from the button or the action", async () => {
  await open(["/p"]);
  useCommit.setState({ checkResult: { blocked: false, problems: [] } as never });
  render(<CommitToolWindow />);
  expect(button("Rerun Commit Checks")).toBeEnabled();
  git.status.mockRejectedValue(denied);
  await act(() => refreshNow());
  expect(button("Rerun Commit Checks")).toBeDisabled();
  await act(() => checkCommitChanges());
  expect(titles()).toEqual([NOT_LOADED]);
});

it("tells a failed read from a repository without changes, and disables Retry while it runs", async () => {
  await open(["/p"]);
  git.status.mockResolvedValue([]);
  await refreshNow();
  render(<CommitToolWindow />);
  expect(screen.getByText("No local changes")).toBeTruthy();
  expect(screen.queryByRole("status", { name: NOT_LOADED })).toBeNull();

  git.status.mockRejectedValue(denied);
  await act(() => refreshNow());
  expect(screen.queryByText("No local changes")).toBeNull();
  // In the banner and in place of the changes.
  expect(screen.getAllByText(NOT_LOADED)).toHaveLength(2);
  const retry = within(screen.getByRole("status", { name: NOT_LOADED })).getByRole("button", { name: "Retry" });

  const reply = deferred<FileStatus[]>();
  git.status.mockReturnValue(reply.promise);
  const reads = git.status.mock.calls.length;
  fireEvent.click(retry);
  expect(retry).toBeDisabled();
  fireEvent.click(retry);
  expect(git.status).toHaveBeenCalledTimes(reads + 1);
  await act(async () => reply.resolve([]));
  await vi.waitFor(() => expect(screen.getByText("No local changes")).toBeTruthy());
});

it("disables the Commit dialog and explains why", async () => {
  await open(["/p"]);
  render(<VcsDialogHost />);
  act(() => showCommitDialog());
  const dialog = within(screen.getByRole("dialog", { name: "Commit Changes" }));
  expect(dialog.getByRole("button", { name: "Commit" })).toBeEnabled();
  git.status.mockRejectedValue(denied);
  await act(() => refreshNow());
  expect(dialog.getByRole("status", { name: NOT_LOADED })).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Commit" })).toBeDisabled();
  expect(dialog.getByRole("button", { name: "Commit and Push…" })).toBeDisabled();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
});
