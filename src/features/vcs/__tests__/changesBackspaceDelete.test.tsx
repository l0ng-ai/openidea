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
  useVcs.setState({ available: true, root: "/p", repo: "/p", roots: ["/p"], status });
});

describe("Delete in the changes tree follows project.delete keymap binding", () => {
  it("does not delete on Backspace with the Windows keymap (Delete only)", async () => {
    usePlatform.setState({ os: "windows" });
    useKeymap.setState({ preset: "intellij-windows", overrides: {} });
    const row = await renderAndSelect();
    act(() => fireEvent.keyDown(row, { key: "Backspace", code: "Backspace" }));
    expect(confirm).not.toHaveBeenCalled();
    // The bound Delete key still deletes.
    act(() => fireEvent.keyDown(row, { key: "Delete", code: "Delete" }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("deletes on Backspace with the macOS keymap (Backspace is a delete key)", async () => {
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {} });
    const row = await renderAndSelect();
    act(() => fireEvent.keyDown(row, { key: "Backspace", code: "Backspace" }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
