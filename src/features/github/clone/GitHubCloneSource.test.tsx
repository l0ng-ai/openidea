import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage?: (e: unknown) => void;
  },
}));

const ghAccountRepos = vi.fn();
const toolsList = vi.fn();
const agentGhLoginSpawn = vi.fn();
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    ghAccountRepos: () => ghAccountRepos(),
    toolsList: () => toolsList(),
    agentGhLoginSpawn: (cols: number, rows: number, ch: unknown) => agentGhLoginSpawn(cols, rows, ch),
    termResize: () => Promise.resolve({ status: "ok", data: null }),
    termKill: () => Promise.resolve({ status: "ok", data: null }),
  },
}));

import type { AgentLoginEvent, GhAccountRepo } from "@/bindings";
import { registerAction } from "@/platform/actions";
import { provideEmbeddedTerminal } from "@/workbench/contributions";
import { GitHubCloneSource, matchRepos } from "./GitHubCloneSource";

const repo = (nameWithOwner: string, extra: Partial<GhAccountRepo> = {}): GhAccountRepo => ({
  nameWithOwner,
  description: null,
  private: false,
  fork: false,
  archived: false,
  cloneUrl: `https://github.com/${nameWithOwner}.git`,
  ...extra,
});
const repos = [repo("me/app", { private: true, description: "The app" }), repo("org/lib", { fork: true })];

afterEach(() => {
  cleanup();
  provideEmbeddedTerminal(undefined);
  ghAccountRepos.mockReset();
  toolsList.mockReset();
  agentGhLoginSpawn.mockReset();
});

describe("GitHub clone source", () => {
  it("filters by owner/name", () => {
    expect(matchRepos(repos, "").map((r) => r.repo.nameWithOwner)).toEqual(["me/app", "org/lib"]);
    expect(matchRepos(repos, "olib").map((r) => r.repo.nameWithOwner)).toEqual(["org/lib"]);
  });

  it("reports the displayed login independently of the repository owner", async () => {
    ghAccountRepos.mockResolvedValue({ status: "ok", data: { kind: "ready", login: "collaborator", repos } });
    const onAccountChange = vi.fn();
    const { unmount } = render(
      <GitHubCloneSource
        url=""
        onUrl={() => {}}
        onClone={() => {}}
        onAccountChange={onAccountChange}
        disabled={false}
      />,
    );
    await screen.findByText("collaborator");
    expect(onAccountChange).toHaveBeenLastCalledWith("collaborator");
    unmount();
    expect(onAccountChange).toHaveBeenLastCalledWith(null);
  });

  it("lists the account's repositories; a click picks one, Enter and double-click clone it", async () => {
    ghAccountRepos.mockResolvedValue({ status: "ok", data: { kind: "ready", login: "me", repos } });
    const onUrl = vi.fn();
    const onClone = vi.fn();
    const { rerender } = render(<GitHubCloneSource url="" onUrl={onUrl} onClone={onClone} disabled={false} />);
    await screen.findByText("me");
    fireEvent.mouseDown(screen.getByRole("option", { name: /org\/lib/ }));
    fireEvent.click(screen.getByRole("option", { name: /org\/lib/ }));
    expect(onClone).not.toHaveBeenCalled();
    expect(onUrl).toHaveBeenLastCalledWith("https://github.com/org/lib.git");
    rerender(
      <GitHubCloneSource url="https://github.com/org/lib.git" onUrl={onUrl} onClone={onClone} disabled={false} />,
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search repositories" }), { key: "ArrowUp" });
    expect(onUrl).toHaveBeenLastCalledWith("https://github.com/me/app.git");
    fireEvent.doubleClick(screen.getByText("me/app"));
    expect(onClone).toHaveBeenCalledWith("https://github.com/me/app.git");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search repositories" }), { key: "Enter" });
    expect(onClone).toHaveBeenLastCalledWith("https://github.com/org/lib.git");
    fireEvent.change(screen.getByRole("textbox", { name: "Search repositories" }), { target: { value: "zzz" } });
    expect(screen.getByText("No matching repositories")).toBeInTheDocument();
  });

  it("says how to sign in when gh is not logged in, and retries", async () => {
    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "notLoggedIn", message: "x" } });
    render(<GitHubCloneSource url="" onUrl={() => {}} onClone={() => {}} disabled={false} />);
    expect(await screen.findByText("Not logged in to GitHub")).toBeInTheDocument();
    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "ready", login: "me", repos } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("option", { name: /me\/app/ })).toBeInTheDocument());
  });

  it("signs in via the in-IDE GitHub CLI dialog from notLoggedIn and reloads repositories", async () => {
    provideEmbeddedTerminal(async () => ({
      write: () => {},
      clear: () => {},
      focus: () => {},
      fit: () => {},
      dispose: () => {},
    }));
    let sendEvent: ((e: AgentLoginEvent) => void) | null = null;
    agentGhLoginSpawn.mockImplementation(async (_cols, _rows, ch: { onmessage?: (e: AgentLoginEvent) => void }) => {
      sendEvent = (event) => ch.onmessage?.(event);
      return { status: "ok", data: { id: 31, pid: 444, title: "gh" } };
    });
    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "notLoggedIn", message: "x" } });
    render(<GitHubCloneSource url="" onUrl={() => {}} onClone={() => {}} disabled={false} />);

    fireEvent.click(await screen.findByRole("button", { name: "Sign In…" }));
    expect(await screen.findByRole("dialog", { name: "Sign In to GitHub CLI" })).toBeInTheDocument();
    await waitFor(() => expect(agentGhLoginSpawn).toHaveBeenCalledTimes(1));

    act(() => {
      sendEvent?.({
        type: "output",
        data: "! First copy your one-time code: 4FE2-9B7D\r\nOpen https://github.com/login/device\r\n",
      });
    });
    expect(await screen.findByText("4FE2-9B7D")).toBeInTheDocument();

    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "ready", login: "me", repos } });
    act(() => {
      sendEvent?.({ type: "exited", code: 0 });
    });

    await waitFor(() => expect(screen.getByRole("option", { name: /me\/app/ })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Add account…" })).toBeInTheDocument();
  });

  it("installs GitHub CLI in-app when missing and reloads repositories", async () => {
    const install = vi.fn().mockResolvedValue(undefined);
    const dispose = registerAction({ id: "tools.install", title: "Install", run: install });
    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "notInstalled" } });
    toolsList.mockResolvedValue({ status: "ok", data: [{ name: "gh", status: "installed" }] });
    ghAccountRepos.mockResolvedValueOnce({ status: "ok", data: { kind: "ready", login: "me", repos } });
    try {
      render(<GitHubCloneSource url="" onUrl={() => {}} onClone={() => {}} disabled={false} />);
      expect(await screen.findByText("GitHub CLI is not installed")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Install GitHub CLI" }));
      await waitFor(() => expect(install).toHaveBeenCalledWith(expect.objectContaining({ arg: "gh" })));
      await waitFor(() => expect(screen.getByRole("option", { name: /me\/app/ })).toBeInTheDocument());
    } finally {
      dispose();
    }
  });
});
