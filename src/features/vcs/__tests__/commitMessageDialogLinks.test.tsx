import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "@/bindings";

const mocks = vi.hoisted(() => ({ goToRef: vi.fn(), notify: vi.fn() }));
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: mocks.notify }),
}));
vi.mock("../logStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logStore")>()),
  goToRef: mocks.goToRef,
}));
vi.mock("../logDetails", () => ({ useCommitDetails: () => ({ details: null, error: false }) }));

import { CommitMessage, openCommitMessages } from "../log/CommitMessage";
import { VcsDialogHost } from "../dialogs";

const TARGET = "0123456789abcdef0123456789abcdef01234567";
const commit: Commit = {
  id: "f".repeat(40),
  shortId: "ffffffff",
  parents: ["e".repeat(40)],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: "Revert change",
  message: `Revert change\n\nThis reverts commit ${TARGET}.`,
  refs: [],
};

beforeEach(() => {
  mocks.goToRef.mockReset().mockResolvedValue(true);
  mocks.notify.mockReset();
});

describe("commit hash links (#7554)", () => {
  it("closes the Maximize Commit Message dialog before going to a hash in the message", () => {
    render(<VcsDialogHost />);
    act(() => openCommitMessages([commit]));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.goToRef).toHaveBeenCalledWith(TARGET, null);
  });

  it("closes the dialog before going to a parent", () => {
    render(<VcsDialogHost />);
    act(() => openCommitMessages([commit]));
    fireEvent.click(screen.getByRole("button", { name: "eeeeeeee" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.goToRef).toHaveBeenCalledWith(commit.parents[0], null);
  });

  it("focuses the log list once the commit is selected", async () => {
    render(
      <>
        <div data-vcs-log-commits data-active="" tabIndex={0} aria-label="Commits" />
        <VcsDialogHost />
      </>,
    );
    act(() => openCommitMessages([commit]));
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    await waitFor(() => expect(screen.getByLabelText("Commits")).toHaveFocus());
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("leaves focus where the user moved it while the commit loads", async () => {
    let resolve!: (found: boolean) => void;
    mocks.goToRef.mockReturnValue(new Promise<boolean>((r) => (resolve = r)));
    render(
      <>
        <div data-vcs-log-commits data-active="" tabIndex={0} aria-label="Commits" />
        <input aria-label="Editor" />
        <VcsDialogHost />
      </>,
    );
    act(() => openCommitMessages([commit]));
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    screen.getByLabelText("Editor").focus();
    await act(async () => resolve(true));
    expect(screen.getByLabelText("Editor")).toHaveFocus();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("reports a hash that is not in the log", async () => {
    mocks.goToRef.mockResolvedValue(false);
    render(<VcsDialogHost />);
    act(() => openCommitMessages([commit]));
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warning", title: `'${TARGET}' was not found in the log` }),
      ),
    );
  });

  it("keeps the details pane's hash links as they are", () => {
    render(<CommitMessage commit={commit} />);
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    expect(mocks.goToRef).toHaveBeenCalledWith(TARGET, null);
    expect(screen.getByRole("button", { name: TARGET })).toBeInTheDocument();
  });
});
