import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch } from "@/bindings";
import { commands } from "@/platform/ipc";
import { AgentBranchPicker } from "./AgentBranchPicker";

const branch = (name: string, opts: Partial<Branch> = {}): Branch => ({
  name,
  remote: false,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  ...opts,
});

describe("AgentBranchPicker", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("groups local and remote branches and switches locally with smart checkout", async () => {
    const checkout = vi.spyOn(commands, "vcsCheckout").mockResolvedValue({
      status: "ok",
      data: { kind: "done" },
    });
    const onCheckedOut = vi.fn();
    render(
      <AgentBranchPicker
        mode="checkout"
        branches={[
          branch("main", { current: true }),
          branch("feat/ui"),
          branch("origin/main", { remote: true }),
          branch("origin/HEAD", { remote: true }),
        ]}
        value="main"
        onCheckedOut={onCheckedOut}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Branch" });
    expect(trigger).toHaveTextContent("main");
    fireEvent.click(trigger);

    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("Local")).toBeVisible();
    expect(within(listbox).getByText("Remote")).toBeVisible();
    expect(within(listbox).queryByRole("option", { name: "origin/HEAD" })).not.toBeInTheDocument();

    fireEvent.click(within(listbox).getByRole("option", { name: "feat/ui" }));
    await waitFor(() => expect(onCheckedOut).toHaveBeenCalledWith("feat/ui"));
    expect(checkout).toHaveBeenCalledWith(null, "feat/ui", false, { mode: "smart", diverged: null }, null);
  });

  it("strips the remote prefix when reporting a checked-out remote branch", async () => {
    const checkout = vi.spyOn(commands, "vcsCheckout").mockResolvedValue({
      status: "ok",
      data: { kind: "done" },
    });
    const onCheckedOut = vi.fn();
    render(
      <AgentBranchPicker
        mode="checkout"
        branches={[branch("main", { current: true }), branch("origin/feat/remote", { remote: true })]}
        value="main"
        onCheckedOut={onCheckedOut}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch" }));
    fireEvent.click(screen.getByRole("option", { name: "origin/feat/remote" }));
    await waitFor(() => expect(onCheckedOut).toHaveBeenCalledWith("feat/remote"));
    expect(checkout).toHaveBeenCalledWith(null, "origin/feat/remote", false, { mode: "smart", diverged: null }, null);
  });

  it("creates and checks out a new branch typed into the search field", async () => {
    const checkout = vi.spyOn(commands, "vcsCheckout").mockResolvedValue({
      status: "ok",
      data: { kind: "done" },
    });
    const onCheckedOut = vi.fn();
    render(
      <AgentBranchPicker
        mode="checkout"
        branches={[branch("main", { current: true })]}
        value="main"
        onCheckedOut={onCheckedOut}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch" }));
    const search = screen.getByPlaceholderText("Search…");
    fireEvent.change(search, { target: { value: "feat/new-branch" } });
    fireEvent.click(screen.getByRole("option", { name: 'Create branch "feat/new-branch"' }));

    await waitFor(() => expect(onCheckedOut).toHaveBeenCalledWith("feat/new-branch"));
    expect(checkout).toHaveBeenCalledWith(null, "feat/new-branch", true, { mode: "smart", diverged: null }, null);
  });

  it("shows base-branch semantics and supports remote branches without inline branch creation", () => {
    const onSelectBase = vi.fn();
    render(
      <AgentBranchPicker
        mode="base"
        branches={[branch("main", { current: true }), branch("origin/main", { remote: true })]}
        value="main"
        onSelectBase={onSelectBase}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Base branch" });
    expect(trigger).toHaveTextContent("frommain");
    fireEvent.click(trigger);

    const search = screen.getByPlaceholderText("Search…");
    fireEvent.change(search, { target: { value: "origin/main" } });
    expect(screen.queryByRole("option", { name: /Create branch/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "origin/main" }));
    expect(onSelectBase).toHaveBeenCalledExactlyOnceWith("origin/main");
  });

  it("switches a worktree session branch via agentCheckoutBranch", async () => {
    const checkout = vi.spyOn(commands, "agentCheckoutBranch").mockResolvedValue({
      status: "ok",
      data: { kind: "done" },
    });
    const onCheckedOut = vi.fn();
    render(
      <AgentBranchPicker
        mode="checkout"
        taskId="task-42"
        branches={[branch("agent/foo", { current: true }), branch("feat/bar")]}
        value="agent/foo"
        onCheckedOut={onCheckedOut}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Branch" }));
    fireEvent.click(screen.getByRole("option", { name: "feat/bar" }));
    await waitFor(() => expect(onCheckedOut).toHaveBeenCalledWith("feat/bar"));
    expect(checkout).toHaveBeenCalledWith("task-42", "feat/bar", false);
  });
});
