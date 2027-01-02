import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import { ChangesTree } from "../CommitView";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";
import { useProject } from "@/platform/project";
import type { FileStatus } from "@/bindings";

const change = (name: string): FileStatus => ({
  path: `/p/${name}`,
  relPath: name,
  staged: null,
  unstaged: "modified",
  renamedFrom: null,
});

const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map(change);
const unchecked = [files[3]!.path, files[4]!.path];

describe("Commit inclusion across a refresh", () => {
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: {} as never,
    });
    useCommit.setState({ checks: new Map(), selection: [], groupByDir: false, groupByRepo: false });
    useVcs.setState({
      available: false,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: files,
      statusLoaded: true,
      remoteBusy: null,
    });
  });

  it("keeps the files left unchecked when an update puts them aside and restores them", () => {
    render(<ChangesTree mode="commit" />);
    act(() => useCommit.setState({ checks: new Map(unchecked.map((path) => [path, "none" as const])) }));

    // A pull stashes the local changes while it fetches: the status lists none of them for a while.
    act(() => useVcs.setState({ remoteBusy: "Updating project" }));
    act(() => useVcs.setState({ status: [] }));
    act(() => useVcs.setState({ status: files }));
    act(() => useVcs.setState({ remoteBusy: null }));

    expect(new Map(unchecked.map((path) => [path, "none" as const]))).toEqual(useCommit.getState().checks);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.filter((box) => box.getAttribute("aria-checked") === "false")).toHaveLength(2);
  });

  it("still forgets an unchecked file that no longer has changes", () => {
    render(<ChangesTree mode="commit" />);
    act(() => useCommit.setState({ checks: new Map(unchecked.map((path) => [path, "none" as const])) }));

    act(() => useVcs.setState({ status: files.slice(0, 4) }));

    expect(useCommit.getState().checks.has(files[4]!.path)).toBe(false);
  });
});
