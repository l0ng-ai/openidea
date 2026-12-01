import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Branch, SvnEligibleRevision } from "@/bindings";
import { commands } from "@/platform/ipc";
import { formatSvnMergeRevisionFlags, SvnMergeDialog, svnRevertRevision } from "../svnMerge";

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      vcsBranches: vi.fn(),
      svnRepositoryInfo: vi.fn(),
      svnEligibleRevisions: vi.fn(),
      svnMerge: vi.fn(),
      svnRevertRevision: vi.fn(),
    },
  };
});

describe("Subversion Merge dialog & Reverse Merge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(commands.svnRepositoryInfo).mockResolvedValue({
      status: "ok",
      data: {
        url: "https://svn.example.com/repo/branches/feat",
        rootUrl: "https://svn.example.com/repo",
        revision: 10,
      },
    });
    const branches: Branch[] = [
      {
        name: "trunk",
        current: false,
        remote: false,
        upstream: null,
        trackedTip: null,
        ahead: 0,
        behind: 0,
        outgoing: null,
        lastCommitMs: 0,
        commit: "10",
      },
      {
        name: "branches/feat",
        current: true,
        remote: false,
        upstream: null,
        trackedTip: null,
        ahead: 0,
        behind: 0,
        outgoing: null,
        lastCommitMs: 0,
        commit: "10",
      },
    ];
    vi.mocked(commands.vcsBranches).mockResolvedValue({ status: "ok", data: branches });
  });

  it("formats merge revision specs strictly", () => {
    expect(formatSvnMergeRevisionFlags("100:120")).toBe("-r 100:120");
    expect(formatSvnMergeRevisionFlags("105, 108")).toBe("-c 105,108");
    expect(formatSvnMergeRevisionFlags("r42")).toBe("-c 42");
    expect(formatSvnMergeRevisionFlags("abc")).toBeNull();
    expect(formatSvnMergeRevisionFlags(" , ")).toBeNull();
  });

  it("loads eligible revisions, resets selection on source change, validates range, and runs dry-run merge", async () => {
    const eligible: SvnEligibleRevision[] = [
      { revision: 51, author: "bob", timeMs: 1_700_000_000_000, message: "Fix login flow" },
    ];
    vi.mocked(commands.svnEligibleRevisions).mockResolvedValue({ status: "ok", data: eligible });
    vi.mocked(commands.svnMerge).mockResolvedValueOnce({
      status: "ok",
      data: { updated: 1, added: 0, deleted: 0, conflicted: 0, output: ["U    src/app.ts"] },
    });

    render(<SvnMergeDialog repo="/wc" onClose={vi.fn()} />);
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText("https://svn.example.com/repos/project/branches/feature") as HTMLInputElement)
          .value,
      ).toBe("https://svn.example.com/repo/trunk"),
    );

    fireEvent.click(screen.getByText("Select Revisions"));
    await waitFor(() => expect(screen.getByText("r51")).toBeTruthy());
    expect(screen.getByText("Fix login flow")).toBeTruthy();

    const cb = screen.getByText("r51").closest("label")!.querySelector("input[type='checkbox']") as HTMLInputElement;
    fireEvent.click(cb);
    expect(cb.checked).toBe(true);

    const sourceInput = screen.getByPlaceholderText("https://svn.example.com/repos/project/branches/feature");
    fireEvent.change(sourceInput, { target: { value: "https://svn.example.com/repo/branches/other" } });
    await waitFor(() => {
      const resetCb = screen
        .getByText("r51")
        .closest("label")!
        .querySelector("input[type='checkbox']") as HTMLInputElement;
      expect(resetCb.checked).toBe(false);
    });

    const revInput = screen.getByPlaceholderText("100:120 or 105,108");
    fireEvent.change(revInput, { target: { value: "abc" } });
    fireEvent.click(screen.getByText("Merge"));
    expect(await screen.findByText("Enter revisions like 100:120 or 105,108")).toBeTruthy();
    expect(commands.svnMerge).not.toHaveBeenCalled();

    fireEvent.change(revInput, { target: { value: "51" } });
    fireEvent.click(screen.getByLabelText("Dry run (test merge without modifying files)"));
    fireEvent.click(screen.getByText("Merge"));
    await waitFor(() =>
      expect(commands.svnMerge).toHaveBeenCalledWith(
        "/wc",
        expect.any(Number),
        expect.objectContaining({
          sourceUrl: "https://svn.example.com/repo/branches/other",
          revisions: "51",
          dryRun: true,
        }),
        expect.anything(),
      ),
    );
    expect(await screen.findByText(/U\s+src\/app\.ts/)).toBeTruthy();
  });

  it("reverse-merges a single Subversion revision via svnRevertRevision", async () => {
    vi.mocked(commands.svnRevertRevision).mockResolvedValueOnce({
      status: "ok",
      data: { updated: 0, added: 0, deleted: 1, conflicted: 0, output: ["D    feat.txt"] },
    });

    await svnRevertRevision("/wc", "r12");
    expect(commands.svnRevertRevision).toHaveBeenCalledWith("/wc", expect.any(Number), 12, expect.anything());
  });
});
