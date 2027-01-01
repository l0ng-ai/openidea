import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => vi.fn());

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

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

import { useEffect } from "react";
import { useRemote } from "@/platform/remote";
import { registerCloneSource } from "@/workbench/contributions";
import { CloneDialog } from "../clone";

beforeEach(() => {
  localStorage.setItem("openidea.vcs.cloneParent", "/work");
});

afterEach(() => {
  localStorage.clear();
  desktop.mockReset();
});

describe("CloneDialog URL field", () => {
  it.each([false, true])(
    "Enter clones a valid URL once and opens its suggested directory (standalone=%s)",
    async (standalone) => {
      const user = userEvent.setup();
      const onCloned = vi.fn(async () => {});
      let finish!: () => void;
      desktop.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      render(<CloneDialog onClose={() => {}} onCloned={onCloned} standalone={standalone} initialUrl="" />);

      const input = screen.getByLabelText("URL:");
      await user.click(input);
      await user.keyboard("{Enter}");
      await user.paste("not a url");
      await user.keyboard("{Enter}");
      expect(desktop).not.toHaveBeenCalled();

      const url = "https://example.org/team/repo.git";
      await user.clear(input);
      await user.paste(url);
      await user.keyboard("{Enter}{Enter}");
      expect(desktop).toHaveBeenCalledExactlyOnceWith(
        "vcs_clone",
        expect.objectContaining({ url, dest: "/work/repo" }),
      );
      expect(input).toBeDisabled();
      expect(onCloned).not.toHaveBeenCalled();
      await act(async () => finish());
      expect(onCloned).toHaveBeenCalledExactlyOnceWith("/work/repo");
    },
  );
});

it.each([
  { retry: false, remote: false },
  { retry: true, remote: false },
  { retry: false, remote: true },
])(
  "uses the GitHub pane's account only for local HTTPS clones (retry=$retry, remote=$remote)",
  async ({ retry, remote }) => {
    const url = "https://github.com/org/private.git";
    if (remote) useRemote.setState({ session: { commands: ["gh_account_repos"] } as never });
    const unregister = registerCloneSource({
      id: "github",
      label: "GitHub",
      icon: "github",
      component: function Account({ onAccountChange, onUrl }) {
        useEffect(() => onAccountChange?.("collaborator"), [onAccountChange]);
        return (
          <button type="button" onClick={() => onUrl(retry ? "git@github.com:org/private.git" : url)}>
            Pick
          </button>
        );
      },
    });
    try {
      if (retry) desktop.mockRejectedValueOnce(new Error("git@github.com: Permission denied (publickey)."));
      desktop.mockRejectedValueOnce(new Error("cancelled")).mockResolvedValueOnce(undefined);
      render(<CloneDialog onClose={() => {}} onCloned={async () => {}} initialUrl={url} />);
      const click = async (name: string) => {
        await act(async () => fireEvent.click(screen.getByRole("button", { name })));
      };
      await click("GitHub");
      await click("Pick");
      await click("Clone");
      if (retry) {
        expect(desktop).toHaveBeenLastCalledWith("vcs_clone", expect.objectContaining({ githubLogin: null }));
        await click("Clone with HTTPS");
      }
      expect(desktop).toHaveBeenLastCalledWith(
        "vcs_clone",
        expect.objectContaining({ url, githubLogin: remote ? null : "collaborator" }),
      );
      await click("Repository URL");
      await click("Clone");
      expect(desktop).toHaveBeenLastCalledWith("vcs_clone", expect.objectContaining({ url, githubLogin: null }));
    } finally {
      unregister();
      useRemote.setState({ session: null });
    }
  },
);

describe("CloneDialog HTTPS fallback", () => {
  it("offers Clone with HTTPS on SSH access errors, retries over HTTPS, and hides when URL changes", async () => {
    const onCloned = vi.fn(async () => {});
    desktop
      .mockRejectedValueOnce(new Error("ERROR: Repository not found.\nfatal: Could not read from remote repository."))
      .mockResolvedValueOnce(undefined);

    render(<CloneDialog onClose={() => {}} onCloned={onCloned} initialUrl="git@github.com:12345/private-repo.git" />);

    const cloneButton = screen.getByRole("button", { name: "Clone" });
    await waitFor(() => expect(cloneButton).toBeEnabled());
    await act(async () => fireEvent.click(cloneButton));

    expect(desktop).toHaveBeenNthCalledWith(
      1,
      "vcs_clone",
      expect.objectContaining({
        url: "git@github.com:12345/private-repo.git",
        dest: "/work/private-repo",
      }),
    );

    const retryButton = await screen.findByRole("button", { name: "Clone with HTTPS" });
    expect(retryButton).toBeInTheDocument();

    // Changing the URL hides the stale HTTPS fallback button.
    const urlInput = screen.getByLabelText("URL:");
    fireEvent.change(urlInput, { target: { value: "git@github.com:12345/other.git" } });
    expect(screen.queryByRole("button", { name: "Clone with HTTPS" })).not.toBeInTheDocument();

    // Restoring the failed URL shows the button again and clicking retries with HTTPS.
    fireEvent.change(urlInput, { target: { value: "git@github.com:12345/private-repo.git" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Clone with HTTPS" })));

    expect(desktop).toHaveBeenNthCalledWith(
      2,
      "vcs_clone",
      expect.objectContaining({
        url: "https://github.com/12345/private-repo.git",
        dest: "/work/private-repo",
      }),
    );
    expect(onCloned).toHaveBeenCalledWith("/work/private-repo");
    expect(screen.queryByRole("button", { name: "Clone with HTTPS" })).not.toBeInTheDocument();
  });

  it("does not offer Clone with HTTPS for non-SSH errors", async () => {
    desktop.mockRejectedValueOnce(new Error("fatal: destination path '/work/repo' already exists"));

    render(<CloneDialog onClose={() => {}} initialUrl="git@github.com:org/repo.git" />);
    const cloneButton = screen.getByRole("button", { name: "Clone" });
    await waitFor(() => expect(cloneButton).toBeEnabled());
    await act(async () => fireEvent.click(cloneButton));

    expect(await screen.findByText(/already exists/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clone with HTTPS" })).not.toBeInTheDocument();
  });

  it("does not offer Clone with HTTPS for self-hosted SSH URLs", async () => {
    desktop.mockRejectedValueOnce(new Error("git@git.example.com: Permission denied (publickey)."));

    render(<CloneDialog onClose={() => {}} initialUrl="git@git.example.com:org/repo.git" />);
    const cloneButton = screen.getByRole("button", { name: "Clone" });
    await waitFor(() => expect(cloneButton).toBeEnabled());
    await act(async () => fireEvent.click(cloneButton));

    expect(await screen.findByText(/Permission denied/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clone with HTTPS" })).not.toBeInTheDocument();
  });
});
