import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => vi.fn());
const open = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    callDesktop: desktop,
    nextRequestId: () => 4242,
    commands: { ...real.commands, recentProjects: async () => [] },
  };
});

vi.mock("@/platform/dialog", () => ({ open }));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

import { CloneDialog } from "../clone";

beforeEach(() => {
  localStorage.setItem("openidea.vcs.cloneParent", "/work");
  desktop.mockResolvedValue(undefined);
});

afterEach(() => {
  localStorage.clear();
  desktop.mockReset();
  open.mockReset();
});

describe("CloneDialog directory", () => {
  it("clones into a WSL share the Windows picker returns", async () => {
    open.mockResolvedValueOnce("\\\\wsl.localhost\\Ubuntu\\opt\\apps\\code");
    render(<CloneDialog onClose={() => {}} initialUrl="https://example.org/team/repo.git" />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Browse…" })));

    const directory = screen.getByLabelText("Directory:");
    await waitFor(() => expect(directory).toHaveValue("//wsl.localhost/Ubuntu/opt/apps/code/repo"));
    expect(screen.queryByText(/absolute path/)).not.toBeInTheDocument();

    const cloneButton = screen.getByRole("button", { name: "Clone" });
    expect(cloneButton).toBeEnabled();
    await act(async () => fireEvent.click(cloneButton));

    expect(desktop).toHaveBeenCalledExactlyOnceWith(
      "vcs_clone",
      expect.objectContaining({ dest: "//wsl.localhost/Ubuntu/opt/apps/code/repo" }),
    );
  });
});
