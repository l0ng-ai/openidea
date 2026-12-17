import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as actions from "@/platform/actions";
import type { RemoteSession } from "@/platform/ipc";
import { disableRemote, enableRemote, useRemote } from "@/platform/remote";
import { ServerMismatchBanner } from "./ServerMismatchBanner";

const p2pSession = (serverMismatch: RemoteSession["serverMismatch"], hostId = "endpoint-1"): RemoteSession => ({
  target: { kind: "iroh", host: hostId },
  root: "/home/me/app",
  host: "build-box",
  os: "linux",
  commands: [],
  idlePolicy: null,
  takenOver: false,
  serverMismatch,
});

afterEach(() => {
  disableRemote();
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false });
  clearMocks();
  vi.restoreAllMocks();
});

describe("ServerMismatchBanner", () => {
  it("stays hidden when there is no mismatch or the session is not P2P", () => {
    const { container, rerender } = render(<ServerMismatchBanner />);
    expect(container.textContent).toBe("");

    enableRemote({
      target: { kind: "ssh", config: "box" },
      root: "/home/me/app",
      host: "build-box",
      os: "linux",
      commands: [],
      idlePolicy: null,
      takenOver: false,
      serverMismatch: { serverVersion: "0.1.59", appVersion: "0.1.60" },
    });
    rerender(<ServerMismatchBanner />);
    expect(container.textContent).toBe("");

    enableRemote(p2pSession(null));
    rerender(<ServerMismatchBanner />);
    expect(container.textContent).toBe("");
  });

  it("shows version mismatch with Reconnect via SSH when linked and hides after Dismiss", async () => {
    mockIPC((cmd) => {
      if (cmd === "iroh_hosts") {
        return [{ id: "endpoint-1", name: "build-box", pairedAt: 1, sshConfig: "dell" }];
      }
      return null;
    });
    const exec = vi.spyOn(actions, "executeAction").mockResolvedValue(true);

    enableRemote(p2pSession({ serverVersion: "0.1.59", appVersion: "0.1.60" }));
    render(<ServerMismatchBanner />);

    expect(
      screen.getByText(
        "openidea-server 0.1.59 on build-box does not match OpenIDEA 0.1.60. Some features may not work until the server is updated.",
      ),
    ).toBeTruthy();

    const reconnect = await screen.findByRole("button", { name: "Reconnect via SSH" });
    fireEvent.click(reconnect);
    expect(exec).toHaveBeenCalledWith("remote.reconnectViaSsh", "dell");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(screen.queryByRole("status")).toBeNull();
    });
  });

  it("shows same-version build mismatch without Reconnect via SSH when unlinked", async () => {
    mockIPC((cmd) => {
      if (cmd === "iroh_hosts") {
        return [{ id: "endpoint-1", name: "build-box", pairedAt: 1, sshConfig: null }];
      }
      return null;
    });

    enableRemote(
      p2pSession({
        serverVersion: "0.1.60",
        appVersion: "0.1.60",
        serverBuild: "1111aaaa2222bbbb",
        expectedBuild: "3333cccc4444dddd",
      }),
    );
    render(<ServerMismatchBanner />);

    expect(
      screen.getByText(
        "openidea-server on build-box is a different build than this OpenIDEA app. Some features may not work until the server is updated.",
      ),
    ).toBeTruthy();
    const exec = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Update Remote Server" }));
    expect(exec).toHaveBeenCalledWith("remote.upgradeServer");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Reconnect via SSH" })).toBeNull();
    });
  });
});
