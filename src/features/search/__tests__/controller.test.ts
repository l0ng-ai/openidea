import { describe, expect, it, vi } from "vitest";
import { resetKeyboardLayout } from "@/platform/keyboardLayout";
import type { FileMatches, SearchQuery } from "@/platform/ipc";
import { SeController, type SeDeps, type SeSnapshot } from "../everywhere/controller";
import { buildRows } from "../everywhere/model";
import type { ResolvedFilter } from "../everywhere/filters";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(overrides: Partial<SeDeps> = {}) {
  let id = 0;
  const deps: SeDeps = {
    findFiles: vi.fn(async () => []),
    findSymbols: vi.fn(async () => []),
    searchText: vi.fn(async () => {}),
    cancel: vi.fn(),
    nextRequestId: () => ++id,
    actions: () => [],
    isEnabled: () => true,
    recentFiles: async () => [],
    recentActions: () => [],
    root: () => "/p",
    now: () => 0,
    ...overrides,
  };
  const snaps: SeSnapshot[] = [];
  const c = new SeController(deps, (s) => snaps.push(s));
  return { c, deps, snaps, last: () => snaps[snaps.length - 1]! };
}

const fm = (rel: string) => ({ path: `/p/${rel}`, relPath: rel, score: 1, indices: [] });

describe("SeController", () => {
  it("puts the result of an arithmetic query above every match, in the All tab only", async () => {
    const { c, last } = setup({ findFiles: async () => [fm("2+2")] });
    const names = () => buildRows(last().sections, { headers: false, mix: last().query }).map((r) => r.key);
    c.run({ query: "2+2", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    expect(names()).toEqual(["calculator", "f:/p/2+2"]);
    c.run({ query: "2+2", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(names()).toEqual(["f:/p/2+2"]);
    c.run({ query: "2+", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    expect(names()).toEqual(["f:/p/2+2"]);
  });

  describe("library archive files", () => {
    const lib = (entry: string, score: number) => ({
      path: `/m2/demo-1.0.jar!/${entry}`,
      relPath: entry,
      score,
      indices: [],
    });

    it("lists them only with non-project items, by score with the project's files and .class entries last", async () => {
      const findLibraryFiles = vi.fn(async () => [lib("app.properties", 10), lib("com/demo/App.class", 50)]);
      const { c, last } = setup({
        findFiles: async () => [
          { ...fm("src/app.yml"), score: 10 },
          { ...fm("src/App.kt"), score: 5 },
        ],
        findLibraryFiles,
      });
      c.run({ query: "app", tab: "files", includeNonProject: false, extra: {} });
      await flush();
      expect(findLibraryFiles).not.toHaveBeenCalled();
      expect(
        last()
          .sections.get("files")
          ?.items.map((i) => i.key),
      ).toEqual(["f:/p/src/app.yml", "f:/p/src/App.kt"]);

      c.run({ query: "app", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      const items = last().sections.get("files")?.items ?? [];
      expect(items.map((i) => i.key)).toEqual([
        "f:/p/src/app.yml",
        "f:/m2/demo-1.0.jar!/app.properties",
        "f:/p/src/App.kt",
        "f:/m2/demo-1.0.jar!/com/demo/App.class",
      ]);
      expect(items.map((i) => (i.kind === "file" ? i.archive : undefined))).toEqual([
        undefined,
        "demo-1.0.jar",
        undefined,
        "demo-1.0.jar",
      ]);
    });

    it("lists the files of library folders, and once those that are the project's too", async () => {
      const tasks = { ...fm("site-packages/celery/tasks.py"), path: "/py/site-packages/celery/tasks.py" };
      const { c, last } = setup({
        findFiles: async () => [fm(".venv/lib/tasks.py")],
        findLibraryFiles: async () => [fm(".venv/lib/tasks.py"), tasks],
      });
      c.run({ query: "tasks", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      const items = last().sections.get("files")?.items ?? [];
      expect(items.map((i) => i.key).sort()).toEqual([
        "f:/p/.venv/lib/tasks.py",
        "f:/py/site-packages/celery/tasks.py",
      ]);
      expect(items.some((i) => i.kind === "file" && i.archive)).toBe(false);
    });

    it("matches the query as typed in the archives before dropping its wildcards", async () => {
      const { c, last } = setup({
        findFiles: async (q) => (q === "foo.txt" ? [fm("foo.txt")] : []),
        findLibraryFiles: async (q) => (q === "foo*.txt" ? [lib("foo*.txt", 1)] : []),
      });
      c.run({ query: "foo*.txt", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      expect(
        last()
          .sections.get("files")
          ?.items.map((i) => i.key),
      ).toEqual(["f:/m2/demo-1.0.jar!/foo*.txt"]);
    });

    it("lists a file of an archive before a project folder of the same score", async () => {
      const { c, last } = setup({
        findDirs: async () => [{ ...fm("config"), relPath: "config/", score: 5 }],
        findLibraryFiles: async () => [lib("config", 5)],
      });
      c.run({ query: "config", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      expect(
        last()
          .sections.get("files")
          ?.items.map((i) => i.key),
      ).toEqual(["f:/m2/demo-1.0.jar!/config", "d:/p/config"]);
    });

    it("names the archive when a folder above it has a ! in its name", async () => {
      const { c, last } = setup({
        findLibraryFiles: async () => [{ ...lib("app.properties", 1), path: "/m2!old/demo-1.0.jar!/app.properties" }],
      });
      c.run({ query: "app", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      const item = last().sections.get("files")?.items[0];
      expect(item?.kind === "file" ? item.archive : undefined).toBe("demo-1.0.jar");
    });

    it("ranks .class entries in any letter case after the other files", async () => {
      const { c, last } = setup({
        findLibraryFiles: async () => [lib("com/demo/App.CLASS", 90), lib("app.properties", 1)],
      });
      c.run({ query: "app", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      expect(
        last()
          .sections.get("files")
          ?.items.map((i) => i.key),
      ).toEqual(["f:/m2/demo-1.0.jar!/app.properties", "f:/m2/demo-1.0.jar!/com/demo/App.CLASS"]);
    });

    it("doesn't ask the archives for a query that was superseded", async () => {
      const first = deferred<ReturnType<typeof fm>[]>();
      const findLibraryFiles = vi.fn(async (_query: string, _limit: number) => []);
      const { c } = setup({
        findFiles: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([]),
        findLibraryFiles,
      });
      c.run({ query: "a", tab: "files", includeNonProject: true, extra: {} });
      c.run({ query: "app", tab: "files", includeNonProject: true, extra: {} });
      await flush();
      first.resolve([fm("a.txt")]);
      await flush();
      expect(findLibraryFiles.mock.calls.map(([q]) => q)).toEqual(["app"]);
    });

    it("shows the project's files before the archives have been read", async () => {
      const pending = deferred<ReturnType<typeof lib>[]>();
      const { c, last } = setup({
        findFiles: async () => [fm("src/app.yml")],
        findLibraryFiles: () => pending.promise,
      });
      c.run({ query: "app", tab: "all", includeNonProject: true, extra: {} });
      await flush();
      expect(last().sections.get("files")).toMatchObject({ loading: true, items: [{ key: "f:/p/src/app.yml" }] });
      pending.resolve([lib("app.properties", 1)]);
      await flush();
      expect(last().sections.get("files")).toMatchObject({
        loading: false,
        items: [{ key: "f:/p/src/app.yml" }, { key: "f:/m2/demo-1.0.jar!/app.properties" }],
      });
    });
  });

  it.each(["all", "symbols"] as const)("finds database tables from the editor in %s", async (tab) => {
    const open = vi.fn();
    const { c, last } = setup({
      databaseObjects: async () =>
        ["Alpha", "Beta"].map((container) => ({
          key: container,
          name: "stock_levels",
          container,
          icon: "db-table",
          open,
        })),
    });
    c.run({ query: "stock_levels", tab, includeNonProject: false, extra: {} });
    await flush();
    const rows = buildRows(last().sections, { headers: false, mix: tab === "all" ? "stock_levels" : undefined });
    expect(rows).toMatchObject([
      { title: "stock_levels", category: "Alpha" },
      { title: "stock_levels", category: "Beta" },
    ]);
    expect(rows[0]?.key).not.toBe(rows[1]?.key);
    if (rows[1]?.kind === "action") rows[1].run?.({} as import("@/platform/context").ContextKeys);
    expect(open).toHaveBeenCalledOnce();
  });

  it("filters recent actions when disabled actions are excluded", async () => {
    const { c, last } = setup({
      actions: () => [
        { id: "blocked", title: "Blocked", run: () => {} },
        { id: "available", title: "Available", run: () => {} },
      ],
      isEnabled: (a) => a.id === "available",
      recentActions: () => ["blocked", "available"],
    });
    const recent = () => last().sections.get("recentActions")!.items;
    c.run({ query: "", tab: "actions", includeNonProject: false, includeDisabled: false, extra: {} });
    await flush();
    expect(recent()).toMatchObject([{ id: "available", enabled: true }]);

    c.run({ query: "", tab: "actions", includeNonProject: true, includeDisabled: true, extra: {} });
    await flush();
    expect(recent()).toMatchObject([
      { id: "blocked", enabled: false },
      { id: "available", enabled: true },
    ]);
  });

  it("passes the abbreviation lookup to action matching", async () => {
    const { c, last } = setup({
      actions: () => [
        { id: "image.showColorPicker", title: "Show Color Picker", run: () => {} },
        { id: "vcs.createPatch", title: "Create Patch", run: () => {} },
      ],
      abbreviations: (abbreviation) => (abbreviation === "cp" ? ["image.showColorPicker"] : undefined),
    });
    c.run({ query: "cp", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    const rows = buildRows(last().sections, { headers: false, mix: "cp" });
    expect(rows[0]).toMatchObject({ kind: "action", id: "image.showColorPicker", abbreviation: "cp", score: 15000 });
    expect(rows.some((r) => r.kind === "action" && r.id === "vcs.createPatch")).toBe(true);
  });

  it("streams each section independently", async () => {
    const files = deferred<ReturnType<typeof fm>[]>();
    const { c, last } = setup({
      findFiles: () => files.promise,
      actions: () => [{ id: "x", title: "Order Things", run: () => {} }],
    });
    c.run({ query: "ord", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    // Actions answered synchronously; files are still pending.
    expect(last().sections.get("actions")!.items).toHaveLength(1);
    expect(last().sections.get("files")!.loading).toBe(true);
    expect(last().loading).toBe(true);
    files.resolve([fm("Order.kt")]);
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/p/Order.kt"]);
  });

  it("drops late results of a superseded query and cancels its requests", async () => {
    const first = deferred<ReturnType<typeof fm>[]>();
    const findFiles = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([fm("New.kt")]);
    const lsp = deferred<never[]>();
    const { c, deps, last } = setup({ findFiles, workspaceSymbols: () => lsp.promise });
    c.run({ query: "old", tab: "files", includeNonProject: false, extra: {} });
    c.run({ query: "new", tab: "files", includeNonProject: false, extra: {} });
    first.resolve([fm("Old.kt")]);
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/p/New.kt"]);

    c.run({ query: "sym", tab: "symbols", includeNonProject: false, extra: {} });
    c.run({ query: "sym2", tab: "symbols", includeNonProject: false, extra: {} });
    expect(deps.cancel).toHaveBeenCalled();
  });

  it("limits a trailing-slash All query to directories", async () => {
    const { c, last } = setup({
      findFiles: async () => [fm("src/commission/LICENSE")],
      findDirs: async () => [{ ...fm("src/commission"), relPath: "src/commission/" }],
    });
    c.run({ query: "commission/", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((item) => item.key),
    ).toEqual(["d:/p/src/commission"]);
  });

  describe.each(["all", "files"] as const)("path queries in %s", (tab) => {
    const req = { tab, includeNonProject: false, extra: {} };

    it.each(["src/orders/", "src\\orders\\", "src\\orders/", "src/orders\\"])(
      "only asks for directories for %s",
      async (query) => {
        const findDirs = vi.fn(async () => [{ ...fm("src/orders"), relPath: "src/orders/" }]);
        const outsideFiles = vi.fn(async () => []);
        const { c, deps, last } = setup({ findDirs, outsideFiles });
        c.run({ ...req, query });
        await flush();
        expect(findDirs).toHaveBeenCalledWith("src/orders", expect.any(Number));
        expect([...last().sections.keys()]).toEqual(["files"]);
        expect(last().sections.get("files")!.items).toMatchObject([{ folder: true, name: "orders" }]);
        expect(deps.findFiles).not.toHaveBeenCalled();
        expect(outsideFiles).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["/", "/"],
      ["\\", "/"],
      ["src\\orders", "src/orders"],
    ])("still searches for files for %s", async (query, text) => {
      const findFiles = vi.fn(async () => [fm("src/orders/File.ts")]);
      const { c, last } = setup({ findFiles });
      c.run({ ...req, query });
      await flush();
      expect(findFiles).toHaveBeenCalledWith(text, expect.any(Number));
      expect(last().sections.get("files")!.items).toMatchObject([{ name: "File.ts" }]);
    });

    it.each([
      ["src\\orders\\File.ts:12", "src/orders/File.ts", null],
      ["src\\orders\\File.ts:12:3", "src/orders/File.ts", 2],
      ["src\\orders\\:12:3", "src/orders/", 2],
    ])("keeps file locations for %s", async (query, text, col) => {
      const findFiles = vi.fn(async () => [fm("src/orders/File.ts")]);
      const findDirs = vi.fn(async () => []);
      const { c, last } = setup({ findFiles, findDirs });
      c.run({ ...req, query });
      await flush();
      expect(findFiles).toHaveBeenCalledWith(text, expect.any(Number));
      expect(findDirs).not.toHaveBeenCalled();
      expect(last().sections.get("files")!.items).toMatchObject([{ name: "File.ts", line: 11, col }]);
    });
  });

  it("withdraws mixed rows while directory matches are pending", async () => {
    const pending = deferred<ReturnType<typeof fm>[]>();
    const { c, last } = setup({
      findFiles: async () => [fm("src/commission/LICENSE")],
      findDirs: vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(pending.promise),
    });
    const req = { tab: "all" as const, includeNonProject: false, extra: {} };
    c.run({ ...req, query: "commission" });
    await flush();
    expect(last().sections.get("files")!.items).toHaveLength(1);
    c.run({ ...req, query: "commission/" });
    await flush();
    expect(buildRows(last().sections, { headers: false, mix: "commission/" })).toEqual([]);
    pending.resolve([]);
    await flush();
    expect(last().sections.get("files")).toMatchObject({ items: [], loading: false, hasMore: false });
  });

  it("lists directories with the files, by score, files first on a tie", async () => {
    const { c, last } = setup({
      findFiles: async () => [
        { ...fm("src/util.ts"), score: 5 },
        { ...fm("lib/utils/a.ts"), score: 2 },
      ],
      findDirs: async () => [
        { path: "/p/src/utils", relPath: "src/utils/", score: 5, indices: [4, 5, 6, 7] },
        { path: "/p/lib/utils", relPath: "lib/utils/", score: 3, indices: [] },
      ],
    });
    c.run({ query: "util", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    const items = last().sections.get("files")!.items;
    expect(items.map((i) => i.key)).toEqual([
      "f:/p/src/util.ts",
      "d:/p/src/utils",
      "d:/p/lib/utils",
      "f:/p/lib/utils/a.ts",
    ]);
    expect(items[1]).toMatchObject({
      kind: "file",
      folder: true,
      name: "utils",
      dir: "src",
      nameIndices: [0, 1, 2, 3],
    });

    // A `File.kt:42` query asks for a file.
    c.run({ query: "util:3", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.every((i) => !("folder" in i) || !i.folder),
    ).toBe(true);
  });

  it("lists scratch files with the indexed files, ranked by name", async () => {
    const outsideFiles = vi.fn(async () => [
      { path: "/data/scratches/scratch_3.md", relPath: "Scratches/scratch_3.md" },
      { path: "/data/scratches/notes.txt", relPath: "Scratches/notes.txt" },
    ]);
    const { c, last } = setup({
      findFiles: async () => [{ ...fm("tests/test_scratch_dir.py"), score: (1 << 20) + 50 }],
      outsideFiles,
      inFileSet: (set, path) => path.startsWith("/p/") && (set === "all" || set === "test"),
    });
    c.run({ query: "scratch_3", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(last().sections.get("files")!.items[0]).toMatchObject({
      key: "f:/data/scratches/scratch_3.md",
      name: "scratch_3.md",
      dir: "Scratches",
      nameIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    });

    c.run({ query: "scratch", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/data/scratches/scratch_3.md", "f:/p/tests/test_scratch_dir.py"]);

    // Production / test file sets are project scopes.
    c.run({ query: "scratch", tab: "files", includeNonProject: false, fileSet: "test", extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).not.toContain("f:/data/scratches/scratch_3.md");
  });

  it("reads * in a Files query as a wildcard when the query as typed finds nothing", async () => {
    const index: Record<string, string[]> = {
      "User*Service": ["src/User*Service.kt"],
      UserService: ["src/User*Service.kt", "src/UserService.java"],
      "foo*.txt": [],
      "foo.txt": ["foo.txt"],
      "*Account*": [],
      Account: ["src/UserAccountService.java"],
    };
    const findFiles = vi.fn(async (q: string) => (index[q] ?? []).map(fm));
    const { c, last } = setup({
      findFiles,
      outsideFiles: async () => [{ path: "/data/scratches/foo*.txt", relPath: "Scratches/foo*.txt" }],
    });
    const files = () =>
      last()
        .sections.get("files")!
        .items.map((i) => i.key);
    const run = async (query: string, filter?: ResolvedFilter) => {
      c.run({ query, tab: "files", includeNonProject: false, filter, extra: {} });
      await flush();
      await flush();
    };

    await run("*Account*");
    expect(files()).toEqual(["f:/p/src/UserAccountService.java"]);
    await run("User*Service");
    expect(files()).toEqual(["f:/p/src/User*Service.kt"]);
    // The match as typed is filtered out: what is shown decides, not what the index found.
    await run("User*Service", {
      excludedLanguages: ["kotlin"],
      languageOf: (p) => (p.endsWith(".kt") ? "kotlin" : "java"),
    });
    expect(files()).toEqual(["f:/p/src/UserService.java"]);
    // A scratch file named with a `*` keeps the project's `foo.txt` out.
    await run("foo*.txt");
    expect(files()).toEqual(["f:/data/scratches/foo*.txt"]);
    // Nothing but wildcards stays a query that finds nothing.
    findFiles.mockClear();
    await run("./*");
    expect(findFiles.mock.calls.map(([q]) => q)).toEqual(["./*"]);
  });

  it("still searches without the * when another section shows more meanwhile", async () => {
    const typed = deferred<ReturnType<typeof fm>[]>();
    const findFiles = vi.fn(async (q: string) =>
      q === "Account" ? [fm("src/UserAccountService.java")] : typed.promise,
    );
    const { c, last } = setup({ findFiles });
    c.run({ query: "*Account*", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    c.run({ query: "*Account*", tab: "all", includeNonProject: false, extra: { text: 50 } });
    typed.resolve([]);
    await flush();
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/p/src/UserAccountService.java"]);
  });

  // #4079 follow-up: a plain Windows absolute path names an indexed file.
  it("searches a pasted Windows absolute path as its project-relative path", async () => {
    const findFiles = vi.fn(async () => [fm("pkg/service/Config.go")]);
    const { c, last } = setup({ findFiles, root: () => "E:/work/sample" });
    c.run({
      query: String.raw`e:\work\sample\pkg\service\Config.go`,
      tab: "files",
      includeNonProject: false,
      extra: {},
    });
    await flush();
    expect(findFiles).toHaveBeenCalledWith("pkg/service/Config.go", expect.any(Number));
    expect(last().sections.get("files")!.items[0]).toMatchObject({ key: "f:/p/pkg/service/Config.go" });
  });

  it("parses File.kt:42 and opens files at the line", async () => {
    const findFiles = vi.fn(async () => [fm("File.kt")]);
    const { c, last } = setup({ findFiles });
    c.run({ query: "File.kt:42:3", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(findFiles).toHaveBeenCalledWith("File.kt", 51);
    const item = last().sections.get("files")!.items[0]!;
    expect(item.kind === "file" && [item.line, item.col]).toEqual([41, 2]);
  });

  // #4080: `:digits` is a location only where a result opens at it.
  it.each([
    ["http://localhost:8080", "http://localhost", 8079, null],
    ["a:1", "a", 0, null],
    ["key: 2", "key: 2", null, null],
    ["10:30", "10", 29, null],
    ["foo.ts:12:3", "foo.ts", 11, 2],
  ])("%s: files look up %s, text search takes the query as typed", async (query, file, line, col) => {
    const findFiles = vi.fn(async (_q: string, _limit: number) => [fm("x.ts")]);
    const searchText = vi.fn(async (_r: number, _q: SearchQuery) => {});
    const { c, last } = setup({ findFiles, searchText });
    c.run({ query, tab: "all", includeNonProject: false, extra: {} });
    await flush();
    expect(findFiles.mock.calls.at(-1)![0]).toBe(file);
    const item = last().sections.get("files")!.items[0]!;
    expect(item.kind === "file" && [item.line ?? null, item.col ?? null]).toEqual([line, col]);
    expect(searchText.mock.calls.at(-1)![1].pattern).toBe(query);
    c.run({ query, tab: "text", includeNonProject: false, extra: {} });
    await flush();
    expect(searchText.mock.calls.at(-1)![1].pattern).toBe(query);
  });

  it("shows recent files for an empty query", async () => {
    const { c, last } = setup({ recentFiles: async () => ["/p/a/B.kt", "/p/C.kt"] });
    c.run({ query: "", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    expect(
      last()
        .sections.get("recent")!
        .items.map((i) => (i.kind === "file" ? i.rel : "")),
    ).toEqual(["a/B.kt", "C.kt"]);
  });

  it("re-fetches only the section whose limit changed (Show more)", async () => {
    const findFiles = vi.fn(async () => [fm("A.kt")]);
    const findSymbols = vi.fn(async () => []);
    const { c } = setup({ findFiles, findSymbols });
    c.run({ query: "a", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    c.run({ query: "a", tab: "all", includeNonProject: false, extra: { files: 15 } });
    await flush();
    expect(findFiles).toHaveBeenCalledTimes(2);
    expect(findFiles).toHaveBeenLastCalledWith("a", 31);
    expect(findSymbols).toHaveBeenCalledTimes(2); // classes + symbols once each
  });

  it("merges LSP symbols after the index answers and ignores unavailable servers", async () => {
    const lsp = deferred<never[]>();
    const { c, last } = setup({
      findSymbols: async () => [
        {
          name: "order",
          kind: "variable",
          container: null,
          path: "/p/A.kt",
          relPath: "A.kt",
          range: { start: { line: 1, col: 0 }, end: { line: 1, col: 5 } },
          definition: true,
          score: 1,
          indices: [0],
        },
      ],
      workspaceSymbols: () => lsp.promise,
    });
    c.run({ query: "ord", tab: "symbols", includeNonProject: false, extra: {} });
    await flush();
    expect(last().sections.get("symbols")!.items).toHaveLength(1);
    expect(last().sections.get("symbols")!.loading).toBe(true);
    lsp.reject({ kind: "unavailable", message: "no server" });
    await flush();
    expect(last().sections.get("symbols")!.loading).toBe(false);
    expect(last().sections.get("symbols")!.items).toHaveLength(1);
  });

  it("asks the language server for the name of a qualified symbol query", async () => {
    const workspaceSymbols = vi.fn(async () => [
      {
        name: "getTypeList",
        kind: "method" as const,
        container: "App\\Models\\Category",
        location: { path: "/p/Category.php", range: { start: { line: 4, col: 2 }, end: { line: 4, col: 13 } } },
      },
    ]);
    const { c, last } = setup({ findSymbols: async () => [], workspaceSymbols });
    c.run({ query: "Category::getTypeList", tab: "symbols", includeNonProject: false, extra: {} });
    await flush();
    expect(workspaceSymbols).toHaveBeenCalledWith(expect.anything(), "getTypeList");
    expect(
      last()
        .sections.get("symbols")!
        .items.map((i) => i.key),
    ).toEqual(["s:/p/Category.php:4:2:getTypeList"]);
  });

  it("reads * in a Classes or Symbols query as a wildcard when the query as typed finds nothing", async () => {
    const sm = (name: string, kind: "class") => ({
      name,
      kind,
      container: null,
      path: `/p/src/${name}.java`,
      relPath: `src/${name}.java`,
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      definition: true,
      score: 1,
      indices: [],
    });
    const index: Record<string, ReturnType<typeof sm>[]> = {
      UserService: [sm("UserAccountService", "class")],
    };
    const findSymbols = vi.fn(async (q: string) => index[q] ?? []);
    const ws = (name: string, kind: "class" | "method", container: string) => ({
      name,
      kind,
      container,
      location: { path: `/p/src/${name}.java`, range: { start: { line: 2, col: 0 }, end: { line: 2, col: 1 } } },
    });
    const servers: Record<string, ReturnType<typeof ws>[]> = {
      Service: [ws("OrderService", "class", "com.x")],
      find: [ws("findUser", "method", "com.x.UserAccountService")],
      "operator*": [ws("operator*", "method", "V"), ws("operatorPlus", "method", "V")],
      // A server that reads `*` as a pattern itself: its answer is kept when the retry finds nothing.
      "*Repo": [ws("UserRepo", "class", "com.x")],
    };
    const workspaceSymbols = vi.fn(async (_id: number, q: string) => servers[q] ?? []);
    const { c, last } = setup({ findSymbols, workspaceSymbols });
    const keys = (id: "classes" | "symbols") =>
      last()
        .sections.get(id)!
        .items.map((i) => i.key);
    const run = async (query: string, tab: "classes" | "symbols") => {
      c.run({ query, tab, includeNonProject: false, extra: {} });
      await flush();
      await flush();
      await flush();
    };

    await run("User*Service", "classes");
    expect(keys("classes")).toEqual(["s:/p/src/UserAccountService.java:0:0:UserAccountService"]);
    await run("*Service", "classes");
    expect(keys("classes")).toEqual(["s:/p/src/OrderService.java:2:0:OrderService"]);
    await run("*Repo", "classes");
    expect(keys("classes")).toEqual(["s:/p/src/UserRepo.java:2:0:UserRepo"]);
    // The container of a qualified query loses its `*` too.
    await run("*Account*.find", "symbols");
    expect(keys("symbols")).toEqual(["s:/p/src/findUser.java:2:0:findUser"]);
    // A match as typed is shown alone: nothing is matched without the `*` then.
    await run("operator*", "symbols");
    expect(keys("symbols")).toEqual(["s:/p/src/operator*.java:2:0:operator*"]);
    // Nothing but wildcards stays a query that finds nothing.
    findSymbols.mockClear();
    await run("*", "classes");
    expect(findSymbols.mock.calls.map(([q]) => q)).toEqual(["*"]);
  });

  it("keeps language-server classes next to index classes found without the *", async () => {
    const sm = (name: string, rel: string) => ({
      name,
      kind: "class" as const,
      container: null,
      path: `/p/${rel}`,
      relPath: rel,
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
      definition: true,
      score: 1,
      indices: [],
    });
    const index: Record<string, ReturnType<typeof sm>[]> = {
      // A literal match the filter hides: what is shown decides, not what the index found.
      "User*Service": [sm("User*Service", "src/User*Service.kt")],
      UserService: [sm("UserAccountService", "src/UserAccountService.java")],
    };
    const workspaceSymbols = vi.fn(async (_id: number, q: string) =>
      q === "UserService"
        ? [
            {
              name: "UserBillingService",
              kind: "class" as const,
              container: "com.x",
              location: {
                path: "/p/src/UserBillingService.java",
                range: { start: { line: 1, col: 0 }, end: { line: 1, col: 1 } },
              },
            },
          ]
        : [],
    );
    const { c, last } = setup({ findSymbols: vi.fn(async (q: string) => index[q] ?? []), workspaceSymbols });
    c.run({
      query: "User*Service",
      tab: "classes",
      includeNonProject: false,
      filter: { excludedLanguages: ["kotlin"], languageOf: (p) => (p.endsWith(".kt") ? "kotlin" : "java") },
      extra: {},
    });
    await flush();
    await flush();
    await flush();
    expect(
      last()
        .sections.get("classes")!
        .items.map((i) => i.key),
    ).toEqual([
      "s:/p/src/UserAccountService.java:0:0:UserAccountService",
      "s:/p/src/UserBillingService.java:1:0:UserBillingService",
    ]);
  });

  it("streams text matches up to the limit", async () => {
    const searchText = vi.fn(async (_id: number, q: SearchQuery, onFile: (f: FileMatches) => void) => {
      expect(q.maxMatches).toBe(16);
      for (let i = 0; i < 6; i++)
        onFile({
          path: `/p/${i}.kt`,
          relPath: `${i}.kt`,
          matches: [1, 2, 3].map((line) => ({ line, text: "order", ranges: [[0, 5]], textOffset: 0 })),
        });
    });
    const { c, last } = setup({ searchText });
    c.run({ query: "order", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    const text = last().sections.get("text")!;
    expect(text.items).toHaveLength(15);
    expect(text.hasMore).toBe(true);
    expect(text.loading).toBe(false);
  });

  it("expands only an explicit Text scope and ignores stale library results", async () => {
    const searches: Array<{ q: SearchQuery; onFile: (f: FileMatches) => void; done: () => void }> = [];
    const { c, deps, last } = setup({
      searchText: (_request, q, onFile) => new Promise<void>((done) => searches.push({ q, onFile, done })),
    });
    c.run({ query: "needle", tab: "text", includeNonProject: false, extra: {} });
    await flush();
    expect(searches.at(-1)!.q.scope).toEqual({ kind: "project" });
    searches.at(-1)!.done();
    await flush();
    c.run({ query: "needle", tab: "text", includeNonProject: true, fileSet: "test", extra: {} });
    await flush();
    const old = searches.at(-1)!;
    expect(old.q.scope).toEqual({ kind: "projectAndLibraries" });
    c.run({ query: "needle", tab: "text", includeNonProject: false, extra: {} });
    await flush();
    expect(searches.at(-1)!.q.scope).toEqual({ kind: "project" });
    old.onFile({
      path: "/cache/dependency.jar!/pkg/a.java",
      relPath: "dependency.jar!/pkg/a.java",
      library: true,
      matches: [{ line: 1, text: "needle", ranges: [[0, 6]], textOffset: 0 }],
    });
    old.done();
    searches.at(-1)!.done();
    await flush();
    expect(last().sections.get("text")!.items).toEqual([]);
    expect(deps.cancel).toHaveBeenCalled();
    c.run({ query: "needle", tab: "all", includeNonProject: true, extra: {} });
    await flush();
    expect(searches.at(-1)!.q.scope).toEqual({ kind: "project" });
    searches.at(-1)!.done();
  });

  it("forwards Text matching options and defaults omitted ones to false", async () => {
    const searchText = vi.fn(async (_id: number, _q: SearchQuery) => {});
    const { c } = setup({ searchText });
    c.run({
      query: "order",
      tab: "text",
      includeNonProject: false,
      filter: { mask: "", caseSensitive: true, wholeWord: true, isRegex: true },
      extra: {},
    });
    await flush();
    expect(searchText.mock.calls.at(-1)![1]).toMatchObject({
      pattern: "order",
      caseSensitive: true,
      wholeWord: true,
      isRegex: true,
    });

    c.run({
      query: "commission/",
      tab: "text",
      includeNonProject: false,
      filter: { mask: "" },
      extra: {},
    });
    await flush();
    expect(searchText.mock.calls.at(-1)![1]).toMatchObject({
      pattern: "commission/",
      caseSensitive: false,
      wholeWord: false,
      isRegex: false,
    });
  });

  it("narrows Files / Symbols / Text to Project Production or Test Files", async () => {
    const isTest = (path: string) => path.includes("/test/");
    const findFiles = vi.fn(async () => [fm("src/main/A.kt"), fm("src/test/ATest.kt")]);
    const searchText = vi.fn(async (_r: number, _q: SearchQuery) => {});
    const { c, last } = setup({
      findFiles,
      searchText,
      inFileSet: (set, path) => (set === "all" ? true : isTest(path) === (set === "test")),
    });
    c.run({ query: "a", tab: "files", includeNonProject: false, fileSet: "test", extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/p/src/test/ATest.kt"]);
    expect(findFiles).toHaveBeenLastCalledWith("a", 4 * 50 + 1);
    c.run({ query: "a", tab: "files", includeNonProject: false, fileSet: "production", extra: {} });
    await flush();
    expect(
      last()
        .sections.get("files")!
        .items.map((i) => i.key),
    ).toEqual(["f:/p/src/main/A.kt"]);
    // "All Places" ignores the narrowed scope.
    c.run({ query: "a", tab: "files", includeNonProject: true, fileSet: "production", extra: {} });
    await flush();
    expect(last().sections.get("files")!.items).toHaveLength(2);
    c.run({ query: "needle", tab: "text", includeNonProject: false, fileSet: "test", extra: {} });
    await flush();
    expect(searchText.mock.calls.at(-1)![1].scope).toEqual({ kind: "fileSet", set: "test" });
  });
});

describe("Endpoints in the All tab", () => {
  it("answers a request path with the controller method that serves it", async () => {
    const routes = [
      {
        method: "POST",
        url: "/deeplink/menu/search",
        controller: "DeepLinkController",
        methodName: "searchMenus",
        path: "/p/tg-tenant-server/src/main/java/DeepLinkController.java",
        rel: "tg-tenant-server/src/main/java/DeepLinkController.java",
        line: 45,
        col: 4,
      },
    ];
    const { c, last } = setup({ root: () => "/p", routes: async () => routes });
    c.run({ query: "/deeplink/menu/search/", tab: "endpoints", includeNonProject: false, extra: {} });
    await flush();
    expect(last().sections.get("endpoints")?.items).toHaveLength(1);
    c.run({ query: "/tg-tenant/deeplink/menu/search", tab: "all", includeNonProject: false, extra: {} });
    await flush();
    const section = last().sections.get("endpoints");
    expect(section?.items).toHaveLength(1);
    expect(section?.items[0]).toMatchObject({ kind: "symbol", container: "DeepLinkController.searchMenus", line: 45 });
    // The All tab mixes its sections into one list; an endpoint has to be in it.
    const rows = buildRows(last().sections, { headers: false, mix: "/tg-tenant/deeplink/menu/search" });
    expect(rows.map((r) => (r.kind === "symbol" ? r.container : r.kind))).toContain("DeepLinkController.searchMenus");
  });
});

describe("keyboard layout search", () => {
  const symbol = (name: string) => ({
    name,
    kind: "class" as const,
    container: null,
    path: `/p/${name}.java`,
    relPath: `${name}.java`,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
    definition: true,
    score: 1,
    indices: [],
  });

  it("searches files and symbols through the layout after the query as typed", async () => {
    resetKeyboardLayout();
    try {
      for (const [key, code] of [
        ["з", "KeyP"],
        ["к", "KeyR"],
        ["щ", "KeyO"],
        ["в", "KeyD"],
      ] as const)
        window.dispatchEvent(new KeyboardEvent("keydown", { key, code }));
      const findFiles = vi.fn(async (query: string) =>
        query === "зкщв" ? [fm("typed.ts")] : query === "prod" ? [fm("prod/app.ts")] : [],
      );
      const findSymbols = vi.fn(async (query: string) =>
        query === "зкщв" ? [symbol("Typed")] : query === "prod" ? [symbol("Prod")] : [],
      );
      const { c, last } = setup({ findFiles, findSymbols });
      c.run({ query: "зкщв", tab: "files", includeNonProject: false, extra: {} });
      await flush();
      await flush();
      expect(findFiles.mock.calls.map(([query]) => query)).toEqual(["зкщв", "prod"]);
      expect(
        last()
          .sections.get("files")!
          .items.map((item) => item.key),
      ).toEqual(["f:/p/typed.ts", "f:/p/prod/app.ts"]);

      c.run({ query: "зкщв", tab: "symbols", includeNonProject: false, extra: {} });
      await flush();
      await flush();
      expect(findSymbols.mock.calls.map(([query]) => query)).toEqual(["зкщв", "prod"]);
      expect(
        last()
          .sections.get("symbols")!
          .items.map((item) => (item.kind === "symbol" ? item.name : "")),
      ).toEqual(["Typed", "Prod"]);
    } finally {
      resetKeyboardLayout();
    }
  });
});

describe("plugin search categories", () => {
  const id = "plugin:sample:routes" as const;
  const page = (title: string) => ({
    items: [
      {
        id: "same",
        title,
        description: "Handler",
        target: { kind: "command" as const, value: { id: "open", arg: "/files /users:42" } },
      },
    ],
    hasMore: true,
  });
  const request = (query: string) => ({ query, tab: id, includeNonProject: false, extra: {} });
  it("passes the raw query, preserves provider order, bounds show more and does not query custom categories in All", async () => {
    const search = vi.fn(async () => page("Request"));
    const category = {
      id,
      title: "Routes",
      search,
      command: (c: string) => ({ id: `plugin.sample.${c}`, title: "Open", run: vi.fn() }),
    };
    const { c, last } = setup({
      categories: () => [category],
      actions: () => [{ id: "plugin.sample.open", title: "Open", run: () => {} }],
    });
    c.run(request("/files /users:42"));
    await flush();
    expect(search).toHaveBeenLastCalledWith(1, "/files /users:42", 50);
    const item = last().sections.get(id)!.items[0]!;
    expect(item).toMatchObject({ key: `${id}:same`, enabled: true });
    expect(buildRows(last().sections, { headers: false })).toHaveLength(2);
    c.run({ ...request(""), extra: { [id]: 10000 } });
    await flush();
    expect(search).toHaveBeenLastCalledWith(2, "", 200);
    expect(last().sections.get(id)!.hasMore).toBe(false);
    c.run({ ...request("query"), tab: "all" });
    await flush();
    expect(search).toHaveBeenCalledTimes(2);
  });
  it("cancels superseded work, ignores late answers and withdraws removed providers", async () => {
    const old = deferred<ReturnType<typeof page>>();
    const search = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(page("New"));
    let categories = [{ id, title: "Routes", search, command: (c: string) => ({ id: c, title: c, run: vi.fn() }) }];
    const { c, deps, last } = setup({ categories: () => categories });
    c.run(request("old"));
    c.run(request("new"));
    await flush();
    expect(deps.cancel).toHaveBeenCalledWith(1);
    old.resolve(page("Old"));
    await flush();
    expect(last().sections.get(id)!.items[0]).toMatchObject({ title: "New" });
    categories = [];
    c.invalidateCategories();
    c.run(request("new"));
    await flush();
    expect(last().sections.has(id)).toBe(false);
    c.dispose();
  });
  it("cancels close and tab switches and completes failed providers without hanging", async () => {
    const search = vi
      .fn()
      .mockRejectedValueOnce(new Error("bad provider"))
      .mockReturnValue(new Promise(() => {}));
    const { c, deps, last } = setup({
      categories: () => [{ id, title: "Routes", search, command: (c) => ({ id: c, title: c, run: vi.fn() }) }],
    });
    c.run(request("bad"));
    await flush();
    expect(last().loading).toBe(false);
    c.run(request("pending"));
    c.run({ ...request("q"), tab: "files" });
    expect(deps.cancel).toHaveBeenCalledWith(2);
    c.run(request("pending"));
    c.dispose();
    expect(deps.cancel).toHaveBeenCalledWith(3);
  });
});

describe("a pasted path outside the project", () => {
  const keys = (snap: SeSnapshot) => snap.sections.get("files")?.items.map((item) => item.key);

  it.each(["/home/me/notes/plan.md", "~/notes/plan.md", "file:///home/me/notes/plan.md", "~/notes/plan.md:12"])(
    "lists the file for %s",
    async (query) => {
      const fileAt = vi.fn(async (path: string) => (path.endsWith("/plan.md") ? "/home/me/notes/plan.md" : null));
      const { c, last } = setup({ fileAt });
      c.run({ query, tab: "files", includeNonProject: false, extra: {} });
      await flush();
      expect(keys(last())).toEqual(["f:/home/me/notes/plan.md"]);
    },
  );

  it("asks for paths only, and lists nothing for one that names no file", async () => {
    const fileAt = vi.fn(async () => null);
    const { c, last } = setup({ fileAt });
    c.run({ query: "plan.md", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(fileAt).not.toHaveBeenCalled();
    c.run({ query: "/home/me/gone.md", tab: "files", includeNonProject: false, extra: {} });
    await flush();
    expect(fileAt).toHaveBeenCalledWith("/home/me/gone.md");
    expect(keys(last())).toEqual([]);
  });
});
