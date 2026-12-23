import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePlatform } from "@/platform/platformInfo";

const openDiff = vi.hoisted(() => vi.fn());
const commitChanges = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => [{ repo: "/p", id: "c1" }]));
const pushAfterCommit = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});
vi.mock("../changeOps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../changeOps")>()),
  commitChanges,
}));
vi.mock("../commitUi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commitUi")>()),
  pushAfterCommit,
}));
vi.mock("../diffInput", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../diffInput")>()),
  openVcsDiff: openDiff,
}));

import { ChangesTree, CommitMessageField, CommitToolWindow } from "../CommitView";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const run = vi.fn(async () => {});

async function press(keys: object, runner: { canCommit: boolean; canPush: boolean }) {
  render(<ChangesTree mode="commit" runner={{ emptyError: false, ...runner, run }} />);
  const row = (await screen.findByText("a.ts")).closest('[role="treeitem"]')!;
  act(() => fireEvent.mouseDown(row));
  openDiff.mockClear();
  act(() => fireEvent.keyDown(row, { key: "Enter", code: "Enter", ...keys }));
}

beforeEach(() => {
  run.mockClear();
  useVcs.setState({
    available: true,
    root: "/p",
    repo: "/p",
    roots: ["/p"],
    status: [{ path: "/p/a.ts", relPath: "a.ts", staged: null, unstaged: "modified", renamedFrom: null }],
  });
});

describe.each(["windows", "macos"] as const)("commit shortcuts in the changes tree on %s", (os) => {
  const modifier = os === "macos" ? { metaKey: true } : { ctrlKey: true };
  beforeEach(() => usePlatform.setState({ os }));

  it("commits, or commits and pushes with Alt", async () => {
    await press(modifier, { canCommit: true, canPush: true });
    expect(run.mock.calls).toEqual([[false]]);
    run.mockClear();
    const row = screen.getByText("a.ts").closest('[role="treeitem"]')!;
    act(() => fireEvent.keyDown(row, { key: "Enter", code: "Enter", altKey: true, ...modifier }));
    expect(run.mock.calls).toEqual([[true]]);
    expect(openDiff).not.toHaveBeenCalled();
  });

  it("does nothing while Commit and Push is disabled", async () => {
    await press({ altKey: true, ...modifier }, { canCommit: true, canPush: false });
    expect(run).not.toHaveBeenCalled();
    expect(openDiff).not.toHaveBeenCalled();
  });

  it("still opens the diff with Enter", async () => {
    await press({}, { canCommit: true, canPush: true });
    expect(run).not.toHaveBeenCalled();
    expect(openDiff).toHaveBeenCalled();
  });

  it("follows the buttons in the message field too", () => {
    const field = (canPush: boolean) => (
      <CommitMessageField runner={{ emptyError: false, canCommit: true, canPush, run }} />
    );
    const { container, rerender } = render(field(false));
    const pressField = () =>
      fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "Enter", altKey: true, ...modifier });
    pressField();
    expect(run).not.toHaveBeenCalled();
    rerender(field(true));
    pressField();
    expect(run.mock.calls).toEqual([[true]]);
  });
});

describe("Alt+Cmd+Enter in the Commit tool window", () => {
  beforeEach(() => {
    usePlatform.setState({ os: "macos" });
    commitChanges.mockClear();
    pushAfterCommit.mockClear();
    useVcs.setState({ remoteBusy: null, kinds: { "/p": "git" } });
    useCommit.setState({ message: "fixup! Work", fixupTarget: null, amend: false, operation: null });
  });

  async function pressBoth() {
    render(<CommitToolWindow />);
    const row = (await screen.findByText("a.ts")).closest('[role="treeitem"]')!;
    const field = screen.getByRole("textbox", { name: "Commit message" });
    for (const target of [row, field])
      // oxlint-disable-next-line no-await-in-loop -- one commit at a time
      await act(
        async () => void fireEvent.keyDown(target, { key: "Enter", code: "Enter", altKey: true, metaKey: true }),
      );
  }

  it("commits and pushes", async () => {
    await pressBoth();
    expect(commitChanges.mock.calls).toEqual([
      [expect.any(Function), { requireSyncChecks: true }],
      [expect.any(Function), { requireSyncChecks: true }],
    ]);
    expect(pushAfterCommit.mock.calls).toEqual([[[{ repo: "/p", id: "c1" }]], [[{ repo: "/p", id: "c1" }]]]);
  });

  it("does nothing during a fetch, or while the button is Commit and Rebase", async () => {
    useVcs.setState({ remoteBusy: "Fetching" });
    await pressBoth();
    act(() => {
      useVcs.setState({ remoteBusy: null });
      useCommit.setState({ fixupTarget: { id: "1", summary: "Work" } as never });
    });
    cleanup();
    await pressBoth();
    expect(screen.getByRole("button", { name: "Commit and Rebase" })).toBeEnabled();
    expect(commitChanges).not.toHaveBeenCalled();
  });
});
