import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CallHierarchy,
  HierarchyItem,
  LanguageInfo_Serialize,
  Location,
  OutlineItem,
  SymbolKind,
} from "@/bindings";
import type { HierarchyNode } from "./hierarchy";

const hint = vi.fn();
const reportError = vi.fn();
const hide = vi.hoisted(() => vi.fn());
const show = vi.hoisted(() => vi.fn());
const projectSelection = vi.hoisted(() => vi.fn<() => string[]>(() => []));
const projectFolders = vi.hoisted(() => vi.fn<() => string[]>(() => []));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show, hide }),
  projectViewSelection: () => projectSelection(),
  projectViewFolders: () => projectFolders(),
}));

const range = (l1: number, c1: number, l2: number, c2: number) => ({
  start: { line: l1, col: c1 },
  end: { line: l2, col: c2 },
});
const outlineItem = (
  name: string,
  kind: SymbolKind,
  r: ReturnType<typeof range>,
  nameAt: [number, number],
  children: OutlineItem[] = [],
): OutlineItem => ({
  name,
  detail: null,
  kind,
  range: r,
  selection_range: range(nameAt[0], nameAt[1], nameAt[0], nameAt[1] + name.length),
  children,
});
// class Orders { void list() { int x = 1; } }  — class on lines 0-10, `list` on lines 2-6.
const OUTLINE = [
  outlineItem(
    "Orders",
    "class",
    range(0, 0, 10, 1),
    [0, 6],
    [
      outlineItem("list", "method", range(2, 2, 6, 3), [2, 7]),
      outlineItem("count", "field", range(8, 2, 8, 12), [8, 6]),
    ],
  ),
];

const item = (name: string, fromRanges: HierarchyItem["fromRanges"] = []): HierarchyItem => ({
  name,
  kind: "method",
  detail: null,
  path: "/p/Caller.java",
  range: range(10, 0, 20, 1),
  selectionRange: range(10, 7, 10, 7 + name.length),
  fromRanges,
});

const callHierarchy = vi.fn((): CallHierarchy => ({
  items: [item("main", [range(12, 4, 12, 8)])],
  incomplete: null,
}));
const cancelRequest = vi.fn(async () => undefined);
// Subtypes by the line of the type asked about: the caret's type → Long (30), Striped64 (40); Striped64 → LongAdder (50).
const typeItem = (name: string, line: number): HierarchyItem => ({
  ...item(name),
  kind: "class",
  path: "/p/Types.java",
  selectionRange: range(line, 0, line, name.length),
});
const subtypesByLine = (pos: { line: number; col: number }): HierarchyItem[] =>
  pos.line === 40
    ? [typeItem("LongAdder", 50)]
    : pos.line < 30
      ? [typeItem("Long", 30), typeItem("Striped64", 40)]
      : [];
const typeHierarchy = vi.fn(subtypesByLine);
/** The type the server finds at a position. */
let typeRoot: (pos: { line: number; col: number }) => HierarchyItem | null = () => null;
// The positions a hierarchy request is answered at; anything else is "no symbol".
let servedAt = (pos: { line: number; col: number }) => pos.line === 2 && pos.col === 7;
// Python: basedpyright and pyrefly declare no type hierarchy; the IDE's inheritance graph answers.
const models = "/lib/langchain_core/language_models/chat_models.py";
const library = [
  { path: models, line: 0, col: 6, name: "BaseChatModel", bases: [] },
  { path: models, line: 1, col: 6, name: "Alpha", bases: ["BaseChatModel"] },
  { path: models, line: 2, col: 6, name: "Beta", bases: ["BaseChatModel"] },
  { path: "/lib/other.py", line: 0, col: 6, name: "BaseChatModel", bases: [] },
  { path: "/lib/other.py", line: 1, col: 6, name: "Wrong", bases: ["BaseChatModel"] },
];
const langInfo = (id: string, servers: string[]): LanguageInfo_Serialize => ({
  id,
  name: id,
  extensions: [],
  uiMode: null,
  lineComment: null,
  blockComment: null,
  indent: null,
  languageServers: servers,
});
let fsLanguage = vi.fn(async (_path: string) => "java");
let languages = vi.fn(async (): Promise<LanguageInfo_Serialize[]> => [langInfo("java", ["jdtls"])]);
const fileClasses = vi.fn(async (path: string) => library.filter((c) => c.path === path));
const relatedClasses = vi.fn(async (path: string, pos: { line: number }) =>
  library.some((c) => c.path === path && c.line === pos.line) ? library : [],
);
const graph = [
  { path: "/p/base.py", line: 0, col: 6, name: "Base", bases: [] },
  { path: "/p/mid.py", line: 0, col: 6, name: "Middle", bases: ["Base"] },
  { path: "/p/leaf.py", line: 0, col: 6, name: "Leaf", bases: ["Middle"] },
  { path: "/p/path.py", line: 0, col: 6, name: "Path", bases: [] },
  { path: "/p/path.py", line: 3, col: 6, name: "CachedPath", bases: ["Path"] },
];
// The project index is the production entry: build one from the graph above so the
// tests never reach the IPC the real fetch needs.
vi.mock("@/editor/navigation/inheritanceGraph", async (orig) => {
  const real = await orig<typeof import("@/editor/navigation/inheritanceGraph")>();
  const index = real.inheritanceIndex(graph, { readFiles: async () => new Map() });
  const subclasses = await real.subclassMap(index);
  return {
    ...real,
    pythonInheritanceGraph: async () => graph,
    projectPythonIndex: async () => ({ classes: graph, index, subclasses: async () => subclasses }),
  };
});
/** Where the server finds the symbol at a position declared. */
let definition: (pos: { line: number; col: number }) => Location[] | Promise<Location[]> = () => [];
let serverUnavailable = false;
/** What an app gets from a remote backend of a build without the rooted command. */
let olderBackend: Error | null = null;
/** How long the caret's edits take to reach the backend. */
let caretSynced: () => Promise<void> = async () => {};
/** How long a document takes to open before a hierarchy request. */
let openDocument: (path: string) => Promise<void> = async () => {};
/** A partial answer a Python server gives (it resolved only its own root). */
let servedOverride: HierarchyItem[] | null = null;
let caret = { doc: 1, path: "/p/Orders.java", line: 4, col: 10, word: "x", view: null };
let noActiveEditor = false;
// class Shop { void sell() {} void open() {} }, in a document of its own.
const SHOP_DOC = 2;
const SHOP = [
  outlineItem(
    "Shop",
    "class",
    range(20, 0, 30, 1),
    [20, 6],
    [
      outlineItem("sell", "method", range(21, 2, 23, 3), [21, 7]),
      outlineItem("open", "method", range(25, 2, 27, 3), [25, 7]),
    ],
  ),
];
/** Every document's outline but Shop.java's (the classes of Types.java sit below Orders' lines). */
let outline: OutlineItem[] = OUTLINE;
const outlineOf = async (doc: number) => (doc === SHOP_DOC ? SHOP : outline);
let docOutline: (doc: number) => Promise<OutlineItem[]> = outlineOf;

vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: async <T>(p: Promise<T>) => p,
    commands: {
      ...real.commands,
      fsLanguage: (path: string) => fsLanguage(path),
      languages: () => languages(),
      docOutline: (doc: number) => docOutline(doc),
      cancelRequest,
      navPythonFileClasses: fileClasses,
      navPythonLibraryClasses: relatedClasses,
      lspGoto: async (_doc: number, pos: { line: number; col: number }) => definition(pos),
      lspGotoDefinition: async (_doc: number, pos: { line: number; col: number }) => ({
        targets: await definition(pos),
        origin: null,
      }),
      lspRootedTypeHierarchy: async (_request: number, _doc: number, pos: { line: number; col: number }) => {
        if (serverUnavailable) throw new real.IpcError({ kind: "unavailable", message: "no type hierarchy" });
        if (olderBackend) throw olderBackend;
        const root = typeRoot(pos);
        return { root, items: servedOverride ?? (await typeHierarchy(pos)) };
      },
      lspTypeHierarchy: async (_request: number, _doc: number, pos: { line: number; col: number }) => {
        if (serverUnavailable) throw new real.IpcError({ kind: "unavailable", message: "no type hierarchy" });
        return servedOverride ?? typeHierarchy(pos);
      },
      lspCallHierarchy: async (_request: number, _doc: number, pos: { line: number; col: number }) => {
        // The server prepares a hierarchy only on the method name.
        if (!servedAt(pos))
          throw new real.IpcError({ kind: "notFound", message: "No symbol to show the hierarchy of at the caret" });
        return callHierarchy();
      },
    },
  };
});
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  caretContext: () => (noActiveEditor ? null : caret),
  caretSynced: () => caretSynced(),
  withDocument: async <T>(path: string, fn: (doc: number) => Promise<T>) => {
    await openDocument(path);
    return fn(path === "/p/Shop.java" ? SHOP_DOC : 1);
  },
  lspRequest: async <T>(run: () => Promise<T>) => run(),
  hint: (...a: unknown[]) => hint(...a),
  reportError: (e: unknown) => reportError(e),
}));

const {
  closeHierarchy,
  collapseAllHierarchy,
  collectAllNodeIds,
  enclosingDeclaration,
  expandAllHierarchy,
  expandableNodeIds,
  hierarchyTarget,
  loadChildren,
  pinHierarchyTab,
  prefetchLevel,
  refreshHierarchy,
  resetHierarchy,
  selectHierarchyTab,
  showHierarchy,
  useHierarchy,
  ROOT_ID,
} = await import("./hierarchy");
const { foregroundStarted } = await import("@/editor/lsp/foreground");

describe("hierarchy", () => {
  it("finds the innermost enclosing declaration of the wanted kinds", () => {
    const calls = new Set<SymbolKind>(["method", "function", "constructor"]);
    const types = new Set<SymbolKind>(["class"]);
    expect(enclosingDeclaration(OUTLINE, { line: 4, col: 10 }, calls)?.name).toBe("list");
    expect(enclosingDeclaration(OUTLINE, { line: 4, col: 10 }, types)?.name).toBe("Orders");
    expect(enclosingDeclaration(OUTLINE, { line: 8, col: 4 }, calls)).toBeNull();
    expect(enclosingDeclaration(OUTLINE, { line: 12, col: 0 }, types)).toBeNull();
  });

  it("navigates callers to their call site, other nodes to the symbol", () => {
    const caller = item("main", [range(12, 4, 12, 8), range(14, 4, 14, 8)]);
    expect(hierarchyTarget("call", "incoming", caller)).toEqual({ path: "/p/Caller.java", line: 12, col: 4 });
    expect(hierarchyTarget("call", "outgoing", caller)).toEqual({ path: "/p/Caller.java", line: 10, col: 7 });
    expect(hierarchyTarget("type", "incoming", item("Base"))).toEqual({ path: "/p/Caller.java", line: 10, col: 7 });
  });

  it("retries at the enclosing method when nothing is at the caret", async () => {
    useHierarchy.setState({ mode: "call", direction: "incoming" });
    await showHierarchy("call");
    const s = useHierarchy.getState();
    expect(s.root).toEqual({ name: "list", path: "/p/Orders.java", line: 2, col: 7 });
    expect(s.children.get(ROOT_ID)?.map((n) => n.item.name)).toEqual(["main"]);
    expect(s.failed.size).toBe(0);
    expect(s.notes.size).toBe(0);
    expect(hint).not.toHaveBeenCalled();
  });

  it("notes a level whose callers may be incomplete, until it is loaded again", async () => {
    useHierarchy.setState({ mode: "call", direction: "incoming" });
    callHierarchy.mockReturnValueOnce({ items: [item("main")], incomplete: "tooManyFiles" });
    await showHierarchy("call");
    expect(useHierarchy.getState().notes.get(ROOT_ID)).toBe(
      "May be incomplete: too many files mention 'list' to search them all",
    );
    refreshHierarchy();
    await vi.waitFor(() => expect(useHierarchy.getState().children.get(ROOT_ID)).toBeDefined());
    expect(useHierarchy.getState().notes.size).toBe(0);
  });

  it("cancels the requests of a tree that is replaced", async () => {
    useHierarchy.setState({ mode: "call", direction: "incoming" });
    await showHierarchy("call");
    cancelRequest.mockClear();
    let answer: (v: ReturnType<typeof callHierarchy>) => void = () => {};
    callHierarchy.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
    refreshHierarchy();
    await vi.waitFor(() => expect(callHierarchy).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve));
    resetHierarchy();
    expect(cancelRequest).toHaveBeenCalledTimes(1);
    answer({ items: [item("stale")], incomplete: null });
  });

  it("cancels the type hierarchy requests of a tree that is replaced", async () => {
    useHierarchy.setState({ mode: "type", direction: "outgoing" });
    await showHierarchy("type");
    await new Promise((resolve) => setTimeout(resolve, 10));
    cancelRequest.mockClear();
    let answer: (v: HierarchyItem[]) => void = () => {};
    typeHierarchy.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
    refreshHierarchy();
    await vi.waitFor(() => expect(typeHierarchy).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve));
    resetHierarchy();
    expect(cancelRequest).toHaveBeenCalled();
    answer([]);
  });

  it("keeps a caller that repeats an ancestor a recursion leaf", async () => {
    servedAt = () => true; // `main` calls itself: every level answers with the same item.
    try {
      useHierarchy.setState({ mode: "call", direction: "incoming" });
      await showHierarchy("call");
      const [top] = useHierarchy.getState().children.get(ROOT_ID) ?? [];
      expect(top?.item.name).toBe("main");
      expect(top?.recursion).toBeUndefined();
      await loadChildren(top!);
      const nested = useHierarchy.getState().children.get(top!.id)?.[0];
      expect(nested?.item.name).toBe("main");
      expect(nested?.recursion).toBe(true);
      // The leaf carries no expandable children, so the tree never requests it again.
      expect(useHierarchy.getState().children.get(nested!.id)).toEqual([]);
      expect(useHierarchy.getState().failed.size).toBe(0);
    } finally {
      servedAt = (pos) => pos.line === 2 && pos.col === 7;
    }
  });
});

describe("expand-all helpers", () => {
  const node = (id: string, recursion = false): HierarchyNode => ({
    id,
    item: typeItem(id, 100),
    ...(recursion ? { recursion: true } : {}),
  });

  it("collects every id of the loaded tree once, parents before children", () => {
    const children = new Map<string, HierarchyNode[]>([
      [ROOT_ID, [node("a"), node("b"), node("a")]],
      ["a", [node("a1"), node("a2")]],
      ["a1", []],
      ["b", [node("b1", true)]],
      ["b1", []],
    ]);
    expect(collectAllNodeIds(children)).toEqual(["a", "b", "a1", "a2", "b1"]);
  });

  it("lists the nodes Expand All opens: root, loaded parents and lazy levels, never leaves", () => {
    const children = new Map<string, HierarchyNode[]>([
      [ROOT_ID, [node("loaded"), node("lazy"), node("loop", true)]],
      ["loaded", [node("leaf"), node("deep")]],
      ["leaf", []],
      ["loop", []],
    ]);
    expect(expandableNodeIds(children)).toEqual([ROOT_ID, "loaded", "lazy", "deep"]);
    expect(expandableNodeIds(new Map([[ROOT_ID, []]]))).toEqual([]);
    expect(expandableNodeIds(new Map())).toEqual([]);
  });
});

describe("type hierarchy", () => {
  const typeTree = async () => {
    servedAt = () => true;
    useHierarchy.setState({ mode: "type", direction: "outgoing" });
    await showHierarchy("type");
    return useHierarchy.getState().children.get(ROOT_ID) ?? [];
  };
  const restore = () => {
    servedAt = (pos) => pos.line === 2 && pos.col === 7;
    typeHierarchy.mockReset();
    typeHierarchy.mockImplementation(subtypesByLine);
    useHierarchy.setState({ mode: "call", direction: "incoming" });
  };

  it("opens the type hierarchy of a class selected in the Project tree", async () => {
    const { getContext, setContext } = await import("@/platform/context");
    const focused = getContext().projectViewFocus;
    show.mockClear();
    typeHierarchy.mockClear();
    try {
      noActiveEditor = true;
      setContext("projectViewFocus", true);
      projectSelection.mockReturnValue(["/p/Orders.java"]);
      projectFolders.mockReturnValue([]);
      await showHierarchy("type");
      expect(show).toHaveBeenCalledTimes(1);
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      expect(useHierarchy.getState().root).toEqual({
        name: "Orders",
        path: "/p/Orders.java",
        line: 0,
        col: 6,
      });
      expect(useHierarchy.getState().children.get(ROOT_ID)?.length).toBeGreaterThan(0);
    } finally {
      noActiveEditor = false;
      setContext("projectViewFocus", focused);
      projectSelection.mockReturnValue([]);
      projectFolders.mockReturnValue([]);
      resetHierarchy();
    }
  });

  it("stays silent when the Project tree selection is not a single file", async () => {
    const { getContext, setContext } = await import("@/platform/context");
    const focused = getContext().projectViewFocus;
    hint.mockClear();
    show.mockClear();
    try {
      noActiveEditor = true;
      setContext("projectViewFocus", true);
      projectSelection.mockReturnValue(["/p/src"]);
      projectFolders.mockReturnValue(["/p/src"]);
      await showHierarchy("type");
      projectSelection.mockReturnValue(["/p/Orders.java", "/p/Shop.java"]);
      projectFolders.mockReturnValue([]);
      await showHierarchy("type");
      expect(show).not.toHaveBeenCalled();
      expect(hint).not.toHaveBeenCalled();
    } finally {
      noActiveEditor = false;
      setContext("projectViewFocus", focused);
      projectSelection.mockReturnValue([]);
      projectFolders.mockReturnValue([]);
    }
  });

  it("says so with no type at the caret instead of opening an empty hierarchy", async () => {
    const savedOutline = outline;
    const savedTypeRoot = typeRoot;
    const savedCaret = caret;
    outline = [];
    typeRoot = () => null;
    caret = { ...caret, line: 12, col: 0, word: "" };
    const { IpcError } = await import("@/platform/ipc");
    typeHierarchy.mockImplementationOnce(() => {
      throw new IpcError({ kind: "notFound", message: "No type at the caret" });
    });
    hint.mockClear();
    show.mockClear();
    try {
      const before = useHierarchy.getState();
      await showHierarchy("type");
      expect(hint).toHaveBeenCalledExactlyOnceWith("No type at the caret to show the hierarchy of");
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().tabs).toEqual(before.tabs);
      expect(useHierarchy.getState().root).toBe(before.root);
      expect(useHierarchy.getState().children).toBe(before.children);
    } finally {
      outline = savedOutline;
      typeRoot = savedTypeRoot;
      caret = savedCaret;
    }
  });

  it("says so when the language has no type-hierarchy provider", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    outline = [];
    caret = { ...caret, path: "/p/dent.toml", line: 0, col: 0, word: "name" };
    const { IpcError } = await import("@/platform/ipc");
    typeHierarchy.mockImplementationOnce(() => {
      throw new IpcError({ kind: "unavailable", message: "toml-language-server doesn't support type hierarchy" });
    });
    hint.mockClear();
    show.mockClear();
    try {
      const before = useHierarchy.getState();
      await showHierarchy("type");
      expect(hint).toHaveBeenCalledExactlyOnceWith("No type at the caret to show the hierarchy of");
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(false);
      expect(useHierarchy.getState().tabs).toEqual(before.tabs);
      expect(useHierarchy.getState().root).toBe(before.root);
      expect(useHierarchy.getState().children).toBe(before.children);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
    }
  });

  it("reports a failure when the backend document is gone instead of staying silent", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const { IpcError } = await import("@/platform/ipc");
    outline = [];
    caret = { ...caret, path: "/p/Foo.java", line: 0, col: 6, word: "Foo" };
    typeHierarchy.mockImplementation(() => {
      throw new IpcError({ kind: "notFound", message: "1 is not open" });
    });
    hint.mockClear();
    reportError.mockClear();
    show.mockClear();
    try {
      await showHierarchy("type");
      expect(show).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(true);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      typeHierarchy.mockReset();
      typeHierarchy.mockImplementation(subtypesByLine);
      resetHierarchy();
    }
  });

  it("reports a failure when no language server is running for type hierarchy", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const savedFsLanguage = fsLanguage;
    const savedLanguages = languages;
    const { IpcError } = await import("@/platform/ipc");
    outline = [];
    caret = { ...caret, path: "/p/Foo.java", line: 0, col: 6, word: "Foo" };
    fsLanguage = vi.fn(async () => "java");
    languages = vi.fn(async () => [langInfo("java", ["jdtls"]), langInfo("ignore", [])]);
    typeHierarchy.mockImplementation(() => {
      throw new IpcError({ kind: "unavailable", message: "no running language server supports type hierarchy" });
    });
    hint.mockClear();
    reportError.mockClear();
    show.mockClear();
    try {
      await showHierarchy("type");
      expect(show).toHaveBeenCalledTimes(1);
      expect(reportError).toHaveBeenCalledTimes(1);
      expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(true);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      fsLanguage = savedFsLanguage;
      languages = savedLanguages;
      typeHierarchy.mockReset();
      typeHierarchy.mockImplementation(subtypesByLine);
      resetHierarchy();
    }
  });

  it("says so on a language with no language server configured, such as .gitignore", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const savedFsLanguage = fsLanguage;
    const savedLanguages = languages;
    const { IpcError } = await import("@/platform/ipc");
    outline = [];
    caret = { ...caret, path: "/p/.gitignore", line: 0, col: 2, word: "target" };
    fsLanguage = vi.fn(async () => "ignore");
    languages = vi.fn(async () => [langInfo("java", ["jdtls"]), langInfo("ignore", [])]);
    typeHierarchy.mockClear();
    typeHierarchy.mockImplementation(() => {
      throw new IpcError({ kind: "unavailable", message: "no running language server supports type hierarchy" });
    });
    hint.mockClear();
    reportError.mockClear();
    show.mockClear();
    try {
      const before = useHierarchy.getState();
      await showHierarchy("type");
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      expect(hint).toHaveBeenCalledExactlyOnceWith("No type at the caret to show the hierarchy of");
      expect(reportError).not.toHaveBeenCalled();
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(false);
      expect(useHierarchy.getState().tabs).toEqual(before.tabs);
      expect(useHierarchy.getState().root).toBe(before.root);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      fsLanguage = savedFsLanguage;
      languages = savedLanguages;
      typeHierarchy.mockReset();
      typeHierarchy.mockImplementation(subtypesByLine);
      resetHierarchy();
    }
  });

  it("says so without retrying when an outline type has no hierarchy provider", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const { IpcError } = await import("@/platform/ipc");
    // OUTLINE has `class Orders` spanning lines 0-10, so an enclosing-type fallback would find it.
    caret = { ...caret, path: "/p/dent.toml", line: 5, col: 2, word: "name" };
    typeHierarchy.mockClear();
    typeHierarchy.mockImplementation(() => {
      throw new IpcError({ kind: "unavailable", message: "toml-language-server doesn't support type hierarchy" });
    });
    hint.mockClear();
    reportError.mockClear();
    show.mockClear();
    try {
      const before = useHierarchy.getState();
      await showHierarchy("type");
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      expect(hint).toHaveBeenCalledExactlyOnceWith("No type at the caret to show the hierarchy of");
      expect(reportError).not.toHaveBeenCalled();
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(false);
      expect(useHierarchy.getState().tabs).toEqual(before.tabs);
      expect(useHierarchy.getState().root).toBe(before.root);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      typeHierarchy.mockReset();
      typeHierarchy.mockImplementation(subtypesByLine);
    }
  });

  it("does not interrupt an in-flight load when a no-type Ctrl+H is pressed", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const { IpcError } = await import("@/platform/ipc");
    await showHierarchy("type");
    let release: () => void = () => {};
    typeHierarchy.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))) as never);
    refreshHierarchy();
    await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(true));
    const generation = useHierarchy.getState().generation;
    outline = [];
    caret = { ...caret, path: "/p/dent.toml", line: 0, col: 0, word: "name" };
    typeHierarchy.mockImplementationOnce(() => {
      throw new IpcError({ kind: "unavailable", message: "toml-language-server doesn't support type hierarchy" });
    });
    show.mockClear();
    try {
      await showHierarchy("type");
      // The probe leaves the running load untouched: its spinner and generation stay as they were.
      const s = useHierarchy.getState();
      expect(s.loading).toBe(true);
      expect(s.generation).toBe(generation);
      expect(show).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      release();
      resetHierarchy();
    }
  });

  it("keeps the shown hierarchy when the caret moves to a place with no type", async () => {
    const savedOutline = outline;
    const savedTypeRoot = typeRoot;
    const savedCaret = caret;
    try {
      await typeTree();
      const shown = useHierarchy.getState();
      outline = [];
      typeRoot = () => null;
      caret = { ...caret, line: 12, col: 0, word: "" };
      const { IpcError } = await import("@/platform/ipc");
      typeHierarchy.mockImplementationOnce(() => {
        throw new IpcError({ kind: "notFound", message: "No type at the caret" });
      });
      hint.mockClear();
      show.mockClear();
      await showHierarchy("type");
      expect(hint).toHaveBeenCalledExactlyOnceWith("No type at the caret to show the hierarchy of");
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().root).toEqual(shown.root);
      expect(useHierarchy.getState().children).toBe(shown.children);
      // The tree is restored, but generation keeps increasing so late answers stay fenced off.
      expect(useHierarchy.getState().generation).toBeGreaterThanOrEqual(shown.generation);
    } finally {
      outline = savedOutline;
      typeRoot = savedTypeRoot;
      caret = savedCaret;
      resetHierarchy();
      restore();
    }
  });

  it("does not reopen a closed Hierarchy window from a late Ctrl+H probe", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    let release: () => void = () => {};
    typeHierarchy.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))) as never);
    show.mockClear();
    try {
      const first = showHierarchy("type");
      await vi.waitFor(() => expect(typeHierarchy).toHaveBeenCalled());
      closeHierarchy();
      release();
      await first;
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().root).toBeNull();
      expect(useHierarchy.getState().loading).toBe(false);
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      release();
      resetHierarchy();
      restore();
    }
  });

  it("does not restore tabs when a no-type Ctrl+H probe finishes", async () => {
    const savedOutline = outline;
    const savedCaret = caret;
    const { IpcError } = await import("@/platform/ipc");
    try {
      await showHierarchy("type");
      const first = useHierarchy.getState().active!;
      pinHierarchyTab(first, true);
      caret = { ...caret, line: 9, word: "Shop" };
      await showHierarchy("type");
      const second = useHierarchy.getState().active!;
      expect(second).not.toBe(first);
      const tabsBefore = useHierarchy.getState().tabs;
      outline = [];
      caret = { ...caret, line: 12, col: 0, word: "" };
      typeHierarchy.mockImplementationOnce(() => {
        throw new IpcError({ kind: "notFound", message: "No type at the caret" });
      });
      show.mockClear();
      await showHierarchy("type");
      expect(useHierarchy.getState().tabs).toEqual(tabsBefore);
      expect(useHierarchy.getState().active).toBe(second);
      expect(show).not.toHaveBeenCalled();
    } finally {
      outline = savedOutline;
      caret = savedCaret;
      resetHierarchy();
      restore();
    }
  });

  it("opens the window only after a target is known, and fills it with one request", async () => {
    show.mockClear();
    typeHierarchy.mockClear();
    let release: () => void = () => {};
    typeHierarchy.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve([typeItem("Long", 30)]))) as never,
    );
    try {
      const first = showHierarchy("type");
      await vi.waitFor(() => expect(typeHierarchy).toHaveBeenCalled());
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().loading).toBe(false);
      release();
      await first;
      expect(show).toHaveBeenCalledTimes(1);
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      expect(useHierarchy.getState().loading).toBe(false);
      expect(
        useHierarchy
          .getState()
          .children.get(ROOT_ID)
          ?.map((n) => n.item.name),
      ).toEqual(["Long"]);
    } finally {
      release();
      resetHierarchy();
      restore();
    }
  });

  it("loads a shown row's level ahead, so a type without subtypes shows no expand arrow", async () => {
    try {
      const [long, striped] = await typeTree();
      prefetchLevel(long!);
      prefetchLevel(striped!);
      await vi.waitFor(() => {
        const { children } = useHierarchy.getState();
        expect(children.get(long!.id)).toEqual([]);
        expect(children.get(striped!.id)?.map((n) => n.item.name)).toEqual(["LongAdder"]);
      });
      const { children } = useHierarchy.getState();
      // Only the shown levels: LongAdder's subtypes wait until its row is shown.
      expect(children.has(children.get(striped!.id)![0]!.id)).toBe(false);
    } finally {
      restore();
    }
  });

  it("asks only for the rows on screen, not every subtype of the root", async () => {
    try {
      // A JDK interface with hundreds of subtypes, each a search of the whole workspace.
      const many = Array.from({ length: 200 }, (_, i) => typeItem(`Impl${i}`, 100 + i));
      typeHierarchy.mockImplementation((pos) => (pos.line < 30 ? many : []));
      const nodes = await typeTree();
      expect(nodes).toHaveLength(200);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      for (const n of nodes.slice(0, 3)) prefetchLevel(n);
      await vi.waitFor(() => expect(useHierarchy.getState().children.has(nodes[2]!.id)).toBe(true));
      expect(typeHierarchy).toHaveBeenCalledTimes(4);
    } finally {
      restore();
    }
  });

  it("drops a row scrolled away before its turn", async () => {
    try {
      const many = Array.from({ length: 6 }, (_, i) => typeItem(`Impl${i}`, 100 + i));
      const held: Array<() => void> = [];
      typeHierarchy.mockImplementation((pos) =>
        pos.line < 30 ? many : (new Promise<HierarchyItem[]>((r) => held.push(() => r([]))) as never),
      );
      const nodes = await typeTree();
      const releases = nodes.map((n) => prefetchLevel(n));
      await vi.waitFor(() => expect(held).toHaveLength(4));
      releases[4]!();
      held.splice(0).forEach((answer) => answer());
      await vi.waitFor(() => expect(useHierarchy.getState().children.has(nodes[5]!.id)).toBe(false));
      await vi.waitFor(() => expect(held).toHaveLength(1));
      held.splice(0).forEach((answer) => answer());
      await vi.waitFor(() => expect(useHierarchy.getState().children.has(nodes[5]!.id)).toBe(true));
      expect(useHierarchy.getState().children.has(nodes[4]!.id)).toBe(false);
      expect(typeHierarchy).toHaveBeenCalledTimes(6);
    } finally {
      restore();
    }
  });

  it("holds a look-ahead whose document opened while a request the user waits for runs", async () => {
    try {
      const nodes = await typeTree();
      let opened: () => void = () => {};
      openDocument = (path) => (path === "/p/Types.java" ? new Promise<void>((r) => (opened = r)) : Promise.resolve());
      prefetchLevel(nodes[0]!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const done = foregroundStarted();
      opened();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(typeHierarchy).toHaveBeenCalledTimes(1);
      done();
      await vi.waitFor(() => expect(useHierarchy.getState().children.get(nodes[0]!.id)).toEqual([]));
      expect(typeHierarchy).toHaveBeenCalledTimes(2);
    } finally {
      openDocument = async () => {};
      restore();
    }
  });

  it("keeps a replaced tree's look-ahead slots until they settle, and asks again for a reused node", async () => {
    try {
      const many = Array.from({ length: 8 }, (_, i) => typeItem(`Impl${i}`, 100 + i));
      const opens: Array<() => void> = [];
      typeHierarchy.mockImplementation((pos) => (pos.line < 30 ? many : []));
      const nodes = await typeTree();
      openDocument = (path) => (path === "/p/Types.java" ? new Promise<void>((r) => opens.push(r)) : Promise.resolve());
      nodes.slice(0, 4).forEach((n) => prefetchLevel(n));
      await vi.waitFor(() => expect(opens).toHaveLength(4));
      // Refresh while the four are still opening their documents: the new tree waits for slots.
      refreshHierarchy();
      await vi.waitFor(() => expect(useHierarchy.getState().children.get(ROOT_ID)).toHaveLength(8));
      const fresh = useHierarchy.getState().children.get(ROOT_ID)!;
      fresh.slice(0, 4).forEach((n) => prefetchLevel(n));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(opens).toHaveLength(4);
      openDocument = async () => {};
      opens.splice(0).forEach((open) => open());
      await vi.waitFor(() =>
        expect(fresh.slice(0, 4).every((n) => useHierarchy.getState().children.has(n.id))).toBe(true),
      );
      // The replaced tree's loads sent nothing: one root request each, then the fresh rows.
      expect(typeHierarchy).toHaveBeenCalledTimes(2 + 4);
    } finally {
      openDocument = async () => {};
      restore();
    }
  });

  it("asks once for a row whose level loads again while its look-ahead runs", async () => {
    try {
      const [, striped] = await typeTree();
      const held: Array<() => void> = [];
      typeHierarchy.mockImplementation((pos) =>
        pos.line === 40
          ? (new Promise<HierarchyItem[]>((r) => held.push(() => r([typeItem("LongAdder", 50)]))) as never)
          : pos.line === 50
            ? (new Promise<HierarchyItem[]>(() => {}) as never)
            : subtypesByLine(pos),
      );
      prefetchLevel(striped!);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // The user expands Striped64 before its look-ahead answers.
      const expanded = loadChildren(striped!);
      await vi.waitFor(() => expect(held).toHaveLength(2));
      held[0]!();
      await vi.waitFor(() => expect(useHierarchy.getState().children.has(striped!.id)).toBe(true));
      const first = useHierarchy.getState().children.get(striped!.id)![0]!;
      prefetchLevel(first);
      await vi.waitFor(() => expect(typeHierarchy.mock.calls.filter(([p]) => p.line === 50)).toHaveLength(1));
      held[1]!();
      await expanded;
      expect(useHierarchy.getState().children.get(striped!.id)![0]).not.toBe(first);
      // The second answer gave the row a new node: its level is not asked again.
      prefetchLevel(useHierarchy.getState().children.get(striped!.id)![0]!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(typeHierarchy.mock.calls.filter(([p]) => p.line === 50)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("drops a held look-ahead whose level the user loaded meanwhile", async () => {
    try {
      const nodes = await typeTree();
      let opened: () => void = () => {};
      openDocument = (path) => (path === "/p/Types.java" ? new Promise<void>((r) => (opened = r)) : Promise.resolve());
      prefetchLevel(nodes[0]!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      openDocument = async () => {};
      await loadChildren(nodes[0]!);
      expect(typeHierarchy).toHaveBeenCalledTimes(2);
      opened();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(typeHierarchy).toHaveBeenCalledTimes(2);
    } finally {
      openDocument = async () => {};
      restore();
    }
  });

  it("starts no look-ahead while a request the user waits for runs", async () => {
    try {
      const nodes = await typeTree();
      let answer: (items: HierarchyItem[]) => void = () => {};
      typeHierarchy.mockImplementationOnce(() => new Promise((r) => (answer = r)) as never);
      cancelRequest.mockClear();
      prefetchLevel(nodes[0]!);
      await vi.waitFor(() => expect(typeHierarchy).toHaveBeenCalledTimes(2));
      const done = foregroundStarted();
      prefetchLevel(nodes[1]!);
      answer([]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      // The search in flight is not cancelled (the server may go on searching); none starts.
      expect(cancelRequest).not.toHaveBeenCalled();
      expect(useHierarchy.getState().children.get(nodes[0]!.id)).toEqual([]);
      expect(typeHierarchy).toHaveBeenCalledTimes(2);
      done();
      await vi.waitFor(() => expect(useHierarchy.getState().children.has(nodes[1]!.id)).toBe(true));
      expect(typeHierarchy).toHaveBeenCalledTimes(3);
    } finally {
      restore();
    }
  });

  it("expands every loaded level, loading the lazy ones, and collapses back to the root", async () => {
    try {
      const [long, striped] = await typeTree();
      useHierarchy.setState({ expanded: [] });
      await expandAllHierarchy();
      const s = useHierarchy.getState();
      expect(s.expandingAll).toBe(false);
      expect(new Set(s.expanded)).toEqual(new Set([ROOT_ID, striped!.id]));
      expect(s.children.get(long!.id)).toEqual([]);
      expect(s.children.get(striped!.id)?.map((n) => n.item.name)).toEqual(["LongAdder"]);
      const adder = s.children.get(striped!.id)![0]!;
      expect(s.children.get(adder.id)).toEqual([]);
      // One request for the root and one per loaded node: nothing asked twice.
      expect(typeHierarchy).toHaveBeenCalledTimes(4);
      collapseAllHierarchy();
      expect(useHierarchy.getState().expanded).toEqual([]);
    } finally {
      restore();
    }
  });

  it("expands and loads only nodes the scope filter shows", async () => {
    try {
      const [long, striped] = await typeTree();
      useHierarchy.setState({ expanded: [] });
      await expandAllHierarchy({ visible: (n) => n.item.name !== "Striped64" });
      const s = useHierarchy.getState();
      expect(s.expanded).toEqual([ROOT_ID]);
      expect(s.children.get(long!.id)).toEqual([]);
      expect(s.children.has(striped!.id)).toBe(false);
      expect(typeHierarchy.mock.calls.filter(([p]) => p.line === 40)).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("ignores a second Expand All while levels load and stops the batch on Collapse All", async () => {
    try {
      await typeTree();
      useHierarchy.setState({ expanded: [] });
      const held: Array<() => void> = [];
      typeHierarchy.mockImplementation((pos) =>
        pos.line === 40
          ? (new Promise<HierarchyItem[]>((r) => held.push(() => r([typeItem("LongAdder", 50)]))) as never)
          : subtypesByLine(pos),
      );
      const first = expandAllHierarchy();
      expect(useHierarchy.getState().expandingAll).toBe(true);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // A concurrent click is ignored: the loading level is not requested again.
      await expandAllHierarchy();
      expect(typeHierarchy.mock.calls.filter(([p]) => p.line === 40)).toHaveLength(1);
      collapseAllHierarchy();
      expect(useHierarchy.getState().expanded).toEqual([]);
      expect(useHierarchy.getState().expandingAll).toBe(false);
      held.splice(0).forEach((answer) => answer());
      await first;
      // The cancelled batch opened nothing more and loaded no further levels.
      expect(useHierarchy.getState().expanded).toEqual([]);
      expect(typeHierarchy.mock.calls.filter(([p]) => p.line === 50)).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("caps how many levels one Expand All loads", async () => {
    try {
      await typeTree();
      useHierarchy.setState({ expanded: [] });
      await expandAllHierarchy({ maxLoads: 1 });
      const s = useHierarchy.getState();
      expect(s.expanded).toEqual([ROOT_ID]);
      // Only the first pending level (Long, a leaf) was loaded; Striped64 waits.
      expect(typeHierarchy).toHaveBeenCalledTimes(2);
      const [long, striped] = s.children.get(ROOT_ID)!;
      expect(s.children.has(long!.id)).toBe(true);
      expect(s.children.has(striped!.id)).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("a type hierarchy opened where a type is used", () => {
  const declared = (name: string): HierarchyItem => ({
    ...typeItem(name, 3),
    detail: "com.example",
    path: `/p/${name}.java`,
    selectionRange: range(3, 17, 3, 17 + name.length),
  });
  /** The type the document names at the caret (line 4), and the one of the other tab (line 9). */
  let used = "OrderStore";
  const open = (line: number, word: string) => {
    caret = { ...caret, line, word };
    return showHierarchy("type");
  };
  const shown = () => {
    const { root, children } = useHierarchy.getState();
    return [root?.path, root?.name, children.get(ROOT_ID)?.map((n) => n.item.name)];
  };
  const tree = (name: string) => [`/p/${name}.java`, name, [`Sql${name}`]];
  const loaded = () => vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
  /** Holds the next answer, which is about the document as it was when asked. */
  const holdNext = () => {
    let release = () => {};
    typeHierarchy.mockImplementationOnce((pos) => {
      const items = subtypes(pos);
      return new Promise((resolve) => (release = () => resolve(items))) as never;
    });
    return () => release();
  };
  const nameAt = (pos: { line: number }) => (pos.line === 4 ? used : "Shop");
  const subtypes = (pos: { line: number }) => [typeItem(`Sql${nameAt(pos)}`, 30)];

  beforeEach(() => {
    resetHierarchy();
    used = "OrderStore";
    typeRoot = (pos) => declared(nameAt(pos));
    typeHierarchy.mockReset();
    typeHierarchy.mockImplementation(subtypes);
    useHierarchy.setState({ mode: "type", direction: "outgoing" });
  });
  afterEach(() => {
    resetHierarchy();
    typeRoot = () => null;
    typeHierarchy.mockReset();
    typeHierarchy.mockImplementation(subtypesByLine);
    caret = { doc: 1, path: "/p/Orders.java", line: 4, col: 10, word: "x", view: null };
    useHierarchy.setState({ mode: "call", direction: "incoming" });
  });

  it("is rooted at the type's declaration, and keeps asking where it was opened", async () => {
    await open(4, "OrderStore");
    const root = { name: "OrderStore", path: "/p/OrderStore.java", line: 3, col: 17, detail: "com.example" };
    expect(useHierarchy.getState().root).toMatchObject(root);
    expect(shown()).toEqual(tree("OrderStore"));
    refreshHierarchy();
    await loaded();
    expect(typeHierarchy.mock.lastCall).toEqual([{ line: 4, col: 10 }]);
    expect(useHierarchy.getState().root).toMatchObject(root);
  });

  it("still shows the types of an older remote backend, which names no root", async () => {
    const { IpcError } = await import("@/platform/ipc");
    olderBackend = new IpcError({
      kind: "unavailable",
      message: "openidea-server 0.1.61: command lsp_rooted_type_hierarchy is not available remotely",
    });
    try {
      await open(4, "OrderStore");
      expect(shown()).toEqual(["/p/Orders.java", "OrderStore", ["SqlOrderStore"]]);
      expect(useHierarchy.getState().failed.size).toBe(0);
    } finally {
      olderBackend = null;
    }
  });

  it("names a nested type without the types around it", async () => {
    typeRoot = () => declared("Orders$Store");
    await open(4, "Store");
    expect(useHierarchy.getState().root).toMatchObject({ name: "Store", path: "/p/Orders$Store.java" });
  });

  it("moves a root jdtls gives no place to its declaration once the tree is shown", async () => {
    const path = "jdt://contents/lib.jar/p/Orders.java?=demo/lib%5C/lib.jar%3Cp%28Orders.class";
    typeRoot = () => ({ ...declared("Orders"), path, selectionRange: range(0, 0, 0, 0) });
    let outlined: (items: OutlineItem[]) => void = () => {};
    docOutline = () => new Promise((resolve) => (outlined = resolve));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await open(4, "Orders");
      expect(shown()).toEqual([path, "Orders", ["SqlOrderStore"]]);
      // Nobody waits for it: a class slow to decompile still gets its line.
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      expect(useHierarchy.getState().root).toMatchObject({ line: 0, col: 0 });
      outlined(OUTLINE);
      const at = OUTLINE[0]!.selection_range.start;
      await vi.waitFor(() => expect(useHierarchy.getState().root).toMatchObject({ path, ...at }));
      // Another type's tree is shown by the time the outline comes.
      await open(4, "Orders");
      typeRoot = () => declared("Shop");
      await open(9, "Shop");
      outlined(OUTLINE);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(useHierarchy.getState().root).toMatchObject({ path: "/p/Shop.java", line: 3, col: 17 });
    } finally {
      vi.useRealTimers();
      docOutline = outlineOf;
    }
  });

  it.each([
    ["the type", (pos: { line: number }) => declared(nameAt(pos))],
    ["only its subtypes", () => null],
  ])("keeps %s a Refresh found while the enclosing type was still looked up", async (_, found) => {
    typeRoot = found;
    const { IpcError } = await import("@/platform/ipc");
    let outlined: () => void = () => {};
    docOutline = () => new Promise((resolve) => (outlined = () => resolve(OUTLINE)));
    // Establish a shown hierarchy first: a Ctrl+H probe is read-only and has no tab yet.
    await open(4, "OrderStore");
    typeHierarchy.mockImplementationOnce(() => {
      throw new IpcError({ kind: "notFound", message: "No symbol to show the hierarchy of at the caret" });
    });
    try {
      const first = open(4, "OrderStore");
      await new Promise((resolve) => setTimeout(resolve, 10));
      refreshHierarchy();
      await loaded();
      outlined();
      await first;
      expect(shown().slice(1)).toEqual(tree("OrderStore").slice(1));
    } finally {
      docOutline = async () => outline;
    }
  });

  it.each([
    ["loaded", false],
    ["loading", true],
  ])("keeps root and subtypes of one type when its tab is left %s and the type changes", async (_, leftLoading) => {
    await open(4, "OrderStore");
    const tab = useHierarchy.getState().active!;
    pinHierarchyTab(tab, true);
    let release: () => void = () => {};
    if (leftLoading) {
      typeHierarchy.mockImplementationOnce((pos) => {
        if (pos.line !== 4) return subtypes(pos);
        const items = subtypes(pos);
        return new Promise((resolve) => (release = () => resolve(items))) as never;
      });
      refreshHierarchy();
      await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(true));
    }
    await open(9, "Shop");
    expect(shown()).toEqual(tree("Shop"));
    used = "OtherStore";
    selectHierarchyTab(tab);
    release();
    await loaded();
    expect(shown()).toEqual(tree(leftLoading ? "OtherStore" : "OrderStore"));
  });

  it.each([
    ["before", false],
    ["as soon as", true],
  ])("keeps root and subtypes of one type when a Refresh is left %s its subtypes show", async (_, subtypesShown) => {
    await open(4, "OrderStore");
    await vi.waitFor(() => expect(shown()).toEqual(tree("OrderStore")));
    const tab = useHierarchy.getState().active!;
    pinHierarchyTab(tab, true);
    await open(9, "Shop");
    const other = useHierarchy.getState().active!;
    selectHierarchyTab(tab);
    used = "OtherStore";
    const release = holdNext();
    typeHierarchy.mockClear();
    refreshHierarchy();
    await vi.waitFor(() => expect(typeHierarchy).toHaveBeenCalled());
    if (subtypesShown) {
      release();
      await vi.waitFor(() => expect(shown()[2]).toEqual(["SqlOtherStore"]));
    }
    selectHierarchyTab(other);
    selectHierarchyTab(tab);
    release();
    await loaded();
    expect(shown()).toEqual(tree("OtherStore"));
  });
});

describe("Python type hierarchy", () => {
  const pythonCaret = (path: string, name: string) => ({ doc: 1, path, line: 0, col: 6, word: name, view: null });
  const restore = () => {
    serverUnavailable = false;
    caret = { doc: 1, path: "/p/Orders.java", line: 4, col: 10, word: "x", view: null };
    useHierarchy.setState({ mode: "call", direction: "incoming" });
  };

  const annotation = { ...pythonCaret("/p/sample.py", "BaseChatModel"), line: 2, col: 19 };
  const modelDefinition = { path: models, range: range(0, 6, 0, 19) };
  it.each([
    ["declaration", pythonCaret(models, "BaseChatModel")],
    ["imported parameter annotation", annotation],
  ] as const)("shows only the imported class's subclasses at its %s", async (_, at) => {
    serverUnavailable = true;
    caret = at;
    definition = (pos) => (pos.line === 2 && pos.col === 19 ? [modelDefinition] : []);
    try {
      useHierarchy.setState({ mode: "type", direction: "outgoing" });
      await showHierarchy("type");
      const s = useHierarchy.getState();
      expect(s.children.get(ROOT_ID)?.map((n) => n.item.name)).toEqual(["Alpha", "Beta"]);
      expect(s.root).toMatchObject({ path: models, line: 0, col: 6, name: "BaseChatModel" });
    } finally {
      definition = () => [];
      restore();
    }
  });

  it("does not pick the first of two same-named definitions", async () => {
    serverUnavailable = true;
    caret = annotation;
    definition = () => [modelDefinition, { ...modelDefinition, path: "/lib/other.py" }];
    resetHierarchy();
    try {
      show.mockClear();
      await showHierarchy("type");
      // Ambiguous definitions are no target: stay silent instead of showing the first one.
      expect(show).not.toHaveBeenCalled();
      expect(useHierarchy.getState().root).toBeNull();
      expect(useHierarchy.getState().children.has(ROOT_ID)).toBe(false);
    } finally {
      definition = () => [];
      restore();
    }
  });

  it.each([
    ["definition", "basedpyright: textDocument/definition timed out"],
    ["file", "command nav_python_file_classes is not available remotely"],
  ])("falls back to the enclosing class when the optional %s lookup is unavailable", async (lookup, message) => {
    const { IpcError } = await import("@/platform/ipc");
    const error = new IpcError({ kind: "protocol", message });
    serverUnavailable = true;
    caret = { ...annotation, path: "/p/mid.py" };
    outline = [outlineItem("Middle", "class", range(0, 0, 3, 12), [0, 6])];
    definition = () => (lookup === "definition" ? Promise.reject(error) : [modelDefinition]);
    if (lookup === "file") fileClasses.mockRejectedValueOnce(error);
    try {
      await showHierarchy("type");
      const s = useHierarchy.getState();
      expect(s.root?.name).toBe("Middle");
      expect(s.children.get(ROOT_ID)?.map((n) => n.item.name)).toEqual(["Leaf"]);
    } finally {
      outline = OUTLINE;
      definition = () => [];
      restore();
    }
  });

  it.each(["definition", "file"])("stops library queries after a reset during the %s lookup", async (lookup) => {
    serverUnavailable = true;
    caret = annotation;
    fileClasses.mockClear();
    relatedClasses.mockClear();
    definition = () => {
      if (lookup === "definition") resetHierarchy();
      return [modelDefinition];
    };
    if (lookup === "file")
      fileClasses.mockImplementationOnce(async () => {
        resetHierarchy();
        return library.filter((c) => c.path === models);
      });
    try {
      await showHierarchy("type");
      expect(useHierarchy.getState().root).toBeNull();
      expect(fileClasses).toHaveBeenCalledTimes(lookup === "definition" ? 0 : 1);
      expect(relatedClasses.mock.calls.map(([path]) => path)).toEqual([annotation.path]);
    } finally {
      definition = () => [];
      restore();
    }
  });

  it("builds subtypes from the graph when the server answers unavailable", async () => {
    hint.mockClear();
    serverUnavailable = true;
    caret = pythonCaret("/p/mid.py", "Middle");
    try {
      useHierarchy.setState({ mode: "type", direction: "outgoing" });
      await showHierarchy("type");
      const s = useHierarchy.getState();
      expect(s.children.get(ROOT_ID)?.map((n) => n.item.name)).toEqual(["Leaf"]);
      expect(s.failed.size).toBe(0);
      expect(s.notes.size).toBe(0);
      expect(hint).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("merges a Python server's partial answer with the graph (attached project)", async () => {
    // pyrefly answers only what it resolved in its own root: `object`. The base class of
    // this demo lives in an attached project, so only the graph knows it.
    servedOverride = [typeItem("object", 114)];
    caret = pythonCaret("/p/leaf.py", "Leaf");
    try {
      useHierarchy.setState({ mode: "type", direction: "incoming" });
      await showHierarchy("type");
      const top = useHierarchy.getState().children.get(ROOT_ID) ?? [];
      expect(top.map((n) => n.item.name)).toEqual(["object", "Middle", "Base"]);
      expect(useHierarchy.getState().failed.size).toBe(0);
    } finally {
      servedOverride = null;
      restore();
    }
  });

  const pythonClass = (path: string, name: string, line = 0): HierarchyItem => {
    const at = range(line, 6, line, 6 + name.length);
    return { ...item(name), kind: "class", path, range: at, selectionRange: at };
  };
  const pythonTree = async (direction: "incoming" | "outgoing", root: HierarchyItem, answer: HierarchyItem[]) => {
    typeRoot = () => root;
    servedOverride = answer;
    try {
      useHierarchy.setState({ mode: "type", direction });
      await showHierarchy("type");
      return useHierarchy
        .getState()
        .children.get(ROOT_ID)
        ?.map((n) => [n.item.name, n.recursion]);
    } finally {
      typeRoot = () => null;
      servedOverride = null;
      restore();
    }
  };

  // The graph is as old as the last save and keeps only a base's last segment: where a class is
  // used, only the server's answer is shown.
  it.each([
    ["subtypes of a class whose name a qualified base ends with", "outgoing", pythonClass("/p/path.py", "Path"), []],
    [
      "a class its qualified base's name ends with",
      "incoming",
      pythonClass("/p/path.py", "CachedPath", 3),
      [pythonClass("/lib/pathlib.pyi", "Path", 90)],
    ],
    [
      "the base before an unsaved edit",
      "incoming",
      pythonClass("/p/mid.py", "Middle"),
      [pythonClass("/p/b.py", "Other")],
    ],
    ["a subtype before an unsaved edit", "outgoing", pythonClass("/p/base.py", "Base"), []],
  ] as const)("doesn't add %s where the class is used", async (_, direction, root, answer) => {
    caret = { ...pythonCaret("/p/use.py", root.name), line: 9, col: 7 };
    expect(await pythonTree(direction, root, [...answer])).toEqual(answer.map((i) => [i.name, undefined]));
  });

  it.each([
    ["another name", pythonClass("/p/mid.py", "Middle")],
    ["the same name", pythonClass("/p/leaf.py", "Leaf", 5)],
  ])("doesn't add the bases of the class whose header names a type of %s", async (_, base) => {
    // `Middle` in `class Leaf(Middle)`: the graph knows Leaf on this line.
    caret = { ...pythonCaret("/p/leaf.py", base.name), col: 11 };
    const object = pythonClass("/lib/builtins.pyi", "object", 114);
    expect(await pythonTree("incoming", base, [object])).toEqual([["object", undefined]]);
  });

  it.each(["Leaf", "Renamed"])("adds the graph's bases at the declaration of %s, saved as Leaf", async (name) => {
    caret = pythonCaret("/p/leaf.py", name);
    const object = pythonClass("/lib/builtins.pyi", "object", 114);
    expect(await pythonTree("incoming", pythonClass("/p/leaf.py", name), [object])).toEqual([
      ["object", undefined],
      ["Middle", undefined],
      ["Base", undefined],
    ]);
  });

  it("adds the graph's bases at a declaration below its decorators, with a header of several lines", async () => {
    caret = { ...pythonCaret("/p/path.py", "CachedPath"), line: 3 };
    const root = { ...pythonClass("/p/path.py", "CachedPath", 3), range: range(1, 0, 8, 0) };
    expect(await pythonTree("incoming", root, [])).toEqual([["Path", undefined]]);
  });

  it("builds the supertype chain from the graph, each node expanding on demand", async () => {
    serverUnavailable = true;
    caret = pythonCaret("/p/leaf.py", "Leaf");
    try {
      useHierarchy.setState({ mode: "type", direction: "incoming" });
      await showHierarchy("type");
      const top = useHierarchy.getState().children.get(ROOT_ID) ?? [];
      expect(top.map((n) => n.item.name)).toEqual(["Middle", "Base"]);
      const middle = top.find((n) => n.item.name === "Middle")!;
      prefetchLevel(middle); // its row is shown
      await vi.waitFor(() =>
        expect(
          useHierarchy
            .getState()
            .children.get(middle.id)
            ?.map((n) => n.item.name),
        ).toEqual(["Base"]),
      );
      expect(useHierarchy.getState().failed.size).toBe(0);
    } finally {
      restore();
    }
  });
});

describe("a call hierarchy opened where a method is called", () => {
  const declared = (name: string, path: string, line: number): HierarchyItem => ({
    ...item(name),
    path,
    selectionRange: range(line, 14, line, 14 + name.length),
  });
  const restore = () => {
    caret = { doc: 1, path: "/p/Orders.java", line: 4, col: 10, word: "x", view: null };
    servedAt = (pos) => pos.line === 2 && pos.col === 7;
  };

  it("is rooted at the called method, not at the call", async () => {
    resetHierarchy();
    caret = { ...caret, word: "save" };
    servedAt = () => true;
    callHierarchy.mockReturnValueOnce({
      root: declared("save", "/p/OrderService.java", 20),
      items: [item("main")],
      incomplete: null,
    });
    const shown = { name: "save", path: "/p/OrderService.java", line: 20, col: 14 };
    try {
      await showHierarchy("call");
      expect(useHierarchy.getState().root).toMatchObject(shown);
      // Another project's server may not know the callers here: requests keep asking at the call.
      const asked: unknown[] = [];
      servedAt = (pos) => asked.push(pos) > 0;
      callHierarchy.mockReturnValueOnce({
        root: declared("save", "/p/OrderService.java", 20),
        items: [item("main")],
        incomplete: null,
      });
      refreshHierarchy();
      await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
      expect(asked).toEqual([{ line: 4, col: 10 }]);
      expect(useHierarchy.getState().root).toMatchObject(shown);
    } finally {
      restore();
    }
  });

  it("names a method with a $ as the caret does", async () => {
    resetHierarchy();
    caret = { ...caret, word: "fetch$one" };
    servedAt = () => true;
    const root = { ...declared("fetch$one", "/p/OrderService.java", 20), name: "fetch$one(int) : void" };
    callHierarchy.mockReturnValueOnce({ root, items: [], incomplete: null });
    try {
      await showHierarchy("call");
      expect(useHierarchy.getState().root?.name).toBe("fetch$one");
    } finally {
      restore();
    }
  });

  it("ignores a replaced call hierarchy's answer while the next one waits for the caret's edits", async () => {
    resetHierarchy();
    servedAt = () => true;
    let answer: (v: CallHierarchy) => void = () => {};
    let synced: () => void = () => {};
    try {
      caret = { ...caret, word: "alpha", line: 4 };
      callHierarchy.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never);
      const first = showHierarchy("call");
      await new Promise((resolve) => setTimeout(resolve));
      caretSynced = () => new Promise((resolve) => (synced = resolve));
      caret = { ...caret, word: "beta", line: 10 };
      const second = showHierarchy("call");
      answer({ root: declared("alpha", "/p/OrderService.java", 1), items: [], incomplete: null });
      await first;
      expect(useHierarchy.getState().root).toMatchObject({ name: "beta", line: 10 });
      callHierarchy.mockReturnValueOnce({
        root: declared("beta", "/p/OrderService.java", 2),
        items: [],
        incomplete: null,
      });
      synced();
      await second;
      expect(useHierarchy.getState().root).toMatchObject({ name: "beta", line: 2 });
    } finally {
      caretSynced = async () => {};
      restore();
    }
  });

  it("ignores a late outline once the same method's hierarchy is opened from a call", async () => {
    resetHierarchy();
    let outlined: () => void = () => {};
    docOutline = () => new Promise((resolve) => (outlined = () => resolve([])));
    servedAt = () => false;
    hint.mockClear();
    try {
      caret = { ...caret, path: "/p/OrderService.java", word: "save", line: 20, col: 14 };
      const first = showHierarchy("call");
      await new Promise((resolve) => setTimeout(resolve, 10));
      servedAt = () => true;
      caret = { ...caret, path: "/p/Orders.java", line: 4, col: 10 };
      callHierarchy.mockReturnValueOnce({
        root: declared("save", "/p/OrderService.java", 20),
        items: [item("main")],
        incomplete: null,
      });
      await showHierarchy("call");
      outlined();
      await first;
      const s = useHierarchy.getState();
      expect(s.children.get(ROOT_ID)?.map((n) => n.item.name)).toEqual(["main"]);
      expect(s.failed.size).toBe(0);
      expect(hint).not.toHaveBeenCalled();
    } finally {
      docOutline = outlineOf;
      restore();
    }
  });

  it("names the root after a refresh as the server does now", async () => {
    resetHierarchy();
    caret = { ...caret, word: "return" };
    servedAt = () => true;
    const answers = (name: string) =>
      callHierarchy.mockReturnValueOnce({
        root: declared(name, "/p/Orders.java", 2),
        items: [],
        incomplete: null,
      });
    try {
      answers("run(int) : int");
      await showHierarchy("call");
      expect(useHierarchy.getState().root?.name).toBe("run(int) : int");
      answers("run(long) : int");
      refreshHierarchy();
      await vi.waitFor(() => expect(useHierarchy.getState().root?.name).toBe("run(long) : int"));
      // No answer for the root: where it was opened, not what it was before.
      refreshHierarchy();
      await vi.waitFor(() => expect(useHierarchy.getState().root).toMatchObject({ name: "return", line: 4 }));
    } finally {
      restore();
    }
  });
});

describe("closing the hierarchy tab", () => {
  it("clears the tree and hides the tool window", async () => {
    const { closeHierarchy, useHierarchy } = await import("./hierarchy");
    useHierarchy.setState({ root: { name: "Number", path: "/p/Number.java", line: 0, col: 0 } as never });
    closeHierarchy();
    expect(useHierarchy.getState().root).toBeNull();
    expect(hide).toHaveBeenCalledWith("hierarchy", { removeFromStripe: true });
  });
});

describe("hierarchy tabs", () => {
  it("replace the selected tab unless it is pinned, and keep each tab's tree", async () => {
    const { closeHierarchyTab, pinHierarchyTab, selectHierarchyTab, tabHierarchy } = await import("./hierarchy");
    const names = () => {
      const s = useHierarchy.getState();
      return s.tabs.map((t) => `${tabHierarchy(s, t).mode}:${t.pinned ? "pinned" : ""}`);
    };
    resetHierarchy();
    await showHierarchy("call");
    await showHierarchy("type");
    expect(names()).toEqual(["type:"]);
    const first = useHierarchy.getState().active!;
    pinHierarchyTab(first, true);
    await showHierarchy("call");
    expect(names()).toEqual(["type:pinned", "call:"]);
    const second = useHierarchy.getState().active!;
    expect(
      useHierarchy
        .getState()
        .children.get(ROOT_ID)
        ?.map((n) => n.item.name),
    ).toEqual(["main"]);

    selectHierarchyTab(first);
    expect(useHierarchy.getState().mode).toBe("type");
    selectHierarchyTab(second);
    expect(useHierarchy.getState().mode).toBe("call");
    expect(
      useHierarchy
        .getState()
        .children.get(ROOT_ID)
        ?.map((n) => n.item.name),
    ).toEqual(["main"]);

    closeHierarchyTab(second);
    expect(useHierarchy.getState()).toMatchObject({ active: first, mode: "type" });
    expect(names()).toEqual(["type:pinned"]);
    closeHierarchyTab(first);
    expect(useHierarchy.getState()).toMatchObject({ root: null, tabs: [], active: null });
  });
});

describe("method hierarchy", () => {
  it("shows the class hierarchy of the method's class, marking the classes that define it", async () => {
    resetHierarchy();
    outline = [
      ...OUTLINE,
      // Long overrides list(); Striped64 declares only size().
      outlineItem(
        "Long",
        "class",
        range(30, 0, 35, 1),
        [30, 0],
        [outlineItem("list", "method", range(31, 2, 33, 3), [31, 7])],
      ),
      outlineItem(
        "Striped64",
        "class",
        range(40, 0, 45, 1),
        [40, 0],
        [outlineItem("size", "method", range(41, 2, 43, 3), [41, 6])],
      ),
    ];
    try {
      await showHierarchy("method");
      await vi.waitFor(() => expect(useHierarchy.getState().presence.size).toBe(2));
      const s = useHierarchy.getState();
      expect(s).toMatchObject({ mode: "method", direction: "outgoing" });
      expect(s.root).toMatchObject({ name: "Orders", path: "/p/Orders.java", line: 0, col: 6, method: "list" });
      const [long, striped] = s.children.get(ROOT_ID)!;
      expect(long!.item.name).toBe("Long");
      expect(s.presence.get(long!.id)).toBe("defines");
      expect(s.presence.get(striped!.id)).toBe("absent");
    } finally {
      outline = OUTLINE;
    }
  });

  it("leaves a class unmarked when its outline can't tell", async () => {
    resetHierarchy();
    await showHierarchy("method");
    await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
    // Types.java's classes are not in the outline: no verdict rather than a wrong one.
    await Promise.resolve();
    expect(useHierarchy.getState().children.get(ROOT_ID)).toHaveLength(2);
    expect(useHierarchy.getState().presence.size).toBe(0);
  });

  describe("opened where a method is called", () => {
    const at = (line: number, col: number): Location[] => [
      { path: "/p/Shop.java", range: range(line, col, line, col + 4), uri: null },
    ];
    const root = () => useHierarchy.getState().root;
    const opened = async (from: Partial<typeof caret> = {}) => {
      resetHierarchy();
      const before = caret;
      caret = { ...caret, ...from };
      try {
        await showHierarchy("method");
      } finally {
        caret = before;
        definition = () => [];
      }
    };

    it("shows the called method's class, not the caller's", async () => {
      definition = () => at(21, 7);
      await opened();
      const declared = { name: "Shop", path: "/p/Shop.java", line: 20, col: 6, method: "sell" };
      expect(root()).toMatchObject({ ...declared, openedIn: "/p/Orders.java" });
    });

    it("works outside a method, as in a field's initializer", async () => {
      definition = () => at(21, 7);
      await opened({ line: 8, col: 10 });
      expect(root()).toMatchObject({ name: "Shop", method: "sell" });
    });

    it("keeps the enclosing method for a variable, and without a server", async () => {
      // A variable declared inside sell().
      definition = () => at(22, 8);
      await opened();
      expect(root()).toMatchObject({ name: "Orders", method: "list" });
      definition = () => Promise.reject(new Error("no server"));
      await opened();
      expect(root()).toMatchObject({ name: "Orders", method: "list" });
    });

    it("asks nothing on the method's own name", async () => {
      const asked = vi.fn(() => at(21, 7));
      definition = asked;
      await opened({ line: 2, col: 8 });
      expect(root()).toMatchObject({ name: "Orders", method: "list" });
      expect(asked).not.toHaveBeenCalled();
    });

    /** Asks for sell()'s hierarchy; its server answers when the returned function is called. */
    const askSlowly = async () => {
      let answer: ((found: Location[]) => void) | undefined;
      definition = () => new Promise((resolve) => (answer = resolve));
      const shown = showHierarchy("method");
      await vi.waitFor(() => expect(answer).toBeDefined());
      definition = () => at(25, 7);
      return () => {
        answer!(at(21, 7));
        return shown;
      };
    };

    it("opens the tab at once and loads while the server resolves the call", async () => {
      resetHierarchy();
      const answer = await askSlowly();
      const { tabs, loading, mode } = useHierarchy.getState();
      expect({ tabs: tabs.length, loading, mode, name: root()?.name }).toEqual({
        tabs: 1,
        loading: true,
        mode: "method",
        name: "x",
      });
      await answer();
      expect(root()).toMatchObject({ name: "Shop", method: "sell" });
      expect(useHierarchy.getState().loading).toBe(false);
      definition = () => [];
    });

    it("keeps the shown tree when there is no method, also while the server is starting", async () => {
      await opened();
      const shown = useHierarchy.getState();
      hint.mockClear();
      const before = caret;
      caret = { ...caret, line: 8, col: 4 };
      vi.useFakeTimers();
      try {
        await showHierarchy("method");
        expect(hint).toHaveBeenCalledTimes(1);
        definition = () => new Promise(() => {});
        const asked = showHierarchy("method");
        await vi.advanceTimersByTimeAsync(1000);
        await asked;
        expect(hint).toHaveBeenCalledTimes(2);
        const { root: kept, children, generation } = useHierarchy.getState();
        expect(kept).toMatchObject({ name: "Orders", method: "list" });
        expect(children).toBe(shown.children);
        expect(generation).toBe(shown.generation);
      } finally {
        vi.useRealTimers();
        caret = before;
        definition = () => [];
      }
    });

    it("keeps the method when the direction changes", async () => {
      definition = () => at(21, 7);
      await opened();
      const { setDirection } = await import("./hierarchy");
      setDirection("incoming");
      await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
      expect(root()).toMatchObject({ name: "Shop", method: "sell" });
      setDirection("outgoing");
      await vi.waitFor(() => expect(useHierarchy.getState().loading).toBe(false));
    });

    it("reports a class the server finds no hierarchy of", async () => {
      const { IpcError } = await import("@/platform/ipc");
      const served = typeHierarchy.getMockImplementation()!;
      typeHierarchy.mockImplementation(() => {
        throw new IpcError({ kind: "notFound", message: "No symbol to show the hierarchy of at the caret" });
      });
      try {
        await opened({ line: 2, col: 8 });
        expect(useHierarchy.getState().failed.has(ROOT_ID)).toBe(true);
      } finally {
        typeHierarchy.mockImplementation(served);
      }
    });

    it("ignores a late answer once another hierarchy is asked for", async () => {
      resetHierarchy();
      const answer = await askSlowly();
      await showHierarchy("method");
      expect(root()).toMatchObject({ name: "Shop", method: "open" });
      await answer();
      expect(root()).toMatchObject({ name: "Shop", method: "open" });
      definition = () => [];
    });

    it("ignores a late answer once the hierarchy is closed", async () => {
      resetHierarchy();
      const answer = await askSlowly();
      resetHierarchy();
      await answer();
      expect(useHierarchy.getState()).toMatchObject({ root: null, tabs: [] });
      definition = () => [];
    });

    it("shows the last one asked for while the outline was loading", async () => {
      resetHierarchy();
      let load = () => {};
      const loaded = new Promise<void>((resolve) => (load = resolve));
      docOutline = async (doc) => {
        await loaded;
        return outlineOf(doc);
      };
      definition = (pos) => (pos.col === 10 ? at(21, 7) : at(25, 7));
      const before = caret;
      try {
        const first = showHierarchy("method");
        caret = { ...caret, col: 12 };
        const second = showHierarchy("method");
        load();
        await Promise.all([first, second]);
        expect(root()).toMatchObject({ name: "Shop", method: "open" });
      } finally {
        caret = before;
        docOutline = outlineOf;
        definition = () => [];
      }
    });

    it("ignores a late answer for a call outside a method once another hierarchy is shown", async () => {
      resetHierarchy();
      const before = caret;
      caret = { ...caret, line: 8, col: 10 };
      const answer = await askSlowly();
      await showHierarchy("method");
      caret = before;
      await answer();
      expect(root()).toMatchObject({ name: "Shop", method: "open" });
      definition = () => [];
    });

    it("opens nothing for a call outside a method once the hierarchy is closed", async () => {
      resetHierarchy();
      const before = caret;
      caret = { ...caret, line: 8, col: 10 };
      const answer = await askSlowly();
      caret = before;
      resetHierarchy();
      await answer();
      expect(useHierarchy.getState()).toMatchObject({ root: null, tabs: [] });
      definition = () => [];
    });

    it("opens nothing for a call outside a method once another tab is shown", async () => {
      const { pinHierarchyTab, selectHierarchyTab } = await import("./hierarchy");
      await opened();
      const first = useHierarchy.getState().active!;
      pinHierarchyTab(first, true);
      await showHierarchy("method");
      pinHierarchyTab(useHierarchy.getState().active!, true);
      const before = caret;
      caret = { ...caret, line: 8, col: 10 };
      const answer = await askSlowly();
      caret = before;
      selectHierarchyTab(first);
      await answer();
      expect(useHierarchy.getState()).toMatchObject({ active: first, root: { name: "Orders", method: "list" } });
      expect(useHierarchy.getState().tabs).toHaveLength(2);
      definition = () => [];
      resetHierarchy();
    });

    it("ignores a late answer once another tab is shown", async () => {
      const { pinHierarchyTab, selectHierarchyTab } = await import("./hierarchy");
      await opened();
      const first = useHierarchy.getState().active!;
      pinHierarchyTab(first, true);
      definition = () => at(25, 7);
      await showHierarchy("method");
      const answer = await askSlowly();
      selectHierarchyTab(first);
      pinHierarchyTab(first, false);
      await answer();
      expect(root()).toMatchObject({ name: "Orders", method: "list" });
      const [, second] = useHierarchy.getState().tabs;
      // Shown again, the tab left while it was resolving asks once more.
      selectHierarchyTab(second!.id);
      await vi.waitFor(() => expect(root()).toMatchObject({ name: "Shop", method: "open" }));
      definition = () => [];
      resetHierarchy();
    });
  });

  it("asks for a method when the caret is outside one", async () => {
    resetHierarchy();
    hint.mockClear();
    const at = caret;
    caret = { ...caret, line: 8, col: 4 };
    try {
      await showHierarchy("method");
      expect(hint).toHaveBeenCalledWith("No method at the caret to show the method hierarchy of");
      expect(useHierarchy.getState().root).toBeNull();
    } finally {
      caret = at;
    }
  });
});
