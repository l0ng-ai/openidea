import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Commit } from "@/bindings";
import { CommitList } from "@/features/vcs/log/CommitList";
import { DEFAULT_LOG_OPTIONS, rootLogOptions } from "@/features/vcs/logOptions";
import { useGitLog } from "@/features/vcs/logStore";
import { committedRevisions } from "@/features/vcs/model";
import { useVcs } from "@/features/vcs/store";
import { useProject } from "@/platform/project";

const commit = {
  id: "12",
  shortId: "12",
  summary: "Fix the parser",
  author: "alice",
  timeMs: 1_700_000_000_000,
  parents: [],
  refs: [],
} as unknown as Commit;

describe("committedRevisions", () => {
  it("names the one revision a commit made", () => {
    expect(committedRevisions([{ root: "/p", id: "12" }], "/p")).toBe("revision r12");
  });

  it("names each working copy's revision when a commit spans several", () => {
    expect(
      committedRevisions(
        [
          { root: "/p/app", id: "12" },
          { root: "/p/lib", id: "40" },
        ],
        "/p",
      ),
    ).toBe("revisions r12 (app), r40 (lib)");
  });

  it("is null when no working copy was committed", () => {
    expect(committedRevisions([], "/p")).toBeNull();
  });
});

describe("Revision column", () => {
  beforeEach(() => {
    useProject.setState({ project: { root: "/p", name: "p" } as never });
    rootLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showColumnHeaders: true });
    useGitLog.setState({ commits: [commit], selection: [] });
  });
  afterEach(() => {
    cleanup();
    rootLogOptions.setState({ ...DEFAULT_LOG_OPTIONS });
  });

  it("shows a Subversion commit's revision by default", () => {
    useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p", kinds: { "/p": "subversion" } });
    render(<CommitList />);
    expect(screen.getByText("Revision")).toBeTruthy();
    expect(screen.getByText("r12")).toBeTruthy();
  });

  it("is hidden when turned off", () => {
    useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p", kinds: { "/p": "subversion" } });
    rootLogOptions.setState({ showRevision: false });
    render(<CommitList />);
    expect(screen.queryByText("r12")).toBeNull();
  });

  it("is not added to a Git log", () => {
    useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p", kinds: { "/p": "git" } });
    render(<CommitList />);
    expect(screen.queryByText("Revision")).toBeNull();
    expect(screen.queryByText("r12")).toBeNull();
  });
});
