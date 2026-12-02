import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConflictDetail, FileStatus } from "@/bindings";
import { provideEditorService, type EditorService } from "@/workbench/contributions";

const details = vi.hoisted(() => ({}) as Record<string, ConflictDetail[]>);
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsConflictDetails: (path: string) => Promise.resolve({ status: "ok", data: details[path] ?? [] }),
    },
  };
});

import { showConflictsDialog } from "../conflictsUi";
import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";

const conflicted = (path: string): FileStatus => ({
  path,
  relPath: path.split("/").pop()!,
  staged: null,
  unstaged: "conflicted",
  renamedFrom: null,
});
const detail = (kind: ConflictDetail["kind"], description: string): ConflictDetail => ({
  kind,
  description,
  property: null,
  mine: null,
  theirs: null,
  incomingDelete: false,
  left: null,
  right: null,
});

/** A double click as the list sees it: a second click. */
const doubleClick = (row: HTMLElement) => {
  fireEvent.click(row, { detail: 1 });
  fireEvent.click(row, { detail: 2 });
};

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {}, status: [], root: null, repo: null });
  for (const key of Object.keys(details)) delete details[key];
});

// Issue #7433: a double click on a working copy's tree conflict opened the merge editor, which
// could only say "has no text conflict".
describe("Conflicts dialog in a working copy", () => {
  it("keeps a tree conflict in the dialog and opens a text conflict in the merge editor", async () => {
    const openInput = vi.fn(async () => {});
    provideEditorService({ openInput } as unknown as EditorService);
    details["/p/AGENTS.md"] = [detail("tree", "local file edit, incoming file delete upon update")];
    details["/p/context.xml"] = [detail("text", "")];
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      kinds: { "/p": "subversion" },
      status: [conflicted("/p/AGENTS.md"), conflicted("/p/context.xml")],
    });
    render(<VcsDialogHost />);
    act(() => showConflictsDialog());

    doubleClick(await screen.findByText("AGENTS.md"));
    await screen.findByText("local file edit, incoming file delete upon update");
    expect(openInput).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Merge…" })).toBeDisabled();

    doubleClick(screen.getByText("context.xml"));
    await vi.waitFor(() => expect(openInput).toHaveBeenCalledOnce());
  });
});
