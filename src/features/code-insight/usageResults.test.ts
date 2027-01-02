import { describe, expect, it, vi } from "vitest";

const show = vi.fn();
const hide = vi.fn();
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show, hide }),
}));
/** The editor at the caret (`null`: a search from outside an editor). */
let caretView: import("@codemirror/view").EditorView | null = null;
let caretPath = "/p/a.rs";
const referenceResponse = vi.fn();
const lspReferences = vi.fn(async (..._args: unknown[]) => ({ status: "ok", data: null }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, lspReferences } };
});
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  caretContext: () => ({ doc: 1, path: caretPath, line: 0, col: 0, word: "used", view: caretView }),
  lspRequest: (request: () => unknown) => {
    request();
    return referenceResponse();
  },
  readLinesAt: async () => new Map([["/p/b.rs", ["", "    used();", "    used();"]]]),
  readManyFileLines: async () => new Map([["/p/b.rs", ["", "    used();", "    used();"]]]),
}));
const channels: { onmessage: (refs: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));

const { markLibraryFile } = await import("@/editor/api");
const { registerDocumentIndexSync } = await import("@/workbench/contributions");

const {
  activeUsageSearch,
  closeUsageTab,
  findUsages,
  openUsageTab,
  pinUsageTab,
  resetUsages,
  showUsageResults,
  useUsages,
  useUsagesOptions,
} = await import("./usages");

describe("showUsageResults", () => {
  it("shows given usages in the Find Usages tool window", async () => {
    const loc = { path: "/p/b.rs", range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } };
    await showUsageResults({ symbol: "used", locations: [loc] });
    expect(show).toHaveBeenCalledWith("usages");
    const search = activeUsageSearch(useUsages.getState())!;
    expect(search).toMatchObject({ symbol: "used", loading: false, error: null, rerun: null });
    expect(search.groups).toEqual([
      { path: "/p/b.rs", usages: [{ path: "/p/b.rs", line: 1, col: 4, endCol: 8, text: "    used();" }] },
    ]);
  });

  it("shows the lines the server gave along for files it does not read", async () => {
    const lib = {
      path: "jdt://contents/lib/Lib.class",
      range: { start: { line: 3, col: 4 }, end: { line: 3, col: 8 } },
    };
    await showUsageResults({
      symbol: "used",
      locations: [lib],
      classified: [{ location: lib, kind: "unknown", text: "    used();" }],
    });
    expect(activeUsageSearch(useUsages.getState())!.groups[0]!.usages[0]!.text).toBe("    used();");
  });

  it("ignores malformed arguments", async () => {
    show.mockClear();
    await showUsageResults({ symbol: "x" });
    expect(show).not.toHaveBeenCalled();
  });
});

describe("findUsages", () => {
  it.each(["/lib/List.java", "jdt://contents/java.base/java.util/List.java?=x/%3Cjava.util(List.class"])(
    "searches a library class in Project and Libraries, showing the project's usages first (%s)",
    async (path) => {
      const at = { path: "/p/b.rs", range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } };
      const library = { path: "/lib/Other.java", range: at.range };
      markLibraryFile("/lib/List.java");
      caretPath = path;
      try {
        let finish!: (refs: unknown) => void;
        referenceResponse.mockClear();
        referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
        channels.length = 0;
        const done = findUsages();
        await vi.waitFor(() => expect(referenceResponse).toHaveBeenCalled());
        expect(lspReferences.mock.lastCall![5]).toBe(true);
        channels.at(-1)!.onmessage({ locations: [at], incomplete: null, librariesSearched: true });
        await vi.waitFor(() =>
          expect(activeUsageSearch(useUsages.getState())).toMatchObject({
            loading: true,
            scope: "libraries",
            groups: [{ path: "/p/b.rs" }],
          }),
        );
        finish({ locations: [at, library], incomplete: null, librariesSearched: true });
        await done;
        const search = activeUsageSearch(useUsages.getState())!;
        expect(search).toMatchObject({ loading: false, scope: "libraries" });
        expect(search.groups.map((g) => g.path)).toEqual(["/lib/Other.java", "/p/b.rs"]);
      } finally {
        caretPath = "/p/a.rs";
      }
    },
  );

  it("does not name the libraries when the server could not search them", async () => {
    markLibraryFile("/lib/List.java");
    caretPath = "/lib/List.java";
    try {
      referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null });
      await findUsages();
      expect(activeUsageSearch(useUsages.getState())).toMatchObject({ loading: false, scope: null });
    } finally {
      caretPath = "/p/a.rs";
    }
  });

  it("searches Project Files, then Project and Libraries on request", async () => {
    const at = { path: "/p/b.rs", range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } };
    lspReferences.mockClear();
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null, librariesSkipped: true });
    await findUsages();
    const project = activeUsageSearch(useUsages.getState())!;
    expect(project).toMatchObject({ loading: false, scope: "project" });
    expect(lspReferences.mock.lastCall![5]).toBe(false);
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null });
    project.searchLibraries!();
    expect(activeUsageSearch(useUsages.getState())).toMatchObject({ loading: true, scope: "libraries" });
    await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.loading).toBe(false));
    expect(lspReferences.mock.lastCall![5]).toBe(true);
    const all = activeUsageSearch(useUsages.getState())!;
    expect(all.scope).toBe("libraries");
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null, librariesSkipped: true });
    all.searchProject!();
    expect(activeUsageSearch(useUsages.getState())).toMatchObject({ loading: true, scope: "project" });
    await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.loading).toBe(false));
    expect(lspReferences.mock.lastCall![5]).toBe(false);
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null });
    activeUsageSearch(useUsages.getState())!.searchLibraries!();
    await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.loading).toBe(false));
    // Rerun keeps the scope.
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null });
    activeUsageSearch(useUsages.getState())!.rerun!();
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(5));
    expect(lspReferences.mock.lastCall![5]).toBe(true);
    resetUsages();
  });

  it("shows the usages found first while it searches for the rest", async () => {
    const at = (line: number) => ({ path: "/p/b.rs", range: { start: { line, col: 4 }, end: { line, col: 8 } } });
    let resolve!: (refs: unknown) => void;
    referenceResponse.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const requested = lspReferences.mock.calls.length;
    const search = findUsages();
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(requested + 1));
    channels.at(-1)!.onmessage({ locations: [at(1)], incomplete: null });
    await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.groups).toHaveLength(1));
    expect(activeUsageSearch(useUsages.getState())).toMatchObject({ loading: true, error: null });
    resolve({ locations: [at(1), at(2)], incomplete: null });
    await search;
    const done = activeUsageSearch(useUsages.getState())!;
    expect(done.loading).toBe(false);
    expect(done.groups[0]!.usages.map((u) => u.line)).toEqual([1, 2]);
    resetUsages();
  });

  it("asks the server only once the editor's edits reached it", async () => {
    const { EditorState } = await import("@codemirror/state");
    const { EditorView } = await import("@codemirror/view");
    const { documentSynced } = await import("@/editor/api");
    let release!: () => void;
    const synced = new Promise<void>((resolve) => {
      release = resolve;
    });
    caretView = new EditorView({
      state: EditorState.create({ doc: "used();", extensions: documentSynced.of(() => synced) }),
    });
    referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null });
    lspReferences.mockClear();
    const pending = findUsages();
    try {
      await new Promise((r) => setTimeout(r, 10));
      expect(lspReferences).not.toHaveBeenCalled();
      release();
      await pending;
      expect(lspReferences).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await pending;
      caretView.destroy();
      caretView = null;
      resetUsages();
    }
  });

  it("waits for the contributed index barrier, then preserves partial and final usage events", async () => {
    let release!: () => void;
    const sync = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const off = registerDocumentIndexSync(sync);
    let finish!: (refs: unknown) => void;
    referenceResponse.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    lspReferences.mockClear();
    const allocated = channels.length;
    const pending = findUsages();
    const at = (line: number) => ({ path: "/p/b.rs", range: { start: { line, col: 4 }, end: { line, col: 8 } } });
    try {
      await vi.waitFor(() => expect(sync).toHaveBeenCalledWith("/p/a.rs", "usages"));
      expect(lspReferences).not.toHaveBeenCalled();
      expect(channels).toHaveLength(allocated);
      release();
      await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(1));
      channels.at(-1)!.onmessage({ locations: [at(1)], incomplete: null });
      await vi.waitFor(() => expect(activeUsageSearch(useUsages.getState())!.groups).toHaveLength(1));
      expect(activeUsageSearch(useUsages.getState())!.loading).toBe(true);
      finish({ locations: [at(1), at(2)], incomplete: null });
      await pending;
      expect(activeUsageSearch(useUsages.getState())!.groups[0]!.usages.map((u) => u.line)).toEqual([1, 2]);
    } finally {
      off();
      release?.();
      finish?.({ locations: [], incomplete: null });
      await pending;
      resetUsages();
    }
  });
});

describe("findUsages with a contributed index that is not up to date", () => {
  it("still searches, and says plugin usages may be missing", async () => {
    const off = registerDocumentIndexSync(async () => false);
    const at = { path: "/p/b.rs", range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } };
    referenceResponse.mockResolvedValueOnce({ locations: [at], incomplete: null });
    try {
      await findUsages();
      const search = activeUsageSearch(useUsages.getState())!;
      expect(search.groups).toHaveLength(1);
      expect(search.note).toBe("May be incomplete: plugin indexes are still updating");
    } finally {
      off();
      resetUsages();
    }
  });
});

describe("usage tabs", () => {
  const search = (id: number) => ({
    id,
    symbol: `s${id}`,
    loading: false,
    groups: [],
    error: null,
    note: null,
    rerun: null,
  });

  it("replace the selected tab unless it is pinned", () => {
    resetUsages();
    openUsageTab(search(101));
    openUsageTab(search(102));
    expect(useUsages.getState().tabs.map((t) => t.id)).toEqual([102]);
    pinUsageTab(102, true);
    openUsageTab(search(103));
    expect(useUsages.getState().tabs.map((t) => t.id)).toEqual([102, 103]);
    expect(activeUsageSearch(useUsages.getState())?.id).toBe(103);
    openUsageTab(search(104));
    expect(useUsages.getState().tabs.map((t) => t.id)).toEqual([102, 104]);
  });

  it("open a new tab per search when Open Results in New Tab is on", () => {
    resetUsages();
    useUsagesOptions.setState({ openInNewTab: true });
    try {
      openUsageTab(search(105));
      openUsageTab(search(106));
      expect(useUsages.getState().tabs.map((t) => t.id)).toEqual([105, 106]);
      expect(activeUsageSearch(useUsages.getState())?.id).toBe(106);
      openUsageTab(search(107));
      expect(useUsages.getState().tabs.map((t) => t.id)).toEqual([105, 106, 107]);
    } finally {
      useUsagesOptions.setState({ openInNewTab: false });
      resetUsages();
    }
  });

  it("take the tool window and its stripe button away with the last one", () => {
    resetUsages();
    hide.mockClear();
    openUsageTab(search(201));
    pinUsageTab(201, true);
    openUsageTab(search(202));
    closeUsageTab(201);
    expect(hide).not.toHaveBeenCalled();
    closeUsageTab(202);
    expect(hide).toHaveBeenCalledWith("usages", { removeFromStripe: true });
  });
});
