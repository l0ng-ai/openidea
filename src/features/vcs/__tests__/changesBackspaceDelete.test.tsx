import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileStatus } from "@/bindings";
import { useKeymap } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";

const confirm = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});
vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  confirmDialog: confirm,
}));

import { ChangesTree } from "../CommitView";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const status: FileStatus[] = [
  { path: "/p/src/a.ts", relPath: "src/a.ts", staged: null, unstaged: "modified", renamedFrom: null },
];

const renderAndSelect = async () => {
  render(<ChangesTree mode="commit" />);
  const row = (await screen.findByText("a.ts")).closest('[role="treeitem"]')!;
  act(() => fireEvent.mouseDown(row));
  return row;
};

beforeEach(() => {
  vi.clearAllMocks();
  confirm.mockResolvedValue(false);
  useCommit.setState({ checks: new Map() });
  useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status });
});

describe("Delete in the changes tree follows project.delete keymap binding", () => {
  it("does not delete on Backspace with the Windows keymap (Delete only)", async () => {
    usePlatform.setState({ os: "windows" });
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    const row = await renderAndSelect();
    act(() => fireEvent.keyDown(row, { key: "Backspace", code: "Backspace" }));
    await new Promise((resolve) => setTimeout(resolve));
    expect(confirm).not.toHaveBeenCalled();
    // The bound Delete key still deletes.
    act(() => fireEvent.keyDown(row, { key: "Delete", code: "Delete" }));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  });

  it("deletes on Backspace with the macOS keymap (Backspace is a delete key)", async () => {
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    const row = await renderAndSelect();
    act(() => fireEvent.keyDown(row, { key: "Backspace", code: "Backspace" }));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  });

  it("edits the active search instead of deleting on Backspace with the macOS keymap", async () => {
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    const row = await renderAndSelect();
    act(() => fireEvent.keyDown(row, { key: "a", code: "KeyA" }));
    act(() => fireEvent.keyDown(row, { key: ".", code: "Period" }));
    expect(screen.getByRole("status").textContent).toBe("a.");

    act(() => fireEvent.keyDown(row, { key: "Backspace", code: "Backspace" }));
    expect(screen.getByRole("status").textContent).toBe("a");
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("Space in the changes tree", () => {
  it("toggles inclusion when the search query is empty", async () => {
    const row = await renderAndSelect();
    const checkbox = screen.getByRole("checkbox", { name: "Include a.ts in commit" });
    expect(checkbox).toBeChecked();

    act(() => fireEvent.keyDown(row, { key: " ", code: "Space" }));
    expect(checkbox).not.toBeChecked();
  });

  it("appends a space to the active search without toggling inclusion", async () => {
    const row = await renderAndSelect();
    const checkbox = screen.getByRole("checkbox", { name: "Include a.ts in commit" });
    expect(checkbox).toBeChecked();
    act(() => fireEvent.keyDown(row, { key: "a", code: "KeyA" }));

    act(() => fireEvent.keyDown(row, { key: " ", code: "Space" }));
    expect(screen.getByRole("status").textContent).toBe("a ");
    expect(checkbox).toBeChecked();
  });
});
