import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/platform/clipboard";
import { commands } from "@/platform/ipc";
import { useVcs } from "../store";
import {
  escapeSvnIgnoreLiteral,
  groupSvnIgnoreTargets,
  svnCopyUrl,
  SvnCleanupDialog,
  svnIgnorePattern,
  svnIgnorePatternsForPath,
  svnIgnoreSubmenuItems,
  SvnPropertiesDiffDialog,
  SvnUnlockDialog,
  SvnUpdateOptionsDialog,
} from "../svnWcOps";

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: {
      ...actual.commands,
      svnCleanupOptions: vi.fn(),
      svnUnlock: vi.fn(),
      svnUpdateOptions: vi.fn(),
      svnPropertiesDiff: vi.fn(),
      svnSetPropertyOptions: vi.fn(),
      svnIgnorePattern: vi.fn(),
      svnItemUrl: vi.fn(),
    },
  };
});

describe("Subversion WC operations (ignore, property diff, cleanup, unlock, update options, Copy URL)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useVcs.setState({ ...useVcs.getInitialState(), root: "/wc", roots: ["/wc"], kinds: { "/wc": "subversion" } });
  });

  afterEach(() => {
    useVcs.setState(useVcs.getInitialState(), true);
  });

  it("extracts & escapes svn:ignore literals, groups multi-parent ignores, and copies item URL", async () => {
    expect(escapeSvnIgnoreLiteral("report[1].log")).toBe("report[[]1[]].log");
    expect(svnIgnorePatternsForPath("/wc/report[1].log")).toEqual({ name: "report[[]1[]].log", extPattern: "*.log" });
    expect(svnIgnorePatternsForPath("/wc/build.log")).toEqual({ name: "build.log", extPattern: "*.log" });
    expect(svnIgnorePatternsForPath("/wc/.env")).toEqual({ name: ".env", extPattern: null });

    const sameExt = groupSvnIgnoreTargets(["/wc/a/a.log", "/wc/b/b.log"]);
    expect(sameExt.sharedExtPattern).toBe("*.log");
    expect(sameExt.groups.map((g) => g.parent)).toEqual(["/wc/a", "/wc/b"]);

    const mixedExt = groupSvnIgnoreTargets(["/wc/a/a.log", "/wc/b/b.txt"]);
    expect(mixedExt.sharedExtPattern).toBeNull();
    expect(svnIgnoreSubmenuItems(["/wc/a/a.log", "/wc/b/b.txt"])).toHaveLength(1);

    vi.mocked(commands.svnIgnorePattern).mockResolvedValue({ status: "ok", data: null });
    const menuItems = svnIgnoreSubmenuItems(["/wc/a/a.log", "/wc/b/b.log"]);
    expect(menuItems).toHaveLength(2);
    const extItem = menuItems[1];
    if (!extItem || !("run" in extItem) || !extItem.run) throw new Error("expected runnable menu item");
    extItem.run();
    await waitFor(() => expect(commands.svnIgnorePattern).toHaveBeenCalledTimes(2));
    expect(commands.svnIgnorePattern).toHaveBeenNthCalledWith(1, "/wc/a/a.log", "*.log");
    expect(commands.svnIgnorePattern).toHaveBeenNthCalledWith(2, "/wc/b/b.log", "*.log");

    await svnIgnorePattern("/wc/build.log", "*.log");
    expect(commands.svnIgnorePattern).toHaveBeenLastCalledWith("/wc/build.log", "*.log");

    vi.mocked(commands.svnItemUrl).mockResolvedValueOnce({
      status: "ok",
      data: "https://svn.example.com/repo/trunk/a.txt",
    });
    await svnCopyUrl("/wc/a.txt");
    expect(writeClipboardText).toHaveBeenCalledWith("https://svn.example.com/repo/trunk/a.txt");
  });

  it("renders SvnPropertiesDiffDialog against BASE, supports presets & recursive save even when unchanged", async () => {
    vi.mocked(commands.svnPropertiesDiff)
      .mockResolvedValueOnce({
        status: "ok",
        data: [{ name: "svn:eol-style", value: "LF", baseValue: "native" }],
      })
      .mockResolvedValueOnce({
        status: "ok",
        data: [{ name: "svn:eol-style", value: "native", baseValue: "native" }],
      });
    vi.mocked(commands.svnSetPropertyOptions).mockResolvedValue({ status: "ok", data: null });

    const { unmount } = render(<SvnPropertiesDiffDialog path="/wc/a.txt" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByDisplayValue("svn:eol-style")).toBeTruthy());
    expect(screen.getByText("Modified")).toBeTruthy();
    expect(screen.getByText("BASE: native")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Set recursively (-R)"));
    fireEvent.change(screen.getByLabelText("Property value"), { target: { value: "CRLF" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(commands.svnSetPropertyOptions).toHaveBeenCalledWith("/wc/a.txt", "svn:eol-style", "CRLF", true),
    );
    unmount();

    // Unchanged value + Set recursively still applies the recursive set.
    render(<SvnPropertiesDiffDialog path="/wc/sub" onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByDisplayValue("native")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Set recursively (-R)"));
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(commands.svnSetPropertyOptions).toHaveBeenCalledWith("/wc/sub", "svn:eol-style", "native", true),
    );
  });

  it("guards Cleanup, Unlock (--force), and Update Directory options dialogs", async () => {
    let resolveCleanup!: () => void;
    vi.mocked(commands.svnCleanupOptions).mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveCleanup = () => r({ status: "ok", data: null });
        }),
    );
    const { unmount } = render(<SvnCleanupDialog repo="/wc" onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Delete unversioned files and directories"));
    fireEvent.click(screen.getByText("Cleanup"));
    fireEvent.click(screen.getByText("Cleaning up…"));
    expect(commands.svnCleanupOptions).toHaveBeenCalledTimes(1);
    expect(commands.svnCleanupOptions).toHaveBeenCalledWith(
      "/wc",
      expect.objectContaining({ removeUnversioned: true, vacuumPristines: false }),
    );
    resolveCleanup();
    unmount();

    vi.mocked(commands.svnUnlock).mockResolvedValueOnce({ status: "ok", data: null });
    const { unmount: unmountUnlock } = render(<SvnUnlockDialog paths={["/wc/a.txt"]} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Break existing locks owned by other users (--force)"));
    fireEvent.click(screen.getByText("Unlock"));
    await waitFor(() => expect(commands.svnUnlock).toHaveBeenCalledWith(["/wc/a.txt"], true));
    unmountUnlock();

    vi.mocked(commands.svnUpdateOptions).mockResolvedValueOnce({
      status: "ok",
      data: { revision: 42, updated: 1, added: 0, deleted: 0, merged: 0, conflicted: 0, output: [] },
    });
    render(<SvnUpdateOptionsDialog repo="/wc" paths={["/wc/sub"]} onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("HEAD"), { target: { value: "bad-rev" } });
    fireEvent.click(screen.getByText("Update"));
    expect(await screen.findByText("Enter HEAD or a numeric revision")).toBeTruthy();
    expect(commands.svnUpdateOptions).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("HEAD"), { target: { value: "42" } });
    fireEvent.click(screen.getByLabelText("Ignore externals"));
    fireEvent.click(screen.getByText("Update"));
    await waitFor(() =>
      expect(commands.svnUpdateOptions).toHaveBeenCalledWith(
        "/wc",
        expect.any(Number),
        ["/wc/sub"],
        expect.objectContaining({ revision: "42", depth: "infinity", ignoreExternals: true }),
        expect.anything(),
      ),
    );
  });
});
