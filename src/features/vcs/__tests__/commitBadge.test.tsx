import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FileStatus } from "@/bindings";
import { useContributions } from "@/workbench/contributions";
import { trackCommitWindow } from "../index";
import { useVcs } from "../store";

const initial = useVcs.getState();

const row = (relPath: string, staged: FileStatus["staged"], unstaged: FileStatus["unstaged"]) =>
  ({ path: `/ws/${relPath}`, relPath, staged, unstaged }) as FileStatus;

function BadgeProbe() {
  const badge = useContributions((s) => s.toolWindows.get("commit")?.useBadge);
  return <span data-testid="badge">{badge ? badge() : "unregistered"}</span>;
}

afterEach(() => {
  cleanup();
  useVcs.setState(initial, true);
});

describe("Commit tool window badge", () => {
  // #9582: after a commit that takes every change the badge goes away, and the next edit counts 1.
  it("counts the changes, clears after a commit and counts the next edit", () => {
    const dispose = trackCommitWindow();
    try {
      act(() =>
        useVcs.setState({
          status: [
            row("added2.txt", "added", null),
            { ...row("renamed.txt", "renamed", null), renamedFrom: "committed.txt" },
            row("edited2.txt", "renamed", "modified"),
          ],
        }),
      );
      render(<BadgeProbe />);
      expect(screen.getByTestId("badge")).toHaveTextContent("3");
      act(() => useVcs.setState({ status: [] }));
      expect(screen.getByTestId("badge")).toBeEmptyDOMElement();
      act(() => useVcs.setState({ status: [row("renamed.txt", null, "modified")] }));
      expect(screen.getByTestId("badge")).toHaveTextContent("1");
    } finally {
      cleanup();
      dispose();
    }
  });

  it("leaves out a file the change list has no row for (#13634)", () => {
    const dispose = trackCommitWindow();
    try {
      const status = [row("application.yml", null, "modified"), row("application-dev2.yml", "added", "deleted")];
      act(() => useVcs.setState({ status }));
      render(<BadgeProbe />);
      expect(screen.getByTestId("badge")).toHaveTextContent("1");
      act(() => useVcs.setState({ status: status.slice(1) }));
      expect(screen.getByTestId("badge")).toBeEmptyDOMElement();
    } finally {
      cleanup();
      dispose();
    }
  });
});
