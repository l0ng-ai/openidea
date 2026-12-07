/**
 * Issue #7433: Get from VCS › Subversion as IntelliJ's svn4idea has it. Pick a repository
 * location or one of its folders, Check Out, choose the destination directory, then set the
 * SVN Checkout Options. The locations are saved in the global settings, and earlier versions'
 * localStorage list moves there.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SvnRemoteEntry } from "@/bindings";

const desktop = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  global: { checkoutUrls: [] as string[], typedUrls: [] as string[] },
  settingsSet: vi.fn(),
  svnListUrl: vi.fn(),
  repositoryRoot: vi.fn(),
  chooseFolder: vi.fn(),
  confirmDialog: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => false,
    callDesktop: desktop,
    nextRequestId: () => 7070,
    commands: {
      ...real.commands,
      recentProjects: async () => [],
      settingsGetGlobal: async () => ({ vcs: { svn: { ...mocks.global } } }),
      settingsSet: (...args: unknown[]) => mocks.settingsSet(...args),
      svnListUrl: (...args: unknown[]) => mocks.svnListUrl(...args),
      svnUrlRepositoryRoot: (...args: unknown[]) => mocks.repositoryRoot(...args),
    },
  };
});

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((line: string) => void) | null = null;
  },
}));

vi.mock("@/platform/dialog", () => ({ open: (...args: unknown[]) => mocks.chooseFolder(...args) }));

vi.mock("../dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../dialogs")>()),
  confirmDialog: (...args: unknown[]) => mocks.confirmDialog(...args),
}));

import { CloneDialog } from "../clone";
import { VcsDialogHost } from "../dialogs";
import { checkoutRelativePath, checkoutTargets } from "../svnCheckout";
import { LEGACY_LOCATIONS_KEY, loadSvnLocations, resetSvnLocationsForTests, useSvnLocations } from "../svnLocations";

const REPO = "https://svn.example.com/repos";
const APP = `${REPO}/app`;
const dir = (name: string): SvnRemoteEntry => ({
  name,
  kind: "dir",
  size: null,
  revision: 12,
  author: "alice",
  timeMs: 1_700_000_000_000,
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("openidea.vcs.cloneParent", "/work");
  resetSvnLocationsForTests();
  mocks.global = { checkoutUrls: [APP], typedUrls: [] };
  mocks.settingsSet.mockResolvedValue({ status: "ok", data: {} });
  mocks.svnListUrl.mockImplementation(async (_req: number, url: string) => ({
    status: "ok",
    data: url === APP ? [dir("trunk"), dir("branches"), { ...dir("README.md"), kind: "file" }] : [],
  }));
  mocks.repositoryRoot.mockResolvedValue({ status: "ok", data: REPO });
  mocks.chooseFolder.mockResolvedValue("/work");
  mocks.confirmDialog.mockResolvedValue(true);
  desktop.mockResolvedValue(undefined);
});

afterEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

/** The settings write of `key` last made, parsed. */
const saved = (key: string): unknown => {
  const call = mocks.settingsSet.mock.calls.filter(([, k]) => k === `vcs.svn.${key}`).at(-1);
  return call ? JSON.parse(call[2] as string) : undefined;
};

function openGetFromVcs() {
  render(
    <>
      <VcsDialogHost />
      <CloneDialog onClose={() => {}} initialUrl="" initialSystem="subversion" />
    </>,
  );
}

const tree = () => screen.getByRole("tree", { name: "Repositories" });
const options = () => screen.getByRole("dialog", { name: "SVN Checkout Options" });

async function checkOutTrunk() {
  openGetFromVcs();
  fireEvent.doubleClick(await within(tree()).findByText(APP));
  fireEvent.click(await within(tree()).findByText("trunk"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check Out" })));
  return options();
}

describe("SVN Checkout Options' destinations (IntelliJ's checkout strategies)", () => {
  it("offers the path, the folder itself, the last folder and the project of a trunk, sorted", () => {
    expect(checkoutTargets("/work", "app/trunk")).toEqual(["/work", "/work/app", "/work/app/trunk", "/work/trunk"]);
  });

  it("checks out next to a folder named as the path's first folder", () => {
    expect(checkoutTargets("/src/app", "app/lib")).toEqual(["/src/app", "/src/app/app/lib", "/src/app/lib"]);
    // `<parent>/app/lib` is `/src/app/lib`, the last-folder target as well: listed once.
  });

  it("names a branch or a tag's checkout after its project", () => {
    expect(checkoutTargets("/work", "app/branches/fix")).toContain("/work/app");
    expect(checkoutTargets("/work", "app/tags/v1")).toContain("/work/app");
    // A branch right under the root has no project folder to be named after.
    expect(checkoutTargets("/work", "branches/fix")).toEqual(["/work", "/work/branches/fix", "/work/fix"]);
  });

  it("checks the repository root out into the folder itself, and never into a file system root itself", () => {
    expect(checkoutTargets("/work", "")).toEqual(["/work"]);
    expect(checkoutTargets("/", "app")).toEqual(["/app"]);
    expect(checkoutTargets("C:\\work", "app\\trunk")).toEqual([
      "C:\\work",
      "C:\\work\\app",
      "C:\\work\\app\\trunk",
      "C:\\work\\trunk",
    ]);
  });

  it("names a location by its URL path, a folder by its path in the repository", () => {
    expect(checkoutRelativePath(`${APP}/my%20lib`, REPO)).toBe("app/my lib");
    expect(checkoutRelativePath(APP, null)).toBe("repos/app");
    expect(checkoutRelativePath(REPO, REPO)).toBe("");
    expect(checkoutRelativePath("https://other.example.com/x", REPO)).toBe("x");
  });
});

describe("Get from VCS › Subversion", () => {
  it("picks from the repository locations instead of a URL field", async () => {
    openGetFromVcs();
    expect(await within(tree()).findByText(APP)).toBeInTheDocument();
    expect(screen.queryByLabelText("URL:")).toBeNull();
    expect(screen.queryByLabelText("Directory:")).toBeNull();
    expect(screen.getByRole("button", { name: "Check Out" })).toBeDisabled();
    // Folders only: a file cannot be checked out.
    fireEvent.doubleClick(within(tree()).getByText(APP));
    expect(await within(tree()).findByText("trunk")).toBeInTheDocument();
    expect(within(tree()).queryByText("README.md")).toBeNull();
  });

  it("asks for the destination directory, then checks out with IntelliJ's defaults and --force", async () => {
    const dialog = await checkOutTrunk();
    expect(mocks.chooseFolder).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: "/work" }));
    expect(mocks.repositoryRoot).toHaveBeenCalledWith(7070, `${APP}/trunk`);
    expect(within(dialog).getByText(`${APP}/trunk`)).toBeInTheDocument();
    const targets = within(dialog)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(targets).toEqual(["/work", "/work/app", "/work/app/trunk", "/work/trunk"]);
    expect(within(dialog).getByRole("option", { name: "/work" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByLabelText("HEAD")).toBeChecked();
    expect(within(dialog).getByRole("button", { name: "Depth" })).toHaveTextContent("infinity");
    expect(within(dialog).getByLabelText("Include externals locations")).toBeChecked();

    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "OK" })));
    expect(desktop).toHaveBeenCalledWith(
      "svn_checkout",
      expect.objectContaining({
        url: `${APP}/trunk`,
        dest: "/work",
        revision: null,
        depth: "infinity",
        ignoreExternals: false,
        force: true,
      }),
    );
    expect(localStorage.getItem("openidea.vcs.cloneParent")).toBe("/work");
  });

  it("passes the chosen target, a specified revision, the depth and externals left out", async () => {
    const dialog = await checkOutTrunk();
    fireEvent.click(within(dialog).getByRole("option", { name: "/work/app" }));
    fireEvent.click(within(dialog).getByLabelText("Specified"));
    const revision = within(dialog).getByLabelText("Revision");
    expect(revision).toHaveValue("HEAD");
    fireEvent.change(revision, { target: { value: "abc" } });
    expect(within(dialog).getByText("Invalid svn revision: abc")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.change(revision, { target: { value: "42" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Depth" }));
    fireEvent.click(await screen.findByRole("option", { name: "files" }));
    fireEvent.click(within(dialog).getByLabelText("Include externals locations"));

    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "OK" })));
    expect(desktop).toHaveBeenCalledWith(
      "svn_checkout",
      expect.objectContaining({
        dest: "/work/app",
        revision: "42",
        depth: "files",
        ignoreExternals: true,
        force: true,
      }),
    );
  });

  it("passes a specified date revision unchanged to svn_checkout", async () => {
    const dialog = await checkOutTrunk();
    fireEvent.click(within(dialog).getByLabelText("Specified"));
    const date = "{2024-01-31}";
    fireEvent.change(within(dialog).getByLabelText("Revision"), { target: { value: date } });
    const ok = within(dialog).getByRole("button", { name: "OK" });
    expect(ok).toBeEnabled();
    await act(async () => fireEvent.click(ok));
    expect(desktop).toHaveBeenCalledWith("svn_checkout", expect.objectContaining({ revision: date }));
  });

  it("stops when the destination directory or the options are cancelled", async () => {
    mocks.chooseFolder.mockResolvedValueOnce(null);
    openGetFromVcs();
    fireEvent.click(await within(tree()).findByText(APP));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check Out" })));
    expect(screen.queryByRole("dialog", { name: "SVN Checkout Options" })).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check Out" })));
    // A location itself: named by its URL path, its root not asked for.
    expect(mocks.repositoryRoot).not.toHaveBeenCalled();
    expect(
      within(options())
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toContain("/work/repos/app");
    fireEvent.click(within(options()).getByRole("button", { name: "Cancel" }));
    expect(desktop).not.toHaveBeenCalledWith("svn_checkout", expect.anything());
  });
});

describe("Repository locations", () => {
  it("adds, edits and discards locations in the global settings, with the typed URL history", async () => {
    openGetFromVcs();
    await within(tree()).findByText(APP);

    fireEvent.click(screen.getByRole("button", { name: "Add Repository Location" }));
    const add = await screen.findByRole("dialog", { name: "New Repository Location" });
    const field = within(add).getByLabelText("Repository URL:");
    expect(field).toHaveValue("http://");
    expect(within(add).getByRole("button", { name: "OK" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "svn://svn.example.com/lib/" } });
    await act(async () => fireEvent.click(within(add).getByRole("button", { name: "OK" })));
    expect(mocks.settingsSet).toHaveBeenCalledWith("global", "vcs.svn.checkoutUrls", expect.any(String));
    expect(saved("checkoutUrls")).toEqual(["svn://svn.example.com/lib", APP]);
    expect(saved("typedUrls")).toEqual(["svn://svn.example.com/lib"]);

    // Edit and Discard act on a location (a top-level node), not on a folder in it.
    fireEvent.click(within(tree()).getByText(APP));
    fireEvent.click(screen.getByRole("button", { name: "Edit Location URL…" }));
    const edit = await screen.findByRole("dialog", { name: "Edit Location URL" });
    fireEvent.change(within(edit).getByLabelText("Repository URL:"), { target: { value: `${REPO}/app2` } });
    await act(async () => fireEvent.click(within(edit).getByRole("button", { name: "OK" })));
    expect(saved("checkoutUrls")).toEqual([`${REPO}/app2`, "svn://svn.example.com/lib"]);

    fireEvent.click(within(tree()).getByText("svn://svn.example.com/lib"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard Location" })));
    expect(mocks.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Would you like to discard the location 'svn://svn.example.com/lib'?" }),
    );
    expect(saved("checkoutUrls")).toEqual([`${REPO}/app2`]);
    expect(within(tree()).queryByText("svn://svn.example.com/lib")).toBeNull();
  });

  it("shows how to add a location when there is none", async () => {
    mocks.global = { checkoutUrls: [], typedUrls: [] };
    openGetFromVcs();
    expect(await screen.findByText("No repository locations added.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add repository location" }));
    expect(await screen.findByRole("dialog", { name: "New Repository Location" })).toBeInTheDocument();
  });

  it("moves the locations an earlier version kept in localStorage into the settings once", async () => {
    // As the Browse Subversion Repository dialog of the previous version wrote them.
    localStorage.setItem(LEGACY_LOCATIONS_KEY, JSON.stringify([`${REPO}/old/`, APP, "", 42]));
    await act(() => loadSvnLocations());
    expect(useSvnLocations.getState().urls).toEqual([APP, `${REPO}/old`]);
    expect(saved("checkoutUrls")).toEqual([APP, `${REPO}/old`]);
    expect(localStorage.getItem(LEGACY_LOCATIONS_KEY)).toBeNull();

    // The next window reads the settings; nothing is written again.
    mocks.settingsSet.mockClear();
    mocks.global = { checkoutUrls: [APP, `${REPO}/old`], typedUrls: [] };
    resetSvnLocationsForTests();
    await act(() => loadSvnLocations());
    expect(useSvnLocations.getState().urls).toEqual([APP, `${REPO}/old`]);
    expect(mocks.settingsSet).not.toHaveBeenCalled();
  });

  it("keeps the old list in localStorage when the settings cannot be written", async () => {
    mocks.global = { checkoutUrls: [], typedUrls: [] };
    mocks.settingsSet.mockResolvedValue({ status: "error", error: { kind: "io", message: "read-only" } });
    localStorage.setItem(LEGACY_LOCATIONS_KEY, JSON.stringify([APP]));
    await act(() => loadSvnLocations());
    expect(useSvnLocations.getState().urls).toEqual([APP]);
    await waitFor(() => expect(localStorage.getItem(LEGACY_LOCATIONS_KEY)).toBe(JSON.stringify([APP])));
  });
});
