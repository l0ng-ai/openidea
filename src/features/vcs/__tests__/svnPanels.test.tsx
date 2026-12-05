import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SvnBranchCompareEntry, SvnBranchLayout, SvnWorkingCopyInfo } from "@/bindings";

const mocks = vi.hoisted(() => ({
  svnIncoming: vi.fn(),
  svnWorkingCopyInfo: vi.fn(),
  svnBranchLayout: vi.fn(),
  svnCompareWithUrl: vi.fn(),
  svnSwitchUrl: vi.fn(),
  saveVcsSettingOrThrow: vi.fn(),
  executeAction: vi.fn(),
  refreshNow: vi.fn(),
  svnCleanup: vi.fn(),
  svnRelocate: vi.fn(),
  notify: vi.fn(),
  writeClipboardText: vi.fn(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    nextRequestId: () => 6100,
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
      svnIncoming: (...args: unknown[]) => mocks.svnIncoming(...args),
      svnWorkingCopyInfo: (...args: unknown[]) => mocks.svnWorkingCopyInfo(...args),
      svnBranchLayout: (...args: unknown[]) => mocks.svnBranchLayout(...args),
      svnCompareWithUrl: (...args: unknown[]) => mocks.svnCompareWithUrl(...args),
      svnSwitchUrl: (...args: unknown[]) => mocks.svnSwitchUrl(...args),
    },
  };
});

vi.mock("@/platform/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/actions")>()),
  executeAction: (...args: unknown[]) => mocks.executeAction(...args),
}));

vi.mock("@/platform/clipboard", () => ({
  writeClipboardText: (...args: unknown[]) => mocks.writeClipboardText(...args),
}));

vi.mock("@/workbench/contributions", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/workbench/contributions")>();
  return {
    ...real,
    notifications: () => ({ notify: mocks.notify }),
  };
});

vi.mock("../settingsUi", () => ({
  saveVcsSetting: (...args: unknown[]) => mocks.saveVcsSettingOrThrow(...args),
  saveVcsSettingOrThrow: (...args: unknown[]) => mocks.saveVcsSettingOrThrow(...args),
}));

vi.mock("../svn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../svn")>()),
  svnCleanup: (...args: unknown[]) => mocks.svnCleanup(...args),
  svnRelocate: (...args: unknown[]) => mocks.svnRelocate(...args),
}));

vi.mock("../store", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store")>();
  return {
    ...real,
    refreshNow: (...args: unknown[]) => mocks.refreshNow(...args),
  };
});

import { gitTabs } from "../gitTabs";
import { useVcs } from "../store";
import {
  SvnCompareWithBranchDialog,
  SvnConfigureBranchesDialog,
  SvnSwitchUrlDialog,
  SvnWorkingCopiesPanel,
} from "../svnPanels";

const WC_ROOT = "/work/svn-app";
const REPO_ROOT = "https://svn.example.com/repos/app";

const WC_INFO: SvnWorkingCopyInfo = {
  root: WC_ROOT,
  url: `${REPO_ROOT}/trunk`,
  repositoryRoot: REPO_ROOT,
  uuid: "uuid-1234",
  revision: 41,
  lastChangedRev: 40,
  lastChangedAuthor: "alice",
  lastChangedTimeMs: 1_700_000_000_000,
  depth: "infinity",
  format: "1.15",
  isSwitched: false,
  isWcRoot: true,
  isExternal: false,
  error: null,
  formats: ["1.8", "1.15"],
};

const BRANCH_LAYOUT: SvnBranchLayout = {
  currentUrl: `${REPO_ROOT}/trunk`,
  repositoryRoot: REPO_ROOT,
  trunkUrl: `${REPO_ROOT}/trunk`,
  branchLocations: [`${REPO_ROOT}/branches`],
  branches: [
    {
      name: "feature-x",
      url: `${REPO_ROOT}/branches/feature-x`,
      kind: "branch",
      revision: 42,
      timeMs: 1_700_000_000_000,
    },
  ],
};

const COMPARE_ENTRIES: SvnBranchCompareEntry[] = [
  { path: "src/feature.rs", item: "added", props: "none", kind: "file" },
];

beforeEach(() => {
  useVcs.setState({
    available: true,
    root: WC_ROOT,
    roots: [WC_ROOT],
    kinds: { [WC_ROOT]: "subversion" },
    repo: WC_ROOT,
  });
  mocks.svnWorkingCopyInfo.mockResolvedValue({ status: "ok", data: [WC_INFO] });
  mocks.svnBranchLayout.mockResolvedValue({ status: "ok", data: BRANCH_LAYOUT });
  mocks.svnCompareWithUrl.mockResolvedValue({ status: "ok", data: COMPARE_ENTRIES });
  mocks.svnSwitchUrl.mockResolvedValue({ status: "ok", data: 43 });
  mocks.saveVcsSettingOrThrow.mockResolvedValue(undefined);
  mocks.executeAction.mockResolvedValue(undefined);
  mocks.refreshNow.mockResolvedValue(undefined);
  mocks.svnCleanup.mockResolvedValue(undefined);
  mocks.svnRelocate.mockResolvedValue(undefined);
  mocks.writeClipboardText.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("Subversion Working Copies tab, Branches, Compare, and Switch URL", () => {
  it("is a tab of the version control tool window when the project has a working copy", () => {
    const base = { modal: false, combine: false, logTabs: [], shelfCount: 0, stashCount: 0, tab: "log", noGit: true };
    expect(gitTabs(base).map((t) => t.id)).toEqual(["log", "console"]);
    expect(gitTabs({ ...base, workingCopies: true }).map((t) => t.id)).toEqual(["log", "console", "svnInfo"]);
  });

  it("saves per-root Subversion branch configuration and keeps dialog open on failure", async () => {
    const onClose = vi.fn();
    render(<SvnConfigureBranchesDialog repo={WC_ROOT} onClose={onClose} />);

    expect(await screen.findByDisplayValue(`${REPO_ROOT}/trunk`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New branch location URL"), {
      target: { value: `${REPO_ROOT}/custom-branches` },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    mocks.saveVcsSettingOrThrow.mockRejectedValueOnce(new Error("settings write failed"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(await screen.findByText("settings write failed")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    await waitFor(() => expect(mocks.saveVcsSettingOrThrow).toHaveBeenCalledTimes(2));
    expect(mocks.saveVcsSettingOrThrow).toHaveBeenLastCalledWith("vcs.svn.branchConfigurations", {
      [WC_ROOT]: {
        trunkUrl: `${REPO_ROOT}/trunk`,
        branchLocations: [`${REPO_ROOT}/branches`, `${REPO_ROOT}/tags`, `${REPO_ROOT}/custom-branches`],
      },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("compares selected path against branch counterpart and filters paths", async () => {
    render(<SvnCompareWithBranchDialog repo={WC_ROOT} path={`${WC_ROOT}/notes.txt`} onClose={() => {}} />);

    expect(await screen.findByText("notes.txt")).toBeTruthy();
    expect(await screen.findByDisplayValue(`${REPO_ROOT}/trunk`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Target URL"), {
      target: { value: `${REPO_ROOT}/branches/feature-x` },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    });

    expect(await screen.findByText("src/feature.rs")).toBeTruthy();
    expect(mocks.svnCompareWithUrl).toHaveBeenCalledWith(
      6100,
      WC_ROOT,
      `${REPO_ROOT}/branches/feature-x`,
      `${WC_ROOT}/notes.txt`,
    );
  });

  it("keeps switch dialog open on rejected URL and refreshes working copy cards on success", async () => {
    render(<SvnWorkingCopiesPanel />);
    expect(await screen.findByText(`${REPO_ROOT}/trunk`)).toBeTruthy();

    const onClose = vi.fn();
    render(<SvnSwitchUrlDialog repo={WC_ROOT} onClose={onClose} />);

    expect(await screen.findByDisplayValue(`${REPO_ROOT}/trunk`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("To URL"), {
      target: { value: `${REPO_ROOT}/branches/feature-x` },
    });
    fireEvent.change(screen.getByLabelText("Revision"), { target: { value: "42" } });
    fireEvent.click(screen.getByLabelText("Depth"));
    fireEvent.click(await screen.findByRole("option", { name: "Immediates (direct children)" }));
    fireEvent.click(screen.getByLabelText("Ignore ancestry"));

    mocks.svnSwitchUrl.mockResolvedValueOnce({ status: "error", error: { message: "URL does not exist" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    });
    expect(await screen.findByText("URL does not exist")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    mocks.svnWorkingCopyInfo.mockResolvedValueOnce({
      status: "ok",
      data: [{ ...WC_INFO, url: `${REPO_ROOT}/branches/feature-x`, revision: 43 }],
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    });

    await waitFor(() => expect(mocks.svnSwitchUrl).toHaveBeenCalledTimes(2));
    expect(mocks.svnSwitchUrl).toHaveBeenLastCalledWith(
      6100,
      WC_ROOT,
      `${REPO_ROOT}/branches/feature-x`,
      "42",
      "immediates",
      true,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(`${REPO_ROOT}/branches/feature-x`)).toBeTruthy();
    expect(screen.getByText("r43")).toBeTruthy();
  });
});
