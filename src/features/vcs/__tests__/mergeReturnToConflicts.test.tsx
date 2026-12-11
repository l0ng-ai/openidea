import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { FileStatus } from "@/bindings";
import { showRemainingConflicts } from "../conflictsUi";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const conflicted = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
});

afterEach(() => useVcs.setState({ roots: [], kinds: {}, status: [], root: null, repo: null }));

// The dialog stack is shared: the case that opens no dialog runs first.
it("stays in the editor when the file was the repository's last conflict", () => {
  useVcs.setState({
    root: "/p",
    repo: "/p",
    roots: ["/p", "/q"],
    kinds: { "/p": "git", "/q": "git" },
    status: [conflicted("/p/a.ts"), conflicted("/q/c.ts")],
  });
  render(<VcsDialogHost />);
  act(() => showRemainingConflicts("/p/a.ts"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("returns to the Conflicts dialog after a file is resolved while others remain (#9032)", async () => {
  useVcs.setState({
    root: "/p",
    repo: "/p",
    roots: ["/p", "/q"],
    kinds: { "/p": "git", "/q": "git" },
    // The status may still list the file just resolved until the refresh lands.
    status: [conflicted("/p/a.ts"), conflicted("/p/b.ts"), conflicted("/q/c.ts")],
  });
  render(<VcsDialogHost />);
  act(() => showRemainingConflicts("/p/a.ts"));
  expect(await screen.findByText("b.ts")).toBeInTheDocument();
});
