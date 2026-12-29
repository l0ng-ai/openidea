import { deferred } from "@/test/deferred";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  acceptCompletion,
  selectedCompletion,
  closeCompletion,
  completionStatus,
  currentCompletions,
} from "@codemirror/autocomplete";
import type { CompletionItem, SymbolMatch } from "@/platform/ipc";
import { registerPendingEdits, type EditorDocContext } from "@/editor/api";
import { setInvokeRoute } from "@/platform/tauriCore";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { clearBackoffs } from "./availability";
import { lspDoc } from "./lsp";
import { moveLookup, basicCompletion, completionExtension, smartTypeCompletion } from "./completion";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

const python = await languages.find((language) => language.name === "Python")!.load();

const serverItem = (label: string): CompletionItem => ({
  label,
  labelDetail: null,
  labelDescription: null,
  detail: null,
  kind: "variable",
  documentation: null,
  sortText: null,
  filterText: null,
  preselect: false,
  deprecated: false,
  insertText: label,
  isSnippet: false,
  replaceRange: null,
  replaceRangeTab: null,
  additionalEdits: [],
  commitCharacters: [],
  command: null,
  data: null,
  server: 1,
});

function symbol(over: Pick<SymbolMatch, "name" | "kind" | "path"> & Partial<SymbolMatch>): SymbolMatch {
  return {
    container: null,
    relPath: over.path.replace(/^\/p\//, ""),
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: over.name.length } },
    definition: true,
    score: 10,
    indices: [],
    ...over,
  };
}

interface FindCall {
  query: string;
  filter: string;
  limit: number;
}

interface Stats {
  lsp: number;
  find: number;
}

interface RouteOptions {
  serverItems?: CompletionItem[];
  lspUnavailable?: boolean;
  symbols?: SymbolMatch[] | null;
  symbolsError?: boolean;
}

function setupRoutes(opts: RouteOptions = {}) {
  const finds: FindCall[] = [];
  const stats: Stats = { lsp: 0, find: 0 };
  setInvokeRoute((cmd, args) => {
    if (cmd === "cancel_request") return Promise.resolve(null);
    if (cmd === "lsp_completion") {
      stats.lsp++;
      if (opts.lspUnavailable) return Promise.reject({ kind: "unavailable", message: "no running language server" });
      return Promise.resolve({ isIncomplete: false, items: opts.serverItems ?? [] });
    }
    if (cmd === "lsp_snapshot_completion") {
      stats.lsp++;
      if (opts.lspUnavailable) return Promise.reject({ kind: "unavailable", message: "no running language server" });
      return Promise.resolve(opts.serverItems ?? []);
    }
    if (cmd === "find_symbols") {
      stats.find++;
      finds.push(args as unknown as FindCall);
      if (opts.symbolsError) return Promise.reject({ kind: "internal", message: "index failed" });
      return Promise.resolve(opts.symbols === undefined ? [] : opts.symbols);
    }
    if (cmd === "lsp_resolve_completion") return Promise.resolve((args as { item: CompletionItem }).item);
    if (cmd === "nav_inheritance") return Promise.resolve([]);
    return Promise.resolve(null);
  });
  return { finds, stats };
}

const views: EditorView[] = [];

function editor(doc: string, opts: { anchor?: number; python?: boolean; ctx?: Partial<EditorDocContext> } = {}) {
  const ctx: EditorDocContext = {
    doc: 1,
    path: "/p/app/views.py",
    language: "python",
    uiMode: "Python",
    readOnly: false,
    ...opts.ctx,
  };
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: opts.anchor ?? doc.length },
      extensions: [...(opts.python === false ? [] : [python]), completionExtension(ctx.language), lspDoc.of(ctx)],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const labels = (view: EditorView) => currentCompletions(view.state).map((c) => c.label);

const projectItems = (view: EditorView) =>
  currentCompletions(view.state)
    .map((c) => (c as unknown as { lsp?: CompletionItem }).lsp)
    .filter((item): item is CompletionItem => item?.server === 0);

async function waitSettled(view: EditorView, stats: Stats, lspCalls: number) {
  await expect.poll(() => stats.lsp, { timeout: 2000 }).toBe(lspCalls);
  await expect.poll(() => completionStatus(view.state), { timeout: 2000 }).not.toBe("pending");
}

function applyOption(view: EditorView, label: string, typed: string) {
  const option = currentCompletions(view.state).find((c) => c.label === label)!;
  const from = view.state.doc.toString().lastIndexOf(typed);
  const apply = option.apply;
  if (typeof apply !== "function") throw new Error("expected a completion apply function");
  apply(view, option, from, from + typed.length);
}

beforeEach(() => {
  useProject.setState({
    project: { root: "/p" } as never,
    settings: { editor: { completion: { autoInsertSingle: false } } } as never,
  });
  useProjectRoots.setState({ root: "/p", detected: [] });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ project: null, settings: null });
  useProjectRoots.setState({ root: null, detected: [], attached: [], linkedModules: [], librariesListed: false });
  setInvokeRoute(null);
  clearBackoffs();
});

describe("Python local completion", () => {
  function type(view: EditorView, insert: string) {
    view.dispatch({ ...view.state.replaceSelection(insert), userEvent: "input.type" });
  }

  it("uses the UTF-16 ranges sent after syncing even when the local list was already shown", async () => {
    const sync = deferred<void>();
    const unregister = registerPendingEdits(() => sync.promise);
    const text = 'readme = 1\n"𐐀"; print(re)';
    const view = editor(text, { anchor: text.length - 1 });
    const end = text.length - text.indexOf("\n");
    const point = { line: 0, col: 0 };
    const { stats } = setupRoutes({
      serverItems: [
        {
          ...serverItem("read_text"),
          replaceRange: { start: { line: 1, col: end - 4 }, end: { line: 1, col: end } },
          additionalEdits: [{ range: { start: point, end: point }, new_text: "from lib import read_text\n" }],
        },
      ],
    });
    try {
      basicCompletion(view);
      await expect.poll(() => labels(view)).toContain("readme");
      type(view, "ad");
      expect(stats.lsp).toBe(0);
    } finally {
      unregister();
      sync.resolve();
    }
    await expect.poll(() => labels(view)).toContain("read_text");
    applyOption(view, "read_text", "read");
    expect(view.state.doc.toString()).toBe('from lib import read_text\nreadme = 1\n"𐐀"; print(read_text)');
  });

  it("retries an expired snapshot without losing the local list", async () => {
    const old = deferred<unknown>();
    const fresh = deferred<unknown>();
    let requests = 0;
    setInvokeRoute((cmd) =>
      cmd === "lsp_completion" ? (++requests === 1 ? old.promise : fresh.promise) : Promise.resolve(null),
    );
    const prefix = "read" + "a".repeat(65);
    const local = prefix + "_local";
    const view = editor(local + " = 1\nread");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain(local);
    for (let i = 0; i < 65; i++) type(view, "a");
    old.resolve({ isIncomplete: false, items: [serverItem(prefix + "_obsolete")] });
    await expect.poll(() => requests).toBe(2);
    await expect.poll(() => labels(view)).toEqual([local]);
    fresh.resolve({ isIncomplete: false, items: [serverItem(prefix + "_server")] });
    await expect.poll(() => labels(view)).toContain(prefix + "_server");
    expect(labels(view)).not.toContain(prefix + "_obsolete");
  });

  it("backs off after an immediate unavailable response and resumes on server readiness", async () => {
    const opts = { lspUnavailable: true, serverItems: [serverItem("return_value")] };
    const { stats } = setupRoutes(opts);
    const view = editor("def f():\n    r");
    type(view, "e");
    await expect.poll(() => labels(view)).toContain("return");
    await expect.poll(() => stats.lsp).toBe(1);
    closeCompletion(view);
    type(view, "t");
    await expect.poll(() => labels(view)).toContain("return");
    expect(stats.lsp).toBe(1);
    opts.lspUnavailable = false;
    clearBackoffs();
    closeCompletion(view);
    type(view, "u");
    await expect.poll(() => labels(view)).toContain("return_value");
  });

  it.each(["off", "first", "all"])("filters local and merged suggestions with case sensitivity %s", async (mode) => {
    const completion = { matchCase: mode !== "off", caseSensitivity: mode };
    useProject.setState({ settings: { editor: { completion } } as never });
    const reply = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply.promise : Promise.resolve(null)));
    const view = editor("def f(Result, result, READ):\n    R");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("READ");
    type(view, "e");
    const matches = () =>
      labels(view)
        .filter((label) => ["Result", "result", "READ", "return"].includes(label))
        .sort();
    const expected =
      mode === "off" ? ["READ", "Result", "result", "return"] : mode === "first" ? ["READ", "Result"] : ["Result"];
    await expect.poll(matches).toEqual(expected);
    reply.resolve({ isIncomplete: false, items: ["Remote", "remote", "READ"].map(serverItem) });
    await expect.poll(() => labels(view)).toContain("Remote");
    expect(matches()).toEqual(expected);
    expect(labels(view).includes("remote")).toBe(mode === "off");
  });

  it.each([false, true])("preserves a navigated function through refresh (ambiguous %s)", async (ambiguous) => {
    const reply = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply.promise : Promise.resolve(null)));
    const view = editor("def retrieve(): pass\ndef f(result):\n    re");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("retrieve");
    await expect.poll(() => moveLookup(view, true)).toBe(true);
    expect(selectedCompletion(view.state)?.label).toBe("retrieve");
    const point = { line: 0, col: 0 };
    const fn = {
      ...serverItem("retrieve"),
      kind: "function",
      additionalEdits: [{ range: { start: point, end: point }, new_text: "from lib import retrieve\n" }],
    };
    reply.resolve({
      isIncomplete: false,
      items: [serverItem("ready"), fn, ...(ambiguous ? [{ ...fn, labelDescription: "other" }] : [])],
    });
    await expect.poll(() => labels(view)).toContain("ready");
    expect(selectedCompletion(view.state)?.label).toBe("retrieve");
    expect(selectedCompletion(view.state)).toHaveProperty("type", "function");
    expect(acceptCompletion(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      (ambiguous ? "" : "from lib import retrieve\n") +
        "def retrieve(): pass\ndef f(result):\n    retrieve" +
        (ambiguous ? "" : "()"),
    );
  });

  it("backs off after closing the list but lets explicit completion retry", async () => {
    const reply = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply.promise : Promise.resolve(null)));
    const view = editor("def f():\n    re");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("return");
    closeCompletion(view);
    reply.reject({ kind: "unavailable", message: "offline" });
    const { stats } = setupRoutes({ serverItems: [serverItem("return_value")] });
    type(view, "t");
    await expect.poll(() => labels(view)).toContain("return");
    expect(stats.lsp).toBe(0);
    closeCompletion(view);
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("return_value");
    expect(stats.lsp).toBe(1);
  });

  it.each([true, false])("ignores a late request after reopening (unavailable %s)", async (unavailable) => {
    const old = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? old.promise : Promise.resolve(null)));
    const view = editor("def f():\n    re");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("return");
    closeCompletion(view);
    const { stats } = setupRoutes({ serverItems: [serverItem("return_value")] });
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("return_value");
    if (unavailable) old.reject({ kind: "unavailable", message: "offline" });
    else old.resolve({ items: [serverItem("removed")], isIncomplete: false });
    await new Promise((done) => setTimeout(done, 60));
    expect(labels(view)).not.toContain("removed");
    closeCompletion(view);
    type(view, "t");
    await expect.poll(() => labels(view)).toContain("return_value");
    expect(stats.lsp).toBe(2);
  });

  it("keeps a selected import on the in-scope function when another module also exports it", async () => {
    const reply = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply.promise : Promise.resolve(null)));
    const view = editor("from os import getcwd\ngetattr_value = 1\nget");
    basicCompletion(view);
    await expect.poll(() => labels(view)).toContain("getcwd");
    await expect.poll(() => moveLookup(view, true)).toBe(true);
    expect(selectedCompletion(view.state)?.label).toBe("getcwd");
    const point = { line: 0, col: 0 };
    const fn = { ...serverItem("getcwd"), kind: "function", detail: "def getcwd() -> str" };
    const other = {
      ...fn,
      additionalEdits: [{ range: { start: point, end: point }, new_text: "from lib import getcwd\n" }],
    };
    reply.resolve({ isIncomplete: false, items: [other, fn, serverItem("getenv")] });
    await expect.poll(() => labels(view)).toContain("getenv");
    expect(labels(view).filter((name) => name === "getcwd")).toHaveLength(2);
    expect(selectedCompletion(view.state)).toMatchObject({ label: "getcwd", lsp: fn });
    expect(acceptCompletion(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("from os import getcwd\ngetattr_value = 1\ngetcwd()");
  });

  it("keeps the parameter kind if the server omits it", async () => {
    const result = { ...serverItem("result"), kind: null, detail: "Unknown" };
    setupRoutes({ serverItems: [result] });
    const view = editor("def compute(result):\n    ret");
    basicCompletion(view);
    await expect
      .poll(() => currentCompletions(view.state).filter((c) => c.label === "result"))
      .toMatchObject([{ type: "variable", lsp: result }]);
  });

  it("keeps a sole local suggestion provisional and ignores a closed lookup's answer", async () => {
    useProject.setState({ settings: { editor: { completion: { autoInsertSingle: true } } } as never });
    const reply = deferred<unknown>();
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply.promise : Promise.resolve(null)));
    const view = editor("def f():\n    retu");
    basicCompletion(view);
    await expect.poll(() => labels(view), { timeout: 500 }).toEqual(["return"]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(view.state.doc.toString()).toMatch(/retu$/);
    closeCompletion(view);
    reply.resolve({ isIncomplete: false, items: [serverItem("return_value")] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(completionStatus(view.state)).toBeNull();
  });
});

describe("second Basic completion", () => {
  it("adds project symbols on the second Basic and imports on accept", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
      ],
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toEqual([]);

    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view).sort()).toEqual(["OrderLine", "OrderLocal", "OrderProject"]);
    expect(finds).toEqual([{ query: "Ord", filter: "all", limit: 100 }]);
    const projects = projectItems(view);
    expect(projects.map((i) => i.label).sort()).toEqual(["OrderLine", "OrderProject"]);
    for (const project of projects) {
      expect(project.kind).toBe("class");
      expect(project.labelDescription).toBe("shop.models");
    }

    applyOption(view, "OrderProject", "Ord");
    expect(view.state.doc.toString()).toBe("from shop.models import OrderProject\nOrderProject");
  });

  it("places a new import after existing imports", async () => {
    const { stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("import os\n\nOrd");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    applyOption(view, "OrderProject", "Ord");
    expect(view.state.doc.toString()).toBe("import os\nfrom shop.models import OrderProject\n\nOrderProject");
  });

  it("computes module names from the project's source roots", async () => {
    useProjectRoots.setState({ root: "/p", detected: [{ path: "backend", kind: "source", detectedFrom: null }] });
    const { stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/backend/shop/models.py" })],
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    const [project] = projectItems(view);
    expect(project?.labelDescription).toBe("shop.models");
    expect(project?.additionalEdits[0]?.new_text).toBe("from shop.models import OrderProject\n");
  });

  it("skips bound, nested, current-file and unsupported symbols", async () => {
    const { stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "Bound", kind: "variable", path: "/p/shop/other.py" }),
        symbol({ name: "Nested", kind: "function", path: "/p/shop/models.py", container: "Order" }),
        symbol({ name: "Here", kind: "class", path: "/p/app/views.py" }),
        symbol({ name: "Helper", kind: "method", path: "/p/shop/models.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
      ],
    });
    const view = editor("from shop.models import OrderProject\nBound = 1\nOrd");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(projectItems(view).map((i) => i.label)).toEqual(["OrderLine"]);
    expect(labels(view).sort()).toEqual(["OrderLine", "OrderLocal"]);
  });

  it("dedupes and keeps the same name from different modules", async () => {
    const { stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" }),
        symbol({ name: "OrderProject", kind: "class", path: "/p/shop/other.py" }),
        symbol({ name: "OrderLine", kind: "class", path: "/p/shop/models.py" }),
      ],
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(
      projectItems(view)
        .map((i) => `${i.label}@${i.labelDescription}`)
        .sort(),
    ).toEqual(["OrderLine@shop.models", "OrderProject@shop.models", "OrderProject@shop.other"]);
  });

  const skipped: [string, string, number | undefined][] = [
    ["after a dot", "obj.Ord", undefined],
    ["after a dot and space", "obj. Ord", undefined],
    ["on an import line", "from shop import Ord", undefined],
    ["in a parenthesized import", "from shop.models import (\n    Ord\n)", 33],
    ["in a line-continued import", "from shop.models \\\n    import Ord", 33],
    ["inside a string", 's = "Ord"', 8],
    ["inside a comment", "# Ord", 5],
    ["in an f-string format spec", 'f"{x:Ord}"', 8],
    ["with an empty prefix", "x = ", undefined],
  ];
  it.each(skipped)("does not add project symbols %s", async (_name, doc, anchor) => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor(doc, { anchor });
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toEqual([]);
  });

  it("adds project symbols inside an f-string expression", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor('f"{Ord}"', { anchor: 6 });
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view).sort()).toEqual(["OrderLocal", "OrderProject"]);
    expect(finds).toEqual([{ query: "Ord", filter: "all", limit: 100 }]);
  });

  it("does not add project symbols in non-Python documents", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("Ord", {
      python: false,
      ctx: { path: "/p/app/views.ts", language: "typescript", uiMode: "TypeScript" },
    });
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toEqual([]);
  });

  it("does not add project symbols in a virtual document", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("Ord", { ctx: { virtual: true } });
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toEqual([]);
  });

  it("still adds project symbols when the language server is unavailable", async () => {
    const { finds, stats } = setupRoutes({
      lspUnavailable: true,
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    expect(labels(view).length).toBeGreaterThan(0);
    expect(labels(view)).not.toContain("OrderProject");
    expect(finds).toEqual([]);

    basicCompletion(view);
    await expect.poll(() => stats.lsp, { timeout: 2000 }).toBe(2);
    await expect.poll(() => labels(view), { timeout: 2000 }).toContain("OrderProject");
    expect(finds).toEqual([{ query: "Ord", filter: "all", limit: 100 }]);
  });

  it("keeps the server list when the project index fails", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbolsError: true,
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toHaveLength(1);
  });

  it("resets project mode when the lookup closes", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toContain("OrderProject");

    closeCompletion(view);
    await new Promise((r) => setTimeout(r, 20));
    basicCompletion(view);
    await waitSettled(view, stats, 3);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toHaveLength(1);
  });

  it("clears project mode when Smart Type starts", async () => {
    const { finds, stats } = setupRoutes({
      serverItems: [serverItem("OrderLocal")],
      symbols: [symbol({ name: "OrderProject", kind: "class", path: "/p/shop/models.py" })],
    });
    const view = editor("n: int = Ord");
    basicCompletion(view);
    await waitSettled(view, stats, 1);
    basicCompletion(view);
    await waitSettled(view, stats, 2);
    expect(labels(view)).toContain("OrderProject");

    smartTypeCompletion(view);
    await expect.poll(() => stats.lsp, { timeout: 2000 }).toBe(3);
    await expect.poll(() => completionStatus(view.state), { timeout: 2000 }).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    basicCompletion(view);
    await waitSettled(view, stats, 4);
    expect(labels(view)).toEqual(["OrderLocal"]);
    expect(finds).toHaveLength(1);
  });
});
