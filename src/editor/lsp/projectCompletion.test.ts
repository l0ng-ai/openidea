import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { closeCompletion, completionStatus, currentCompletions } from "@codemirror/autocomplete";
import type { CompletionItem, SymbolMatch } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { setInvokeRoute } from "@/platform/tauriCore";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { clearBackoffs } from "./availability";
import { lspDoc } from "./lsp";
import { basicCompletion, completionExtension, smartTypeCompletion } from "./completion";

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
      extensions: [...(opts.python === false ? [] : [python]), completionExtension(), lspDoc.of(ctx)],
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
