import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Commit, SvnRemoteEntry } from "@/bindings";

const desktop = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  svnListUrl: vi.fn(),
  svnRemoteLog: vi.fn(),
  svnCatUrl: vi.fn(),
  svnExport: vi.fn(),
  svnRemoteMkdir: vi.fn(),
  svnRemoteCopy: vi.fn(),
  svnRemoteDelete: vi.fn(),
  recentProjects: vi.fn(),
  openDialogFile: vi.fn(),
  notify: vi.fn(),
  confirmDialog: vi.fn(),
  promptText: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    callDesktop: desktop,
    nextRequestId: () => 5150,
    call: async <T,>(promise: Promise<{ status: "ok"; data: T } | { status: "error"; error: { message: string } }>) => {
      const res = await promise;
      if (res && typeof res === "object" && "status" in res) {
        if (res.status === "ok") return res.data;
        throw new Error(res.error.message);
      }
      return res as unknown as T;
    },
    commands: {
      ...real.commands,
      recentProjects: (...args: unknown[]) => mocks.recentProjects(...args),
      svnListUrl: (...args: unknown[]) => mocks.svnListUrl(...args),
      svnRemoteLog: (...args: unknown[]) => mocks.svnRemoteLog(...args),
      svnCatUrl: (...args: unknown[]) => mocks.svnCatUrl(...args),
      svnExport: (...args: unknown[]) => mocks.svnExport(...args),
      svnRemoteMkdir: (...args: unknown[]) => mocks.svnRemoteMkdir(...args),
      svnRemoteCopy: (...args: unknown[]) => mocks.svnRemoteCopy(...args),
      svnRemoteDelete: (...args: unknown[]) => mocks.svnRemoteDelete(...args),
    },
  };
});

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/dialog", () => ({
  open: (...args: unknown[]) => mocks.openDialogFile(...args),
}));

vi.mock("@/workbench/contributions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    notifications: () => ({ notify: mocks.notify }),
  };
});

vi.mock("../dialogs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../dialogs")>();
  return {
    ...real,
    confirmDialog: (...args: unknown[]) => mocks.confirmDialog(...args),
    promptText: (...args: unknown[]) => mocks.promptText(...args),
  };
});

import { CloneDialog } from "../clone";
import { VcsDialogHost } from "../dialogs";
import {
  SvnExportDialog,
  SvnRepositoryBrowserDialog,
  joinSvnUrl,
  pickSvnRemoteUrl,
  validateSvnRevision,
} from "../svnBrowser";

const ROOT_URL = "https://svn.example.com/repos/app";

const ROOT_ENTRIES: SvnRemoteEntry[] = [
  { name: "trunk", kind: "dir", size: null, revision: 12, author: "alice", timeMs: 1_700_000_000_000 },
  { name: "README.md", kind: "file", size: 256, revision: 10, author: "bob", timeMs: 1_700_000_000_000 },
];

const TRUNK_ENTRIES: SvnRemoteEntry[] = [
  { name: "main.rs", kind: "file", size: 1024, revision: 12, author: "alice", timeMs: 1_700_000_000_000 },
];

const LOG_ENTRIES: Commit[] = [
  {
    id: "12",
    shortId: "12",
    parents: [],
    graphParents: [],
    graphDashed: [],
    historyPath: null,
    logPosition: null,
    logTotal: null,
    logMergeTimeMs: null,
    graphBoundaryParents: [],
    onCurrentBranch: true,
    author: "alice",
    email: "",
    committer: "alice",
    committerEmail: "",
    timeMs: 1_700_000_000_000,
    summary: "Release prep",
    message: "Release prep",
    messageTruncated: false,
    refs: [],
    commitTimeMs: 1_700_000_000_000,
    dashed: [],
  },
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("openidea.vcs.cloneParent", "/work");
  mocks.recentProjects.mockResolvedValue([]);
  mocks.svnListUrl.mockImplementation(async (_req: number, url: string) => ({
    status: "ok",
    data: url.endsWith("/trunk") ? TRUNK_ENTRIES : ROOT_ENTRIES,
  }));
  mocks.svnRemoteLog.mockResolvedValue({ status: "ok", data: LOG_ENTRIES });
  mocks.svnCatUrl.mockResolvedValue({ status: "ok", data: "fn main() {}\n" });
  mocks.svnExport.mockResolvedValue({ status: "ok", data: null });
  mocks.svnRemoteMkdir.mockResolvedValue({ status: "ok", data: 13 });
  mocks.svnRemoteCopy.mockResolvedValue({ status: "ok", data: 14 });
  mocks.svnRemoteDelete.mockResolvedValue({ status: "ok", data: 15 });
  desktop.mockResolvedValue(undefined);
});

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("Subversion Repository Browser, Export, and Checkout options", () => {
  it("validates optional Subversion revisions and encodes path segments per segment", () => {
    expect(validateSvnRevision("")).toBeNull();
    expect(validateSvnRevision("HEAD")).toBeNull();
    expect(validateSvnRevision("42")).toBeNull();
    expect(validateSvnRevision("{2026-01-15}")).toBeNull();
    expect(validateSvnRevision("invalid-rev")).not.toBeNull();

    expect(joinSvnUrl(ROOT_URL, "note%20copy.txt")).toBe(`${ROOT_URL}/note%2520copy.txt`);
    expect(joinSvnUrl(ROOT_URL, "note copy.txt")).toBe(`${ROOT_URL}/note%20copy.txt`);
  });

  it("re-fetches expanded directories on revision change, ignores stale responses, and disables mutations in history", async () => {
    let resolveSlowHeadTrunk!: (value: { status: "ok"; data: SvnRemoteEntry[] }) => void;
    mocks.svnListUrl.mockImplementation(async (_req: number, url: string, rev: string | null) => {
      if (url.endsWith("/trunk") && rev === null) {
        return new Promise((resolve) => {
          resolveSlowHeadTrunk = resolve;
        });
      }
      if (url.endsWith("/trunk") && rev === "5") {
        return {
          status: "ok",
          data: [{ name: "old.rs", kind: "file", size: 64, revision: 5, author: "bob", timeMs: 1_700_000_000_000 }],
        };
      }
      return { status: "ok", data: ROOT_ENTRIES };
    });

    render(<SvnRepositoryBrowserDialog initialUrl={ROOT_URL} onClose={() => {}} />);
    expect(await screen.findByText("trunk")).toBeTruthy();

    // Expand `trunk` while HEAD request stays slow in-flight, then switch revision to 5.
    fireEvent.doubleClick(screen.getByText("trunk"));
    fireEvent.change(screen.getByLabelText("Revision"), { target: { value: "5" } });
    expect(await screen.findByText("old.rs")).toBeTruthy();
    expect((screen.getByRole("button", { name: "New Folder…" }) as HTMLButtonElement).disabled).toBe(true);

    // Resolve the stale HEAD response afterwards; it must NOT overwrite revision 5's `old.rs`.
    await act(async () => {
      resolveSlowHeadTrunk({ status: "ok", data: TRUNK_ENTRIES });
    });
    expect(screen.getByText("old.rs")).toBeTruthy();
    expect(screen.queryByText("main.rs")).toBeNull();
  });

  it("loads root, expands directory, shows history and file preview, and creates remote folder", async () => {
    render(<SvnRepositoryBrowserDialog initialUrl={ROOT_URL} onClose={() => {}} />);

    expect(await screen.findByText("trunk")).toBeTruthy();
    expect(screen.getByText("README.md")).toBeTruthy();
    expect(await screen.findByText("Release prep")).toBeTruthy();

    fireEvent.doubleClick(screen.getByText("trunk"));
    expect(await screen.findByText("main.rs")).toBeTruthy();
    expect(mocks.svnListUrl).toHaveBeenCalledWith(5150, `${ROOT_URL}/trunk`, null);

    fireEvent.click(screen.getByText("README.md"));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("fn main() {}")).toBeTruthy();
    expect(mocks.svnCatUrl).toHaveBeenCalledWith(5150, `${ROOT_URL}/README.md`, null);

    mocks.promptText
      .mockResolvedValueOnce({ value: "branches", checked: false })
      .mockResolvedValueOnce({ value: "create branches dir", checked: false });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New Folder…" }));
    });
    expect(mocks.svnRemoteMkdir).toHaveBeenCalledWith(5150, `${ROOT_URL}/branches`, "create branches dir");
  });

  it("exports remote or local trees with depth, revision, and ignore-externals", async () => {
    const onClose = vi.fn();
    render(<SvnExportDialog initialSource={`${ROOT_URL}/trunk`} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText("To directory"), { target: { value: "/tmp/exported-app" } });
    fireEvent.change(screen.getByLabelText("Revision"), { target: { value: "12" } });
    fireEvent.click(screen.getByLabelText("Ignore externals"));
    fireEvent.click(screen.getByLabelText("Overwrite existing files"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    });

    await waitFor(() => expect(mocks.svnExport).toHaveBeenCalled());
    expect(mocks.svnExport.mock.calls[0]).toEqual([
      5150,
      `${ROOT_URL}/trunk`,
      "/tmp/exported-app",
      "12",
      "infinity",
      true,
      true,
      expect.anything(),
    ]);
    expect(onClose).toHaveBeenCalled();
  });

  it("supports picking a remote URL and passing revision, depth, and ignoreExternals to svn_checkout", async () => {
    render(
      <>
        <VcsDialogHost />
        <CloneDialog onClose={() => {}} initialUrl={ROOT_URL} initialSystem="subversion" />
      </>,
    );

    // Pick the `trunk` subdirectory and revision `7` via the Repository Browser picker.
    const [pickButton] = screen.getAllByRole("button", { name: "Browse…" });
    fireEvent.click(pickButton!);
    expect(await screen.findByText("trunk")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Revision"), { target: { value: "7" } });
    expect(await screen.findByText("trunk")).toBeTruthy();
    fireEvent.click(screen.getByText("trunk"));
    fireEvent.click(screen.getByRole("button", { name: "Select" }));

    await waitFor(() => {
      expect((screen.getByLabelText("URL:") as HTMLInputElement).value).toBe(`${ROOT_URL}/trunk`);
      expect((screen.getByLabelText("Revision:") as HTMLInputElement).value).toBe("7");
    });

    fireEvent.change(screen.getByLabelText("Revision:"), { target: { value: "9" } });
    fireEvent.click(screen.getByLabelText("Checkout depth"));
    fireEvent.click(await screen.findByRole("option", { name: "Files (direct file children)" }));
    fireEvent.click(screen.getByLabelText("Ignore externals"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Checkout" }));
    });

    const callArgs = desktop.mock.calls.find(([cmd]) => cmd === "svn_checkout")?.[1];
    expect(callArgs).toMatchObject({
      request: 5150,
      url: `${ROOT_URL}/trunk`,
      revision: "9",
      depth: "files",
      ignoreExternals: true,
    });
  });

  it("resolves pickSvnRemoteUrl to null when cancelled", async () => {
    render(<VcsDialogHost />);
    let pickedPromise!: Promise<string | null>;
    act(() => {
      pickedPromise = pickSvnRemoteUrl(ROOT_URL);
    });
    expect(await screen.findByText("trunk")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await pickedPromise).toBeNull();
  });

  it("adds, edits, selects, and removes Subversion repositories in the table before checkout", async () => {
    localStorage.setItem("openidea.vcs.cloneParent", "/work");
    render(
      <>
        <VcsDialogHost />
        <CloneDialog onClose={() => {}} initialUrl="" initialSystem="subversion" />
      </>,
    );

    expect(screen.getByText("No repository locations added. Click + to add one.")).toBeInTheDocument();

    // Add a repository URL with +: saved immediately to localStorage without running checkout.
    fireEvent.click(screen.getByRole("button", { name: "Add Repository Location" }));
    const repoInput = screen.getByRole("textbox", { name: "Repository URL" });
    fireEvent.change(repoInput, { target: { value: `${ROOT_URL}/` } });
    fireEvent.keyDown(repoInput, { key: "Enter" });

    expect(JSON.parse(localStorage.getItem("openidea.svn.repoUrls")!)).toEqual([ROOT_URL]);
    expect((screen.getByLabelText("URL:") as HTMLInputElement).value).toBe(ROOT_URL);
    await waitFor(() => expect((screen.getByLabelText("Directory:") as HTMLInputElement).value).toBe("/work/app"));

    // Edit the selected repository URL in-place.
    fireEvent.click(screen.getByRole("button", { name: "Edit Repository Location" }));
    const editInput = screen.getByRole("textbox", { name: "Repository URL" });
    fireEvent.change(editInput, { target: { value: `${ROOT_URL}/trunk` } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(JSON.parse(localStorage.getItem("openidea.svn.repoUrls")!)).toEqual([`${ROOT_URL}/trunk`]);
    expect((screen.getByLabelText("URL:") as HTMLInputElement).value).toBe(`${ROOT_URL}/trunk`);

    // Add a second repository, then click the first row to switch URL.
    fireEvent.click(screen.getByRole("button", { name: "Add Repository Location" }));
    const secondInput = screen.getByRole("textbox", { name: "Repository URL" });
    fireEvent.change(secondInput, { target: { value: "https://svn.example.com/other/trunk" } });
    fireEvent.keyDown(secondInput, { key: "Enter" });
    fireEvent.click(screen.getByText(`${ROOT_URL}/trunk`));
    expect((screen.getByLabelText("URL:") as HTMLInputElement).value).toBe(`${ROOT_URL}/trunk`);

    // Remove the selected repository.
    fireEvent.click(screen.getByRole("button", { name: "Remove Repository Location" }));
    expect(JSON.parse(localStorage.getItem("openidea.svn.repoUrls")!)).toEqual(["https://svn.example.com/other/trunk"]);
  });

  it("remembers the repository URL even when checkout fails", async () => {
    localStorage.setItem("openidea.vcs.cloneParent", "/work");
    desktop.mockRejectedValueOnce(new Error("svn: E170013: Unable to connect"));
    render(<CloneDialog onClose={() => {}} initialUrl={`${ROOT_URL}/trunk`} initialSystem="subversion" />);

    const checkoutButton = screen.getByRole("button", { name: "Checkout" });
    await waitFor(() => expect(checkoutButton).toBeEnabled());
    await act(async () => {
      fireEvent.click(checkoutButton);
    });

    expect(await screen.findByText(/Unable to connect/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("openidea.svn.repoUrls")!)).toEqual([`${ROOT_URL}/trunk`]);
  });
});
