import type { Commit } from "@/bindings";
import { getContext } from "@/platform/context";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  commits: [] as Commit[],
  /** Commits of one repository, when they differ from `commits`. */
  repoCommits: {} as Record<string, Commit[]>,
  details: vi.fn(),
  diff: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLog: (repo: string | null) => ok((repo && api.repoCommits[repo]) || api.commits),
      vcsLogRefs: () => ok({}),
      vcsBranches: () => ok([]),
      vcsTags: () => ok([]),
      vcsBranchInfo: () => ok({ upstream: null }),
      vcsConfigGet: () => ok(null),
      vcsCommitFiles: () => ok([{ path: "src/a.ts", kind: "modified", oldPath: null }]),
      vcsCommitsChanges: () =>
        ok([
          { path: "src/old.ts", kind: "modified", oldPath: null, before: "base", after: "tip" },
          { path: "src/other.ts", kind: "modified", oldPath: null, before: "base", after: "tip" },
        ]),
      vcsLogDetails: () => api.details(),
      vcsInvalidateLogSignatures: (...args: unknown[]) => api.invalidate(...args),
      vcsLogDetailsBatch: async (_repo: string, ids: string[]) => ({
        status: "ok",
        data: await Promise.all(ids.map(async (id) => (await api.details(id)).data)),
      }),
      vcsDiffRevisions: (...args: unknown[]) => api.diff(...args),
    },
  };
});

import { LogView } from "../GitLog";
import { LogScope } from "../LogScope";
import { CommitDetails } from "../log/CommitDetails";
import { CommitMessage } from "../log/CommitMessage";
import { viewOptionsMenu } from "../log/FilterBar";
import { DEFAULT_LOG_OPTIONS, useLogOptions } from "../logOptions";
import { emptyFilters, openLogTab, reloadLog, selectGitTab, useGitLog } from "../logStore";
import * as logPresentation from "../logPresentation";
import { commitKey } from "../multiRoot";
import { useVcs } from "../store";

const c = (id: string, parents: string[] = [], refs: string[] = []): Commit => ({
  id,
  shortId: id,
  parents,
  refs,
  author: "Author",
  email: "a@example.com",
  summary: id,
  message: id,
  timeMs: 0,
});

beforeEach(() => {
  api.invalidate.mockReset().mockResolvedValue({ status: "ok", data: null });
  api.commits = [c("tip", ["middle"], ["HEAD"]), c("middle", ["base"]), c("base")];
  api.repoCommits = {};
  api.details.mockReset().mockResolvedValue({
    status: "ok",
    data: {
      message: "tip\n\nFull body loaded on demand",
      containingBranches: ["main"],
      signature: "G",
      signer: "Author",
      key: "key",
      fingerprint: "fingerprint",
    },
  });
  api.diff.mockReset().mockResolvedValue({
    status: "ok",
    data: [
      { path: "src/a.ts", kind: "modified", oldPath: null, before: "p1", after: "merge" },
      { path: "elsewhere/b.ts", kind: "renamed", oldPath: "src/b.ts", before: "p1", after: "merge" },
      { path: "unrelated/c.ts", kind: "added", oldPath: null, before: null, after: "merge" },
    ],
  });
  useVcs.setState({
    root: "/repo",
    repo: "/repo",
    roots: ["/repo"],
    available: true,
    branchesLoaded: true,
    branches: [],
    branch: { head: "main", headCommit: "tip", upstream: null, ahead: 0, behind: 0, operation: null },
  });
  useGitLog.setState({
    shownLog: "log",
    tab: "log",
    logTabs: [],
    commits: [],
    filters: emptyFilters(),
    selection: [],
    selected: null,
    done: false,
    branchScope: "/repo",
    generation: useGitLog.getState().generation + 1,
  });
  useLogOptions.setState({ ...DEFAULT_LOG_OPTIONS, showBranches: false, showDetails: false });
});

afterEach(async () => {
  hideContextMenu();
  api.commits = [];
  await reloadLog();
});

describe("log controls", () => {
  it("leaves the Commits list with one Tab, past the graph controls", async () => {
    api.commits = Array.from({ length: 25 }, (_, i) => c(`c${i}`, i < 24 ? [`c${i + 1}`] : []));
    render(
      <>
        <LogView />
        <button type="button">After</button>
      </>,
    );
    const list = await screen.findByRole("listbox", { name: "Commits" });
    await waitFor(() =>
      expect(within(list).getAllByRole("button", { name: /branch|fragment/ }).length).toBeGreaterThan(0),
    );
    list.focus();
    await userEvent.tab();
    expect(list.contains(document.activeElement)).toBe(false);
  });

  it("keeps a pending text edit with its original view when focus changes before the debounce", async () => {
    const other = openLogTab("log", "Other");
    selectGitTab("log");
    render(
      <>
        <LogScope id="log">
          <LogView />
        </LogScope>
        <LogScope id={other}>
          <LogView />
        </LogScope>
      </>,
    );
    const [main, second] = screen.getAllByRole("textbox", { name: "Filter by message" });
    fireEvent.change(main!, { target: { value: "pending" } });
    fireEvent.pointerDown(second!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(useGitLog.getState().shownLog).toBe(other);
    expect(useGitLog.getState().filters.text).toBe("");
    fireEvent.pointerDown(main!);
    await waitFor(() => expect(useGitLog.getState().filters.text).toBe("pending"));
  });

  it("expands a single collapsed fragment from its node without changing the global option", async () => {
    useLogOptions.setState({ collapseLinear: true });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(2));
    const tip = within(list).getAllByRole("option")[0]!;
    fireEvent.click(within(tip).getByRole("button", { name: "Collapse or expand this branch" }));
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(3));
    expect(useLogOptions.getState().collapseLinear).toBe(true);
  });

  it("gives the commit keys back when the focused list is removed", async () => {
    const { unmount } = render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    act(() => list.focus());
    expect(getContext().vcsLogCommitsFocus).toBe(true);
    unmount();
    expect(getContext().vcsLogCommitsFocus).toBe(false);
  });

  it("keeps the selected middle commit visible under collapse and supports speed search", async () => {
    useLogOptions.setState({ collapseLinear: true });
    useGitLog.setState({ selected: "/repo\0middle", selection: ["/repo\0middle"] });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(3));
    fireEvent.keyDown(list, { key: "b" });
    expect(useGitLog.getState().selected).toBe("/repo\0base");
    expect(screen.getByRole("status")).toHaveTextContent("b");
  });

  it("lays the graph out again only for the options that shape it", async () => {
    const present = vi.spyOn(logPresentation, "presentLogGraph");
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(3));
    const laidOut = () => present.mock.calls.length;
    const before = laidOut();

    act(() => useLogOptions.setState({ showAuthor: false, columnWidths: { author: 200 } }));
    expect(laidOut()).toBe(before);

    act(() => useLogOptions.setState({ longEdges: true }));
    expect(laidOut()).toBe(before + 1);

    act(() => useGitLog.setState({ commits: [...useGitLog.getState().commits, c("older")] }));
    expect(laidOut()).toBe(before + 2);
  });

  it("hides the column headers unless View Options shows them", async () => {
    render(<LogView />);
    await screen.findByRole("listbox", { name: "Commits" });
    expect(screen.queryByRole("separator", { name: "Resize Author column" })).toBeNull();
  });

  it("resizes and reorders columns using the keyboard", async () => {
    useLogOptions.setState({ showColumnHeaders: true });
    render(<LogView />);
    const author = await screen.findByRole("separator", { name: "Resize Author column" });
    fireEvent.keyDown(author, { key: "ArrowLeft" });
    expect(useLogOptions.getState().columnWidths.author).toBe(140);
    fireEvent.keyDown(author, { key: "ArrowRight", altKey: true });
    expect(useLogOptions.getState().columnOrder).toEqual(["subject", "date", "author", "hash"]);
  });

  it.each([{ order: [] }, { order: ["date"] }, { order: ["unknown", "date", "author", "date"] }])(
    "restores an older column order safely: $order",
    async ({ order }) => {
      useLogOptions.setState({ showColumnHeaders: true, columnOrder: order });
      render(<LogView />);
      await screen.findByRole("separator", { name: "Resize Author column" });
      const expected = order.includes("date") ? ["subject", "date", "author"] : ["subject", "author", "date"];
      expect(
        [...document.querySelectorAll<HTMLElement>("[data-log-column]")].map((el) => el.dataset.logColumn),
      ).toEqual(expected);
      const author = screen.getByRole("separator", { name: "Resize Author column" });
      fireEvent.keyDown(author, { key: "ArrowLeft", altKey: true });
      expect(useLogOptions.getState().columnOrder).not.toContain(undefined);
    },
  );

  it("Commit's left divider is header-only, resizes its left neighbour, and is inert when first", async () => {
    // Commit leads by default: its left divider exists but cannot be dragged.
    useLogOptions.setState({ showColumnHeaders: true, columnOrder: ["author", "date"] });
    render(<LogView />);
    const commitBorder = await screen.findByRole("separator", { name: "Commit column border" });
    expect(commitBorder.tabIndex).toBe(-1);
    expect(useLogOptions.getState().columnWidths.author).toBeUndefined();

    // Data rows have no Commit divider.
    expect(document.querySelector('[role="option"] [class*="colSubject"] [class*="columnResize"]')).toBeNull();
  });

  it("dragging Commit's divider grows the column to its left and shrinks Commit", async () => {
    // Put Hash before Commit so the divider has a left neighbour to resize.
    // subject must be listed explicitly after hash, else columnSequence puts it first.
    useLogOptions.setState({
      showColumnHeaders: true,
      showHash: true,
      columnOrder: ["hash", "subject", "author", "date"],
    });
    render(<LogView />);
    const handle = await screen.findByRole("separator", { name: "Resize Commit column" });
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = () => true;
    handle.releasePointerCapture = vi.fn();
    // Drag left: the divider follows the pointer, so the left neighbour (Hash)
    // shrinks and Commit (flex) grows. Default Hash width is 72 -> 42.
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 70 });
    fireEvent.pointerUp(handle, { pointerId: 7, clientX: 70 });
    expect(useLogOptions.getState().columnWidths.hash).toBe(42); // 72 - 30
  });

  it("dragging the first column's divider resizes the Repository column", async () => {
    useVcs.setState({ roots: ["/repo", "/other"] });
    useLogOptions.setState({ showColumnHeaders: true, showRepository: true, showRootNames: true });
    render(<LogView />);
    // Commit is first by default; with Repository on its left its divider is live.
    const handle = await screen.findByRole("separator", { name: "Resize Commit column" });
    handle.setPointerCapture = vi.fn();
    handle.hasPointerCapture = () => true;
    handle.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 140 });
    fireEvent.pointerUp(handle, { pointerId: 7, clientX: 140 });
    expect(useLogOptions.getState().columnWidths.repository).toBe(140); // 100 + 40
    expect(screen.getByText("Repository").style.width).toBe("140px");
  });

  it("hides column dividers by default and shows them via the option", async () => {
    useLogOptions.setState({ showColumnHeaders: true, showColumnDividers: false });
    const { rerender } = render(<LogView />);
    await screen.findByRole("separator", { name: "Resize Author column" });
    const sep = screen.getByRole("separator", { name: "Resize Author column" });
    // Hit strip and cursor stay active, but no rule is painted by default.
    expect(sep.className).toMatch(/columnResize/);
    expect(sep.closest('[class*="showDividers"]')).toBeNull();
    act(() => useLogOptions.setState({ showColumnDividers: true }));
    rerender(<LogView />);
    expect(
      screen.getByRole("separator", { name: "Resize Author column" }).closest('[class*="showDividers"]'),
    ).not.toBeNull();
  });

  it("hides a column from the header context menu", async () => {
    useLogOptions.setState({ showColumnHeaders: true });
    render(
      <>
        <LogView />
        <ContextMenuHost />
      </>,
    );
    const author = document.querySelector<HTMLElement>('[data-log-column="author"]')!;
    fireEvent.contextMenu(author, { bubbles: true, clientX: 10, clientY: 10 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide Column" }));
    expect(useLogOptions.getState().showAuthor).toBe(false);
  });

  it.each([
    ["first column", ["author", "subject", "date"]],
    ["first shown column, after a hidden one", ["hash", "author", "subject", "date"]],
  ])("without headers, a row strip of the %s resizes the Repository column", async (_, columnOrder) => {
    useVcs.setState({ roots: ["/repo", "/other"] });
    const tip = { ...c("tip"), repo: "/repo" };
    api.commits = [tip];
    useLogOptions.setState({ showRepository: true, showRootNames: true, showHash: false, columnOrder });
    render(<LogView />);
    const rows = await within(screen.getByRole("listbox", { name: "Commits" })).findAllByRole("option");
    const strip = rows[0]!.querySelector<HTMLElement>('[class*="columnResize"]')!;
    strip.setPointerCapture = vi.fn();
    strip.hasPointerCapture = () => true;
    strip.releasePointerCapture = vi.fn();
    // Author is first and Repository is on its left: the pair trades width.
    fireEvent.pointerDown(strip, { button: 0, pointerId: 9, clientX: 100 });
    fireEvent.pointerMove(strip, { pointerId: 9, clientX: 130 });
    fireEvent.pointerUp(strip, { pointerId: 9, clientX: 130 });
    expect(useLogOptions.getState().columnWidths.repository).toBe(130);
    expect(rows[0]!.querySelector<HTMLElement>('[class*="colRepository"]')!.style.width).toBe("130px");
  });

  it("fits the Repository column to the longest repository name until it is dragged", async () => {
    // The test canvas measures 8px a character; the name's insets add 8px.
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/billing-service-platform"] });
    useLogOptions.setState({ showColumnHeaders: true, showRepository: true, showRootNames: true });
    render(<LogView />);
    const header = await screen.findByText("Repository");
    expect(header.style.width).toBe(`${"billing-service-platform".length * 8 + 8}px`);
    act(() => useVcs.setState({ roots: ["/p/api", "/p/web"] }));
    expect(screen.getByText("Repository").style.width).toBe("100px");
    act(() => useVcs.setState({ roots: ["/p/api", `/p/${"x".repeat(60)}`] }));
    expect(screen.getByText("Repository").style.width).toBe("300px");
    act(() => useLogOptions.setState({ columnWidths: { repository: 120 } }));
    expect(screen.getByText("Repository").style.width).toBe("120px");
  });

  it("fits the Repository column again when the UI font size changes", async () => {
    const context = document.createElement("canvas").getContext("2d")!;
    // Measure in proportion to the font size, so a new `--fs-ui` gives a new width.
    const measure = vi
      .spyOn(context, "measureText")
      .mockImplementation((text: string) => ({ width: text.length * parseFloat(context.font) }) as TextMetrics);
    document.documentElement.style.setProperty("--fs-ui", "8px");
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const styleObservers = () =>
      observe.mock.calls.filter(
        ([target, init]) => target === document.documentElement && init?.attributeFilter?.includes("style"),
      ).length;
    try {
      useVcs.setState({ root: "/p", roots: ["/p/api", "/p/billing-service-platform"] });
      api.commits = [c("a"), c("b"), c("c")].map((commit) => ({ ...commit, repo: "/p/api" }));
      useLogOptions.setState({ showColumnHeaders: true, showRepository: true, showRootNames: true });
      render(<LogView />);
      const header = await screen.findByText("Repository");
      const cells = () =>
        within(screen.getByRole("listbox", { name: "Commits" }))
          .getAllByRole("option")
          .map((row) => row.querySelector<HTMLElement>('[class*="colRepository"]')!.style.width);
      expect(header.style.width).toBe(`${"billing-service-platform".length * 8 + 8}px`);
      await waitFor(() => expect(cells().length).toBeGreaterThan(1));
      expect(new Set(cells())).toEqual(new Set([header.style.width]));
      // The header and every row share one observer.
      expect(styleObservers()).toBe(1);
      act(() => document.documentElement.style.setProperty("--fs-ui", "10px"));
      const wide = `${"billing-service-platform".length * 10 + 8}px`;
      await waitFor(() => expect(screen.getByText("Repository").style.width).toBe(wide));
      expect(new Set(cells())).toEqual(new Set([wide]));
    } finally {
      document.documentElement.style.removeProperty("--fs-ui");
      observe.mockRestore();
      measure.mockRestore();
    }
  });

  it("shows each commit's repository colour in the Repository column", async () => {
    useVcs.setState({ roots: ["/repo", "/other"] });
    const tip = { ...c("tip"), repo: "/other" };
    api.commits = [tip];
    useLogOptions.setState({ showRepository: true });
    render(<LogView />);
    const rows = await within(screen.getByRole("listbox", { name: "Commits" })).findAllByRole("option");
    const cells = rows.map((row) => row.querySelector<HTMLElement>('[class*="colRepository"]')!);
    const root = (cell: HTMLElement) => cell.title.split("\n")[0];
    expect(
      cells.map((cell) => [
        root(cell),
        cell.querySelector<HTMLElement>('[class*="rootStripe"]')?.style.getPropertyValue("--root-color"),
      ]),
    ).toEqual(cells.map((cell) => [root(cell), `var(--repo-color-${root(cell) === "/repo" ? 1 : 2})`]));
    expect(cells.map(root)).toContain("/other");
  });

  it("offers Root Names first in View Options when the log shows several repositories", () => {
    const labels = () =>
      viewOptionsMenu(useLogOptions.getState()).map((item) => ("label" in item ? item.label : undefined));
    useVcs.setState({ roots: ["/repo"] });
    expect(labels()).not.toContain("Root Names");
    useVcs.setState({ roots: ["/repo", "/other"] });
    expect(labels().slice(0, 2)).toEqual(["Show", "Root Names"]);
  });

  it("shows only a fixed-width repository stripe until Root Names is on, like IDEA", async () => {
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/web"] });
    // Newest first: three commits of api, then one of web.
    const at = (id: string, timeMs: number) => ({ ...c(id), timeMs });
    api.repoCommits = { "/p/api": [at("a", 4), at("b", 3), at("c", 2)], "/p/web": [at("d", 1)] };
    useLogOptions.setState({ showRepository: true, showRootNames: false });
    render(<LogView />);
    const list = screen.getByRole("listbox", { name: "Commits" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(4));
    const cells = () =>
      within(list)
        .getAllByRole("option")
        .map((row) => row.querySelector<HTMLElement>('[class*="colRepository"]')!);
    const segments = () =>
      cells().map((cell) => cell.querySelector<HTMLElement>('[class*="rootStripe"]')!.dataset.segment);
    // One stripe per run of commits from a repository, without names or a resizable divider.
    expect(segments()).toEqual(["start", "middle", "end", "single"]);
    expect(cells().map((cell) => [cell.style.width, cell.textContent])).toEqual(Array(4).fill(["10px", ""]));
    expect(list.querySelector('[class*="colSubject"] > [class*="columnResize"]')).toBeNull();
    expect(cells()[0]!.title).toBe("/p/api\nClick to expand");

    // A click on the stripe shows the names without selecting the commit; the first row of each run names it.
    fireEvent.mouseDown(cells()[1]!, { button: 0 });
    fireEvent.click(cells()[1]!);
    expect(useLogOptions.getState().showRootNames).toBe(true);
    expect(useGitLog.getState().selected).toBeNull();
    await waitFor(() => expect(cells().map((cell) => cell.textContent)).toEqual(["api", "", "", "web"]));
    expect(cells()[0]!.style.width).toBe("100px");
    expect(cells()[0]!.title).toBe("/p/api\nClick to collapse");
    fireEvent.click(cells()[0]!);
    expect(useLogOptions.getState().showRootNames).toBe(false);
  });

  it("without headers, a row strip on a leading Commit cell resizes the Repository column", async () => {
    useVcs.setState({ roots: ["/repo", "/other"] });
    const tip = { ...c("tip"), repo: "/repo" };
    api.commits = [tip];
    // Defaults: headers hidden, Commit first.
    useLogOptions.setState({ showRepository: true, showRootNames: true });
    render(<LogView />);
    const rows = await within(screen.getByRole("listbox", { name: "Commits" })).findAllByRole("option");
    const strip = rows[0]!.querySelector<HTMLElement>('[class*="colSubject"] > [class*="columnResize"]')!;
    strip.setPointerCapture = vi.fn();
    strip.hasPointerCapture = () => true;
    strip.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(strip, { button: 0, pointerId: 9, clientX: 100 });
    fireEvent.pointerMove(strip, { pointerId: 9, clientX: 130 });
    fireEvent.pointerUp(strip, { pointerId: 9, clientX: 130 });
    expect(useLogOptions.getState().columnWidths.repository).toBe(130);
    // The strip swallows the press, so the row is not selected.
    expect(useGitLog.getState().selected).toBeNull();
  });

  it("exposes a full-height column divider on data rows", async () => {
    useLogOptions.setState({ showColumnHeaders: true });
    render(<LogView />);
    await screen.findByRole("separator", { name: "Resize Author column" });
    const header = screen.getByRole("separator", { name: "Resize Author column" });
    expect(header.className).toMatch(/columnResize/);
    // Data rows carry the same strips so the divider — and its visible rule —
    // spans the whole table height, not just the header.
    const rowStrips = [...document.querySelectorAll<HTMLElement>('[role="option"] [class*="columnResize"]')];
    expect(rowStrips.length).toBeGreaterThan(0);
    for (const strip of rowStrips) {
      expect(strip.getAttribute("aria-hidden")).toBe("true");
      expect(strip.className).toMatch(/columnResize/);
    }
  });

  it("resizes from a data-row strip and auto-fits on double-click", async () => {
    useLogOptions.setState({ showColumnHeaders: true });
    render(<LogView />);
    await screen.findByRole("separator", { name: "Resize Author column" });
    const rows = within(screen.getByRole("listbox", { name: "Commits" })).getAllByRole("option");
    const rowStrip = rows[0]!.querySelector<HTMLElement>('[class*="columnResize"]')!;
    const release = vi.fn();
    rowStrip.setPointerCapture = vi.fn();
    rowStrip.hasPointerCapture = () => true;
    rowStrip.releasePointerCapture = release;
    // The strip is on the column's left edge: drag left -> wider.
    fireEvent.pointerDown(rowStrip, { button: 0, pointerId: 5, clientX: 40 });
    fireEvent.pointerMove(rowStrip, { pointerId: 5, clientX: 10 });
    fireEvent.pointerUp(rowStrip, { pointerId: 5, clientX: 10 });
    const resized = useLogOptions.getState().columnWidths.author;
    expect(resized).toBe(160);
    expect(release).toHaveBeenCalledWith(5);

    // Double-clicking the header divider drops the custom width so the column auto-fits.
    const header = screen.getByRole("separator", { name: "Resize Author column" });
    fireEvent.doubleClick(header);
    expect(useLogOptions.getState().columnWidths.author).toBeUndefined();
  });

  it("a divider resizes only the two adjacent columns, not the whole table", async () => {
    // Signature sits between Author and Date. Dragging the Date divider must
    // widen Date and narrow Signature only — Author and Commit stay put.
    useLogOptions.setState({
      showColumnHeaders: true,
      showSignature: true,
      showDate: true,
      columnOrder: ["author", "signature", "date"],
    });
    render(<LogView />);
    const date = await screen.findByRole("separator", { name: "Resize Date column" });
    date.setPointerCapture = vi.fn();
    date.hasPointerCapture = () => true;
    date.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(date, { button: 0, pointerId: 6, clientX: 100 });
    fireEvent.pointerMove(date, { pointerId: 6, clientX: 60 });
    fireEvent.pointerUp(date, { pointerId: 6, clientX: 60 });
    const widths = useLogOptions.getState().columnWidths;
    expect(widths.date).toBe(196); // 156 + 40
    expect(widths.signature).toBe(60); // 100 - 40
    expect(widths.author).toBeUndefined(); // untouched
    expect(widths.subject).toBeUndefined(); // flexible column untouched
  });

  it("keeps pointer resizing separate from reordering and releases its capture on blur", async () => {
    useLogOptions.setState({ showColumnHeaders: true });
    render(<LogView />);
    const author = await screen.findByRole("separator", { name: "Resize Author column" });
    const release = vi.fn();
    author.setPointerCapture = vi.fn();
    author.hasPointerCapture = () => true;
    author.releasePointerCapture = release;
    fireEvent.pointerDown(author, { button: 0, pointerId: 1, clientX: 40 });
    fireEvent.pointerMove(author, { pointerId: 1, clientX: 10 });
    expect(useLogOptions.getState().columnWidths.author).toBe(160);
    fireEvent.blur(window);
    expect(release).toHaveBeenCalledWith(1);
    fireEvent.pointerMove(author, { pointerId: 1, clientX: 100 });
    expect(useLogOptions.getState().columnWidths.author).toBe(160);
    expect(useLogOptions.getState().columnOrder).toEqual(DEFAULT_LOG_OPTIONS.columnOrder);
  });

  it.each(["Escape", "outside", "blur", "pointercancel", "lostpointercapture"])(
    "cancels header dragging on %s",
    async (reason) => {
      useLogOptions.setState({ showColumnHeaders: true, columnOrder: ["subject", "author", "date"] });
      render(<LogView />);
      await screen.findByRole("separator", { name: "Resize Author column" });
      const author = document.querySelector<HTMLElement>('[data-log-column="author"]')!;
      const date = document.querySelector<HTMLElement>('[data-log-column="date"]')!;
      const hit = vi.fn((): Element | null => date);
      const original = document.elementFromPoint;
      document.elementFromPoint = hit;
      const release = vi.fn();
      author.setPointerCapture = vi.fn();
      author.hasPointerCapture = () => true;
      author.releasePointerCapture = release;
      try {
        fireEvent.pointerDown(author, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
        fireEvent.pointerMove(author, { pointerId: 1, clientX: 100, clientY: 10 });
        fireEvent.pointerMove(author, { pointerId: 1, clientX: 110, clientY: 10 });
        if (reason === "Escape") fireEvent.keyDown(window, { key: "Escape" });
        else if (reason === "blur") fireEvent.blur(window);
        else if (reason === "outside") hit.mockReturnValue(null);
        else fireEvent(author, new PointerEvent(reason, { bubbles: true, pointerId: 1 }));
        fireEvent.pointerUp(author, { pointerId: 1, clientX: 110, clientY: 10 });
        expect(useLogOptions.getState().columnOrder).toEqual(["subject", "author", "date"]);
        if (reason !== "lostpointercapture") expect(release).toHaveBeenCalledWith(1);
      } finally {
        document.elementFromPoint = original;
      }
    },
  );

  it("moves the commit cell and graph together, persists order, and keeps hidden columns", async () => {
    useLogOptions.setState({ showColumnHeaders: true, columnOrder: ["subject", "hash", "author", "unknown", "date"] });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    const subject = document.querySelector<HTMLElement>('[data-log-column="subject"]')!;
    const date = document.querySelector<HTMLElement>('[data-log-column="date"]')!;
    const original = document.elementFromPoint;
    document.elementFromPoint = () => date;
    try {
      fireEvent.pointerDown(subject, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(subject, { pointerId: 1, clientX: 12, clientY: 10 });
      fireEvent.pointerUp(subject, { pointerId: 1, clientX: 12, clientY: 10 });
      expect(useLogOptions.getState().columnOrder[0]).toBe("subject");
      fireEvent.pointerDown(subject, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(subject, { pointerId: 1, clientX: 100, clientY: 10 });
      fireEvent.pointerUp(subject, { pointerId: 1, clientX: 100, clientY: 10 });
    } finally {
      document.elementFromPoint = original;
    }
    expect(useLogOptions.getState().columnOrder).toEqual(["hash", "author", "unknown", "date", "subject"]);
    expect(JSON.parse(localStorage.getItem("openidea.vcs.logOptions")!).columnOrder).toEqual(
      useLogOptions.getState().columnOrder,
    );
    const row = within(list).getAllByRole("option")[0]!;
    expect(row.lastElementChild).toContainElement(within(row).getByLabelText("Commit graph"));
    expect(row.firstElementChild).toHaveTextContent("Author");
    act(() => useLogOptions.setState({ showHash: true }));
    expect([...document.querySelectorAll<HTMLElement>("[data-log-column]")].map((el) => el.dataset.logColumn)).toEqual([
      "hash",
      "author",
      "date",
      "subject",
    ]);
    const hash = screen.getByRole("separator", { name: "Resize Hash column" });
    fireEvent.keyDown(hash, { key: "ArrowLeft", altKey: true });
    expect(useLogOptions.getState().columnOrder).toEqual(["hash", "author", "unknown", "date", "subject"]);
    fireEvent.keyDown(list, { key: "b" });
    expect(useGitLog.getState().selected).toBe("/repo\0base");
  });
});

describe("commit details", () => {
  it("checks visible signatures again when the log is refreshed", async () => {
    api.commits = [c("refresh-signature")];
    let signature = "E";
    api.details.mockImplementation(async () => ({
      status: "ok",
      data: { containingBranches: [], signature, signer: "", fingerprint: "" },
    }));
    api.invalidate.mockImplementation(async () => {
      signature = "G";
      return { status: "ok", data: null };
    });
    useLogOptions.setState({ showSignature: true });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    expect(await within(list).findByRole("img", { name: "Could not verify" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await within(list).findByRole("img", { name: "Verified" })).toBeVisible();
    expect(api.invalidate).toHaveBeenCalledExactlyOnceWith("/repo");
  });

  it("shows verification icons with signer details and leaves unsigned rows empty", async () => {
    api.commits = [c("verified-tip", ["unsigned-parent"]), c("unsigned-parent")];
    api.details.mockImplementation(async (id: string) => ({
      status: "ok",
      data: {
        containingBranches: [],
        signature: id === "verified-tip" ? "G" : "N",
        signer: id === "verified-tip" ? "Test Signer" : "",
        fingerprint: id === "verified-tip" ? "test-fingerprint" : "",
      },
    }));
    useLogOptions.setState({ showSignature: true });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    const verified = await within(list).findByRole("img", { name: "Verified" });
    expect(verified.parentElement).toHaveAttribute(
      "title",
      "Verified\nSigned by Test Signer\nKey fingerprint test-fingerprint",
    );
    expect(within(list).queryByText("Unsigned")).not.toBeInTheDocument();
  });

  it("loads a full body, containing branches, and signature only when details are visible", async () => {
    useGitLog.setState({ selected: "/repo\0tip", selection: ["/repo\0tip"] });
    render(<LogView />);
    await screen.findByRole("listbox", { name: "Commits" });
    expect(api.details).not.toHaveBeenCalled();
    await act(async () => {
      useLogOptions.setState({ showDetails: true });
    });
    expect(await screen.findByText("Full body loaded on demand")).toBeInTheDocument();
    expect(screen.getByText(/Signature.*Verified/)).toBeInTheDocument();
  });

  it("lists each containing branch on its own line and folds a long list", async () => {
    const branches = ["main", "release/1.0", "release/1.1", "release/1.2", "feature/a", "feature/b", "hotfix/c"];
    api.details.mockResolvedValue({
      status: "ok",
      data: { message: "tip", containingBranches: branches, signature: "N", signer: "", key: "", fingerprint: "" },
    });
    const tip = { ...c("many-branches"), repo: "/repo" };
    render(<CommitMessage commit={tip} />);
    const order = [...branches].sort((a, b) => a.localeCompare(b));
    const first = await screen.findByRole("button", { name: order[0] });
    const shown = order.slice(0, 5).map((name) => screen.getByRole("button", { name }));
    expect(new Set(shown.map((button) => button.parentElement)).size).toBe(5);
    for (const button of shown) {
      expect(button.parentElement?.textContent).toBe(button.textContent);
      expect(getComputedStyle(button.parentElement!).display).toBe("block");
    }
    expect(screen.queryByRole("button", { name: "release/1.1" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show all" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.parentElement).toHaveTextContent("Containing branches (7)");
    toggle.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "release/1.1" })).toBeInTheDocument();
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAccessibleName("Show less");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.tab();
    expect(first).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(toggle).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "release/1.1" })).toBeNull();
  });

  it("keeps the selection when the row tooltip's controls are clicked or typed into", async () => {
    const branches = ["main", "b1", "b2", "b3", "b4", "b5", "b6"];
    api.details.mockImplementation(async () => ({
      status: "ok",
      data: { message: "m", containingBranches: branches, signature: "N", signer: "", key: "", fingerprint: "" },
    }));
    api.commits = [c("tooltip-tip", ["tooltip-middle"]), c("tooltip-middle")];
    useGitLog.setState({ selected: "/repo\0tooltip-tip", selection: ["/repo\0tooltip-tip"] });
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    list.focus();
    fireEvent.pointerMove(within(list).getByText("tooltip-middle").parentElement!);
    const tooltip = await screen.findByRole("tooltip", {}, { timeout: 3000 });
    const toggle = await within(tooltip).findByRole("button", { name: "Show all" });
    fireEvent.mouseDown(toggle, { button: 0 });
    fireEvent.mouseDown(within(tooltip).getByRole("button", { name: "tooltip-middle" }), { button: 0 });
    toggle.focus();
    await userEvent.keyboard("a ");
    expect(useGitLog.getState().selection).toEqual(["/repo\0tooltip-tip"]);
    expect(toggle).toHaveAccessibleName("Show less");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(list).toHaveFocus();
  });

  it("names the commit's repository in the message only when the log spans repositories", async () => {
    useVcs.setState({ root: "/p", roots: ["/p/api", "/p/web"] });
    const inApi = { ...c("tip"), repo: "/p/api" };
    const view = render(<CommitMessage commit={inApi} />);
    expect(await screen.findByText("Repository: api")).toBeInTheDocument();
    view.unmount();
    useVcs.setState({ root: "/repo", roots: ["/repo"] });
    const onlyRepo = { ...c("tip"), repo: "/repo" };
    render(<CommitMessage commit={onlyRepo} />);
    expect(screen.queryByText(/Repository:/)).toBeNull();
  });

  it("drops the row's plain tooltips while its hover card is open", async () => {
    api.commits = [c("hover-tip", ["middle"], ["main"]), c("middle")];
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    const subject = within(list).getByText("hover-tip").parentElement!;
    // The card shows the summary whole, so the plain ellipsis tooltip is opted out.
    expect(subject).toHaveAttribute("data-no-tooltip");
    const chip = within(list).getByText("main").parentElement!;
    expect(chip).toHaveAttribute("title", "main");
    fireEvent.pointerMove(subject);
    await screen.findByRole("tooltip", {}, { timeout: 3000 });
    expect(chip).not.toHaveAttribute("title");
  });

  it("keeps the row's hover card while the pointer crosses the gap to it", async () => {
    api.commits = [c("hover-path", ["middle"]), c("middle")];
    render(<LogView />);
    const list = await screen.findByRole("listbox", { name: "Commits" });
    const subject = within(list).getByText("hover-path").parentElement!;
    fireEvent.pointerMove(subject, { clientX: 150, clientY: 110 });
    const tip = await screen.findByRole("tooltip", {}, { timeout: 3000 });
    const rect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(subject, "getBoundingClientRect").mockReturnValue(rect(100, 100, 200, 20));
    vi.spyOn(tip, "getBoundingClientRect").mockReturnValue(rect(100, 124, 420, 100));
    // Leaving the subject into the offset gap keeps the card open well past the leave delay.
    fireEvent.pointerOut(subject, { relatedTarget: document.body, clientX: 150, clientY: 122 });
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(screen.getByRole("tooltip")).toBe(tip);
    // The card is wider than the subject. Moving sideways onto the row leaves both.
    fireEvent.pointerMove(document.body, { clientX: 400, clientY: 110 });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  it("keeps the file when both selected history commits predate its rename", async () => {
    const commits = [c("tip", ["middle"]), c("middle", ["base"])].map((revision) => ({
      ...revision,
      repo: "/repo",
      historyPath: "src/old.ts",
    }));
    useGitLog.setState({
      commits,
      selected: commitKey(commits[0]!),
      selection: commits.map(commitKey),
      filters: { ...emptyFilters(), path: "/repo/src/new.ts" },
    });
    useLogOptions.setState({ showOnlyAffected: true });
    render(<CommitDetails commits={commits} />);
    expect(await screen.findByText("old.ts")).toBeInTheDocument();
    expect(screen.queryByText("other.ts")).toBeNull();
  });

  it("compares real merge parents and retains renamed files under affected-path filtering", async () => {
    const merge = { ...c("merge", ["p1", "p2"]), repo: "/repo", graphParents: ["filtered-base"] };
    useGitLog.setState({
      commits: [merge],
      selected: commitKey(merge),
      selection: [commitKey(merge)],
      filters: { ...emptyFilters(), paths: ["/repo/src"] },
    });
    useLogOptions.setState({ changesFromParents: true, showOnlyAffected: true });
    render(
      <>
        <CommitDetails commits={[merge]} />
        <ContextMenuHost />
      </>,
    );
    // The merge's own two changes, then each parent's two under "Changes to <parent>".
    expect(await screen.findByText("6 files")).toBeInTheDocument();
    expect(api.diff).toHaveBeenCalledWith("/repo", "p1", "merge");
    expect(screen.getByText("Changes to p1")).toBeInTheDocument();
    expect(screen.getByText("Changes to p2")).toBeInTheDocument();
    expect(screen.queryByText("c.ts")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All Parents" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Parent 2: p2" }));
    await waitFor(() => expect(api.diff).toHaveBeenLastCalledWith("/repo", "p2", "merge"));
    expect(await screen.findByText("4 files")).toBeInTheDocument();
    expect(screen.queryByText("Changes to p1")).toBeNull();
    expect(screen.getByText("Changes to p2")).toBeInTheDocument();
  });

  it("lists a merge's own changes above each parent's, like IDEA's Show Changes to Parents", async () => {
    const merge = { ...c("merge", ["p1", "p2"]), repo: "/repo" };
    const p2 = { ...c("p2", ["base"]), repo: "/repo", summary: "fix: pricing" };
    api.diff.mockImplementation(async (_repo: string, from: string) => ({
      status: "ok",
      data:
        from === "p1"
          ? [
              { path: "app/Posts.php", kind: "modified", oldPath: null, before: "p1", after: "merge" },
              { path: "config/pricing.php", kind: "modified", oldPath: null, before: "p1", after: "merge" },
            ]
          : [{ path: "app/Posts.php", kind: "modified", oldPath: null, before: "p2", after: "merge" }],
    }));
    useGitLog.setState({ commits: [merge, p2], selected: commitKey(merge), selection: [commitKey(merge)] });
    useLogOptions.setState({ changesFromParents: false, showOnlyAffected: false });
    const view = render(<CommitDetails commits={[merge, p2]} />);
    // Off: only the merge's own change.
    expect(await screen.findByText("Posts.php")).toBeInTheDocument();
    expect(screen.queryByText("pricing.php")).toBeNull();
    expect(screen.queryByText(/^Changes to/)).toBeNull();
    view.unmount();

    useLogOptions.setState({ changesFromParents: true });
    render(<CommitDetails commits={[merge, p2]} />);
    expect(await screen.findByText("4 files")).toBeInTheDocument();
    const rows = screen.getAllByRole("treeitem").map((r) => r.textContent ?? "");
    const at = (text: string) => rows.findIndex((r) => r.includes(text));
    expect(at("Posts.php")).toBeLessThan(at("Changes to p1"));
    expect(at("Changes to p1")).toBeLessThan(at("Changes to p2 fix: pricing"));
  });

  it("says a merge without changes of its own has no merge conflicts", async () => {
    const merge = { ...c("merge", ["p1", "p2"]), repo: "/repo" };
    api.diff.mockImplementation(async (_repo: string, from: string) => ({
      status: "ok",
      data: [{ path: `${from}.ts`, kind: "modified", oldPath: null, before: from, after: "merge" }],
    }));
    useGitLog.setState({ commits: [merge], selected: commitKey(merge), selection: [commitKey(merge)] });
    useLogOptions.setState({ changesFromParents: true, showOnlyAffected: false });
    render(<CommitDetails commits={[merge]} />);
    expect(await screen.findByText("No merge conflicts")).toBeInTheDocument();
    expect(screen.getByText("2 files")).toBeInTheDocument();
  });
});
