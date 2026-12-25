import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ClassifiedReference, FileMatches, Location, RequestId, SearchQuery } from "@/platform/ipc";
import type { UsageSearch } from "./usages";

const show = vi.fn();
const hide = vi.fn();
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show, hide }),
  synchronizeDocumentIndexes: async () => true,
}));

const referenceResponse = vi.fn<() => Promise<ReferenceAnswer>>();
interface ReferenceAnswer {
  locations: Location[];
  incomplete: null;
  classified?: ClassifiedReference[];
  librariesSkipped?: boolean;
  librariesSearched?: boolean;
}
const lspReferences = vi.fn(async (..._args: unknown[]) => ({ status: "ok", data: null }));
const cancelRequest = vi.fn(async () => {});
const searchStart = vi.fn((_request: RequestId, _query: SearchQuery, channel: { onmessage: (ev: unknown) => void }) => {
  const textHits = _query.context === "any" ? anyHits : codeHits;
  for (const file of textHits) channel.onmessage({ type: "file", file });
  const matches = textHits.reduce((n, f) => n + f.matches.reduce((m, line) => m + line.ranges.length, 0), 0);
  channel.onmessage({
    type: "summary",
    summary: { files: textHits.length, matches, limitHit: false, cancelled: false, elapsedMs: 0 },
  });
  return new Promise<never>(() => {});
});
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: { ...actual.commands, lspReferences, cancelRequest, searchStart },
  };
});

let caret = { doc: 1, path: "/p/a.ts", line: 0, col: 0, word: "used" as string | null, view: null };
const openLocation = vi.fn(async (_path: string, _line: number, _col: number) => {});
const reportError = vi.fn();
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  caretContext: () => caret,
  caretSynced: async () => {},
  lspRequest: (request: () => unknown) => {
    void request();
    return referenceResponse();
  },
  readLinesAt: async () => new Map(),
  readManyFileLines: async () => new Map(),
  openLocation: (path: string, line: number, col: number) => openLocation(path, line, col),
  reportError: (e: unknown) => reportError(e),
  hint: () => {},
  withDocument: async (_path: string, fn: (doc: number) => Promise<unknown>) => fn(1),
}));

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

let anyHits: FileMatches[] = [];
let codeHits: FileMatches[] = [];

const { useProject } = await import("@/platform/project");
const { useProjectRoots } = await import("@/platform/projectRoots");
const { saveFindUsagesOptions, FIND_USAGES_OPTIONS_KEY } = await import("./findUsagesOptions");
const {
  resetUsages,
  findUsages,
  fetchUsages,
  activeUsageSearch,
  showUsagesPopup,
  useUsages,
  useUsagesOptions,
  useUsagesPopup,
  pinUsageTab,
} = await import("./usages");
const { FindUsagesSettingsOverlay, closeFindUsagesSettings, openFindUsagesSettings } =
  await import("./FindUsagesDialog");
const { useUsageAccessOptions, useUsageFileSets } = await import("./UsageAccessFilter");

const loc = (path: string, line: number, col: number, endCol = col + 4): Location => ({
  path,
  range: { start: { line, col }, end: { line, col: endCol } },
});
const answer = (locations: Location[], extra: Partial<ReferenceAnswer> = {}) => {
  referenceResponse.mockResolvedValueOnce({ locations, incomplete: null, ...extra });
};
const setOptions = (
  patch: Partial<{
    skipSingle: boolean;
    searchTextOccurrences: boolean;
    scope: "all" | "production" | "test" | "libraries";
  }>,
) => {
  saveFindUsagesOptions({
    skipSingle: false,
    searchTextOccurrences: false,
    scope: "all",
    ...patch,
  });
};
const tab = (id: number, patch: Partial<UsageSearch> = {}): UsageSearch => ({
  id,
  symbol: "old",
  loading: false,
  groups: [],
  error: null,
  note: null,
  rerun: null,
  ...patch,
});

beforeEach(() => {
  resetUsages();
  lspReferences.mockClear();
  searchStart.mockClear();
  cancelRequest.mockClear();
  openLocation.mockClear();
  reportError.mockClear();
  show.mockClear();
  hide.mockClear();
  referenceResponse.mockReset();
  referenceResponse.mockResolvedValue({ locations: [], incomplete: null });
  anyHits = [];
  codeHits = [];
  caret = { doc: 1, path: "/p/a.ts", line: 0, col: 0, word: "used", view: null };
  useUsagesOptions.setState({ preview: true, autoscroll: false, openInNewTab: false });
  useUsageFileSets.setState({}, true);
  useUsageAccessOptions.setState({ read: true, write: true, imports: true });
  useProject.setState({ project: null });
  useProjectRoots.setState({ root: null, detected: [], attached: [], linkedModules: [] });
  setOptions({});
  localStorage.removeItem(FIND_USAGES_OPTIONS_KEY);
});

afterEach(() => {
  act(closeFindUsagesSettings);
  resetUsages();
  localStorage.clear();
});

describe("Skip results tab with one usage", () => {
  it("keeps the tab for zero usages and does not navigate", async () => {
    setOptions({ skipSingle: true });
    answer([]);
    await findUsages();
    expect(openLocation).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
    expect(useUsages.getState().tabs).toHaveLength(1);
    expect(activeUsageSearch(useUsages.getState())).toMatchObject({ loading: false, groups: [] });
  });

  it("navigates to the only usage and removes the empty tool window tab", async () => {
    setOptions({ skipSingle: true });
    answer([loc("/p/b.rs", 1, 4)]);
    await findUsages();
    expect(openLocation).toHaveBeenCalledWith("/p/b.rs", 1, 4);
    expect(useUsages.getState().tabs).toEqual([]);
    expect(useUsages.getState().active).toBeNull();
    expect(hide).toHaveBeenCalledWith("usages", { removeFromStripe: true });
  });

  it("keeps the finished tab when several usages remain", async () => {
    setOptions({ skipSingle: true });
    answer([loc("/p/b.rs", 1, 4), loc("/p/b.rs", 3, 4)]);
    await findUsages();
    expect(openLocation).not.toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
    const current = activeUsageSearch(useUsages.getState())!;
    expect(current.loading).toBe(false);
    expect(current.groups[0]!.usages).toHaveLength(2);
  });

  it("counts only the usages left by the active file set", async () => {
    setOptions({ skipSingle: true, scope: "production" });
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "src/main/java", kind: "source", detectedFrom: null },
        { path: "src/test/java", kind: "test", detectedFrom: null },
      ],
    });
    answer([loc("/p/src/main/java/A.java", 1, 4), loc("/p/src/test/java/ATest.java", 1, 4)]);
    await findUsages();
    expect(openLocation).toHaveBeenCalledWith("/p/src/main/java/A.java", 1, 4);
    expect(useUsages.getState().tabs).toEqual([]);
    expect(hide).toHaveBeenCalledWith("usages", { removeFromStripe: true });
  });

  it("counts only the usages left by the active access filter", async () => {
    setOptions({ skipSingle: true });
    useUsageAccessOptions.setState({ read: true, write: false, imports: true });
    const read = loc("/p/A.java", 1, 4);
    const write = loc("/p/B.java", 1, 4);
    answer([read, write], { classified: [{ location: write, kind: "field", access: "write" }] });
    await findUsages();
    expect(openLocation).toHaveBeenCalledWith("/p/A.java", 1, 4);
    expect(useUsages.getState().tabs).toEqual([]);
  });

  it("never closes a pinned tab, whether it is the old one or the search itself", async () => {
    setOptions({ skipSingle: true });
    const old = tab(900, { pinned: true });
    useUsages.setState({ tabs: [old], active: 900 });
    answer([loc("/p/b.rs", 1, 4)]);
    await findUsages();
    expect(useUsages.getState().tabs).toEqual([old]);
    expect(useUsages.getState().active).toBe(900);
    expect(openLocation).toHaveBeenCalled();

    resetUsages();
    openLocation.mockClear();
    lspReferences.mockClear();
    let finish!: (value: ReferenceAnswer) => void;
    referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const pending = findUsages();
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    const id = useUsages.getState().active!;
    pinUsageTab(id, true);
    finish({ locations: [loc("/p/b.rs", 1, 4)], incomplete: null });
    await pending;
    expect(useUsages.getState().tabs).toHaveLength(1);
    expect(useUsages.getState().tabs[0]).toMatchObject({ id, pinned: true, loading: false });
    expect(openLocation).toHaveBeenCalledWith("/p/b.rs", 1, 4);
    expect(hide).not.toHaveBeenCalled();
  });

  it("restores an unpinned tab the search replaced, and keeps old tabs with Open results in new tab", async () => {
    setOptions({ skipSingle: true });
    const old = tab(900);
    useUsages.setState({ tabs: [old], active: 900 });
    answer([loc("/p/b.rs", 1, 4)]);
    await findUsages();
    expect(useUsages.getState().tabs).toEqual([old]);
    expect(useUsages.getState().active).toBe(900);
    expect(openLocation).toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();

    resetUsages();
    openLocation.mockClear();
    useUsages.setState({ tabs: [old], active: 900 });
    useUsagesOptions.setState({ preview: true, autoscroll: false, openInNewTab: true });
    answer([loc("/p/b.rs", 1, 4)]);
    await findUsages();
    expect(useUsages.getState().tabs).toEqual([old]);
    expect(useUsages.getState().active).toBe(900);
    expect(openLocation).toHaveBeenCalled();
    expect(hide).not.toHaveBeenCalled();
  });

  it("does not skip while results are loading or partial, and applies to rerun and widening", async () => {
    setOptions({ skipSingle: true });
    let finish!: (value: ReferenceAnswer) => void;
    referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const pending = findUsages();
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalled());
    const channel = lspReferences.mock.lastCall![6] as { onmessage: (ev: unknown) => void };
    channel.onmessage({ locations: [loc("/p/b.rs", 1, 4)], incomplete: null });
    await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.groups).toHaveLength(1));
    expect(openLocation).not.toHaveBeenCalled();
    expect(activeUsageSearch(useUsages.getState())!.loading).toBe(true);
    finish({ locations: [loc("/p/b.rs", 1, 4), loc("/p/b.rs", 2, 4)], incomplete: null });
    await pending;
    const first = activeUsageSearch(useUsages.getState())!;
    expect(first.loading).toBe(false);
    expect(openLocation).not.toHaveBeenCalled();

    answer([loc("/p/b.rs", 1, 4)]);
    first.rerun!();
    await vi.waitFor(() => expect(useUsages.getState().tabs).toHaveLength(0));
    expect(openLocation).toHaveBeenCalledWith("/p/b.rs", 1, 4);
    expect(hide).toHaveBeenCalled();

    resetUsages();
    openLocation.mockClear();
    hide.mockClear();
    answer([loc("/p/b.rs", 1, 4), loc("/p/b.rs", 2, 4)], { librariesSkipped: true });
    await findUsages();
    const widenedFrom = activeUsageSearch(useUsages.getState())!;
    expect(widenedFrom.scope).toBe("project");
    answer([loc("/p/b.rs", 1, 4)], { librariesSearched: true });
    widenedFrom.searchLibraries!();
    await vi.waitFor(() => expect(useUsages.getState().tabs).toHaveLength(0));
    expect((lspReferences.mock.lastCall as unknown[])[5]).toBe(true);
    expect(openLocation).toHaveBeenCalledWith("/p/b.rs", 1, 4);
    expect(hide).toHaveBeenCalled();
  });
});

describe("Find Usages scope", () => {
  it("searches Project and Libraries when the saved scope says so", async () => {
    setOptions({ scope: "libraries" });
    answer([loc("/p/b.rs", 1, 4)], { librariesSearched: true });
    await findUsages();
    expect((lspReferences.mock.lastCall as unknown[])[5]).toBe(true);
    expect(activeUsageSearch(useUsages.getState())!.scope).toBe("libraries");
  });
});

describe("Find Usages Settings…", () => {
  it("runs the search at the caret with the chosen options on Find", async () => {
    render(createElement(FindUsagesSettingsOverlay));
    act(() => openFindUsagesSettings());
    fireEvent.click(screen.getByRole("checkbox", { name: "Skip results tab with one usage" }));
    expect(lspReferences).not.toHaveBeenCalled();
    answer([loc("/p/b.rs", 1, 4)]);
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await vi.waitFor(() => expect(openLocation).toHaveBeenCalledWith("/p/b.rs", 1, 4));
  });

  it("searches again for the open Show Usages popup, also when only the options changed", async () => {
    answer([loc("/p/b.rs", 1, 4), loc("/p/b.rs", 2, 4)]);
    await showUsagesPopup();
    expect(useUsagesPopup.getState().open).toBe(true);
    render(createElement(FindUsagesSettingsOverlay));
    act(() => openFindUsagesSettings());
    fireEvent.click(screen.getByRole("checkbox", { name: "Search for text occurrences" }));
    answer([loc("/p/b.rs", 1, 4), loc("/p/b.rs", 2, 4)]);
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await vi.waitFor(() => expect(searchStart).toHaveBeenCalled());
    expect(lspReferences).toHaveBeenCalledTimes(2);
    expect(useUsages.getState().tabs).toEqual([]);
  });

  it("keeps Project and Libraries chosen the next time", () => {
    useProject.setState({ project: { root: "/p" } as never });
    setOptions({ scope: "libraries" });
    useUsageFileSets.setState({ "/p": "all" });
    render(createElement(FindUsagesSettingsOverlay));
    act(() => openFindUsagesSettings());
    expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project and Libraries");
  });
});

describe("Search for text occurrences", () => {
  it("adds text hits outside the code the server searched, dedupes references, and keeps line previews", async () => {
    setOptions({ searchTextOccurrences: true });
    answer([loc("/p/a.ts", 1, 4, 8)]);
    anyHits = [
      {
        path: "/p/a.ts",
        relPath: "a.ts",
        matches: [
          { line: 1, text: "    used();", ranges: [[4, 8]], textOffset: 0 },
          { line: 3, text: "// used()", ranges: [[3, 7]], textOffset: 0 },
        ],
      },
      {
        path: "/p/b.ts",
        relPath: "b.ts",
        matches: [{ line: 0, text: "used = 1;", ranges: [[0, 4]], textOffset: 0 }],
      },
      {
        path: "/p/notes.txt",
        relPath: "notes.txt",
        matches: [{ line: 0, text: "used here", ranges: [[0, 4]], textOffset: 0 }],
      },
    ];
    // The server answers for code: another `used` in b.ts is another symbol, or the declaration.
    codeHits = [{ ...anyHits[0]!, matches: anyHits[0]!.matches.slice(0, 1) }, ...anyHits.slice(1)];
    await findUsages();
    expect(searchStart).toHaveBeenCalledTimes(2);
    const [, query] = searchStart.mock.calls[0]!;
    expect(query).toMatchObject({
      pattern: "used",
      isRegex: false,
      caseSensitive: true,
      wholeWord: true,
      include: [],
      exclude: [],
      scope: { kind: "project" },
      context: "any",
    });
    const groups = activeUsageSearch(useUsages.getState())!.groups;
    expect(groups.map((g) => g.path)).toEqual(["/p/a.ts", "/p/notes.txt"]);
    expect(groups[0]!.usages.map((u) => [u.line, u.col, u.endCol, u.text])).toEqual([
      [1, 4, 8, "    used();"],
      [3, 3, 7, "// used()"],
    ]);
    expect(groups[1]!.usages.map((u) => [u.line, u.col, u.endCol, u.text])).toEqual([[0, 0, 4, "used here"]]);
  });

  it("does not start a text search when the option is off", async () => {
    setOptions({ searchTextOccurrences: false });
    answer([loc("/p/b.rs", 1, 4)]);
    await findUsages();
    expect(searchStart).not.toHaveBeenCalled();
  });

  it("cancels the text search request and reports cancellation", async () => {
    setOptions({ searchTextOccurrences: true });
    referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null });
    searchStart.mockImplementationOnce(() => new Promise<never>(() => {}));
    const controller = new AbortController();
    const pending = fetchUsages(
      { doc: 1, path: "/p/a.ts", line: 0, col: 0, word: "used", view: null },
      999999 as RequestId,
      undefined,
      false,
      controller.signal,
    );
    await vi.waitFor(() => expect(searchStart).toHaveBeenCalled());
    const textRequest = searchStart.mock.calls[0]![0];
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancelRequest).toHaveBeenCalledWith(textRequest);
  });
});
