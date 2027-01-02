import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView, type ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { java } from "@codemirror/lang-java";
import { codeLensExtension } from "@/editor/core/cm/codeLens";
import type { OutlineItem, References } from "@/platform/ipc";
import {
  _addEditor,
  _emitEditorEvent,
  _removeEditor,
  codeLenses,
  documentSynced,
  setLibraryRoots,
  viewShown,
  type EditorDocContext,
} from "@/editor/api";

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn(),
  docPythonOutlineAt: vi.fn(),
  docOpen: vi.fn(),
  docClose: vi.fn(async () => ({ status: "ok" as const, data: null })),
  lspReferences: vi.fn(),
  cancelRequest: vi.fn<(id: number) => Promise<void>>(async () => {}),
  vcsBlame: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const python = vi.hoisted(() => ({ hierarchy: null as unknown }));
vi.mock("@/editor/navigation/pythonHierarchy", async (orig) => ({
  ...(await orig<object>()),
  projectPythonHierarchy: async () => python.hierarchy ?? Promise.reject(new Error("no graph")),
}));
const executeAction = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/platform/actions", () => ({ executeAction }));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { lensTargets, placeholderLenses, skipInheritedLifecycleUsages, usagesLensExtension } =
  await import("./codeLens");
const { foregroundStarted } = await import("./foreground");
const { lspDoc } = await import("./lsp");
const { useProject } = await import("@/platform/project");
const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { useProjectRoots } = await import("@/platform/projectRoots");
const { _resetLanguages, findLanguageDescription, loadLanguageInfos, loadSupport } =
  await import("@/editor/core/cm/languages");

const ctx = { doc: 7, path: "/p/a.rs", language: "rust", uiMode: "Rust", readOnly: false };
const views: EditorView[] = [];
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const refs = (n: number, incomplete: References["incomplete"] = null) =>
  ok({
    locations: Array.from({ length: n }, () => ({ path: "/p/b.rs", range: item("x", "function", 0).range })),
    incomplete,
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function editor(count = 1, sync?: () => Promise<void>, docCtx: EditorDocContext = ctx) {
  const view = new EditorView({
    state: EditorState.create({
      doc: Array.from({ length: count }, (_, i) => `fn f${i}() {}`).join("\n"),
      extensions: [lspDoc.of(docCtx), usagesLensExtension(), ...(sync ? [documentSynced.of(sync)] : [])],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const titles = (view: EditorView) => view.state.facet(codeLenses).map((l) => l.title);
const settle = () => vi.advanceTimersByTimeAsync(1000);

beforeEach(() => {
  vi.useFakeTimers();
  ipc.docOutline.mockReset().mockResolvedValue(ok([item("f0", "function", 0)]));
  ipc.docPythonOutlineAt.mockReset();
  ipc.lspReferences.mockReset().mockResolvedValue(refs(2));
  ipc.cancelRequest.mockClear();
  executeAction.mockClear();
  useProject.setState({
    settings: { editor: { inlay: { codeVisionUsages: true, codeVisionAuthor: false } } } as never,
  });
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  _resetLanguages();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

const item = (name: string, kind: OutlineItem["kind"], line: number, children: OutlineItem[] = []): OutlineItem => {
  const r = { start: { line, col: 0 }, end: { line, col: 1 } };
  return { name, kind, detail: null, range: r, selection_range: r, children };
};

describe("usages label", () => {
  it("is translated", async () => {
    const { usagesLabel } = await import("./codeLens");
    const { setLocale } = await import("@/platform/i18n");
    expect([0, 1, 3].map(usagesLabel)).toEqual(["no usages", "1 usage", "3 usages"]);
    await setLocale("zh");
    expect([0, 1, 3].map(usagesLabel)).toEqual(["无用法", "1 个用法", "3 个用法"]);
    await setLocale("en");
  });
});

describe("Go program entry point", () => {
  async function goEditor(source: string, path = "/p/app.go") {
    const support = await loadSupport(findLanguageDescription("Go", path)!);
    const lines = source.split("\n");
    const line = lines.length - 1;
    const main = item("main", "function", line);
    main.selection_range = {
      start: { line, col: lines[line]!.indexOf("main") },
      end: { line, col: lines[line]!.indexOf("main") + 4 },
    };
    ipc.docOutline.mockResolvedValue(ok([main]));
    const view = new EditorView({
      state: EditorState.create({
        doc: source,
        extensions: [support!, lspDoc.of({ ...ctx, path, language: "go", uiMode: "Go" }), usagesLensExtension()],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    return view;
  }

  it("hides the zero count in package main and keeps the author and date", async () => {
    const { authorLabel } = await import("./authorLens");
    const timeMs = Date.UTC(2026, 11, 21);
    const blame = { commit: "c1", author: "Test", timeMs, summary: "init" };
    ipc.vcsBlame.mockResolvedValue(ok([blame, blame]));
    ipc.lspReferences.mockResolvedValue(refs(0));
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: true, codeVisionAuthor: true } } } as never,
    });
    const view = await goEditor("package main\nfunc main() {}");
    const lenses = view.state.facet(codeLenses);
    expect(lenses.find((l) => l.kind === "usages")).toBeUndefined();
    expect(lenses.find((l) => l.kind === "author")?.title).toBe(
      authorLabel({ author: "Test", authors: ["Test"], others: 0, timeMs, status: "committed" }),
    );
  });

  it.each([
    ["package /* name */ main\nfunc main( /* empty */ ) {}", "/p/cli.go", ""],
    ["/* package main */\npackage lib\nfunc main() {}", "/p/lib.go", "no usages"],
    ["package main\nfunc (s Server) main() {}", "/p/cli.go", "no usages"],
    ["package main\nfunc main(n int) {}", "/p/cli.go", "no usages"],
    ["package main\nfunc main() int { return 1 }", "/p/cli.go", "no usages"],
    ["package main\nfunc main() {}", "/p/cli_test.go", "no usages"],
  ])("uses the package and signature in %s (%s)", async (source, path, title) => {
    ipc.lspReferences.mockResolvedValue(refs(0));
    expect(titles(await goEditor(source, path))).toEqual(title ? [title] : []);
  });

  it("keeps real references to main visible", async () => {
    expect(titles(await goEditor("package main\nfunc main() {}"))).toEqual(["2 usages"]);
  });
});

describe("usages lens targets", () => {
  it("skips callbacks and anonymous functions", () => {
    const items = [
      item("Cart", "class", 0, [
        item("count", "method", 1, [item("reduce() callback", "function", 2)]),
        item("<function>", "function", 3),
      ]),
    ];
    expect(lensTargets(items, "typescript", Text.empty).map((t) => t.name)).toEqual(["Cart", "count"]);
  });

  it("skips the PHP closures and anonymous classes Intelephense names `Closure` and `class`", () => {
    const lines = [
      "function page($query) {",
      "    return 1 |> (fn (int $x) => min($x, 100))",
      "        |> (static function ($p) { return $p; });",
      "}",
      "$o = new class { public function named() {} };",
      "function Closure() {}",
    ];
    const at = (name: string, kind: OutlineItem["kind"], line: number, word: string, children?: OutlineItem[]) => {
      const pos = { line, col: lines[line]!.indexOf(word) };
      return { ...item(name, kind, line, children), selection_range: { start: pos, end: pos } };
    };
    const items = [
      at("page", "function", 0, "page", [at("Closure", "function", 1, "fn"), at("Closure", "function", 2, "static")]),
      at("class", "class", 4, "class", [at("named", "method", 4, "named")]),
      at("Closure", "function", 5, "Closure"),
    ];
    const targets = lensTargets(items, "php", Text.of(lines));
    expect(targets.map((t) => [t.name, t.line])).toEqual([
      ["page", 0],
      ["named", 4],
      ["Closure", 5],
    ]);
  });

  it("counts a CSS selector's usages from its name, past the `.`", () => {
    const targets = lensTargets(
      [item(".button", "class", 0, [item("color", "property", 1)]), item("button", "class", 2)],
      "css",
      Text.empty,
    );
    expect(targets.map((t) => [t.name, t.col])).toEqual([
      [".button", 1],
      ["button", 0],
    ]);
  });

  it("includes member fields, constants, properties and enum constants on types without adding author hints", () => {
    const items = [
      item("Client", "class", 0, [
        item("TIMEOUT_MS", "constant", 1),
        item("endpoint", "field", 2, [item("nestedObjectKey", "property", 3)]),
        item("send", "method", 4, [item("localConst", "constant", 5)]),
      ]),
      item("Status", "enum", 6, [item("ACTIVE", "enumMember", 7)]),
      item("topLevelXmlTag", "field", 8),
    ];
    expect(lensTargets(items, "java", Text.empty).map((t) => [t.name, t.author])).toEqual([
      ["Client", true],
      ["TIMEOUT_MS", false],
      ["endpoint", false],
      ["send", true],
      ["Status", true],
      ["ACTIVE", false],
    ]);
    // Other languages show usages on types and callables only.
    for (const other of ["python", "dart", "typescript", "go"])
      expect(lensTargets(items, other, Text.empty).map((t) => t.name)).toEqual(["Client", "send", "Status"]);
  });
});

describe("author hint", () => {
  const uncommitted = { commit: "0".repeat(40), author: "Not Committed Yet", timeMs: 1, summary: "" };

  it("toggles the blame annotations on every click", async () => {
    ipc.vcsBlame.mockResolvedValue(ok([{ commit: "c1", author: "Ann", timeMs: 1, summary: "init" }]));
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: true } } } as never,
    });
    const view = editor();
    await settle();
    const author = view.state.facet(codeLenses).find((l) => l.kind === "author")!;
    expect(author.title).toContain("Ann");
    author.run!(view, new MouseEvent("click"));
    author.run!(view, new MouseEvent("click"));
    expect(executeAction.mock.calls).toEqual([["vcs.annotate"], ["vcs.annotate"]]);
  });

  it("shows a new hint for a declaration whose lines are all uncommitted", async () => {
    ipc.vcsBlame.mockResolvedValue(ok([uncommitted]));
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: true } } } as never,
    });
    const view = editor();
    await settle();
    expect(view.state.facet(codeLenses)).toEqual([
      {
        pos: 0,
        title: "new *",
        tooltip: "New in the current revision, not committed yet",
        icon: "user",
        order: 20,
        kind: "author",
        run: expect.any(Function),
      },
    ]);
  });

  it("marks a declaration with committed and uncommitted lines as modified", async () => {
    const target = item("f0", "function", 0);
    ipc.docOutline.mockResolvedValue(
      ok([{ ...target, range: { start: { line: 0, col: 0 }, end: { line: 1, col: 0 } } }]),
    );
    ipc.vcsBlame.mockResolvedValue(ok([{ commit: "c1", author: "Ann", timeMs: 1, summary: "init" }, uncommitted]));
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: true } } } as never,
    });
    const view = editor(2);
    await settle();
    const author = view.state.facet(codeLenses).find((l) => l.kind === "author")!;
    expect(author.title).toContain("Ann");
    expect(author.title).toMatch(/ \*$/);
    expect(author.tooltip).toContain("Modified in the current revision");
  });
});

describe("Python usages through a base", () => {
  const impl = { doc: 9, path: "/p/impl.py", language: "python", uiMode: "Python", readOnly: false };
  const BASE_DOC = 10;
  const span = (line: number, col: number, len: number) => ({
    start: { line, col },
    end: { line, col: col + len },
  });
  const py = (name: string, kind: OutlineItem["kind"], line: number, end: number, children: OutlineItem[] = []) => ({
    name,
    kind,
    detail: null,
    range: { start: { line, col: 0 }, end: { line: end, col: 1 } },
    selection_range: span(line, kind === "class" ? 6 : 8, name.length),
    children,
  });

  afterEach(() => {
    python.hierarchy = null;
  });

  it("counts the calls bound to the method it overrides", async () => {
    const { pythonHierarchy } = await import("@/editor/navigation/pythonHierarchy");
    python.hierarchy = pythonHierarchy(
      [
        { path: "/p/base.py", line: 0, col: 6, name: "Repository", bases: [] },
        { path: "/p/impl.py", line: 0, col: 6, name: "MysqlRepository", bases: ["Repository"] },
      ],
      { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) },
    );
    const outlines: Record<number, OutlineItem[]> = {
      [impl.doc]: [py("MysqlRepository", "class", 0, 2, [py("save", "method", 1, 2)])],
    };
    const baseOutline = [py("Repository", "class", 0, 2, [py("save", "method", 1, 2)])];
    ipc.docOutline.mockImplementation(async (doc: number) => ok(outlines[doc] ?? []));
    ipc.docPythonOutlineAt.mockImplementation(async (path: string) => ok(path === "/p/base.py" ? baseOutline : []));
    ipc.docOpen.mockImplementation(async (path: string) => ok({ id: path === "/p/base.py" ? BASE_DOC : 0 }));
    // `repo.save()` with `repo: Repository` binds to the base's declaration only.
    const call = { path: "/p/service.py", range: span(4, 13, 4) };
    ipc.lspReferences.mockImplementation(async (_request: number, doc: number) =>
      ok({ locations: doc === BASE_DOC ? [call] : [], incomplete: null }),
    );
    const view = editor(3, undefined, impl);
    await settle();
    expect(titles(view)).toEqual(["no usages", "1 usage"]);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith("/p/base.py");
    expect(ipc.lspReferences.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [impl.doc, { line: 0, col: 6 }],
      [impl.doc, { line: 1, col: 8 }],
      [BASE_DOC, { line: 1, col: 8 }],
    ]);
  });
});

describe("Vue and Svelte component usages", () => {
  const vue = { doc: 8, path: "/p/Hello.vue", language: "vue", uiMode: "Vue", readOnly: false };

  it("offers Show component usages above a .vue file, and nothing extra elsewhere", async () => {
    ipc.docOutline.mockResolvedValue(ok([]));
    const view = editor(1, undefined, vue);
    await settle();
    const lens = view.state.facet(codeLenses).find((l) => l.title === "Show component usages");
    expect(lens).toMatchObject({ pos: 0, kind: "usages" });
    const rust = editor();
    await settle();
    expect(titles(rust)).not.toContain("Show component usages");
  });

  it("offers Show component usages above a .svelte file", async () => {
    ipc.docOutline.mockResolvedValue(ok([]));
    const svelte = { doc: 9, path: "/p/Button.svelte", language: "svelte", uiMode: "Svelte", readOnly: false };
    const view = editor(1, undefined, svelte);
    await settle();
    expect(view.state.facet(codeLenses).find((l) => l.title === "Show component usages")).toMatchObject({
      pos: 0,
      kind: "usages",
    });
  });

  it("is hidden with the usages hints", async () => {
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: false } } } as never,
    });
    const view = editor(1, undefined, vue);
    await settle();
    expect(titles(view)).toEqual([]);
  });
});

describe("Code Vision switch", () => {
  it("hides usages and author while off and brings back the kinds still chosen", async () => {
    ipc.vcsBlame.mockResolvedValue(ok([{ commit: "c1", author: "Ann", timeMs: 1, summary: "init" }]));
    const inlay = (codeVision: boolean) =>
      useProject.setState({
        settings: { editor: { inlay: { codeVision, codeVisionUsages: true, codeVisionAuthor: true } } } as never,
      });
    inlay(true);
    const view = editor();
    await settle();
    expect(view.state.facet(codeLenses).map((l) => l.kind)).toEqual(["author", "usages"]);
    inlay(false);
    await settle();
    expect(titles(view)).toEqual([]);
    inlay(true);
    await settle();
    expect(view.state.facet(codeLenses).map((l) => l.kind)).toEqual(["author", "usages"]);
  });
});

describe("background usage counts", () => {
  it("uses the server's existing scope and leaves full searches to the explicit action", async () => {
    const view = editor();
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledWith(
      expect.any(Number),
      7,
      { line: 0, col: 0 },
      false,
      false,
      false,
      true,
      expect.anything(),
    );
    expect(titles(view)).toEqual(["2 usages"]);
    view.state.facet(codeLenses)[0]!.run!(view, new MouseEvent("click"));
    expect(executeAction).toHaveBeenCalledWith("find.showUsages");
  });

  it("counts nothing in library sources, where every count searches the whole project", async () => {
    const off = setLibraryRoots("test", ["/venv/lib/site-packages"]);
    try {
      const library = editor(1, undefined, { ...ctx, path: "/venv/lib/site-packages/m/a.rs" });
      const virtual = editor(1, undefined, { ...ctx, doc: 8, path: "jdt://contents/A.class", virtual: true });
      await settle();
      expect(ipc.lspReferences).not.toHaveBeenCalled();
      expect([titles(library), titles(virtual)]).toEqual([[], []]);
    } finally {
      off();
    }
  });

  it("counts nothing outside the project's own code: a server's stubs, a node_modules package", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    try {
      const stub = editor(1, undefined, { ...ctx, doc: 9, path: "/opt/server/typeshed/stdlib/typing.pyi" });
      // A transitive dependency in the package manager's store, inside the project folder.
      const store = editor(1, undefined, {
        ...ctx,
        doc: 10,
        path: "/p/node_modules/.pnpm/react@18.3.1/node_modules/react/index.d.ts",
      });
      await settle();
      expect(ipc.lspReferences).not.toHaveBeenCalled();
      expect([titles(stub), titles(store)]).toEqual([[], []]);
      const own = editor();
      await settle();
      expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
      expect(titles(own)).toEqual(["2 usages"]);
    } finally {
      useProject.setState({ project: null });
    }
  });

  it("counts nothing in a folder marked Excluded, unless a source folder inside it holds the file", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "vendor", kind: "excluded", detectedFrom: null },
        { path: "vendor/own/src", kind: "source", detectedFrom: null },
      ],
    });
    try {
      const vendored = editor(1, undefined, { ...ctx, doc: 11, path: "/p/vendor/lib/a.rs" });
      await settle();
      expect(ipc.lspReferences).not.toHaveBeenCalled();
      expect(titles(vendored)).toEqual([]);
      const own = editor(1, undefined, { ...ctx, doc: 12, path: "/p/vendor/own/src/a.rs" });
      await settle();
      expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
      expect(titles(own)).toEqual(["2 usages"]);
    } finally {
      useProject.setState({ project: null });
      useProjectRoots.setState({ root: null, detected: [] });
    }
  });

  it("allows a full search even when the server's current scope has no usages", async () => {
    ipc.lspReferences.mockResolvedValue(refs(0));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["no usages"]);
    view.state.facet(codeLenses)[0]!.run!(view, new MouseEvent("click"));
    expect(executeAction).toHaveBeenCalledWith("find.showUsages");
  });

  it('leaves out "no usages" when Show “no usages” is off', async () => {
    ipc.lspReferences.mockResolvedValue(refs(0));
    useProject.setState({
      settings: {
        editor: { inlay: { codeVisionUsages: true, codeVisionAuthor: false, codeVisionNoUsages: false } },
      } as never,
    });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
  });

  it("does not cache an incomplete count while indexing, and retries on server refresh", async () => {
    ipc.lspReferences.mockResolvedValueOnce(refs(0, "indexing"));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
    emitLocalIdeEvent({ type: "lspRefresh", kind: "codeLens", server: 1 });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("asks again for a count that came back incomplete during a short busy spell", async () => {
    // jdtls reports progress for a few milliseconds around many requests: no settle follows it.
    ipc.lspReferences.mockResolvedValueOnce(refs(0, "indexing"));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("stops asking again while the server keeps saying it is indexing, until it settles", async () => {
    ipc.lspReferences.mockResolvedValue(refs(0, "indexing"));
    const view = editor();
    for (let i = 0; i < 10; i++) {
      // oxlint-disable-next-line no-await-in-loop -- each settle advances fake timers one retry step at a time
      await settle();
    }
    expect(ipc.lspReferences).toHaveBeenCalledTimes(4);
    expect(titles(view)).toEqual([]);
    ipc.lspReferences.mockResolvedValue(refs(2));
    emitLocalIdeEvent({ type: "lspRefresh", kind: "codeLens", server: 1 });
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("keeps the shown lens while the server is busy and corrects the count once it settles", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    // Editing while the server is indexing: the re-computed count comes back incomplete.
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "busy", message: null });
    ipc.lspReferences.mockResolvedValue(refs(0, "indexing"));
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await settle();
    await settle();
    await settle();
    await settle();
    // The lens stays on its (mapped) line instead of blinking away and shifting the layout.
    expect(titles(view)).toEqual(["2 usages"]);
    // Once it settles, a complete answer replaces the stale count.
    ipc.lspReferences.mockResolvedValue(refs(0));
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "ready", message: null });
    await settle();
    expect(titles(view)).toEqual(["no usages"]);
  });

  it("opens usages at the lens's current position after edits above it", async () => {
    // The lens anchors on the identifier (`f0` at column 3), as in a real outline.
    const decl = item("f0", "function", 0);
    decl.selection_range = { start: { line: 0, col: 3 }, end: { line: 0, col: 5 } };
    ipc.docOutline.mockResolvedValue(ok([decl]));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    // Insert a line above the declaration. The lens maps down with its line, and a
    // pass with an identical count is suppressed by `sameLenses` — the click must
    // still land on the identifier, not where it was when the lens was created.
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    const declAfter = item("f0", "function", 1);
    declAfter.selection_range = { start: { line: 1, col: 3 }, end: { line: 1, col: 5 } };
    ipc.docOutline.mockResolvedValue(ok([declAfter]));
    await settle();
    const lens = view.state.facet(codeLenses).find((l) => l.kind === "usages")!;
    expect(lens.pos).toBe(4);
    lens.run!(view, new MouseEvent("click"));
    expect(view.state.selection.main.head).toBe(4);
  });

  it("cancels obsolete requests immediately on edits and ignores their late replies", async () => {
    const old = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(old.promise);
    const view = editor();
    await settle();
    const request = ipc.lspReferences.mock.calls[0]![0];
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    expect(ipc.cancelRequest).toHaveBeenCalledWith(request);
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    old.resolve(refs(99));
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("finishes the active usage-count batch when the viewport changes", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise);
    ipc.docOutline.mockResolvedValue(ok([item("f0", "function", 0), item("f110", "function", 110)]));
    const extension = usagesLensExtension();
    const view = new EditorView({
      state: EditorState.create({
        doc: Array.from({ length: 150 }, (_, i) => `fn f${i}() {}`).join("\n"),
        extensions: [lspDoc.of(ctx), extension],
      }),
      parent: document.body,
    });
    views.push(view);
    const [, plugin] = extension as readonly [unknown, ViewPlugin<{ update(update: ViewUpdate): void }>];
    const viewport = vi.spyOn(view, "viewport", "get");
    viewport.mockReturnValue({ from: 0, to: view.state.doc.line(3).to });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    viewport.mockReturnValue({ from: view.state.doc.line(109).from, to: view.state.doc.line(112).to });
    const resize = { viewportChanged: true, transactions: [] } as unknown as ViewUpdate;
    for (let i = 0; i < 3; i++) {
      view.plugin(plugin)!.update(resize);
      // oxlint-disable-next-line no-await-in-loop -- give each viewport change time to trigger a pass
      await settle();
    }
    expect(ipc.cancelRequest).not.toHaveBeenCalled();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    first.resolve(refs(2));
    await settle();
    expect(ipc.lspReferences.mock.calls.map((call) => call[2].line)).toEqual([0, 110]);
  });

  it("retries incomplete counts when indexing ends without a code-lens refresh", async () => {
    ipc.lspReferences.mockResolvedValueOnce(refs(0, "indexing"));
    const view = editor();
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "busy", message: null });
    await settle();
    expect(titles(view)).toEqual([]);
    await settle();
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "ready", message: null });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("does not repeat complete counts when the server finishes other work", async () => {
    const view = editor();
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "busy", message: null });
    await settle();
    await settle();
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "rust-analyzer", status: "ready", message: null });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("cancels all in-flight requests on destroy without starting the next batch", async () => {
    const pending = deferred<ReturnType<typeof refs>>();
    ipc.docOutline.mockResolvedValue(ok(Array.from({ length: 8 }, (_, i) => item(`f${i}`, "function", i))));
    ipc.lspReferences.mockReturnValue(pending.promise);
    const view = editor(8);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(4);
    const requests = ipc.lspReferences.mock.calls.map(([id]) => id);
    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(ipc.cancelRequest.mock.calls.map(([id]) => id)).toEqual(requests);
    pending.resolve(refs(1));
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(4);
  });

  it("gives way to a request the user waits for: cancels in-flight counts and asks again once it is done", async () => {
    const pending = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(pending.promise);
    const view = editor();
    await settle();
    const request = ipc.lspReferences.mock.calls[0]![0];
    const done = foregroundStarted();
    expect(ipc.cancelRequest).toHaveBeenCalledWith(request);
    pending.resolve(refs(99));
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    done();
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("starts no counts while a request the user waits for runs", async () => {
    const done = foregroundStarted();
    const view = editor();
    await settle();
    expect(ipc.lspReferences).not.toHaveBeenCalled();
    done();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
  });

  it("cancels pending counts when the feature is disabled", async () => {
    const pending = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValue(pending.promise);
    const view = editor();
    await settle();
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: false } } } as never,
    });
    expect(ipc.cancelRequest).toHaveBeenCalledWith(ipc.lspReferences.mock.calls[0]![0]);
    pending.resolve(refs(2));
    await settle();
    expect(titles(view)).toEqual([]);
  });

  it("does not send obsolete requests after waiting for document synchronization", async () => {
    const synced = deferred<void>();
    const view = editor(1, () => synced.promise);
    const handle = { view, ctx };
    _addEditor(handle);
    try {
      await settle();
      expect(ipc.docOutline).not.toHaveBeenCalled();
      view.destroy();
      views.splice(views.indexOf(view), 1);
      synced.resolve();
      await settle();
      expect(ipc.docOutline).not.toHaveBeenCalled();
      expect(ipc.lspReferences).not.toHaveBeenCalled();
      expect(ipc.cancelRequest).not.toHaveBeenCalled();
    } finally {
      _removeEditor(handle);
    }
  });
});

describe("usages lens delay after an edit", () => {
  async function startPass() {
    await vi.advanceTimersByTimeAsync(50);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
  }

  async function finishPass(pending: ReturnType<typeof deferred<ReturnType<typeof refs>>>, ms: number) {
    await startPass();
    await vi.advanceTimersByTimeAsync(ms);
    pending.resolve(refs(2));
    await vi.advanceTimersByTimeAsync(0);
  }

  it("waits for the last pass duration before recounting after an edit", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(5));
    const view = editor();
    await finishPass(first, 4000);
    expect(titles(view)).toEqual(["2 usages"]);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await vi.advanceTimersByTimeAsync(900);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    expect(titles(view)).toEqual(["2 usages"]);
    await vi.advanceTimersByTimeAsync(3100);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("keeps the 900 ms delay after a fast pass", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(5));
    const view = editor();
    await finishPass(first, 50);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await vi.advanceTimersByTimeAsync(899);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("does not delay the next pass after an edit by more than 10 s", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(5));
    const view = editor();
    await finishPass(first, 12_000);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await vi.advanceTimersByTimeAsync(9999);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("uses a cancelled pass's elapsed time so the next delay only grows", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(5));
    const view = editor();
    await startPass();
    await vi.advanceTimersByTimeAsync(4000);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    expect(ipc.cancelRequest).toHaveBeenCalledWith(ipc.lspReferences.mock.calls[0]![0]);
    await vi.advanceTimersByTimeAsync(900);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3100);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    first.resolve(refs(99));
    await vi.advanceTimersByTimeAsync(0);
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("still recounts 900 ms after another document is edited", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(5));
    const view = editor();
    await finishPass(first, 4000);
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.rs", baseVersion: 1, version: 2, changes: [] });
    await vi.advanceTimersByTimeAsync(900);
    await vi.advanceTimersByTimeAsync(0);
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["5 usages"]);
  });
});

describe("what else changes the delay after an edit", () => {
  /** Every reference request takes `ms` from now on; one declaration, so a pass takes as long. */
  const answerIn = (ms: number) =>
    ipc.lspReferences.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(refs(2)), ms)) as ReturnType<typeof ipc.lspReferences>,
    );
  const type = (view: EditorView) => view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(50 + ms);
  const requests = () => ipc.lspReferences.mock.calls.length;
  /** How long after now the next request goes out, to 50 ms. */
  async function nextRequestIn() {
    const before = requests();
    for (let ms = 50; ms <= 60_000; ms += 50) {
      // oxlint-disable-next-line no-await-in-loop -- time passes in steps until the request goes out
      await vi.advanceTimersByTimeAsync(50);
      if (requests() > before) return ms;
    }
    return null;
  }

  it("starts over with every edit, and shortens again once a pass was quick", async () => {
    answerIn(4_000);
    const view = editor();
    await pass(4_000);
    type(view);
    await vi.advanceTimersByTimeAsync(3_000);
    type(view);
    answerIn(50);
    expect(await nextRequestIn()).toBe(4_000);
    await vi.advanceTimersByTimeAsync(50);
    type(view);
    expect(await nextRequestIn()).toBe(900);
  });

  it("does not shrink after a pass that counted only what scrolling brought into view", async () => {
    answerIn(4_000);
    ipc.docOutline.mockResolvedValue(ok([item("f0", "function", 0), item("f110", "function", 110)]));
    const extension = usagesLensExtension();
    const view = new EditorView({
      state: EditorState.create({
        doc: Array.from({ length: 150 }, (_, i) => `fn f${i}() {}`).join("\n"),
        extensions: [lspDoc.of(ctx), extension],
      }),
      parent: document.body,
    });
    views.push(view);
    const [, plugin] = extension as readonly [unknown, ViewPlugin<{ update(update: ViewUpdate): void }>];
    const viewport = vi.spyOn(view, "viewport", "get");
    viewport.mockReturnValue({ from: 0, to: view.state.doc.line(3).to });
    await pass(4_000);
    answerIn(50);
    viewport.mockReturnValue({ from: 0, to: view.state.doc.line(112).to });
    view.plugin(plugin)!.update({ viewportChanged: true, transactions: [] } as unknown as ViewUpdate);
    expect(await nextRequestIn()).toBe(100);
    await vi.advanceTimersByTimeAsync(50);
    expect(requests()).toBe(2);
    type(view);
    expect(await nextRequestIn()).toBe(4_000);
  });

  it("is not cut short by a file changed on disk, such as this one being saved", async () => {
    answerIn(4_000);
    const view = editor();
    await pass(4_000);
    type(view);
    await vi.advanceTimersByTimeAsync(1_000);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ctx.path], removed: [], ignoreRules: [] });
    expect(await nextRequestIn()).toBe(3_000);
  });

  it("holds back nothing else: a scroll, a settings change, another document's edit", async () => {
    answerIn(4_000);
    const extension = usagesLensExtension();
    const view = new EditorView({
      state: EditorState.create({ doc: "fn f0() {}", extensions: [lspDoc.of(ctx), extension] }),
      parent: document.body,
    });
    views.push(view);
    const [, plugin] = extension as readonly [unknown, ViewPlugin<{ update(update: ViewUpdate): void }>];
    await pass(4_000);
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.rs", baseVersion: 1, version: 2, changes: [] });
    expect(await nextRequestIn()).toBe(900);
    await vi.advanceTimersByTimeAsync(4_000);
    type(view);
    view.plugin(plugin)!.update({ viewportChanged: true, transactions: [] } as unknown as ViewUpdate);
    expect(await nextRequestIn()).toBe(100);
    await vi.advanceTimersByTimeAsync(4_000);
    type(view);
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: false } } } as never,
    });
    await settle();
    expect(titles(view)).toEqual([]);
  });
});

describe("recounting when the project's documents change", () => {
  it("recounts when another document is edited (the call sites)", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.rs", baseVersion: 1, version: 2, changes: [] });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    ipc.lspReferences.mockResolvedValue(refs(5));
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.rs", baseVersion: 2, version: 3, changes: [] });
    await settle();
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("recounts when a kept tab is shown again after another document changed while hidden", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    ipc.lspReferences.mockResolvedValue(refs(5));
    // A recently used tab keeps its view, detached from the document, while hidden.
    view.dom.remove();
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.rs", baseVersion: 1, version: 2, changes: [] });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    document.body.append(view.dom);
    view.dispatch({ effects: viewShown.of(null) });
    await settle();
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("recounts when the backend patches another document (a refactoring)", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    ipc.lspReferences.mockResolvedValue(refs(3));
    emitLocalIdeEvent({ type: "docPatched", doc: 9, baseVersion: 1, version: 2, changes: [] });
    await settle();
    expect(titles(view)).toEqual(["3 usages"]);
  });

  it("leaves a backend patch of this document to the document change itself", async () => {
    editor();
    await settle();
    const calls = ipc.lspReferences.mock.calls.length;
    emitLocalIdeEvent({ type: "docPatched", doc: 7, baseVersion: 1, version: 2, changes: [] });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(calls);
  });

  it("recounts when the plugin document indexes change (an XML statement indexed after its declaration)", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    ipc.lspReferences.mockResolvedValue(refs(5));
    const { invalidateNavigationProviders } = await import("@/editor/navigationProviders");
    invalidateNavigationProviders();
    await settle();
    expect(titles(view)).toEqual(["5 usages"]);
  });

  it("recounts when files change on disk or another document closes", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 usages"]);
    ipc.lspReferences.mockResolvedValue(refs(3));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/b.rs"], removed: [] });
    await settle();
    expect(titles(view)).toEqual(["3 usages"]);
    ipc.lspReferences.mockResolvedValue(refs(4));
    _emitEditorEvent({ type: "docClosed", doc: 9, path: "/p/b.rs" });
    await settle();
    expect(titles(view)).toEqual(["4 usages"]);
  });
});

describe("file changes on disk", () => {
  const language = (id: string, extensions: string[], languageServers: string[], filenames: string[] = []) =>
    ({ id, name: id, extensions, filenames, languageServers, uiMode: null }) as never;
  const fsChanged = (modified: string[], ignoreRules: string[] = []) =>
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified, removed: [], ignoreRules });

  async function settledEditors(views: number) {
    await loadLanguageInfos({
      languages: async () => [
        language("rust", ["rs"], ["rust-analyzer"]),
        language("log", ["log"], []),
        language("dockerfile", [], ["docker-langserver"], ["Dockerfile.*"]),
      ],
    } as never);
    ipc.docOutline.mockResolvedValue(ok(Array.from({ length: 60 }, (_, i) => item(`f${i}`, "function", i))));
    for (let i = 0; i < views; i++) editor(60);
    await settle();
    const first = ipc.lspReferences.mock.calls.length;
    expect(first).toBe(40 * views);
    return first;
  }

  it.each([1, 4])("asks no new counts for events that no source file caused (%i views)", async (n) => {
    const first = await settledEditors(n);
    for (let i = 0; i < 10; i++) {
      fsChanged(["/p/logo.png"]);
      // oxlint-disable-next-line no-await-in-loop -- fake timers must advance one debounce window per file event
      await vi.advanceTimersByTimeAsync(1000);
    }
    fsChanged([], ["/p"]);
    fsChanged(["/p/debug.log", "/p/Cargo.lock"]);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [] });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(first);
  });

  it("recounts once when a source file is among the changed paths", async () => {
    const first = await settledEditors(1);
    for (let i = 0; i < 5; i++) fsChanged(["/p/logo.png", "/p/b.rs", "/p/debug.log"]);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2 * first);
  });

  it.each([
    ["a created source file", { created: ["/p/new.rs"], modified: [], removed: [] }],
    ["a removed source file", { created: [], modified: [], removed: ["/p/old.RS"] }],
    ["a file the registry matches by name", { created: [], modified: ["/p/Dockerfile.dev"], removed: [] }],
    [
      "a path without an extension (a folder, or a script found by its first line)",
      { created: [], modified: [], removed: ["/p/src/gen"] },
    ],
  ])("recounts for %s", async (_, paths) => {
    const first = await settledEditors(1);
    emitLocalIdeEvent({ type: "fsChanged", ...paths });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2 * first);
  });

  it("recounts for a file Settings › File Types assigns to a language with a server", async () => {
    useProject.setState({
      settings: {
        editor: { inlay: { codeVisionUsages: true, codeVisionAuthor: false } },
        files: { fileTypes: { rust: { patterns: ["*.tpl"] } }, fileTypeOverrides: { "/p/x.log": "rust" } },
      } as never,
    });
    const first = await settledEditors(1);
    fsChanged(["/p/page.tpl"]);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2 * first);
    fsChanged(["/p/x.log"]);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(3 * first);
  });

  it("recounts for any path while the languages are not loaded", async () => {
    ipc.docOutline.mockResolvedValue(ok(Array.from({ length: 60 }, (_, i) => item(`f${i}`, "function", i))));
    editor(60);
    await settle();
    fsChanged(["/p/logo.png"]);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(80);
  });
});

describe("inherited Dart lifecycle usages", () => {
  const textOf = (src: string) => EditorState.create({ doc: src }).doc;
  const src = [
    "class _PageState extends State<Page> {",
    "  @override",
    "  void initState() { super.initState(); }",
    "",
    "  @override",
    "  Widget build(BuildContext context) { return const SizedBox(); }",
    "",
    "  @override",
    "  void dispose() { super.dispose(); }",
    "",
    "  @override",
    "  void didUpdateWidget(Page oldWidget) { super.didUpdateWidget(oldWidget); }",
    "",
    "  @override",
    "  void didChangeDependencies() { super.didChangeDependencies(); }",
    "",
    "  Future<void> loadData() async {}",
    "",
    "  Widget buildHelper() { return const SizedBox(); }",
    "",
    "  @override Widget createState() => this;",
    "",
    "  @override",
    "  String toString() => 'page';",
    "",
    "  @override",
    "  int get hashCode => 1;",
    "",
    "  @override",
    "  bool operator ==(Object other) => other is _PageState;",
    "}",
  ].join("\n");
  const doc = textOf(src);
  const lineOf = (snippet: string) => src.split("\n").findIndex((l) => l.includes(snippet));

  it("skips Flutter @override lifecycle methods, not other Dart names", () => {
    expect(skipInheritedLifecycleUsages("dart", "initState", doc, lineOf("void initState"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "build", doc, lineOf("Widget build(BuildContext"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "dispose", doc, lineOf("void dispose"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "didUpdateWidget", doc, lineOf("void didUpdateWidget"))).toBe(true);
    expect(
      skipInheritedLifecycleUsages("dart", "didChangeDependencies", doc, lineOf("void didChangeDependencies")),
    ).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "createState", doc, lineOf("@override Widget createState"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "toString", doc, lineOf("String toString"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "hashCode", doc, lineOf("int get hashCode"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "operator ==", doc, lineOf("bool operator"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "==", doc, lineOf("bool operator"))).toBe(true);
    expect(skipInheritedLifecycleUsages("dart", "loadData", doc, lineOf("Future<void> loadData"))).toBe(false);
    expect(skipInheritedLifecycleUsages("dart", "buildHelper", doc, lineOf("Widget buildHelper"))).toBe(false);
    expect(skipInheritedLifecycleUsages("dart", "_PageState", doc, 0)).toBe(false);
    expect(skipInheritedLifecycleUsages("rust", "build", doc, lineOf("Widget build(BuildContext"))).toBe(false);
  });

  it("does not skip a lifecycle name that is not an override", () => {
    const plain = textOf("void dispose() {}\nWidget build() { return const SizedBox(); }");
    expect(skipInheritedLifecycleUsages("dart", "dispose", plain, 0)).toBe(false);
    expect(skipInheritedLifecycleUsages("dart", "build", plain, 1)).toBe(false);
  });
});

describe("Dart Code Vision references", () => {
  const dart = { doc: 11, path: "/p/page.dart", language: "dart", uiMode: "Dart", readOnly: false };
  const src = [
    "class _PageState extends State<Page> {",
    "  @override",
    "  void initState() {}",
    "  @override",
    "  Widget build(BuildContext context) { return const SizedBox(); }",
    "  Future<void> loadData() async {}",
    "  void refresh() {}",
    "}",
  ].join("\n");

  it("does not query references for @override lifecycle methods", async () => {
    ipc.docOutline.mockResolvedValue(
      ok([
        item("_PageState", "class", 0, [
          item("initState", "method", 2),
          item("build", "method", 4),
          item("loadData", "method", 5),
          item("refresh", "method", 6),
        ]),
      ]),
    );
    const view = new EditorView({
      state: EditorState.create({
        doc: src,
        extensions: [lspDoc.of(dart), usagesLensExtension()],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    expect(ipc.lspReferences.mock.calls.map((c) => c[2])).toEqual([
      { line: 0, col: 0 },
      { line: 5, col: 0 },
      { line: 6, col: 0 },
    ]);
    expect(titles(view)).toEqual(["2 usages", "2 usages", "2 usages"]);
  });

  it("asks Dart references one at a time", async () => {
    const pending = deferred<ReturnType<typeof refs>>();
    ipc.docOutline.mockResolvedValue(ok(Array.from({ length: 8 }, (_, i) => item(`f${i}`, "function", i))));
    ipc.lspReferences.mockReturnValue(pending.promise);
    const view = new EditorView({
      state: EditorState.create({
        doc: Array.from({ length: 8 }, (_, i) => `void f${i}() {}`).join("\n"),
        extensions: [lspDoc.of(dart), usagesLensExtension()],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    pending.resolve(refs(1));
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(8);
  });

  it("does not start a new Dart references wave until a cancelled request has finished", async () => {
    const first = deferred<ReturnType<typeof refs>>();
    ipc.lspReferences.mockReturnValueOnce(first.promise).mockResolvedValue(refs(2));
    ipc.docOutline.mockResolvedValue(ok([item("loadData", "function", 0)]));
    const view = new EditorView({
      state: EditorState.create({
        doc: "void loadData() {}",
        extensions: [lspDoc.of(dart), usagesLensExtension()],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    _emitEditorEvent({ type: "docChanged", doc: 9, path: "/p/b.dart", baseVersion: 1, version: 2, changes: [] });
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(1);
    first.resolve(refs(1));
    await settle();
    expect(ipc.lspReferences).toHaveBeenCalledTimes(2);
    expect(titles(view)).toEqual(["2 usages"]);
  });
});

describe("rows held for Java usages", () => {
  const source = [
    "package p;", // 0
    "", // 1
    "public class A {", // 2
    "    A() {}", // 3
    "    void run() {", // 4
    "        class Local { void x() {} }", // 5
    "    }", // 6
    "    interface I { void m(); }", // 7
    "}", // 8
  ].join("\n");
  const javaCtx = { doc: 9, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false };
  const javaInfo = (languageServers: string[]) =>
    ({ id: "java", name: "Java", extensions: ["java"], filenames: [], languageServers, uiMode: "Java" }) as never;
  beforeEach(async () => {
    await loadLanguageInfos({ languages: async () => [javaInfo(["java-analyzer"])] } as never);
  });
  const javaEditor = (docCtx: EditorDocContext = javaCtx) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: source,
        extensions: [java(), lspDoc.of(docCtx), usagesLensExtension(), codeLensExtension],
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  };
  const lines = (view: EditorView, placeholder: boolean) =>
    view.state
      .facet(codeLenses)
      .filter((l) => !!l.placeholder === placeholder)
      .map((l) => view.state.doc.lineAt(l.pos).number - 1);
  const nameAt = (name: string, kind: OutlineItem["kind"], line: number, col: number): OutlineItem => {
    const r = { start: { line, col }, end: { line, col: col + name.length } };
    return { name, kind, detail: null, range: r, selection_range: r, children: [] };
  };

  it("keeps Java usages and the author when only Inheritors is disabled", async () => {
    await loadLanguageInfos({ languages: async () => [javaInfo(["jdtls"])] } as never);
    const inlay = { codeVision: true, codeVisionUsages: true, codeVisionAuthor: true, codeVisionInheritors: false };
    useProject.setState({ settings: { editor: { inlay } } as never });
    const blame = { commit: "c1", author: "Ann", timeMs: 1, summary: "init" };
    ipc.vcsBlame.mockResolvedValue(ok(source.split("\n").map(() => blame)));
    ipc.docOutline.mockResolvedValue(ok([nameAt("run", "method", 4, 9)]));
    const view = javaEditor();
    await settle();
    const shown = view.state.facet(codeLenses);
    expect(shown.find((l) => l.kind === "usages" && !l.placeholder)?.title).toBe("2 usages");
    expect(shown.find((l) => l.kind === "author")?.title).toContain("Ann");
  });

  it("finds the declarations and member fields from the syntax tree, at their names, but none inside a body", () => {
    const withFields = [
      "package p;",
      "public class A {",
      "    private static final int TIMEOUT = 5;",
      "    private final Runnable task = new Runnable() { int inner; public void run() {} };",
      "    enum E { ONE }",
      "    interface I { int MAX = 1; void m(); }",
      "    void go() { int local = 0; }",
      "}",
    ].join("\n");
    const fieldState = EditorState.create({ doc: withFields, extensions: [java()] });
    expect(
      placeholderLenses(fieldState, "usages").map((l) => [
        fieldState.doc.lineAt(l.pos).number - 1,
        fieldState.sliceDoc(l.pos, l.pos + 3),
      ]),
    ).toEqual([
      [1, "A {"],
      [2, "TIM"],
      [3, "tas"],
      [4, "E {"],
      [4, "ONE"],
      [5, "I {"],
      [5, "MAX"],
      [5, "m()"],
      [6, "go("],
    ]);
    expect(
      placeholderLenses(fieldState, "author").map((l) => [
        fieldState.doc.lineAt(l.pos).number - 1,
        fieldState.sliceDoc(l.pos, l.pos + 3),
      ]),
    ).toEqual([
      [1, "A {"],
      [4, "E {"],
      [5, "I {"],
      [5, "m()"],
      [6, "go("],
    ]);

    const state = EditorState.create({ doc: source, extensions: [java()] });
    const held = placeholderLenses(state);
    expect(held.map((l) => [state.doc.lineAt(l.pos).number - 1, state.sliceDoc(l.pos, l.pos + 3)])).toEqual([
      [2, "A {"],
      [3, "A()"],
      [4, "run"],
      [7, "I {"],
      [7, "m()"],
    ]);
    expect(held.every((l) => l.placeholder && l.kind === "usages")).toBe(true);
    expect(placeholderLenses(EditorState.create({ doc: source }))).toEqual([]);
  });

  it("holds the rows from the first frame, invisibly, before any count runs", () => {
    const view = javaEditor();
    expect(ipc.docOutline).not.toHaveBeenCalled();
    expect(lines(view, true)).toEqual([2, 3, 4, 7, 7]);
    const rows = [...view.dom.querySelectorAll(".cm-openidea-lens")];
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.getAttribute("aria-hidden") === "true")).toBe(true);
    expect(view.dom.querySelectorAll(".cm-openidea-lensPlaceholder")).toHaveLength(5);
  });

  it("replaces a held row with its count, keeps one still counting, and frees one no count comes for", async () => {
    ipc.docOutline.mockResolvedValue(ok([nameAt("A", "class", 2, 13), nameAt("run", "method", 4, 9)]));
    // `run`'s first count comes back incomplete (the server is busy): it is asked again.
    let runCounts = 0;
    ipc.lspReferences.mockImplementation(async (_id: number, _doc: number, at: { line: number }) =>
      at.line === 4 && runCounts++ === 0 ? refs(0, "indexing") : refs(at.line === 4 ? 1 : 2),
    );
    const view = javaEditor();
    await settle();
    // Lines 3 and 7 are no outline targets: no count comes for them.
    expect([lines(view, false), lines(view, true)]).toEqual([[2], [4]]);
    await settle();
    expect([lines(view, false), lines(view, true)]).toEqual([[2, 4], []]);
    expect(titles(view)).toEqual(["2 usages", "1 usage"]);
    expect(view.dom.querySelector(".cm-openidea-lensPlaceholder")).toBeNull();
  });

  it("holds no rows again once a pass has counted, while the user types", async () => {
    ipc.docOutline.mockResolvedValue(ok([]));
    const view = javaEditor();
    await settle();
    expect(view.state.facet(codeLenses)).toEqual([]);
    view.dispatch({ changes: { from: view.state.doc.line(5).to, insert: " int y;" } });
    expect(view.state.facet(codeLenses)).toEqual([]);
  });

  it("holds nothing for a language with no language server, where no count can come", async () => {
    _resetLanguages();
    await loadLanguageInfos({ languages: async () => [javaInfo([])] } as never);
    const view = javaEditor();
    expect(lines(view, true)).toEqual([]);
    await settle();
    expect(lines(view, true)).toEqual([]);
  });

  it("holds nothing where no count runs: Code Vision usages off, or a library source", () => {
    const off = setLibraryRoots("test", ["/lib"]);
    try {
      expect(lines(javaEditor({ ...javaCtx, doc: 10, path: "/lib/A.java" }), true)).toEqual([]);
    } finally {
      off();
    }
    useProject.setState({
      settings: { editor: { inlay: { codeVisionUsages: false, codeVisionAuthor: false } } } as never,
    });
    expect(lines(javaEditor(), true)).toEqual([]);
  });

  it("shows usages on Java fields without showing author hints on them", async () => {
    const fieldSource = [
      "package p;",
      "public class Client {",
      "    private static final int TIMEOUT = 5000;",
      '    private final String url = "/";',
      "    public String getUrl() { return url; }",
      "}",
    ].join("\n");
    useProject.setState({
      settings: {
        editor: {
          inlay: {
            codeVision: true,
            codeVisionUsages: true,
            codeVisionUsagesPosition: "right",
            codeVisionAuthor: true,
            codeVisionAuthorPosition: "right",
          },
        },
      } as never,
    });
    const blame = { commit: "0".repeat(40), author: "Not Committed Yet", timeMs: 1, summary: "" };
    ipc.vcsBlame.mockResolvedValue(ok(fieldSource.split("\n").map(() => blame)));
    ipc.docOutline.mockResolvedValue(
      ok([
        {
          ...nameAt("Client", "class", 1, 13),
          children: [
            nameAt("TIMEOUT", "constant", 2, 29),
            nameAt("url", "field", 3, 25),
            nameAt("getUrl", "method", 4, 18),
          ],
        },
      ]),
    );
    ipc.lspReferences.mockImplementation(async (_id: number, _doc: number, at: { line: number }) =>
      refs(at.line === 2 ? 1 : at.line === 3 ? 2 : 3),
    );
    const view = new EditorView({
      state: EditorState.create({
        doc: fieldSource,
        extensions: [java(), lspDoc.of(javaCtx), usagesLensExtension(), codeLensExtension],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    const byLine = view.state.facet(codeLenses).map((l) => [view.state.doc.lineAt(l.pos).number - 1, l.kind, l.title]);
    expect(byLine).toEqual([
      [1, "author", "new *"],
      [1, "usages", "3 usages"],
      [2, "usages", "1 usage"],
      [3, "usages", "2 usages"],
      [4, "author", "new *"],
      [4, "usages", "3 usages"],
    ]);
  });

  it("holds top rows for the author when usages are placed at the end of the line", async () => {
    useProject.setState({
      settings: {
        editor: {
          inlay: {
            codeVision: true,
            codeVisionUsages: true,
            codeVisionUsagesPosition: "right",
            codeVisionAuthor: true,
            codeVisionAuthorPosition: "top",
          },
        },
      } as never,
    });
    const blame = { commit: "c1", author: "Ann", timeMs: 1, summary: "init" };
    ipc.vcsBlame.mockResolvedValue(ok(source.split("\n").map(() => blame)));
    ipc.docOutline.mockResolvedValue(ok([nameAt("A", "class", 2, 13), nameAt("run", "method", 4, 9)]));
    const view = javaEditor();
    expect(
      view.state
        .facet(codeLenses)
        .filter((l) => l.placeholder)
        .every((l) => l.kind === "author"),
    ).toBe(true);
    await settle();
    expect(view.state.facet(codeLenses).filter((l) => l.placeholder)).toEqual([]);
    expect(view.state.facet(codeLenses).filter((l) => l.kind === "author")).toHaveLength(2);
    expect(view.state.facet(codeLenses).filter((l) => l.kind === "usages")).toHaveLength(2);
  });
});

describe("fast open, viewport margin and scroll retention", () => {
  it("prioritizes on-screen declarations over margin lines above the viewport", async () => {
    ipc.docOutline.mockResolvedValue(ok(Array.from({ length: 80 }, (_, i) => item(`f_${i}`, "function", i))));
    const extension = usagesLensExtension();
    const view = new EditorView({
      state: EditorState.create({
        doc: Array.from({ length: 80 }, (_, i) => `fn f_${i}() {}`).join("\n"),
        extensions: [lspDoc.of(ctx), extension],
      }),
      parent: document.body,
    });
    views.push(view);
    const viewport = vi.spyOn(view, "viewport", "get");
    // Lines 20..54 (35 lines) are on screen; lines 10..19 (10 lines) are in the margin above.
    viewport.mockReturnValue({ from: view.state.doc.line(21).from, to: view.state.doc.line(55).to });
    await settle();
    const askedLines = ipc.lspReferences.mock.calls.map((c) => c[2].line);
    expect(askedLines).toHaveLength(40);
    // Every on-screen line (20..54) is counted in this pass rather than starved by margin lines 10..19.
    for (let line = 20; line <= 54; line++) expect(askedLines).toContain(line);
  });

  it("keeps already-counted usages and whole-file authors when scrolling away and back without pre-counting off-screen targets", async () => {
    const commit = vi.fn(() => "0".repeat(40));
    const blame = {
      get commit() {
        return commit();
      },
      author: "Not Committed Yet",
      timeMs: 1,
      summary: "",
    };
    ipc.vcsBlame.mockResolvedValue(ok(Array.from({ length: 200 }, () => blame)));
    ipc.docOutline.mockResolvedValue(ok([item("topFn", "function", 0), item("bottomFn", "function", 180)]));
    ipc.lspReferences.mockImplementation(async (_id: number, _doc: number, at: { line: number }) =>
      refs(at.line === 0 ? 3 : 1),
    );
    useProject.setState({
      settings: { editor: { inlay: { codeVision: true, codeVisionUsages: true, codeVisionAuthor: true } } } as never,
    });
    const extension = usagesLensExtension();
    const view = new EditorView({
      state: EditorState.create({
        doc: Array.from({ length: 200 }, (_, i) => `fn f${i}() {}`).join("\n"),
        extensions: [lspDoc.of(ctx), extension],
      }),
      parent: document.body,
    });
    views.push(view);
    const [, plugin] = extension as readonly [unknown, ViewPlugin<{ update(update: ViewUpdate): void }>];
    const viewport = vi.spyOn(view, "viewport", "get");
    viewport.mockReturnValue({ from: 0, to: view.state.doc.line(10).to });

    // Initial pass counts visible `topFn` only (no pre-counting of off-screen `bottomFn`),
    // while publishing whole-file author hints for both declarations.
    await vi.advanceTimersByTimeAsync(80);
    expect(ipc.lspReferences.mock.calls.map((c) => c[2].line)).toEqual([0]);
    expect(titles(view)).toEqual(["new *", "3 usages", "new *"]);

    expect(commit).toHaveBeenCalled();
    commit.mockClear();

    // Scrolling to the bottom counts `bottomFn` and keeps `topFn`'s count and author hint.
    ipc.lspReferences.mockClear();
    viewport.mockReturnValue({ from: view.state.doc.line(170).from, to: view.state.doc.line(195).to });
    view.plugin(plugin)!.update({ viewportChanged: true, transactions: [] } as unknown as ViewUpdate);
    await vi.advanceTimersByTimeAsync(150);
    expect(ipc.lspReferences.mock.calls.map((c) => c[2].line)).toEqual([180]);
    expect(titles(view)).toEqual(["new *", "3 usages", "new *", "1 usage"]);

    // Scrolling back to the top still has `topFn` immediately (0 ms, no disappearance or recount).
    ipc.lspReferences.mockClear();
    viewport.mockReturnValue({ from: 0, to: view.state.doc.line(10).to });
    view.plugin(plugin)!.update({ viewportChanged: true, transactions: [] } as unknown as ViewUpdate);
    expect(titles(view)).toEqual(["new *", "3 usages", "new *", "1 usage"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(ipc.lspReferences).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();

    // A real change to the blame still replaces both hints, including the off-screen one.
    const line = { commit: "c1", author: "Ann", timeMs: Date.UTC(2025, 5, 15), summary: "init" };
    ipc.vcsBlame.mockResolvedValue(ok(Array.from({ length: 200 }, () => line)));
    (await import("./authorLens")).clearBlameCache();
    await settle();
    expect(titles(view)).toEqual([
      expect.stringContaining("Ann"),
      "3 usages",
      expect.stringContaining("Ann"),
      "1 usage",
    ]);
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        general: { dateFormat: { overrideSystem: true, pattern: "yyyy" } },
      } as never,
    });
    await settle();
    expect(titles(view)).toEqual(["Ann 2025", "3 usages", "Ann 2025", "1 usage"]);

    // So does another UI language.
    const { setLocale } = await import("@/platform/i18n");
    const { authorSummary, authorTooltip } = await import("./authorLens");
    const tooltips = () =>
      view.state
        .facet(codeLenses)
        .filter((l) => l.kind === "author")
        .map((l) => l.tooltip);
    const english = tooltips();
    await setLocale("zh");
    try {
      view.dispatch({ effects: viewShown.of(null) });
      await settle();
      const tooltip = authorTooltip(authorSummary([line], 0, 0)!);
      expect(tooltips()).toEqual([tooltip, tooltip]);
      expect(tooltips()).not.toEqual(english);
    } finally {
      await setLocale("en");
    }
  });
});
