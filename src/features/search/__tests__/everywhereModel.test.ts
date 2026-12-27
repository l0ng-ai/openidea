import { describe, expect, it } from "vitest";
import { resetLibrarySourceOrigins, useLibrarySourceOrigins } from "@/platform/libraryOrigin";
import type { Action } from "@/platform/actions";
import type { SymbolMatch, WorkspaceSymbol } from "@/platform/ipc";
import type { SearchablePlugin } from "@/workbench/contributions";
import {
  buildRows,
  fileItem,
  itemWeight,
  TEXT_WEIGHT,
  TOP_HIT_WEIGHT,
  withoutWildcards,
  matchActions,
  matchOutsideFiles,
  mergeSymbols,
  splitSymbolQuery,
  parseCommand,
  pluginRows,
  sectionsFor,
  stableIndex,
  symbolItem,
  textItems,
  topResultSettled,
  type SectionId,
  type SectionState,
} from "../everywhere/model";

const range = (line: number, col = 0) => ({ start: { line, col }, end: { line, col: col + 1 } });
const sym = (
  name: string,
  kind: SymbolMatch["kind"],
  path: string,
  line: number,
  container: string | null = null,
): SymbolMatch => ({
  name,
  kind,
  container,
  path,
  relPath: path.replace("/p/", ""),
  range: range(line),
  definition: true,
  score: 0,
  indices: [0],
});
const ws = (
  name: string,
  kind: WorkspaceSymbol["kind"],
  path: string,
  line: number,
  container: string | null = null,
): WorkspaceSymbol => ({
  name,
  kind,
  container,
  location: { path, range: range(line) },
});
const opts = { root: "/p", includeNonProject: false, typesOnly: false, excludeTypes: false, limit: 10 };

describe("symbolItem flavor", () => {
  it("carries the index's Kotlin flavor to the row", () => {
    const row = symbolItem({ ...sym("Registry", "class", "/p/Registry.kt", 2), flavor: "object" });
    expect(row.symbolFlavor).toBe("object");
    expect(symbolItem(sym("Plain", "class", "/p/Plain.kt", 1)).symbolFlavor).toBeUndefined();
  });
});

describe("mergeSymbols", () => {
  it("keeps index order and appends unknown LSP symbols, deduplicated", () => {
    const index = [sym("orderCount", "method", "/p/A.kt", 3), sym("ordinal", "field", "/p/B.kt", 1)];
    const lsp = [ws("orderCount", "method", "/p/A.kt", 3), ws("ordersTotal", "function", "/p/C.kt", 9)];
    const r = mergeSymbols(index, lsp, "ord", opts);
    expect(r.items.map((i) => i.name)).toEqual(["orderCount", "ordinal", "ordersTotal"]);
    expect(r.items[2]!.lsp).toBe(true);
    expect(r.items[2]!.indices).toEqual([0, 1, 2]);
    expect(r.items[2]!.rel).toBe("C.kt");
  });

  it("lists a symbol once when the language server adds its parameters", () => {
    const lsp = [
      ws("formatMoney()", "function", "/p/money.ts", 3),
      ws("add(int, int)", "method", "/p/A.java", 5),
      ws("add(int)", "method", "/p/A.java", 9),
    ];
    const money = [sym("formatMoney", "function", "/p/money.ts", 3)];
    expect(mergeSymbols(money, lsp, "formatMoney", opts).items.map((i) => i.name)).toEqual(["formatMoney"]);
    const add = [sym("add", "method", "/p/A.java", 5)];
    expect(mergeSymbols(add, lsp, "add", opts).items.map((i) => i.line)).toEqual([5, 9]);
  });

  it("matches qualified queries against the LSP symbol's container", () => {
    const lsp = [
      ws("getTypeList", "method", "/p/Category.php", 3, "App\\Models\\Category"),
      ws("getTypeList", "method", "/p/Product.php", 8, "App\\Models\\Product"),
      ws("getTypes", "function", "/p/helpers.php", 1),
    ];
    for (const query of ["Category::getTypeList", "Category.getTypeList", "Category#getTypeList", "Cat::getType"]) {
      expect(
        mergeSymbols([], lsp, query, opts).items.map((i) => i.path),
        query,
      ).toEqual(["/p/Category.php"]);
    }
    // The exact name still ranks as exact once the qualifier is taken off.
    const exact = mergeSymbols(
      [],
      [...lsp, ws("getTypeListFor", "method", "/p/Category.php", 9, "Category")],
      "Category::getTypeList",
      opts,
    );
    expect(exact.items.map((i) => i.line)).toEqual([3, 9]);
    expect(mergeSymbols([], lsp, "getTypeList", opts).items).toHaveLength(2);
  });

  it("splits a qualified symbol query like the symbol index", () => {
    expect(splitSymbolQuery("Category::getTypeList")).toEqual({ container: "Category", name: "getTypeList" });
    expect(splitSymbolQuery("app.Category.getTypeList")).toEqual({ container: "Category", name: "getTypeList" });
    expect(splitSymbolQuery("Foo#bar")).toEqual({ container: "Foo", name: "bar" });
    expect(splitSymbolQuery("order/order/index")).toEqual({ container: "order", name: "index" });
    expect(splitSymbolQuery("order.Order/index")).toEqual({ container: "Order", name: "index" });
    expect(splitSymbolQuery("\\app\\order\\Order::index")).toEqual({ container: "Order", name: "index" });
    expect(splitSymbolQuery("App\\Models\\User")).toEqual({ container: "Models", name: "User" });
    expect(splitSymbolQuery("/users")).toEqual({ container: null, name: "/users" });
    expect(splitSymbolQuery("Category::")).toEqual({ container: "Category", name: "" });
    expect(splitSymbolQuery("order")).toEqual({ container: null, name: "order" });
    expect(splitSymbolQuery(".env")).toEqual({ container: null, name: ".env" });
  });

  it("keeps a language server symbol whose own name has a slash", () => {
    const lsp = [ws("build/app", "function", "/p/Makefile", 2), ws("app", "function", "/p/a.kt", 1, "Other")];
    expect(mergeSymbols([], lsp, "build/app", opts).items.map((i) => i.name)).toEqual(["build/app"]);
  });

  it("puts exact LSP hits before fuzzy index hits", () => {
    const index = [sym("orderCount", "method", "/p/A.kt", 3)];
    const lsp = [ws("ord", "function", "/p/C.kt", 9)];
    expect(mergeSymbols(index, lsp, "ord", opts).items.map((i) => i.name)).toEqual(["ord", "orderCount"]);
  });

  it("filters non-project LSP symbols unless included", () => {
    const lsp = [ws("orderLib", "function", "/usr/lib/x.kt", 1)];
    expect(mergeSymbols([], lsp, "ord", opts).items).toHaveLength(0);
    expect(mergeSymbols([], lsp, "ord", { ...opts, includeNonProject: true }).items[0]!.rel).toBe("/usr/lib/x.kt");
  });

  it("locates library classes by their archive, not the server's document URI", () => {
    const jdt =
      "jdt://contents/opentest4j-1.3.0.jar/org.opentest4j/AssertionFailedError.class?=demo/%5C/m2%5C/opentest4j-1.3.0.jar%3Corg.opentest4j%28AssertionFailedError.class";
    const jdk = "jdt://contents/java.base/java.util/ArrayList.class?=demo/%5C/jdk%5C/lib%5C/jrt-fs.jar%60java.base";
    const lsp = [ws("AssertionFailedError", "class", jdt, 20), ws("ArrayList", "class", jdk, 100)];
    const all = { ...opts, includeNonProject: true };
    expect(mergeSymbols([], lsp, "AssertionFailedError", all).items.map((i) => [i.path, i.rel])).toEqual([
      [jdt, "opentest4j-1.3.0.jar"],
    ]);
    expect(mergeSymbols([], lsp, "ArrayList", all).items[0]!.rel).toBe("java.base");
  });

  it("locates java-analyzer cached library classes by their archive or JDK module", () => {
    const cachedJar = "/Caches/java-analyzer/sources/src/0123456789abcdef/org/demo/Bar.java";
    const cachedJdk = "/Caches/java-analyzer/sources/src/fedcba9876543210/java/util/ArrayList.java";
    useLibrarySourceOrigins.setState({
      byPath: {
        [cachedJar]: {
          archive: "/m2/demo-1.0-sources.jar",
          entry: "org/demo/Bar.java",
          binaryArchive: "/m2/demo-1.0.jar",
          decompiled: false,
        },
        [cachedJdk]: {
          archive: "/jdk-21/lib/src.zip",
          entry: "java.base/java/util/ArrayList.java",
          binaryArchive: "/jdk-21/lib/modules",
          decompiled: false,
        },
      },
      version: 1,
    });
    const all = { ...opts, includeNonProject: true };
    expect(mergeSymbols([], [ws("Bar", "class", cachedJar, 10)], "Bar", all).items[0]!.rel).toBe("demo-1.0.jar");
    expect(mergeSymbols([], [ws("ArrayList", "class", cachedJdk, 10)], "ArrayList", all).items[0]!.rel).toBe(
      "java.base",
    );
    resetLibrarySourceOrigins();
  });

  it("applies type filters and reports overflow", () => {
    const index = [
      sym("Order", "class", "/p/A.kt", 0),
      sym("order", "variable", "/p/A.kt", 2),
      sym("OrderKind", "enum", "/p/A.kt", 5),
    ];
    expect(mergeSymbols(index, [], "ord", { ...opts, typesOnly: true }).items.map((i) => i.name)).toEqual([
      "Order",
      "OrderKind",
    ]);
    expect(mergeSymbols(index, [], "ord", { ...opts, excludeTypes: true }).items.map((i) => i.name)).toEqual(["order"]);
    const limited = mergeSymbols(index, [], "ord", { ...opts, limit: 2 });
    expect(limited.items).toHaveLength(2);
    expect(limited.hasMore).toBe(true);
  });

  it("decorates callables with ()", () => {
    expect(mergeSymbols([sym("run", "function", "/p/A.kt", 0)], [], "run", opts).items[0]!.display).toBe("run()");
  });
});

describe("matchActions", () => {
  const act = (id: string, title: string, extra: Partial<Action> = {}): Action => ({
    id,
    title,
    run: () => {},
    ...extra,
  });
  const actions = [
    act("code.optimizeImports", "Optimize Imports", { category: "Code" }),
    act("run.editConfigs", "Edit Configurations…", { keywords: ["run config"] }),
    act("internal.thing", "Optimize Secret", { hidden: true }),
    act("code.reformat", "Reformat Code", { when: "editorFocus" }),
  ];
  const isEnabled = (a: Action) => a.when !== "editorFocus";

  it("matches titles with highlight indices, skipping hidden actions", () => {
    const r = matchActions(actions, "opt", { isEnabled, recent: [] });
    expect(r.map((a) => a.id)).toEqual(["code.optimizeImports"]);
    expect(r[0]!.indices).toEqual([0, 1, 2]);
  });

  it("falls back to keywords/category without indices", () => {
    const r = matchActions(actions, "run config", { isEnabled, recent: [] });
    expect(r[0]!.id).toBe("run.editConfigs");
  });

  it("ranks disabled actions lower but keeps them (greyed)", () => {
    const r = matchActions([actions[3]!, act("x.code", "Code Cleanup")], "code", { isEnabled, recent: [] });
    expect(r.map((a) => [a.id, a.enabled])).toEqual([
      ["x.code", true],
      ["code.reformat", false],
    ]);
  });

  it("boosts recently used actions", () => {
    const two = [act("a.one", "Show Diff Left"), act("a.two", "Show Diff Right")];
    expect(matchActions(two, "show diff", { isEnabled, recent: ["a.two"] })[0]!.id).toBe("a.two");
  });

  it("rejects scattered letters but keeps substrings and word starts", () => {
    const list = [
      act("a.mute", "Mute Breakpoints"),
      act("a.step", "Smart Step Into"),
      act("a.perf", "Toggle Performance Overlay (Dev)"),
      act("a.split", "Split Right"),
      act("a.menu", "Main Menu"),
    ];
    expect(matchActions(list, "main", { isEnabled, recent: [] }).map((a) => a.id)).toEqual(["a.menu"]);
    expect(matchActions(list, "split", { isEnabled, recent: [] }).map((a) => a.id)).toEqual(["a.split"]);
    expect(matchActions(list, "tpo", { isEnabled, recent: [] }).map((a) => a.id)).toEqual(["a.perf"]);
    expect(matchActions(list, "ssi", { isEnabled, recent: [] }).map((a) => a.id)).toEqual(["a.step"]);
  });

  it("returns nothing for an empty query", () => {
    expect(matchActions(actions, "  ", { isEnabled, recent: [] })).toEqual([]);
  });

  it("ranks an exact abbreviation match as a top hit above title matches", () => {
    const list = [act("a.one", "Alpha One"), act("a.two", "Create Patch")];
    const abbrevs = new Map([["cp", ["a.one"]]]);
    const r = matchActions(list, "cp", {
      isEnabled,
      recent: [],
      abbreviations: (abbr) => abbrevs.get(abbr),
    });
    expect(r.map((a) => a.id)).toEqual(["a.one", "a.two"]);
    expect(r[0]).toMatchObject({ score: TOP_HIT_WEIGHT, indices: [], abbreviation: "cp" });
    expect(r[1]!.abbreviation).toBeUndefined();
    expect(r[1]!.indices.length).toBeGreaterThan(0);
  });

  it("supports several abbreviations per action and a shared abbreviation", () => {
    const list = [act("a.one", "Alpha One"), act("a.two", "Beta Two")];
    const abbrevs = new Map([
      ["cp", ["a.one", "a.two"]],
      ["picker", ["a.one"]],
    ]);
    const lookup = (abbr: string) => abbrevs.get(abbr);
    expect(
      matchActions(list, "picker", { isEnabled, recent: [], abbreviations: lookup }).map((a) => [a.id, a.abbreviation]),
    ).toEqual([["a.one", "picker"]]);
    expect(
      matchActions(list, "cp", { isEnabled, recent: [], abbreviations: lookup }).map((a) => [
        a.id,
        a.abbreviation,
        a.score,
      ]),
    ).toEqual([
      ["a.one", "cp", TOP_HIT_WEIGHT],
      ["a.two", "cp", TOP_HIT_WEIGHT],
    ]);
  });

  it("matches abbreviations exactly and case-sensitively, not as substrings", () => {
    const list = [act("a.one", "Alpha One")];
    const lookup = (abbr: string) => (abbr === "cp" ? ["a.one"] : undefined);
    expect(matchActions(list, "cp", { isEnabled, recent: [], abbreviations: lookup })[0]!.score).toBe(TOP_HIT_WEIGHT);
    expect(matchActions(list, "CP", { isEnabled, recent: [], abbreviations: lookup })).toEqual([]);
    expect(matchActions(list, "c", { isEnabled, recent: [], abbreviations: lookup })).toEqual([]);
    expect(matchActions(list, "cp", { isEnabled, recent: [] })).toEqual([]);
  });

  it("excludes hidden actions even when they have the abbreviation", () => {
    const list = [act("a.hidden", "Secret Action", { hidden: true })];
    const lookup = () => ["a.hidden"];
    expect(matchActions(list, "xx", { isEnabled, recent: [], abbreviations: lookup })).toEqual([]);
  });

  it("keeps the disabled penalty on an abbreviation top hit", () => {
    const list = [act("a.disabled", "Alpha One", { when: "editorFocus" })];
    const lookup = () => ["a.disabled"];
    const r = matchActions(list, "cp", { isEnabled, recent: [], abbreviations: lookup });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      id: "a.disabled",
      enabled: false,
      abbreviation: "cp",
      score: TOP_HIT_WEIGHT - 150,
    });
    expect(matchActions(list, "cp", { isEnabled, recent: [], abbreviations: lookup, includeDisabled: false })).toEqual(
      [],
    );
  });

  it("keeps the recent-action boost when several actions share an abbreviation", () => {
    const list = [act("a.one", "Alpha One"), act("a.two", "Beta Two")];
    const lookup = () => ["a.one", "a.two"];
    const r = matchActions(list, "cp", { isEnabled, recent: ["a.two"], abbreviations: lookup });
    expect(r.map((a) => [a.id, a.score])).toEqual([
      ["a.two", TOP_HIT_WEIGHT + 40],
      ["a.one", TOP_HIT_WEIGHT],
    ]);
  });
});

describe("items and rows", () => {
  it("matchOutsideFiles takes - and _ for each other, the exact spelling scoring higher", () => {
    const files = [
      { path: "/s/bit-matcher.txt", relPath: "bit-matcher.txt" },
      { path: "/s/bit_matcher.txt", relPath: "bit_matcher.txt" },
    ];
    const hits = matchOutsideFiles(files, "bit_matcher");
    expect(hits.map((h) => h.relPath)).toEqual(["bit-matcher.txt", "bit_matcher.txt"]);
    expect(hits[1]!.score).toBeGreaterThan(hits[0]!.score);
    expect(hits[0]!.indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(matchOutsideFiles(files, "bit.matcher")).toEqual([]);
  });

  it("itemWeight weighs a file as if a * in the query were not there", () => {
    const f = fileItem({ path: "/p/src/UserService.java", relPath: "src/UserService.java", indices: [] }, null, null);
    expect(itemWeight(f, "User*Service")).toBe(itemWeight(f, "UserService"));
  });

  it("itemWeight prefers the query as typed, on the path too, to the one without *", () => {
    const f = fileItem({ path: "/p/src/foo-bar*/foo.ts", relPath: "src/foo-bar*/foo.ts", indices: [] }, null, null);
    // `foo*` matches the path as typed; the name `foo` without the `*` would outrank text hits.
    expect(itemWeight(f, "foo*")).toBeLessThan(TEXT_WEIGHT);
  });

  it("itemWeight weighs a language-server symbol as if a * in the query were not there", () => {
    const lsp = mergeSymbols(
      [],
      [
        {
          name: "UserAccountService",
          kind: "class",
          container: "com.x",
          location: {
            path: "/p/src/UserAccountService.java",
            range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
          },
        },
      ],
      "UserService",
      { root: "/p", includeNonProject: false, typesOnly: true, excludeTypes: false, limit: 10 },
    ).items[0]!;
    expect(itemWeight(lsp, "UserService")).toBeGreaterThan(0);
    expect(itemWeight(lsp, "User*Service")).toBe(itemWeight(lsp, "UserService"));
  });

  it("withoutWildcards skips a query the index would read as empty", () => {
    expect(withoutWildcards("User*Service")).toBe("UserService");
    expect(withoutWildcards("UserService")).toBeNull();
    for (const q of ["*", "./*", "/*", "*:0", "* :12:3"]) expect(withoutWildcards(q), q).toBeNull();
    expect(withoutWildcards("c:/proj*ect", "C:/project")).toBeNull();
    expect(withoutWildcards("c:/proj*ect/", "C:\\project\\")).toBeNull();
    expect(withoutWildcards("C:/project/src/*.kt", "C:/project")).toBe("C:/project/src/.kt");
  });

  it("fileItem splits name and directory highlights", () => {
    const f = fileItem(
      { path: "/p/src/orders/OrderController.kt", relPath: "src/orders/OrderController.kt", indices: [4, 11, 12, 16] },
      41,
      null,
    );
    expect(f.name).toBe("OrderController.kt");
    expect(f.dir).toBe("src/orders");
    expect(f.nameIndices).toEqual([0, 1, 5]);
    expect(f.line).toBe(41);
  });

  it("textItems collapses indentation and shifts ranges", () => {
    const [t] = textItems("/p/a.kt", "a.kt", [
      { line: 4, text: "\t\t  val order = 1", ranges: [[8, 13]], textOffset: 0 },
    ]);
    expect(t!.text).toBe("  val order = 1");
    expect(t!.indices).toEqual([6, 7, 8, 9, 10]);
    expect([t!.col, t!.endCol]).toEqual([8, 13]);
  });

  it("textItems keeps each window of a long line as its own item", () => {
    const items = textItems("/p/min.js", "min.js", [
      { line: 0, text: "x foo x", ranges: [[2, 5]], textOffset: 0 },
      { line: 0, text: "x foo x", ranges: [[2, 5]], textOffset: 2000 },
    ]);
    expect(new Set(items.map((i) => i.key)).size).toBe(2);
    expect(items.map((i) => i.col)).toEqual([2, 2002]);
  });

  it("buildRows orders sections, adds headers and more rows", () => {
    const sections = new Map<SectionId, SectionState>([
      [
        "actions",
        {
          items: matchActions([{ id: "a", title: "Order", run: () => {} }], "ord", {
            isEnabled: () => true,
            recent: [],
          }),
          hasMore: false,
          loading: false,
        },
      ],
      [
        "files",
        { items: [fileItem({ path: "/p/O.kt", relPath: "O.kt", indices: [] })], hasMore: true, loading: false },
      ],
      ["classes", { items: [], hasMore: false, loading: true }],
    ]);
    const rows = buildRows(sections, { headers: true });
    expect(rows.map((r) => r.kind)).toEqual(["section", "file", "more", "section", "action"]);
    expect(buildRows(sections, { headers: false }).map((r) => r.kind)).toEqual(["file", "more", "action"]);
  });

  it("buildRows interleaves the All tab by relevance, keeping each source's order", () => {
    const file = (rel: string) => fileItem({ path: `/p/${rel}`, relPath: rel, indices: [] });
    const sections = new Map<SectionId, SectionState>([
      ["files", { items: [file("src/upload_gray.py"), file("src/upgrade.py")], hasMore: true, loading: false }],
      ["symbols", { items: [symbolItem(sym("upgrade", "function", "/p/m.py", 3))], hasMore: false, loading: false }],
      [
        "text",
        {
          items: textItems("/p/a.md", "a.md", [{ line: 0, text: "upgrade", ranges: [[0, 3]], textOffset: 0 }]),
          hasMore: false,
          loading: false,
        },
      ],
    ]);
    const rows = buildRows(sections, { headers: false, mix: "upg" });
    expect(rows.map((r) => (r.kind === "more" ? `more:${r.section}` : (r as { section: SectionId }).section))).toEqual([
      "symbols",
      "files",
      "files",
      "text",
      "more:files",
    ]);
    // The index ranked upload_gray first; mixing must not reorder within files.
    expect(rows.filter((r) => r.kind === "file").map((r) => (r as { name: string }).name)).toEqual([
      "upload_gray.py",
      "upgrade.py",
    ]);
  });

  it("stableIndex keeps the selected key while rows stream in", () => {
    const sections = new Map<SectionId, SectionState>([
      [
        "files",
        {
          items: [
            fileItem({ path: "/p/A.kt", relPath: "A.kt", indices: [] }),
            fileItem({ path: "/p/B.kt", relPath: "B.kt", indices: [] }),
          ],
          hasMore: false,
          loading: false,
        },
      ],
    ]);
    const before = buildRows(sections, { headers: true });
    const key = before[2]!.key;
    sections.set("classes", {
      items: [fileItem({ path: "/p/C.kt", relPath: "C.kt", indices: [] })],
      hasMore: false,
      loading: false,
    });
    const after = buildRows(sections, { headers: true });
    expect(after[stableIndex(after, key, 2, true)]!.key).toBe(key);
    // Without a user selection the first selectable row wins.
    expect(stableIndex(after, null, -1, false)).toBe(1);
    // A vanished key after navigation clamps to the previous index.
    expect(stableIndex(after, "gone", 3, true)).toBe(3);
  });

  it("sectionsFor picks sources per tab and empty query", () => {
    expect(sectionsFor("all", true)).toEqual(["recent", "recentActions"]);
    expect(sectionsFor("classes", true)).toEqual([]);
    expect(sectionsFor("all", false)).toEqual([
      "calculator",
      "classes",
      "files",
      "symbols",
      "database",
      "endpoints",
      "actions",
      "text",
    ]);
    expect(sectionsFor("text", false)).toEqual(["text"]);
  });
});

describe("topResultSettled", () => {
  const sec = (loading: boolean, n = 0): SectionState => ({
    items: Array.from({ length: n }, () => ({}) as never),
    hasMore: false,
    loading,
  });

  it("waits while a section above the first result is loading", () => {
    expect(
      topResultSettled(
        new Map([
          ["classes", sec(true)],
          ["files", sec(false, 2)],
        ]),
      ),
    ).toBe(false);
  });

  it("is settled once the first section with items is done, even if later ones load", () => {
    expect(
      topResultSettled(
        new Map([
          ["classes", sec(false)],
          ["files", sec(false, 1)],
          ["text", sec(true)],
        ]),
      ),
    ).toBe(true);
  });

  it("with mixing waits for every source but a text search the top row already beats", () => {
    const strong: SectionState = {
      items: [fileItem({ path: "/p/upgrade.py", relPath: "upgrade.py", indices: [] })],
      hasMore: false,
      loading: false,
    };
    expect(
      topResultSettled(
        new Map([
          ["files", strong],
          ["symbols", sec(true)],
        ]),
        "upg",
      ),
    ).toBe(false);
    expect(
      topResultSettled(
        new Map([
          ["files", strong],
          ["text", sec(true)],
        ]),
        "upg",
      ),
    ).toBe(true);
    const weak = { ...strong, items: [fileItem({ path: "/p/xuxpxg.py", relPath: "xuxpxg.py", indices: [] })] };
    expect(
      topResultSettled(
        new Map([
          ["files", weak],
          ["text", sec(true)],
        ]),
        "upg",
      ),
    ).toBe(false);
  });

  it("is settled when everything finished empty", () => {
    expect(topResultSettled(new Map([["files", sec(false)]]))).toBe(true);
  });
});

describe("parseCommand", () => {
  it("lists scope commands matching the typed prefix", () => {
    const c = parseCommand("/");
    expect(c?.kind === "list" && c.rows.map((r) => (r as { name: string }).name)).toEqual([
      "/classes",
      "/files",
      "/symbols",
      "/endpoints",
      "/actions",
      "/text",
      "/plugins",
    ]);
    const fi = parseCommand("/FI");
    expect(fi?.kind === "list" && fi.rows.map((r) => r.key)).toEqual(["cmd:files"]);
    const p = parseCommand("/p");
    expect(p).toEqual({
      kind: "list",
      rows: [{ kind: "command", key: "cmd:plugins", name: "/plugins", tab: null, label: "Plugins" }],
    });
  });

  it("enters plugin mode for /plugins with an optional query", () => {
    expect(parseCommand("/plugins")).toEqual({ kind: "plugins", rest: "" });
    expect(parseCommand("/plugins ")).toEqual({ kind: "plugins", rest: "" });
    expect(parseCommand("/plugins que")).toEqual({ kind: "plugins", rest: "que" });
    expect(parseCommand("/PLUGINS theme")).toEqual({ kind: "plugins", rest: "theme" });
  });

  it("runs a complete command followed by a space", () => {
    expect(parseCommand("/files upg")).toEqual({ kind: "run", tab: "files", rest: "upg" });
    expect(parseCommand("/text ")).toEqual({ kind: "run", tab: "text", rest: "" });
  });

  it("leaves paths and other queries alone", () => {
    expect(parseCommand("/Users/me/a.py")).toBeNull();
    expect(parseCommand("/fil x")).toBeNull();
    expect(parseCommand("/plugins/foo")).toBeNull();
    expect(parseCommand("upg")).toBeNull();
  });
});

describe("pluginRows", () => {
  const plugin = (partial: Partial<SearchablePlugin> & Pick<SearchablePlugin, "id" | "name">): SearchablePlugin => ({
    version: "1.0.0",
    searchText: `${partial.id}\n${partial.name}`.toLowerCase(),
    description: `${partial.name} description`,
    enabled: true,
    busy: false,
    ...partial,
  });

  it("lists every plugin in provider order for an empty query", () => {
    const plugins = [
      plugin({ id: "hello", name: "Hello", version: "2.1.0", description: "Greets", enabled: false, busy: true }),
      plugin({ id: "toy", name: "Toy Language", version: "0.3.0" }),
    ];
    expect(pluginRows(plugins, "")).toEqual([
      {
        kind: "plugin",
        key: "plugin:hello",
        id: "hello",
        name: "Hello",
        version: "2.1.0",
        enabled: false,
        busy: true,
        description: "Greets",
        nameIndices: [],
      },
      {
        kind: "plugin",
        key: "plugin:toy",
        id: "toy",
        name: "Toy Language",
        version: "0.3.0",
        enabled: true,
        busy: false,
        description: "Toy Language description",
        nameIndices: [],
      },
    ]);
    expect(pluginRows(plugins, "   ")).toHaveLength(2);
  });

  it("fuzzy-matches names with highlight indices", () => {
    const plugins = [plugin({ id: "theme", name: "Harbor Night Theme" })];
    expect(pluginRows(plugins, "hnt")).toEqual([
      expect.objectContaining({ id: "theme", name: "Harbor Night Theme", nameIndices: [0, 7, 13] }),
    ]);
    expect(pluginRows(plugins, "night")).toEqual([expect.objectContaining({ nameIndices: [7, 8, 9, 10, 11] })]);
  });

  it("falls back to searchText substring matches without name highlights", () => {
    const plugins = [
      plugin({ id: "alpha", name: "Alpha", searchText: "alpha\npython support\nthe author" }),
      plugin({ id: "beta", name: "Beta", searchText: "beta\nnothing here" }),
    ];
    expect(pluginRows(plugins, "PYTHON")).toEqual([expect.objectContaining({ id: "alpha", nameIndices: [] })]);
    expect(pluginRows(plugins, "the author")).toEqual([expect.objectContaining({ id: "alpha", nameIndices: [] })]);
  });

  it("ranks name matches above searchText matches and keeps provider order on ties", () => {
    const plugins = [
      plugin({ id: "fallback", name: "Other", searchText: "other\ntoy example" }),
      plugin({ id: "toy-two", name: "Toy Two" }),
      plugin({ id: "toy-one", name: "Toy One" }),
    ];
    expect(pluginRows(plugins, "toy").map((r) => r.id)).toEqual(["toy-two", "toy-one", "fallback"]);
    const tied = [plugin({ id: "a", name: "Alpha One" }), plugin({ id: "b", name: "Alpha Two" })];
    expect(pluginRows(tied, "alpha").map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("returns no rows when nothing matches", () => {
    expect(pluginRows([plugin({ id: "hello", name: "Hello" })], "zzzz")).toEqual([]);
  });
});

describe("Search Everywhere initial text", () => {
  it("each tab starts with its own last query; closing remembers the text", async () => {
    const { hideSearchEverywhere, selectSearchEverywhereTab, showSearchEverywhere, useSearchEverywhere } =
      await import("../everywhere/store");
    localStorage.clear();
    showSearchEverywhere("files");
    useSearchEverywhere.setState({ query: "Order" });
    hideSearchEverywhere();
    showSearchEverywhere("classes");
    expect(useSearchEverywhere.getState().query).toBe("");
    useSearchEverywhere.setState({ query: "Pizza" });
    selectSearchEverywhereTab("symbols");
    hideSearchEverywhere();
    showSearchEverywhere("files");
    expect(useSearchEverywhere.getState().query).toBe("Order");
    hideSearchEverywhere();
    showSearchEverywhere("symbols", { query: "sel" });
    expect(useSearchEverywhere.getState().query).toBe("sel");
    hideSearchEverywhere();
    showSearchEverywhere("classes");
    expect(useSearchEverywhere.getState().query).toBe("");
    hideSearchEverywhere();
  });
});
