import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { provideNotificationService } from "@/workbench/contributions";

const mocks = vi.hoisted(() => ({
  executeAction: vi.fn(),
  refreshNow: vi.fn(() => Promise.resolve()),
  refreshRoots: vi.fn(() => Promise.resolve({ status: "ok" as const, data: null })),
}));

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, vcsRefreshRoots: mocks.refreshRoots } };
});

vi.mock("@/platform/actions", async (original) => ({
  ...(await original<typeof import("@/platform/actions")>()),
  executeAction: mocks.executeAction,
}));

vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  refreshNow: mocks.refreshNow,
}));

import { installUnavailableReposNotice } from "../index";
import { UnavailableReposBanner } from "../UnavailableReposBanner";
import { useVcs } from "../store";

const initial = useVcs.getState();

beforeEach(() => {
  mocks.executeAction.mockReset();
  mocks.refreshNow.mockReset().mockResolvedValue(undefined);
  mocks.refreshRoots.mockClear();
});

afterEach(() => {
  cleanup();
  useVcs.setState(initial, true);
  provideNotificationService({ notify: () => undefined, expire: () => undefined });
});

describe("UnavailableReposBanner", () => {
  it("renders nothing when all repositories are available", () => {
    useVcs.setState({ root: "/ws", roots: ["/ws"], unavailableRoots: [] });
    const { container } = render(<UnavailableReposBanner />);
    expect(container.firstChild).toBeNull();
  });

  it("shows single unavailable repository banner with Retry and Directory Mappings actions", () => {
    useVcs.setState({ root: "/ws", roots: [], unavailableRoots: ["/ws/external"] });
    render(<UnavailableReposBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("Repository external is unavailable");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.refreshNow).toHaveBeenCalledOnce();
    expect(mocks.refreshRoots).toHaveBeenCalledOnce();
    expect(mocks.executeAction).toHaveBeenCalledWith("project.refresh");

    fireEvent.click(screen.getByRole("button", { name: "Directory Mappings…" }));
    expect(mocks.executeAction).toHaveBeenCalledWith("file.settings", "vcs.mappings");
  });

  it("shows count when multiple repositories are unavailable", () => {
    useVcs.setState({ root: "/ws", roots: [], unavailableRoots: ["/ws/a", "/ws/b"] });
    render(<UnavailableReposBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("2 repositories are unavailable");
  });

  it("does not warn about a deleted worktree", () => {
    useVcs.setState({ root: "/ws", roots: ["/ws"], unavailableRoots: ["/wt"], deletedRoots: ["/wt"] });
    const { container } = render(<UnavailableReposBanner />);
    expect(container.firstChild).toBeNull();
    act(() => useVcs.setState({ unavailableRoots: ["/wt", "/ws/a"] }));
    expect(screen.getByRole("status")).toHaveTextContent("Repository a is unavailable");
  });
});

describe("installUnavailableReposNotice", () => {
  it("notifies when a repository becomes unavailable and expires when it recovers", () => {
    const notify = vi.fn<Parameters<typeof provideNotificationService>[0]["notify"]>();
    const expire = vi.fn<(key: string) => void>();
    provideNotificationService({ notify, expire });

    const dispose = installUnavailableReposNotice();
    try {
      act(() => {
        useVcs.setState({ root: "/ws", unavailableRoots: ["/ws/a"], deletedRoots: ["/ws/a"] });
      });
      expect(notify).not.toHaveBeenCalled();
      // Locked now: its drive may be away.
      act(() => {
        useVcs.setState({ deletedRoots: [] });
      });
      expect(notify).toHaveBeenCalledOnce();
      expect(notify.mock.calls[0]![0]).toMatchObject({
        group: "vcs",
        level: "warning",
        key: "vcs.unavailable:/ws/a",
        sticky: true,
        title: "Repository a is unavailable",
      });
      notify.mock.calls[0]![0].actions![0]!.run();
      expect(mocks.refreshNow).toHaveBeenCalledOnce();
      expect(mocks.refreshRoots).toHaveBeenCalledOnce();
      expect(mocks.executeAction).toHaveBeenCalledWith("project.refresh");

      act(() => {
        useVcs.setState({ unavailableRoots: [] });
      });
      expect(expire).toHaveBeenCalledWith("vcs.unavailable:/ws/a");
    } finally {
      dispose();
    }
  });
});
