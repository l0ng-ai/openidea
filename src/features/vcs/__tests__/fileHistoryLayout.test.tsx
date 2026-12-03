import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  kind: "file" as "file" | "dir",
  commit: {
    id: "tip",
    shortId: "tip",
    parents: [] as string[],
    refs: [] as string[],
    author: "Author",
    email: "a@example.com",
    summary: "tip",
    message: "tip",
    timeMs: 0,
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      fsEntryKind: () => ok(api.kind),
      vcsLog: () => ok([api.commit]),
      vcsLogRefs: () => ok({}),
      vcsBranches: () => ok([]),
      vcsTags: () => ok([]),
      vcsBranchInfo: () => ok({ upstream: null }),
      vcsConfigGet: () => ok(null),
      vcsCommitFiles: () => ok([{ path: "main.go", kind: "modified", oldPath: null }]),
      vcsLogDetails: () => ok({ message: "tip", containingBranches: ["main"] }),
      vcsDiffNumstat: () => ok([]),
    },
  };
});

import { LogView } from "../GitLog";
import { LogScope } from "../LogScope";
import { DEFAULT_LOG_OPTIONS, type LogOptions, useLogOptions } from "../logOptions";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

const TAB = "history:/repo/main.go";

async function openHistory(target: string) {
  useGitLog.setState({
    shownLog: TAB,
    tab: TAB,
    logTabs: [{ id: TAB, kind: "history", target, repo: "/repo" }],
    commits: [{ ...api.commit, repo: "/repo" }],
    done: true,
    filters: { ...emptyFilters(), path: target },
    selection: ["/repo\0tip"],
    selected: "/repo\0tip",
    loading: false,
    generation: useGitLog.getState().generation + 1,
  });
  render(
    <LogScope id={TAB}>
      <LogView />
    </LogScope>,
  );
  const list = await screen.findByRole("listbox", { name: "Commits" });
  await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(1));
}

/** The group a panel sits in and that group's orientation (`aria-orientation` of its separators). */
function splitAround(panelId: string) {
  const panel = document.querySelector(`[data-panel][id="${panelId}"]`);
  const group = panel?.parentElement;
  const handle = [...(group?.children ?? [])].find((el) => el.getAttribute("role") === "separator");
  return { group, panel, orientation: handle?.getAttribute("aria-orientation") };
}

beforeEach(() => {
  api.kind = "file";
  localStorage.clear();
  useVcs.setState({
    root: "/repo",
    repo: "/repo",
    roots: ["/repo"],
    available: true,
    branchesLoaded: true,
    branches: [],
    branch: { head: "main", headCommit: "tip", upstream: null, ahead: 0, behind: 0, operation: null },
  });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showBranches: false, showDetails: true });
});

afterEach(() => {
  useGitLog.setState({ shownLog: "log", tab: "log", logTabs: [], commits: [], selection: [], selected: null });
});

describe("file history layout", () => {
  it("puts the commit details to the right of the revisions, like the repository log", async () => {
    await openHistory("/repo/main.go");
    await waitFor(() => expect(splitAround("revisions").panel).toBeTruthy());
    const outer = splitAround("revisions");
    // A vertical separator divides side-by-side panels.
    expect(outer.orientation).toBe("vertical");
    const children = [...outer.group!.children].filter((el) => el.hasAttribute("data-panel"));
    expect(children.map((el) => el.id)).toEqual(["revisions", "details"]);
  });

  it("stacks the changed files above the commit message inside the details", async () => {
    await openHistory("/repo/main.go");
    await waitFor(() => expect(splitAround("files").panel).toBeTruthy());
    const inner = splitAround("files");
    expect(inner.orientation).toBe("horizontal");
    const panels = [...inner.group!.children].filter((el) => el.hasAttribute("data-panel")).map((el) => el.id);
    expect(panels).toEqual(["files", "message"]);
  });

  it("keeps directory history on the repository log layout", async () => {
    api.kind = "dir";
    await openHistory("/repo/src");
    await waitFor(() => expect(splitAround("commits").panel).toBeTruthy());
    expect(document.querySelector('[data-panel][id="revisions"]')).toBeNull();
    expect(splitAround("commits").orientation).toBe("vertical");
  });

  it("leaves only the revisions when details are hidden", async () => {
    useLogOptions.setState({ showDetails: false });
    await openHistory("/repo/main.go");
    await waitFor(() => expect(splitAround("revisions").panel).toBeTruthy());
    expect(document.querySelector('[data-panel][id="details"]')).toBeNull();
  });

  it("restores the sizes the user saved for the file history split", async () => {
    localStorage.setItem("openidea.vcs.fileHistorySplit.details", JSON.stringify({ revisions: 40, details: 60 }));
    await openHistory("/repo/main.go");
    await waitFor(() => expect(splitAround("details").panel).toBeTruthy());
    const details = document.querySelector('[data-panel][id="details"]') as HTMLElement;
    await waitFor(() => expect(details.style.flexGrow).toBe("60"));
  });

  it.each<[LogOptions["diffLocation"], string | null]>([
    ["bottom", "horizontal"],
    ["right", "vertical"],
    ["editor", null],
  ])("keeps the diff preview %s inside the details", async (location, orientation) => {
    useLogOptions.setState({ diffLocation: location, diffPreview: true });
    await openHistory("/repo/main.go");
    await waitFor(() => expect(splitAround("files").panel).toBeTruthy());
    const preview = document.querySelector('[data-panel][id="preview"]');
    if (orientation === null) expect(preview).toBeNull();
    else {
      expect(preview).toBeTruthy();
      expect(splitAround("preview").orientation).toBe(orientation);
      // The preview stays inside the details pane on the right.
      expect(document.querySelector('[data-panel][id="details"]')!.contains(preview)).toBe(true);
    }
  });
});
