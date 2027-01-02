import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo } from "@/bindings";
import { useProject } from "@/platform/project";
import { MessagesHost } from "@/workbench/messages";
import { controlLabel, controlOperation, type InProgress } from "../operations";
import { useVcs } from "../store";

const { saveAll, vcsOperation, paused } = vi.hoisted(() => ({
  saveAll: vi.fn(async () => {}),
  vcsOperation: vi.fn(async () => ({ status: "ok", data: null })),
  paused: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ saveAll }),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsOperation } };
});
vi.mock("../branchRebase", () => ({ pausedBranchRebase: paused }));
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  refreshNow: async () => {},
}));

const root = "/project";
const operations: InProgress[] = ["merge", "cherry-pick", "revert", "rebase", "am"];

beforeEach(() => {
  vi.clearAllMocks();
  paused.mockResolvedValue(undefined);
  render(<MessagesHost />);
});
afterEach(() => {
  cleanup();
  useVcs.setState(useVcs.getInitialState(), true);
  useProject.setState({ project: null });
});

const start = (op: InProgress) => {
  useVcs.setState({ root, roots: [root], repo: root, operations: { [root]: op } });
  return controlOperation("abort", op, root);
};

describe.each(operations)("Abort of a stopped %s", (op) => {
  it("warns that changes are lost, with Cancel focused, and leaves everything alone when cancelled", async () => {
    const done = start(op);
    const dialog = await screen.findByRole("dialog", { name: controlLabel(op, "abort") });
    expect(dialog.textContent).toContain("in project?");
    expect(dialog.textContent).toContain(
      op === "rebase"
        ? "all other uncommitted changes to tracked files will be lost"
        : "Conflict resolutions and any other staged changes will be lost",
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    await done;
    expect(saveAll).not.toHaveBeenCalled();
    expect(vcsOperation).not.toHaveBeenCalled();
  });

  it("aborts once confirmed", async () => {
    const done = start(op);
    fireEvent.click(await screen.findByRole("button", { name: "Abort" }));
    await done;
    expect(vcsOperation).toHaveBeenCalledExactlyOnceWith(
      root,
      expect.anything(),
      { op: "abort", expected: op },
      expect.anything(),
    );
  });

  it("still aborts when the project's details were refreshed while the dialog was open", async () => {
    const project = { root } as ProjectInfo;
    useProject.setState({ project });
    const done = start(op);
    const abort = await screen.findByRole("button", { name: "Abort" });
    useProject.setState({ project: { ...project } });
    fireEvent.click(abort);
    await done;
    expect(vcsOperation).toHaveBeenCalledOnce();
  });

  const head = { head: "main", headCommit: "a", shallow: false };
  it.each([
    ["the operation ended", { operations: {} }],
    ["HEAD moved", { heads: { [root]: { ...head, headCommit: "b" } } }],
    ["the branch changed", { heads: { [root]: { ...head, head: "topic" } } }],
  ])("closes without aborting when %s", async (_, change) => {
    useVcs.setState({ heads: { [root]: head } });
    const done = start(op);
    await screen.findByRole("dialog");
    act(() => useVcs.setState(change));
    // The same kind of operation started again does not revive the question.
    act(() => useVcs.setState({ operations: { [root]: op } }));
    await done;
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(vcsOperation).not.toHaveBeenCalled();
  });

  it("stays open when a refresh changes nothing about the operation", async () => {
    useVcs.setState({ heads: { [root]: head } });
    const done = start(op);
    await screen.findByRole("dialog");
    act(() => useVcs.setState({ heads: { [root]: { ...head } }, operations: { [root]: op, "/other": "merge" } }));
    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    await done;
    expect(vcsOperation).toHaveBeenCalledOnce();
  });
});

it("focuses Cancel and warns when completed rebases can be rolled back too", async () => {
  paused.mockResolvedValue({ completedRoots: ["/project/worker"], active: () => true });
  const done = start("rebase");
  const dialog = await screen.findByRole("dialog", { name: "Abort Rebase" });
  expect(dialog.textContent).toContain("will be lost");
  const cancel = screen.getByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  await done;
  expect(vcsOperation).not.toHaveBeenCalled();
});
