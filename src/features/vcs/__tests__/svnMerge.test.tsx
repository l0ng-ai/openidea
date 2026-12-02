import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SvnEligibleRevision, SvnMergeSource } from "@/bindings";
import { commands } from "@/platform/ipc";
import { reviewLocalChanges } from "../LocalChangesReviewDialog";
import * as vcsOps from "../ops";
import { useVcs } from "../store";
import { formatSvnMergeRevisionFlags, SvnMergeDialog, svnRevertRevision } from "../svnMerge";

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("../LocalChangesReviewDialog", () => ({
  reviewLocalChanges: vi.fn(),
}));

vi.mock("../store", async (orig) => {
  const actual = await orig<typeof import("../store")>();
  return {
    ...actual,
    refreshNow: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      svnMergeSources: vi.fn(),
      svnEligibleRevisions: vi.fn(),
      svnMerge: vi.fn(),
      svnRevertRevision: vi.fn(),
    },
  };
});

describe("Subversion Merge dialog & Reverse Merge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useVcs.setState({ roots: ["/wc"], repo: "/wc", status: [] });
    vi.spyOn(vcsOps, "saveAll").mockResolvedValue();
    const sources: SvnMergeSource[] = [
      { name: "trunk", url: "https://svn.example.com/repo/trunk/sub", current: false },
      { name: "branches/feat", url: "https://svn.example.com/repo/branches/feat/sub", current: true },
    ];
    vi.mocked(commands.svnMergeSources).mockResolvedValue({ status: "ok", data: sources });
    vi.mocked(reviewLocalChanges).mockResolvedValue({ mode: "normal", files: [] });
  });

  it("formats merge revision specs strictly", () => {
    expect(formatSvnMergeRevisionFlags("100:120")).toBe("-r 100:120");
    expect(formatSvnMergeRevisionFlags("105, 108")).toBe("-c 105,108");
    expect(formatSvnMergeRevisionFlags("r42")).toBe("-c 42");
    expect(formatSvnMergeRevisionFlags("abc")).toBeNull();
    expect(formatSvnMergeRevisionFlags(" , ")).toBeNull();
  });

  it("loads eligible revisions with pagination, preserves subtree source URLs, validates range, and runs dry-run merge with depth", async () => {
    const page1: SvnEligibleRevision[] = [
      { revision: 51, author: "bob", timeMs: 1_700_000_000_000, message: "Fix login flow" },
    ];
    const page2: SvnEligibleRevision[] = [
      { revision: 40, author: "alice", timeMs: 1_699_900_000_000, message: "Older commit" },
    ];
    vi.mocked(commands.svnEligibleRevisions)
      .mockResolvedValueOnce({ status: "ok", data: { items: page1, hasMore: true, total: 2 } })
      .mockResolvedValueOnce({ status: "ok", data: { items: page1, hasMore: true, total: 2 } })
      .mockResolvedValueOnce({ status: "ok", data: { items: page2, hasMore: false, total: 2 } });
    vi.mocked(commands.svnMerge).mockResolvedValueOnce({
      status: "ok",
      data: { updated: 1, added: 0, deleted: 0, conflicted: 0, output: ["U    src/app.ts"] },
    });

    render(<SvnMergeDialog repo="/wc" onClose={vi.fn()} />);
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText("https://svn.example.com/repos/project/branches/feature") as HTMLInputElement)
          .value,
      ).toBe("https://svn.example.com/repo/trunk/sub"),
    );

    fireEvent.click(screen.getByText("Select Revisions"));
    await waitFor(() => expect(screen.getByText("r51")).toBeTruthy());
    expect(screen.getByText("Fix login flow")).toBeTruthy();

    const cb = screen.getByText("r51").closest("label")!.querySelector("input[type='checkbox']") as HTMLInputElement;
    fireEvent.click(cb);
    expect(cb.checked).toBe(true);

    const sourceInput = screen.getByPlaceholderText("https://svn.example.com/repos/project/branches/feature");
    fireEvent.change(sourceInput, { target: { value: "https://svn.example.com/repo/branches/other/sub" } });
    await waitFor(() => {
      const resetCb = screen
        .getByText("r51")
        .closest("label")!
        .querySelector("input[type='checkbox']") as HTMLInputElement;
      expect(resetCb.checked).toBe(false);
    });

    fireEvent.click(screen.getByText("Load older revisions…"));
    await waitFor(() => expect(screen.getByText("r40")).toBeTruthy());
    expect(commands.svnEligibleRevisions).toHaveBeenLastCalledWith(
      "/wc",
      "https://svn.example.com/repo/branches/other/sub",
      200,
      51,
      expect.any(Number),
    );

    const revInput = screen.getByPlaceholderText("100:120 or 105,108");
    fireEvent.change(revInput, { target: { value: "abc" } });
    fireEvent.click(screen.getByText("Merge"));
    expect(await screen.findByText("Enter revisions like 100:120 or 105,108")).toBeTruthy();
    expect(commands.svnMerge).not.toHaveBeenCalled();

    fireEvent.change(revInput, { target: { value: "51" } });
    fireEvent.click(screen.getByLabelText("Depth"));
    fireEvent.click(screen.getByRole("option", { name: "Files (direct file children)" }));
    fireEvent.click(screen.getByLabelText("Dry run (test merge without modifying files)"));
    fireEvent.click(screen.getByText("Merge"));
    await waitFor(() =>
      expect(commands.svnMerge).toHaveBeenCalledWith(
        "/wc",
        expect.any(Number),
        expect.objectContaining({
          sourceUrl: "https://svn.example.com/repo/branches/other/sub",
          revisions: "51",
          dryRun: true,
          depth: "files",
        }),
        expect.anything(),
      ),
    );
    expect(await screen.findByText(/U\s+src\/app\.ts/)).toBeTruthy();
  });

  it("saves buffers and prompts on local changes before a real merge", async () => {
    useVcs.setState({
      roots: ["/wc"],
      repo: "/wc",
      status: [
        {
          path: "/wc/a.txt",
          relPath: "a.txt",
          staged: null,
          unstaged: "modified",
          conflicted: false,
          renamedFrom: null,
          changelist: null,
        } as never,
      ],
    });
    vi.mocked(reviewLocalChanges).mockResolvedValueOnce(null);

    render(<SvnMergeDialog repo="/wc" onClose={vi.fn()} />);
    await waitFor(() =>
      expect(
        (screen.getByPlaceholderText("https://svn.example.com/repos/project/branches/feature") as HTMLInputElement)
          .value,
      ).toBe("https://svn.example.com/repo/trunk/sub"),
    );

    fireEvent.click(screen.getByText("Merge"));
    await waitFor(() => expect(reviewLocalChanges).toHaveBeenCalledWith("svnMerge", [["/wc", ["a.txt"]]], false));
    expect(vcsOps.saveAll).toHaveBeenCalled();
    expect(commands.svnMerge).not.toHaveBeenCalled();
  });

  it("reverse-merges a single Subversion revision via svnRevertRevision", async () => {
    vi.mocked(commands.svnRevertRevision).mockResolvedValueOnce({
      status: "ok",
      data: { updated: 0, added: 0, deleted: 1, conflicted: 0, output: ["D    feat.txt"] },
    });

    await svnRevertRevision("/wc", "r12");
    expect(vcsOps.saveAll).toHaveBeenCalled();
    expect(commands.svnRevertRevision).toHaveBeenCalledWith("/wc", expect.any(Number), 12, expect.anything());
  });
});
