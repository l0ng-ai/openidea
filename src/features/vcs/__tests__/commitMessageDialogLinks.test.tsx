import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit } from "@/bindings";

const mocks = vi.hoisted(() => ({ goToRef: vi.fn() }));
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

  it("keeps the details pane's hash links as they are", () => {
    render(<CommitMessage commit={commit} />);
    fireEvent.click(screen.getByRole("button", { name: TARGET }));
    expect(mocks.goToRef).toHaveBeenCalledWith(TARGET, null);
    expect(screen.getByRole("button", { name: TARGET })).toBeInTheDocument();
  });
});
