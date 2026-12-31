import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch, Commit } from "@/bindings";

const state = vi.hoisted(() => ({ containing: ["origin/dev", "main", "feature/x"] as string[] }));

vi.mock("../logDetails", () => ({
  useCommitDetails: () => ({
    details: {
      message: "Fix",
      containingBranches: state.containing,
      signature: "N",
      signer: "",
      key: "",
      fingerprint: "",
    },
    error: false,
  }),
}));

import { registerAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { ContextMenuHost } from "@/ui";
import { CommitMessage } from "../log/CommitMessage";
import { useVcs } from "../store";

const commit: Commit = {
  id: "f".repeat(40),
  shortId: "ffffffff",
  parents: [],
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary: "Fix",
  message: "Fix",
  refs: [],
};

const branch = (name: string, lastCommitMs: number | null): Branch => ({
  name,
  remote: name.includes("/"),
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs,
});

const writeText = vi.fn(async (_text: string) => undefined);
const hint = vi.fn();
const disposers: Array<() => void> = [];

const renderDetails = () =>
  render(
    <>
      <CommitMessage commit={commit} />
      <ContextMenuHost />
    </>,
  );

const follows = (first: HTMLElement, second: HTMLElement) =>
  !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(() => {
  vi.clearAllMocks();
  state.containing = ["origin/dev", "main", "feature/x"];
  vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: navigator.userAgent });
  useVcs.setState({
    repo: "/repo",
    roots: ["/repo"],
    branchesLoaded: true,
    branches: [branch("main", 100), branch("origin/dev", 300), branch("feature/x", 200)],
  });
  disposers.push(
    registerAction({
      id: "editor.showHint",
      title: "Hint",
      run: ({ arg }) => hint(arg),
    }),
  );
});

afterEach(() => {
  disposers
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  useVcs.setState({ repo: null, roots: [], branches: [], branchesLoaded: false });
});

describe("containing branches actions", () => {
  it("copies a branch from its copy icon", async () => {
    renderDetails();
    const row = screen.getByRole("button", { name: "origin/dev" }).parentElement!;
    fireEvent.click(within(row).getByRole("button", { name: "Copy Branch Name" }));
    await waitFor(() => expect(hint).toHaveBeenCalledWith({ text: "Copied origin/dev" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("origin/dev");
  });

  it("sorts by name first and by last commit from the sort menu", async () => {
    renderDetails();
    const main = screen.getByRole("button", { name: "main" });
    const origin = screen.getByRole("button", { name: "origin/dev" });
    const feature = screen.getByRole("button", { name: "feature/x" });
    // Alphabetical by default.
    expect(follows(feature, main)).toBe(true);
    expect(follows(main, origin)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Sort Containing Branches" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Sort by Last Commit" }));

    // Newest tip first.
    expect(follows(origin, feature)).toBe(true);
    expect(follows(feature, main)).toBe(true);
  });

  it("reads the repository's branches only for Sort by Last Commit", async () => {
    useVcs.setState({ branches: [], branchesLoaded: false });
    const read = vi.spyOn(commands, "vcsBranches").mockResolvedValue({ status: "ok", data: [branch("main", 100)] });
    renderDetails();
    await screen.findByRole("button", { name: "main" });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sort Containing Branches" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Sort by Last Commit" }));
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    read.mockRestore();
  });

  it("folds a long list and shows it again", () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    state.containing = names;
    useVcs.setState({
      branches: names.map((name, i) => branch(name, i)),
    });
    renderDetails();
    const copies = () => screen.getAllByRole("button", { name: "Copy Branch Name" });
    expect(copies()).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(copies()).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(copies()).toHaveLength(5);
  });
});
