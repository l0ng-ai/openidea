import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const appUpdateStatus = vi.fn(async () => ({ status: "ok" as const, data: { lastChecked: null, checking: false } }));
const cancelRequest = vi.fn(async () => null);
const appRestart = vi.fn(async () => null);

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    onIdeEvent: () => () => {},
    commands: {
      ...actual.commands,
      appUpdateStatus,
      cancelRequest,
      appRestart,
    },
  };
});

const { emitLocalUpdateInstall } = await import("@/platform/updateInstall");
const { useActions } = await import("@/platform/actions");
const { UpdateCheckRow } = await import("../pages/UpdatesBody");

describe("Settings › Updates install progress", () => {
  beforeEach(() => {
    useActions.setState({
      actions: new Map([["app.checkForUpdates", { id: "app.checkForUpdates", title: "Check", run: () => {} }]]),
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows download progress, cancel, installing state, and restart in Settings › Updates", async () => {
    const view = render(<UpdateCheckRow />);
    try {
      await act(async () => {
        await Promise.resolve();
      });
      const checkBtn = screen.getByRole("button", { name: "Check Now" });
      expect(checkBtn).not.toBeDisabled();

      act(() => {
        emitLocalUpdateInstall({
          id: 1,
          version: "0.1.56",
          source: "cnb",
          requestId: 42,
          phase: "downloading",
          downloaded: 10 * 1024 * 1024,
          total: 40 * 1024 * 1024,
        });
      });
      expect(checkBtn).toBeDisabled();
      expect(screen.getByText("Downloading OpenIDEA 0.1.56")).toBeVisible();
      expect(screen.getByText("10.0 MB of 40.0 MB")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(cancelRequest).toHaveBeenCalledWith(42);

      act(() => {
        emitLocalUpdateInstall({
          id: 1,
          version: "0.1.56",
          source: "cnb",
          requestId: 42,
          phase: "installing",
        });
      });
      expect(screen.getByText("Installing…")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

      act(() => {
        emitLocalUpdateInstall({
          id: 1,
          version: "0.1.56",
          source: "cnb",
          requestId: 42,
          phase: "installed",
        });
      });
      expect(screen.getByText("OpenIDEA 0.1.56 is installed")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Restart" }));
      expect(appRestart).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  });
});
