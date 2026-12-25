import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { deferred } from "@/test/deferred";
import { registerAction } from "@/platform/actions";
import { clearContext, getContext, setContext, type ContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { projectKey } from "@/platform/search";
import type { SearchablePlugin } from "@/workbench/contributions";
import type { SeDeps } from "../everywhere/controller";

const defaultFindFiles: SeDeps["findFiles"] = async (q) =>
  q ? [{ path: "/p/src/OrderController.kt", relPath: "src/OrderController.kt", score: 1, indices: [4, 5, 6] }] : [];
let findFiles = defaultFindFiles;
let findSymbols: SeDeps["findSymbols"] = async () => [];
let workspaceSymbols: SeDeps["workspaceSymbols"] = undefined;
let settings: NonNullable<SeDeps["settings"]> = async () => [];
const textSearch = vi.fn<SeDeps["searchText"]>(async () => {});
const fakeDeps = (): SeDeps => ({
  findFiles: (...args) => findFiles(...args),
  findSymbols: (...args) => findSymbols(...args),
  ...(workspaceSymbols ? { workspaceSymbols } : {}),
  settings: () => settings(),
  categories: () => contributions.searchCategories(),
  searchText: (...args) => textSearch(...args),
  cancel: () => {},
  nextRequestId: () => 1,
  actions: () => [...(globalThis as unknown as { __actions: () => [] }).__actions()],
  isEnabled: () => true,
  recentFiles: async () => ["/p/README.md"],
  recentActions: () => [],
  root: () => "/p",
  now: () => 0,
});

vi.mock("../common/open", async (orig) => ({
  ...(await orig<typeof import("../common/open")>()),
  openLocation: vi.fn(async () => {}),
}));

const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/platform/clipboard", async (orig) => ({
  ...(await orig<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));

vi.mock("../everywhere/deps", async (orig) => {
  const { ipcDeps } = await orig<typeof import("../everywhere/deps")>();
  return {
    ipcDeps: (ctx: ContextKeys) => ({ ...fakeDeps(), isEnabled: ipcDeps(ctx).isEnabled }),
    loadLanguages: async () => [
      { id: "kotlin", name: "Kotlin", extensions: ["kt"] },
      { id: "markdown", name: "Markdown", extensions: ["md"] },
      { id: "plaintext", name: "Plain Text", extensions: ["txt"] },
      { id: "cmake", name: "CMake", extensions: ["cmake"], filenames: ["CMakeLists.txt"] },
      { id: "gomod", name: "Go Module", extensions: [], filenames: ["go.mod"] },
    ],
  };
});
vi.mock("../find/windowStore", async (orig) => ({
  ...(await orig<typeof import("../find/windowStore")>()),
  ipcFindDeps: () => ({
    validate: async () => {},
    start: async (_id: number, _q: unknown, onFile: (f: unknown) => void) => {
      onFile({
        path: "/p/a.kt",
        relPath: "a.kt",
        matches: [{ line: 2, text: "val order = 1", ranges: [[4, 9]], textOffset: 0 }],
      });
      return null;
    },
    cancel: () => {},
    nextRequestId: () => 1,
  }),
}));

const contributions = await import("@/workbench/contributions");
const { commands, emitLocalIdeEvent } = await import("@/platform/ipc");
const { ContextMenuHost } = await import("@/ui");
const { RecentPopupsOverlay, RECENT_FILES_SIZE_KEY } = await import("../recent/RecentPopups");
const { cycleSwitcher, showRecentPopup, hideRecentPopup, useRecentPopup } = await import("../recent/store");
const { openLocation } = await import("../common/open");
const { usePlatform } = await import("@/platform/platformInfo");
const { allActions } = await import("@/platform/actions");
(globalThis as unknown as { __actions: typeof allActions }).__actions = allActions;
const { SearchEverywhereOverlay } = await import("../everywhere/SearchEverywhere");
const {
  showSearchEverywhere,
  hideSearchEverywhere,
  setIncludeNonProject,
  setSearchEverywherePreview,
  useSearchEverywhere,
  pushSearchHistory,
  searchHistory,
} = await import("../everywhere/store");
const { FindInFilesOverlay } = await import("../find/FindInFiles");
const { TEXT_SEARCH_OPTIONS_KEY, loadTextSearchOptions, showFindPopup, hideFindPopup, useFindPopup } =
  await import("../find/store");
const { defaultPreset, useKeymap } = await import("@/platform/keymap");
const { resetLibrarySourceOrigins, useLibrarySourceOrigins } = await import("@/platform/libraryOrigin");

const tick = () => act(() => new Promise((r) => setTimeout(r, 100)));

beforeEach(() => {
  findFiles = defaultFindFiles;
  findSymbols = async () => [];
  workspaceSymbols = undefined;
  settings = async () => [];
  resetLibrarySourceOrigins();
  textSearch.mockClear();
  useFindPopup.setState({ caseSensitive: false, wholeWord: false, isRegex: false });
  localStorage.removeItem(TEXT_SEARCH_OPTIONS_KEY);
  localStorage.removeItem(RECENT_FILES_SIZE_KEY);
  localStorage.removeItem("openidea.search.everywhereSize.v1");
  vi.mocked(openLocation).mockClear();
});

afterEach(() => {
  act(() => {
    contributions.provideSearchPlugins(null);
    hideSearchEverywhere();
    hideFindPopup();
    hideRecentPopup();
  });
});

describe("Search Everywhere dialog", () => {
  it("shows recent files for an empty query, then flat results; Enter runs an action", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "test.order", title: "Order Pizza", category: "Test", run });
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all"));
    await tick();
    expect(screen.getByText("Recent Files")).toBeInTheDocument();
    expect(within(document.getElementById("se-results")!).getByText("README.md")).toBeInTheDocument();

    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "ord" } });
    await tick();
    const results = within(document.getElementById("se-results")!);
    expect(results.queryByText("Files")).toBeNull();
    // All mixes sources by relevance: the shorter prefix hit (the action) leads.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByText("src/OrderController.kt")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(useSearchEverywhere.getState().open).toBe(false);
    expect(run).toHaveBeenCalled();
    dispose();
  });

  it("copies the result of an arithmetic query on Enter, without waiting for the other sources", async () => {
    findFiles = () => new Promise(() => {});
    writeClipboardText.mockClear();
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all"));
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "6 * 7" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(writeClipboardText).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(writeClipboardText.mock.calls).toEqual([["42"]]));
    expect(useSearchEverywhere.getState().open).toBe(false);
    expect(searchHistory("all")[0]).toBe("6 * 7");
  });

  it("passes the Text tab's query to Find in Files as typed, port included", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "find.inPath", title: "Find in Files", run });
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("text", { query: "http://localhost:8080" }));
    await tick();
    fireEvent.keyDown(screen.getByLabelText("Search query"), { key: "Enter", metaKey: true, ctrlKey: true });
    await tick();
    expect(run.mock.calls[0]![0].arg).toEqual({ query: "http://localhost:8080", projectAndLibraries: false });
    dispose();
  });

  it("cleans malformed persisted Text matching options", () => {
    localStorage.setItem(
      TEXT_SEARCH_OPTIONS_KEY,
      JSON.stringify({ caseSensitive: true, wholeWord: "true", isRegex: 1 }),
    );
    expect(loadTextSearchOptions()).toEqual({ caseSensitive: true, wholeWord: false, isRegex: false });
    localStorage.setItem(TEXT_SEARCH_OPTIONS_KEY, "not json");
    expect(loadTextSearchOptions()).toEqual({ caseSensitive: false, wholeWord: false, isRegex: false });
  });

  it("does not auto-widen Text on no project hits and requires explicit Project and Libraries", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("text", { query: "library-only-needle" }));
    await tick();
    const dialog = screen.getByRole("dialog", { name: "Search Everywhere" });
    expect(useSearchEverywhere.getState().includeNonProject).toBe(false);
    expect(textSearch.mock.calls.every(([, q]) => q.scope.kind === "project")).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Search scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Project and Libraries" }));
    await tick();
    expect(useSearchEverywhere.getState().includeNonProject).toBe(true);
    expect(textSearch.mock.calls.at(-1)![1].scope).toEqual({ kind: "projectAndLibraries" });
  });

  it("shares Text match buttons, Alt mnemonics and persistence with Find in Files", async () => {
    render(
      <>
        <SearchEverywhereOverlay />
        <FindInFilesOverlay />
      </>,
    );
    act(() => showSearchEverywhere("text", { query: "needle" }));
    await tick();
    const dialog = screen.getByRole("dialog", { name: "Search Everywhere" });
    const input = within(dialog).getByRole("combobox", { name: "Search query" });
    const optionButton = (name: string) => within(dialog).getByRole("button", { name });
    for (const name of ["Match Case", "Words", "Regex"]) {
      expect(optionButton(name)).toHaveAttribute("aria-pressed", "false");
    }

    const searches = textSearch.mock.calls.length;
    fireEvent.click(optionButton("Match Case"));
    expect(textSearch.mock.calls.length).toBeGreaterThan(searches);
    expect(textSearch.mock.calls.at(-1)![1]).toMatchObject({
      pattern: "needle",
      caseSensitive: true,
      wholeWord: false,
      isRegex: false,
    });
    expect(optionButton("Match Case")).toHaveAttribute("aria-pressed", "true");

    expect(fireEvent.keyDown(input, { key: "c", code: "KeyC", altKey: true })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "w", code: "KeyW", altKey: true })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "x", code: "KeyX", altKey: true })).toBe(false);
    expect(useFindPopup.getState()).toMatchObject({ caseSensitive: false, wholeWord: true, isRegex: true });
    expect(optionButton("Match Case")).toHaveAttribute("aria-pressed", "false");
    expect(optionButton("Words")).toHaveAttribute("aria-pressed", "true");
    expect(optionButton("Regex")).toHaveAttribute("aria-pressed", "true");
    expect(textSearch.mock.calls.at(-1)![1]).toMatchObject({ caseSensitive: false, wholeWord: true, isRegex: true });
    expect(JSON.parse(localStorage.getItem(TEXT_SEARCH_OPTIONS_KEY)!)).toEqual({
      caseSensitive: false,
      wholeWord: true,
      isRegex: true,
    });

    act(() => {
      hideSearchEverywhere();
      showFindPopup(false, { query: "needle" });
    });
    await tick();
    const findDialog = screen.getByRole("dialog", { name: "Find in Files" });
    const findButton = (name: string) => within(findDialog).getByRole("button", { name });
    expect(findButton("Match Case")).toHaveAttribute("aria-pressed", "false");
    expect(findButton("Words")).toHaveAttribute("aria-pressed", "true");
    expect(findButton("Regex")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(findButton("Match Case"));
    fireEvent.click(findButton("Words"));
    fireEvent.click(findButton("Regex"));
    expect(useFindPopup.getState()).toMatchObject({ caseSensitive: true, wholeWord: false, isRegex: false });
    expect(JSON.parse(localStorage.getItem(TEXT_SEARCH_OPTIONS_KEY)!)).toEqual({
      caseSensitive: true,
      wholeWord: false,
      isRegex: false,
    });

    act(() => {
      hideFindPopup();
      showSearchEverywhere("text", { query: "needle" });
    });
    await tick();
    const reopened = screen.getByRole("dialog", { name: "Search Everywhere" });
    expect(within(reopened).getByRole("button", { name: "Match Case" })).toHaveAttribute("aria-pressed", "true");
    expect(within(reopened).getByRole("button", { name: "Words" })).toHaveAttribute("aria-pressed", "false");
    expect(within(reopened).getByRole("button", { name: "Regex" })).toHaveAttribute("aria-pressed", "false");
  });

  it("refreshes the current file query after index invalidation finishes", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("files", { query: "order" }));
    await tick();
    expect(document.getElementById("se-results")!.textContent).toContain("OrderController");
    findFiles = async () => [];
    act(() => emitLocalIdeEvent({ type: "indexState", indexing: false, files: 0, symbols: 0 }));
    await tick();
    expect(document.getElementById("se-results")!.textContent).not.toContain("OrderController");
  });

  it("the preview toggle is remembered", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all"));
    await tick();
    const toggle = screen.getByRole("button", { name: "Preview" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(useSearchEverywhere.getState().preview).toBe(true);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("openidea.search.everywherePreview.v1")).toBe("true");
    fireEvent.click(toggle);
    expect(useSearchEverywhere.getState().preview).toBe(false);
  });

  it("/ lists scope commands; picking one or typing '/files q' switches the tab", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "/fi" } });
    await tick();
    expect(within(document.getElementById("se-results")!).getByText("/files")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useSearchEverywhere.getState()).toMatchObject({ tab: "files", query: "", open: true });

    fireEvent.change(input, { target: { value: "/text order" } });
    expect(useSearchEverywhere.getState()).toMatchObject({ tab: "text", query: "order" });
  });

  it("⌥↑ / ⌥↓ browse the tab's search history and restore the draft", async () => {
    localStorage.removeItem(projectKey("openidea.search.everywhereHistory.v1"));
    pushSearchHistory("all", "older");
    pushSearchHistory("all", "newer");
    pushSearchHistory("files", "other tab");
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "draft" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    const key = (k: string) => fireEvent.keyDown(input, { key: k, altKey: true });
    key("ArrowUp");
    expect(useSearchEverywhere.getState().query).toBe("newer");
    key("ArrowUp");
    key("ArrowUp");
    expect(useSearchEverywhere.getState().query).toBe("older");
    key("ArrowDown");
    key("ArrowDown");
    expect(useSearchEverywhere.getState().query).toBe("draft");
    expect(searchHistory("all")).toEqual(["newer", "older"]);
  });

  it("keeps each project's Search Everywhere history apart (#5758)", () => {
    const before = useProject.getState().project;
    const open = (root: string) => useProject.setState({ project: { root, name: "p", isGit: false } as never });
    try {
      open("/work/a");
      pushSearchHistory("all", "FooService");
      open("/work/b");
      expect(searchHistory("all")).toEqual([]);
      open("/work/a");
      expect(searchHistory("all")).toEqual(["FooService"]);
    } finally {
      useProject.setState({ project: before });
    }
  });

  it("⇥ cycles scopes and repeating the scope action toggles non-project items", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all"));
    await tick();
    const input = screen.getByLabelText("Search query");
    fireEvent.keyDown(input, { key: "Tab" });
    expect(useSearchEverywhere.getState().tab).toBe("classes");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(useSearchEverywhere.getState().tab).toBe("text");
    // Double Shift on another tab switches to All, keeping the query; on All it toggles the scope.
    fireEvent.change(input, { target: { value: "kept" } });
    act(() => showSearchEverywhere("all", { query: "selection" }));
    expect(useSearchEverywhere.getState()).toMatchObject({ tab: "all", query: "kept", includeNonProject: false });
    act(() => showSearchEverywhere("all"));
    expect(useSearchEverywhere.getState().includeNonProject).toBe(true);
  });

  it("labels the Actions tab's checkbox and assigns a shortcut with ⌥↵", async () => {
    const assign = vi.fn();
    const disposers = [
      registerAction({ id: "test.pizza", title: "Order Pizza", category: "Test", run: () => {} }),
      registerAction({ id: "settings.assignShortcut", title: "Assign", hidden: true, run: ({ arg }) => assign(arg) }),
    ];
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("actions", { query: "order pizza" }));
    await tick();
    expect(screen.getByLabelText("Include disabled actions")).toBeInTheDocument();
    expect(screen.queryByLabelText("Include non-project items")).toBeNull();
    fireEvent.keyDown(screen.getByLabelText("Search query"), { key: "Enter", altKey: true });
    await tick();
    expect(assign).toHaveBeenCalledWith("test.pizza");
    expect(useSearchEverywhere.getState().open).toBe(false);
    disposers.forEach((d) => d());
  });

  it("hides unavailable commands until requested and uses the editor's captured context for available ones", async () => {
    const unavailable = vi.fn();
    const available = vi.fn();
    const disposers = [
      registerAction({
        id: "test.cellNull",
        title: "Set Test Cell NULL",
        when: "testEditorFocus",
        enabled: () => false,
        run: unavailable,
      }),
      registerAction({
        id: "test.cellDefault",
        title: "Set Test Cell Default",
        when: "testEditorFocus",
        enabled: ({ ctx }) => ctx.testEditorFocus === true && !ctx.popupOpen,
        run: available,
      }),
    ];
    try {
      render(
        <>
          <button
            onFocus={() => setContext("testEditorFocus", true)}
            onBlur={() => setContext("testEditorFocus", false)}
          >
            Test editor
          </button>
          <SearchEverywhereOverlay />
        </>,
      );
      act(() => screen.getByRole("button", { name: "Test editor" }).focus());
      act(() => showSearchEverywhere("actions", { query: "Set Test Cell NULL" }));
      await tick();
      expect(getContext().testEditorFocus).toBe(false);
      const checkbox = screen.getByLabelText("Include disabled actions");
      const input = screen.getByLabelText("Search query");
      const nullAction = () => screen.queryByRole("option", { name: /Set Test Cell NULL/ });
      expect(checkbox).not.toBeChecked();
      expect(nullAction()).toBeNull();
      expect(screen.getByText("Nothing found", { exact: true })).toBeInTheDocument();

      fireEvent.click(checkbox);
      await tick();
      expect(checkbox).toBeChecked();
      expect(nullAction()?.querySelector('[aria-disabled="true"]')).toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(unavailable).not.toHaveBeenCalled();
      expect(useSearchEverywhere.getState().open).toBe(true);

      fireEvent.click(checkbox);
      await tick();
      expect(nullAction()).toBeNull();
      fireEvent.change(input, { target: { value: "Set Test Cell Default" } });
      await tick();
      const action = screen.getByRole("option", { name: /Set Test Cell Default/ });
      expect(action.querySelector('[aria-disabled="true"]')).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      await tick();
      expect(available).toHaveBeenCalledOnce();
      expect(useSearchEverywhere.getState().open).toBe(false);
    } finally {
      disposers.forEach((dispose) => dispose());
      clearContext("testEditorFocus");
    }
  });

  it("filters Files by file type from the funnel, remembering the choice", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("files", { query: "order" }));
    await tick();
    expect(document.getElementById("se-results")!.textContent).toContain("OrderController");
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await tick();
    fireEvent.click(screen.getByLabelText("Kotlin"));
    await tick();
    expect(useSearchEverywhere.getState().filters.files.languages).toEqual(["kotlin"]);
    expect(JSON.parse(localStorage.getItem("openidea.search.everywhereFilters.v1")!).files.languages).toEqual([
      "kotlin",
    ]);
    expect(document.getElementById("se-results")!.textContent).not.toContain("OrderController");
    act(() =>
      useSearchEverywhere.setState({
        filters: { ...useSearchEverywhere.getState().filters, files: { languages: [] } },
      }),
    );
  });

  it("filters Files recognised by their name, and by the project's File Types", async () => {
    const settings = useProject.getState().settings;
    findFiles = async () =>
      ["CMakeLists.txt", "go.mod", "notes.txt", "order.txt"].map((name) => ({
        path: `/p/${name}`,
        relPath: name,
        score: 1,
        indices: [],
      }));
    const results = () => document.getElementById("se-results")!.textContent;
    useProject.setState({ settings: { files: { fileTypes: { cmake: { patterns: ["notes.txt"] } } } } as never });
    try {
      render(<SearchEverywhereOverlay />);
      act(() => showSearchEverywhere("files", { query: "o" }));
      await tick();
      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      await tick();
      fireEvent.click(screen.getByLabelText("CMake"));
      await tick();
      expect(results()).not.toContain("CMakeLists.txt");
      fireEvent.click(screen.getByLabelText("Go Module"));
      await tick();
      expect(results()).not.toContain("go.mod");
      expect(results()).not.toContain("notes.txt");
      expect(results()).toContain("order.txt");
      act(() => useProject.setState({ settings: { files: {} } as never }));
      await tick();
      expect(results()).toContain("notes.txt");
    } finally {
      act(() => {
        useProject.setState({ settings });
        useSearchEverywhere.setState({
          filters: { ...useSearchEverywhere.getState().filters, files: { languages: [] } },
        });
      });
    }
  });

  it("searches everywhere when nothing is found in the project", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("symbols", { query: "zzz" }));
    await tick();
    expect(useSearchEverywhere.getState()).toMatchObject({ includeNonProject: true, notFound: "zzz" });
    // A query that no longer contains the not-found one narrows back to the project.
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "other" } });
    expect(useSearchEverywhere.getState()).toMatchObject({ includeNonProject: false, notFound: null });
  });
});

const duplicateFiles: Awaited<ReturnType<SeDeps["findFiles"]>> = ["one", "two", "three"].map((dir) => ({
  path: `/p/${dir}/index.ts`,
  relPath: `${dir}/index.ts`,
  score: 1,
  indices: [0, 1, 2, 3, 4],
}));
const resultOptions = () => within(document.getElementById("se-results")!).getAllByRole("option");
const selectedOptions = () => resultOptions().filter((r) => r.getAttribute("aria-selected") === "true");
async function showDuplicateFiles() {
  findFiles = async () => duplicateFiles;
  render(<SearchEverywhereOverlay />);
  act(() => showSearchEverywhere("files", { query: "index" }));
  await tick();
  return screen.getByLabelText("Search query");
}
function clickOption(index: number, modifiers = {}) {
  const row = resultOptions()[index]!;
  fireEvent.mouseDown(row, modifiers);
  fireEvent.click(row, modifiers);
}

describe("Search Everywhere streaming results", () => {
  it("opens the first visible file on Enter while workspace symbols are pending", async () => {
    workspaceSymbols = () => new Promise(() => {});
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "" }));
    const input = screen.getByLabelText("Search query");
    fireEvent.change(input, { target: { value: "OrderController" } });
    await tick();
    expect(selectedOptions()[0]).toHaveTextContent("OrderController.kt");
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/src/OrderController.kt", null, { side: false });
  });

  it("waits when the visible file still belongs to the previous query", async () => {
    const next = deferred<Awaited<ReturnType<typeof findFiles>>>();
    const input = await showDuplicateFiles();
    findFiles = () => next.promise;
    fireEvent.change(input, { target: { value: "Order" } });
    await tick();
    expect(selectedOptions()[0]).toHaveTextContent("index.ts");
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(openLocation).not.toHaveBeenCalled();
    await act(async () => next.resolve(await defaultFindFiles("Order", 1)));
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/src/OrderController.kt", null, { side: false });
  });

  it("keeps the keyboard selection when a better match arrives above it", async () => {
    const late = deferred<Awaited<ReturnType<typeof settings>>>();
    settings = () => late.promise;
    findFiles = async () => duplicateFiles;
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "index" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedOptions()).toEqual([resultOptions()[1]]);
    await act(async () => late.resolve([{ pageId: "editor", title: "Index", path: ["Editor"] }]));
    expect(selectedOptions()).toEqual([resultOptions()[2]]);
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/two/index.ts", null, { side: false });
  });
});

describe("Search Everywhere result actions", () => {
  it.each(["keyboard", "right click"] as const)("selects a file in the Project view from the %s menu", async (how) => {
    const run = vi.fn();
    const project = useProject.getState().project;
    useProject.setState({ project: { root: "/p", name: "p", isGit: false } as never });
    const dispose = registerAction({
      id: "navigate.selectInProjectView",
      title: "Select in Project View",
      run: ({ arg }) => run(arg),
    });
    try {
      render(
        <>
          <SearchEverywhereOverlay />
          <ContextMenuHost />
        </>,
      );
      act(() => showSearchEverywhere("files", { query: "order" }));
      await tick();
      if (how === "keyboard") fireEvent.keyDown(screen.getByLabelText("Search query"), { key: "Enter", altKey: true });
      else fireEvent.contextMenu(resultOptions()[0]!);
      await tick();
      fireEvent.click(screen.getByRole("menuitem", { name: /Select in Project View/ }));
      await tick();
      expect(run).toHaveBeenCalledExactlyOnceWith("/p/src/OrderController.kt");
      expect(useSearchEverywhere.getState().open).toBe(false);
    } finally {
      dispose();
      useProject.setState({ project });
    }
  });
});

describe("Search Everywhere multi-selection", () => {
  it("extends, shrinks, crosses the anchor and clamps Shift selection; plain arrows select one", async () => {
    const input = await showDuplicateFiles();
    const key = (key: string, shiftKey = true) => fireEvent.keyDown(input, { key, shiftKey });
    key("ArrowDown", false);
    key("ArrowDown");
    expect(selectedOptions()).toEqual(resultOptions().slice(1));
    key("ArrowDown");
    expect(selectedOptions()).toHaveLength(2);
    key("ArrowUp");
    expect(selectedOptions()).toEqual([resultOptions()[1]]);
    key("ArrowUp");
    expect(selectedOptions()).toEqual(resultOptions().slice(0, 2));
    key("ArrowDown", false);
    expect(selectedOptions()).toEqual([resultOptions()[1]]);
    expect(screen.getByRole("listbox", { name: "Results" })).toHaveAttribute("aria-multiselectable", "true");
  });

  it.each(["macos", "windows", "linux"] as const)(
    "moves with Ctrl+N / Ctrl+P like the arrows on macOS only (%s)",
    async (os) => {
      const previous = usePlatform.getState().os;
      usePlatform.setState({ os });
      try {
        const input = await showDuplicateFiles();
        const ctrl = (key: string) => fireEvent.keyDown(input, { key, ctrlKey: true });
        const at = () => resultOptions().indexOf(selectedOptions()[0]!);
        expect(at()).toBe(0);
        ctrl("n");
        ctrl("n");
        expect(at()).toBe(os === "macos" ? 2 : 0);
        if (os !== "macos") return;
        // At the end it wraps around, as ↓ does; the query and focus stay put.
        ctrl("n");
        expect(at()).toBe(0);
        ctrl("p");
        expect(at()).toBe(2);
        expect(input).toHaveValue("index");
        expect(input).toHaveFocus();
        // Cmd+N or Ctrl+Shift+N are other keys.
        fireEvent.keyDown(input, { key: "n", ctrlKey: true, metaKey: true });
        fireEvent.keyDown(input, { key: "N", ctrlKey: true, shiftKey: true });
        expect(at()).toBe(2);
      } finally {
        usePlatform.setState({ os: previous });
      }
    },
  );

  it("Shift-click selects a range without opening; an ordinary click opens just that file", async () => {
    await showDuplicateFiles();
    clickOption(2, { shiftKey: true });
    expect(selectedOptions()).toHaveLength(3);
    expect(openLocation).not.toHaveBeenCalled();
    expect(useSearchEverywhere.getState().open).toBe(true);
    clickOption(1);
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/two/index.ts", null, { side: false });
    expect(useSearchEverywhere.getState().open).toBe(false);
  });

  it.each(["macos", "windows", "linux"] as const)("uses the primary modifier to toggle a row on %s", async (os) => {
    const previous = usePlatform.getState().os;
    usePlatform.setState({ os });
    try {
      const input = await showDuplicateFiles();
      const modifier = os === "macos" ? { metaKey: true } : { ctrlKey: true };
      clickOption(2, modifier);
      expect(selectedOptions()).toEqual([resultOptions()[0], resultOptions()[2]]);
      clickOption(0, modifier);
      expect(selectedOptions()).toEqual([resultOptions()[2]]);
      expect(openLocation).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter" });
      await tick();
      expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/three/index.ts", null, { side: false });
    } finally {
      usePlatform.setState({ os: previous });
    }
  });

  it("awaits each open in list order, keeps tabs and restores an upward range's lead", async () => {
    const input = await showDuplicateFiles();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
    let finishFirst!: () => void;
    vi.mocked(openLocation).mockImplementationOnce(
      () =>
        new Promise((r) => {
          finishFirst = r;
        }),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(openLocation).toHaveBeenCalledTimes(1);
    expect(useSearchEverywhere.getState().open).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openLocation).toHaveBeenCalledTimes(1);
    expect(openLocation).toHaveBeenNthCalledWith(1, "/p/two/index.ts", null, {
      preview: false,
      focus: false,
      side: false,
    });
    await act(async () => finishFirst());
    await tick();
    expect(vi.mocked(openLocation).mock.calls).toEqual([
      ["/p/two/index.ts", null, { preview: false, focus: false, side: false }],
      ["/p/three/index.ts", null, { preview: false, focus: false, side: false }],
      ["/p/two/index.ts", null, { preview: false, focus: true, side: false }],
    ]);
    expect(useSearchEverywhere.getState().open).toBe(false);
  });

  it("resets selection immediately on query changes and tab switches", async () => {
    const input = await showDuplicateFiles();
    clickOption(2, { shiftKey: true });
    fireEvent.change(input, { target: { value: "index.t" } });
    expect(selectedOptions()).toHaveLength(1);
    await tick();
    clickOption(2, { shiftKey: true });
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    expect(selectedOptions()).toHaveLength(1);
    await tick();
    expect(selectedOptions()).toHaveLength(1);
  });

  it.each(["classes", "symbols"] as const)("opens selected %s at their positions", async (tab) => {
    findSymbols = async () =>
      ["First", "Second"].map((name, line) => ({
        name,
        kind: tab === "classes" ? "class" : "function",
        container: null,
        path: `/p/${name}.ts`,
        relPath: `${name}.ts`,
        definition: true,
        score: 1,
        indices: [0],
        range: { start: { line, col: 2 }, end: { line, col: 5 } },
      }));
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere(tab, { query: "s" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(openLocation).toHaveBeenNthCalledWith(
      1,
      "/p/First.ts",
      { line: 0, col: 2 },
      expect.objectContaining({ preview: false }),
    );
    expect(openLocation).toHaveBeenNthCalledWith(
      2,
      "/p/Second.ts",
      { line: 1, col: 2 },
      expect.objectContaining({ preview: false }),
    );
  });

  it("ignores actions and settings in a mixed selection even when the lead is an action", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "test.index", title: "Index", category: "Test", run });
    findFiles = async () => duplicateFiles.slice(0, 2);
    settings = async () => [{ pageId: "editor", title: "Index", path: ["Editor"] }];
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "index" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    const count = resultOptions().length;
    for (let i = 1; i < count; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    for (let i = 1; i < count; i++) fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
    expect(selectedOptions()).toHaveLength(count);
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(run).not.toHaveBeenCalled();
    expect(vi.mocked(openLocation).mock.calls.map((c) => c[0])).toEqual([
      "/p/one/index.ts",
      "/p/two/index.ts",
      "/p/two/index.ts",
    ]);
    dispose();
  });

  it("does not execute a multi-selection containing only actions", async () => {
    const run = vi.fn();
    const disposers = ["One", "Two"].map((name) =>
      registerAction({ id: `test.index${name}`, title: `Index ${name}`, run }),
    );
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("actions", { query: "index" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(run).not.toHaveBeenCalled();
    expect(openLocation).not.toHaveBeenCalled();
    disposers.forEach((d) => d());
  });
});

describe("Search Everywhere preview clicks", () => {
  afterEach(() => act(() => useSearchEverywhere.setState({ preview: false })));

  async function showFiles(preview: boolean) {
    act(() => useSearchEverywhere.setState({ preview }));
    return showDuplicateFiles();
  }

  it("selects a previewable row on single click without opening it", async () => {
    await showFiles(true);
    clickOption(1, { detail: 1 });
    await tick();
    expect(selectedOptions()).toEqual([resultOptions()[1]]);
    expect(screen.getByRole("region", { name: "Preview" })).toBeInTheDocument();
    expect(openLocation).not.toHaveBeenCalled();
    expect(useSearchEverywhere.getState().open).toBe(true);
  });

  it("opens a previewable row on double click", async () => {
    await showFiles(true);
    clickOption(0, { detail: 1 });
    expect(openLocation).not.toHaveBeenCalled();
    clickOption(0, { detail: 2 });
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/one/index.ts", null, { side: false });
    expect(useSearchEverywhere.getState().open).toBe(false);
  });

  it("opens a previewable row on single click when preview is off", async () => {
    await showFiles(false);
    clickOption(0, { detail: 1 });
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/one/index.ts", null, { side: false });
    expect(useSearchEverywhere.getState().open).toBe(false);
  });

  it.each([
    { shiftKey: false, side: false },
    { shiftKey: true, side: true },
  ])("opens the inspected result with Enter (shiftKey: $shiftKey)", async ({ shiftKey, side }) => {
    const input = await showFiles(true);
    clickOption(1, { detail: 1 });
    expect(openLocation).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", shiftKey });
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/two/index.ts", null, { side });
    expect(useSearchEverywhere.getState().open).toBe(false);
  });

  it("opens a non-preview action row on single click even when preview is active", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "test.previewClick", title: "Preview Click Action", category: "Test", run });
    try {
      render(<SearchEverywhereOverlay />);
      act(() => {
        useSearchEverywhere.setState({ preview: true });
        showSearchEverywhere("actions", { query: "preview click" });
      });
      await tick();
      const row = screen.getByRole("option", { name: /Preview Click Action/ });
      fireEvent.mouseDown(row, { detail: 1 });
      fireEvent.click(row, { detail: 1 });
      await tick();
      expect(run).toHaveBeenCalledOnce();
      expect(openLocation).not.toHaveBeenCalled();
      expect(useSearchEverywhere.getState().open).toBe(false);
    } finally {
      dispose();
    }
  });
});

describe("Recent Files multi-selection", () => {
  async function showFiles() {
    vi.spyOn(commands, "recentFiles").mockResolvedValue({ status: "ok", data: duplicateFiles.map((f) => f.path) });
    render(<RecentPopupsOverlay />);
    act(() => showRecentPopup("files"));
    await tick();
    return screen.getByLabelText("Filter recent files");
  }
  const options = () => within(screen.getByRole("listbox", { name: "Recent files" })).getAllByRole("option");
  afterEach(() => vi.restoreAllMocks());

  it("extends and shrinks a keyboard range, then opens its files in order", async () => {
    const input = await showFiles();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
    expect(options().filter((r) => r.getAttribute("aria-selected") === "true")).toHaveLength(2);
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(vi.mocked(openLocation).mock.calls.map((c) => c[0])).toEqual([
      "/p/one/index.ts",
      "/p/two/index.ts",
      "/p/one/index.ts",
    ]);
    expect(useRecentPopup.getState().open).toBeNull();
  });

  it("Delete edits the filter while it has text after the caret, else removes the file", async () => {
    const remove = vi.spyOn(commands, "removeRecent").mockResolvedValue({ status: "ok", data: null });
    const input = (await showFiles()) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "index" } });
    const before = options().length;
    input.setSelectionRange(0, 0);
    fireEvent.keyDown(input, { key: "Delete" });
    await tick();
    expect(options()).toHaveLength(before);
    expect(remove).not.toHaveBeenCalled();
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.keyDown(input, { key: "Delete" });
    await tick();
    expect(options()).toHaveLength(before - 1);
  });

  it("starts a range at the initially selected previous file", async () => {
    vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      activePath: () => "/p/one/index.ts",
    } as import("@/workbench/contributions").EditorService);
    const input = await showFiles();
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
    expect(options()[0]).toHaveAttribute("aria-selected", "false");
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    expect(options()[2]).toHaveAttribute("aria-selected", "true");
  });

  it("handles modifier clicks and resets on filter text changes", async () => {
    const input = await showFiles();
    const click = (i: number, modifiers: object) => {
      fireEvent.mouseDown(options()[i]!, modifiers);
      fireEvent.click(options()[i]!, modifiers);
    };
    click(2, { shiftKey: true });
    expect(options().filter((r) => r.getAttribute("aria-selected") === "true")).toHaveLength(3);
    click(1, { metaKey: true });
    expect(options().filter((r) => r.getAttribute("aria-selected") === "true")).toEqual([options()[0], options()[2]]);
    expect(openLocation).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "index" } });
    expect(options().filter((r) => r.getAttribute("aria-selected") === "true")).toHaveLength(1);
    click(1, {});
    await tick();
    expect(openLocation).toHaveBeenCalledExactlyOnceWith("/p/two/index.ts", null, { side: false });
  });
});

describe("Recent Files database consoles", () => {
  afterEach(() => {
    act(() => contributions.setFileDecorations("database", new Map()));
    vi.restoreAllMocks();
  });

  it("uses the console's decorated title and data source icon", async () => {
    const path = "/data/scratches/consoles/db/pg/console.sql";
    vi.spyOn(commands, "recentFiles").mockResolvedValue({ status: "ok", data: [path] });
    act(() =>
      contributions.setFileDecorations(
        "database",
        new Map([[path, { tabTitle: "console [Orders]", tabIcon: "postgres" }]]),
      ),
    );
    render(<RecentPopupsOverlay />);
    act(() => showRecentPopup("files"));
    await tick();
    expect(screen.getByText("console [Orders]")).toBeInTheDocument();
  });
});

describe("Recent Files window chrome", () => {
  afterEach(() => vi.restoreAllMocks());

  it("drags and resizes, and keeps the path only in the footer", async () => {
    const path = "/p/src/Orders.java";
    vi.spyOn(commands, "recentFiles").mockResolvedValue({ status: "ok", data: [path] });
    render(<RecentPopupsOverlay />);
    act(() => showRecentPopup("files"));
    await tick();

    const dialog = screen.getByRole("dialog", { name: "Recent Files" });
    const header = dialog.querySelector<HTMLElement>("[data-dialog-drag]")!;
    fireEvent.pointerDown(header, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 60, clientY: 40 });
    fireEvent.pointerUp(window);
    expect([dialog.style.left, dialog.style.top]).toEqual(["80px", "30px"]);

    fireEvent.pointerDown(screen.getByRole("separator", { name: "Resize" }), {
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 500, clientY: 300 });
    fireEvent.pointerUp(window);
    expect([dialog.style.width, dialog.style.height]).toEqual(["560px", "300px"]);

    expect(within(dialog).getByText("Orders.java")).toBeInTheDocument();
    expect(within(dialog).queryByText("src")).toBeNull();
    expect(dialog.querySelector("footer")!).toHaveTextContent(path);

    act(() => hideRecentPopup());
    act(() => showRecentPopup("files"));
    await tick();
    const reopened = screen.getByRole("dialog", { name: "Recent Files" });
    expect([reopened.style.width, reopened.style.height]).toEqual(["560px", "300px"]);
  });

  it("shows the directory only beside files that share a name", async () => {
    vi.spyOn(commands, "recentFiles").mockResolvedValue({
      status: "ok",
      data: ["/p/src/a/index.ts", "/p/src/b/index.ts", "/p/src/Orders.java"],
    });
    render(<RecentPopupsOverlay />);
    act(() => showRecentPopup("files"));
    await tick();

    const rows = within(screen.getByRole("listbox", { name: "Recent files" })).getAllByRole("option");
    expect(rows.map((r) => r.textContent)).toEqual(["index.ts/p/src/a", "index.ts/p/src/b", "Orders.java"]);
  });
});

describe("Switcher", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens the selection when Ctrl is released, once the popup closed, in the same task", async () => {
    const tab = (key: string, lastActive: number) => ({
      input: { kind: "agent-session", key },
      title: key,
      icon: "toolwindow-agents",
      lastActive,
    });
    const seen: Array<{ key: string; popup: boolean; focus: Element | null }> = [];
    vi.spyOn(commands, "recentFiles").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(contributions, "maybeEditorService").mockReturnValue({
      openTabs: () => [tab("task-b", 2), tab("task-a", 1)],
      openPaths: () => [],
      activePath: () => null,
      openInput: async (input: { key: string }) => {
        seen.push({ key: input.key, popup: !!screen.queryByRole("dialog"), focus: document.activeElement });
      },
    } as unknown as import("@/workbench/contributions").EditorService);
    render(
      <>
        <button type="button">editor</button>
        <RecentPopupsOverlay />
      </>,
    );
    const editor = screen.getByRole("button", { name: "editor" });
    editor.focus();
    act(() => cycleSwitcher(1));
    await tick();
    expect(screen.getByRole("dialog", { name: "Switcher" })).toBeInTheDocument();
    act(() => void fireEvent.keyUp(window, { key: "Control" }));
    // The editor opened takes focus itself: the one left behind doesn't get it back first.
    expect(seen).toEqual([{ key: "task-a", popup: false, focus: document.body }]);
    expect(editor).not.toHaveFocus();
  });
});

describe("Find in Files dialog", () => {
  it("streams results and highlights the matches while replacing, as IDEA", async () => {
    render(<FindInFilesOverlay />);
    act(() => showFindPopup(true, { query: "order" }));
    await act(() => new Promise((r) => setTimeout(r, 250)));
    expect(screen.getByText("1 match in 1 file")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Replace with"), { target: { value: "item" } });
    const matches = screen.getByRole("listbox", { name: "Matches" });
    expect(matches.querySelector("mark")).not.toBeNull();
    expect(matches.querySelector("del, ins")).toBeNull();
    expect(screen.getByRole("button", { name: "Replace All" })).toBeEnabled();
  });

  it.each([
    ["macos", ["⌥C", "⌥↓", "⇧⌘↵"], ["⌘↵", "⌥⇧↵"]],
    ["linux", ["Alt+C", "Alt+Down", "Ctrl+Shift+Enter"], ["Ctrl+Enter", "Alt+Shift+Enter"]],
    ["windows", ["Alt+C", "Alt+Down", "Ctrl+Shift+Enter"], ["Ctrl+Enter", "Alt+Shift+Enter"]],
  ] as const)("spells its shortcuts the %s way", (os, [matchCase, history, newLine], [openKey, replaceAllKey]) => {
    const previous = { os: usePlatform.getState().os, preset: useKeymap.getState().preset };
    usePlatform.setState({ os });
    useKeymap.setState({ preset: defaultPreset() });
    try {
      render(<FindInFilesOverlay />);
      act(() => showFindPopup(true, { query: "order" }));
      const shortcut = (name: string) =>
        screen.getAllByRole("button", { name }).map((b) => b.getAttribute("data-tooltip-shortcut"));
      expect(shortcut("Match Case")).toEqual([matchCase]);
      expect(shortcut("Recent Searches")).toEqual([history, history]);
      expect(shortcut("New Line")).toEqual([newLine, newLine]);
      expect(document.querySelector("footer")!.textContent).toContain(`${openKey}Open in Find Window`);
      expect(screen.getByRole("button", { name: "Replace All" })).toHaveAttribute("title", replaceAllKey);
      if (os !== "macos") expect(document.querySelector("[role=dialog]")!.innerHTML).not.toMatch(/[⌘⌥⇧↵]/);
    } finally {
      usePlatform.setState({ os: previous.os });
      useKeymap.setState({ preset: previous.preset });
    }
  });
});

it("answers the Actions tab immediately instead of waiting for the debounce", async () => {
  const dispose = registerAction({
    id: "test.immediate",
    title: "Order Immediate",
    category: "Test",
    run: () => {},
  });
  try {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("actions"));
    await act(async () => {});
    const input = screen.getByRole("combobox", { name: "Search query" });
    fireEvent.change(input, { target: { value: "ord imm" } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.getElementById("se-results")!.textContent).toContain("Order Immediate");
  } finally {
    act(dispose);
  }
});

it("restarts a custom query restored before its debounce expires", async () => {
  let resolve!: (page: import("@/bindings").PluginSearchPage) => void;
  const search = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    )
    .mockResolvedValue({
      items: [
        {
          id: "fresh",
          title: "Fresh route",
          description: null,
          target: {
            kind: "location",
            value: {
              path: "/p/routes.txt",
              range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
              uri: null,
            },
          },
        },
      ],
      hasMore: false,
    });
  const remove = contributions.registerSearchCategory({
    id: "plugin:test:routes",
    title: "Routes",
    search,
    command: () => undefined,
  });
  render(<SearchEverywhereOverlay />);
  act(() => showSearchEverywhere("plugin:test:routes", { query: "abc" }));
  await tick();
  expect(search).toHaveBeenCalledTimes(1);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "abcd" } });
  fireEvent.change(input, { target: { value: "abc" } });
  await tick();
  expect(search).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Fresh route")).toBeVisible();
  await act(async () => resolve({ items: [], hasMore: false }));
  expect(screen.getByText("Fresh route")).toBeVisible();
  act(remove);
});

describe("Search Everywhere resize", () => {
  it("is resizable, persists its size globally, and keeps that size when empty", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all"));
    await tick();

    const dialog = screen.getByRole("dialog", { name: "Search Everywhere" });
    expect(dialog).not.toHaveAttribute("data-resized");
    expect(within(dialog).getByRole("separator", { name: "Resize" })).toBeInTheDocument();

    fireEvent.pointerDown(within(dialog).getByRole("separator", { name: "Resize" }), {
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 820, clientY: 520 });
    fireEvent.pointerUp(window);

    expect(dialog).toHaveAttribute("data-resized");
    expect([dialog.style.width, dialog.style.height]).toEqual(["820px", "520px"]);
    expect(JSON.parse(localStorage.getItem("openidea.search.everywhereSize.v1")!)).toEqual({ w: 820, h: 520 });

    act(() => hideSearchEverywhere());
    act(() => showSearchEverywhere("classes", { query: "" }));
    await tick();

    const reopened = screen.getByRole("dialog", { name: "Search Everywhere" });
    expect(reopened).toHaveAttribute("data-resized");
    expect([reopened.style.width, reopened.style.height]).toEqual(["820px", "520px"]);
  });

  it("clamps stored sizes to the minimum dimensions", async () => {
    localStorage.setItem("openidea.search.everywhereSize.v1", JSON.stringify({ w: 200, h: 100 }));
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("classes", { query: "" }));
    await tick();

    const dialog = screen.getByRole("dialog", { name: "Search Everywhere" });
    expect(dialog).toHaveAttribute("data-resized");
    expect([dialog.style.width, dialog.style.height]).toEqual(["480px", "240px"]);
  });

  it("updates library symbol row location reactively once sourceOrigin resolves", async () => {
    const cached = "/Users/u/Library/Caches/java-analyzer/sources/src/0123456789abcdef/java/util/ArrayList.java";
    workspaceSymbols = async () => [
      {
        name: "ArrayList",
        kind: "class",
        container: "java.util",
        location: { path: cached, uri: null, range: { start: { line: 10, col: 0 }, end: { line: 10, col: 9 } } },
      },
    ];
    render(<SearchEverywhereOverlay />);
    act(() => {
      setIncludeNonProject(true);
      showSearchEverywhere("classes", { query: "ArrayList" });
    });
    await tick();

    const results = within(document.getElementById("se-results")!);
    // Before sourceOrigin arrives, only the fallback package is shown.
    expect(results.getByText("ArrayList")).toBeInTheDocument();
    expect(results.queryByText("java.base")).toBeNull();

    // Once sourceOrigin resolves, the symbol row updates in place to the JDK module / archive name.
    act(() => {
      useLibrarySourceOrigins.setState({
        byPath: {
          [cached]: {
            archive: "/jdk-21/lib/src.zip",
            entry: "java.base/java/util/ArrayList.java",
            binaryArchive: "/jdk-21/lib/modules",
            decompiled: false,
          },
        },
        version: 1,
      });
    });
    expect(results.getByText("java.base")).toBeInTheDocument();
    act(() => setIncludeNonProject(false));
  });
});

describe("Search Everywhere /plugins", () => {
  const plugin = (partial: Partial<SearchablePlugin> & Pick<SearchablePlugin, "id" | "name">): SearchablePlugin => ({
    version: "1.0.0",
    searchText: `${partial.id}\n${partial.name}`.toLowerCase(),
    description: `${partial.name} description`,
    enabled: true,
    busy: false,
    ...partial,
  });

  const samplePlugins = () => [
    plugin({ id: "hello", name: "Hello", version: "2.1.0", description: "Greets you" }),
    plugin({
      id: "toy",
      name: "Toy Language",
      version: "0.3.0",
      enabled: false,
      description: "Scripting language",
      searchText: "toy\nscripting language\npython",
    }),
  ];

  function registerProvider(initial: SearchablePlugin[], opts: { ready?: boolean } = {}) {
    let plugins = initial;
    let ready = opts.ready ?? true;
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const toggle = vi.fn(async (id: string, enabled: boolean) => {
      plugins = plugins.map((p) => (p.id === id ? { ...p, enabled } : p));
      notify();
    });
    const dispose = contributions.provideSearchPlugins({
      list: () => plugins,
      ready: () => ready,
      toggle,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    });
    return {
      toggle,
      dispose,
      setPlugins(next: SearchablePlugin[]) {
        plugins = next;
        notify();
      },
      setReady(next: boolean) {
        ready = next;
        notify();
      },
    };
  }

  it("lists /plugins in the command list and enters plugin mode without switching tabs", async () => {
    const provider = registerProvider(samplePlugins());
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "/" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    const results = within(document.getElementById("se-results")!);
    expect(results.getByText("/plugins")).toBeInTheDocument();
    expect(results.getByText("/files")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "/p" } });
    await tick();
    expect(results.queryByText("/files")).toBeNull();
    expect(results.getByText("/plugins")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(useSearchEverywhere.getState()).toMatchObject({ tab: "all", query: "/plugins", open: true });
    expect(screen.getByRole("switch", { name: "Disable Hello" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: "Enable Toy Language" })).toHaveAttribute("aria-checked", "false");
    act(() => provider.dispose());
  });

  it("toggles a plugin from Enter, a row click and its switch without closing", async () => {
    const provider = registerProvider(samplePlugins());
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "/plugins" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    expect(input).toHaveValue("/plugins");
    expect(screen.getByText("Greets you")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(provider.toggle).toHaveBeenCalledWith("hello", false);
    expect(screen.getByRole("switch", { name: "Enable Hello" })).toHaveAttribute("aria-checked", "false");
    expect(useSearchEverywhere.getState()).toMatchObject({ open: true, tab: "all", query: "/plugins" });

    fireEvent.keyDown(input, { key: "Enter" });
    await tick();
    expect(provider.toggle).toHaveBeenLastCalledWith("hello", true);
    expect(screen.getByRole("switch", { name: "Disable Hello" })).toHaveAttribute("aria-checked", "true");

    const toy = screen.getByRole("option", { name: /Toy Language/ });
    fireEvent.mouseDown(toy);
    fireEvent.click(toy);
    await tick();
    expect(provider.toggle).toHaveBeenLastCalledWith("toy", true);
    expect(screen.getByRole("switch", { name: "Disable Toy Language" })).toHaveAttribute("aria-checked", "true");
    expect(useSearchEverywhere.getState().open).toBe(true);

    fireEvent.click(screen.getByRole("switch", { name: "Disable Toy Language" }));
    await tick();
    expect(provider.toggle).toHaveBeenLastCalledWith("toy", false);
    expect(useSearchEverywhere.getState().open).toBe(true);
    act(() => provider.dispose());
  });

  it("filters plugin rows by name and searchText, and shows nothing found for no match", async () => {
    const provider = registerProvider(samplePlugins());
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "/plugins toy" }));
    await tick();
    const input = screen.getByLabelText("Search query");
    expect(input).toHaveValue("/plugins toy");
    expect(screen.getByRole("option", { name: /Toy Language/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Hello/ })).toBeNull();

    fireEvent.change(input, { target: { value: "/plugins python" } });
    await tick();
    expect(screen.getByRole("option", { name: /Toy Language/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Hello/ })).toBeNull();

    fireEvent.change(input, { target: { value: "/plugins nope" } });
    await tick();
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText("Nothing found")).toBeInTheDocument();
    act(() => provider.dispose());
  });

  it("shows loading until a provider is ready, then follows its updates", async () => {
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "/plugins" }));
    await tick();
    expect(screen.getByText("Loading plugins")).toBeInTheDocument();
    expect(screen.queryByRole("option")).toBeNull();

    let provider!: ReturnType<typeof registerProvider>;
    act(() => {
      provider = registerProvider(samplePlugins(), { ready: false });
    });
    await tick();
    expect(screen.getByText("Loading plugins")).toBeInTheDocument();
    act(() => provider.setReady(true));
    await tick();
    expect(screen.queryByText("Loading plugins")).toBeNull();
    expect(screen.getByRole("option", { name: /Hello/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Toy Language/ })).toBeInTheDocument();

    act(() => provider.setPlugins([]));
    await tick();
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText("No plugins installed.")).toBeInTheDocument();
    act(() => provider.dispose());
    await tick();
    expect(screen.getByText("Loading plugins")).toBeInTheDocument();
  });

  it("does not toggle a busy plugin and ignores split, preview and context menus", async () => {
    const toggle = vi.fn(async () => {});
    const dispose = contributions.provideSearchPlugins({
      list: () => [
        plugin({ id: "hello", name: "Hello", busy: true }),
        plugin({ id: "toy", name: "Toy Language", enabled: false }),
      ],
      ready: () => true,
      toggle,
    });
    try {
      render(<SearchEverywhereOverlay />);
      act(() => {
        setSearchEverywherePreview(true);
        showSearchEverywhere("all", { query: "/plugins" });
      });
      await tick();
      const input = screen.getByLabelText("Search query");
      expect(screen.getByRole("switch", { name: "Disable Hello" })).toBeDisabled();
      expect(screen.getByRole("switch", { name: "Enable Toy Language" })).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Open In Right Split" })).toBeNull();
      expect(screen.queryByRole("separator", { name: "Preview" })).toBeNull();

      fireEvent.click(screen.getByRole("option", { name: /Hello/ }));
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter", altKey: true });
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      fireEvent.contextMenu(screen.getByRole("option", { name: /Hello/ }));
      await tick();
      expect(toggle).not.toHaveBeenCalled();
      expect(useSearchEverywhere.getState().open).toBe(true);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter" });
      await tick();
      expect(toggle).toHaveBeenCalledWith("toy", true);
    } finally {
      act(() => {
        setSearchEverywherePreview(false);
        hideSearchEverywhere();
      });
      act(() => dispose());
    }
  });

  it("does not query the search controller in plugin mode, but leaves /plugins/foo a query", async () => {
    const findFilesSpy = vi.fn<SeDeps["findFiles"]>(async () => []);
    findFiles = findFilesSpy;
    const provider = registerProvider(samplePlugins());
    render(<SearchEverywhereOverlay />);
    act(() => showSearchEverywhere("all", { query: "/plugins hello" }));
    await tick();
    expect(findFilesSpy).not.toHaveBeenCalled();
    expect(textSearch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "/plugins order" } });
    await tick();
    expect(findFilesSpy).not.toHaveBeenCalled();
    expect(textSearch).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Search query"), { target: { value: "/plugins/foo" } });
    await tick();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(findFilesSpy).toHaveBeenCalled();
    act(() => provider.dispose());
  });
});
