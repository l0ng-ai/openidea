import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { IdeError, Locals, Range } from "@/bindings";

type R<T> = Promise<{ status: "ok"; data: T } | { status: "error"; error: IdeError }>;
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const err = (kind: IdeError["kind"]) =>
  Promise.resolve({ status: "error" as const, error: { kind, message: kind } as IdeError });

const cmd = {
  cancelRequest: vi.fn(() => Promise.resolve()),
  lspReferences: vi.fn((): R<unknown> => err("unavailable")),
  syntaxSupport: vi.fn(() => ok({ tree: true, locals: true })),
  syntaxLocals: vi.fn((): R<Locals> => ok({ status: "noIdentifier" })),
  syntaxIdentifiers: vi.fn((): R<unknown> => ok([])),
  syntaxIdentifiersInFiles: vi.fn((): R<unknown> => ok([])),
  fsReadText: vi.fn(() => ok("a\nb\nc")),
};
const filesMentioning = vi.fn(async (_request?: unknown, _word?: unknown, _include?: unknown, _signal?: unknown) => ({
  paths: ["/p/b.ts"],
  limitHit: false,
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});
vi.mock("./candidates", () => ({
  filesMentioning: (request: unknown, word: unknown, include: unknown, signal: unknown) =>
    filesMentioning(request, word, include, signal),
}));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { _addEditor, languageFileMasks } = await import("@/editor/api");
const { _resetLanguages, loadLanguageInfos } = await import("@/editor/core/cm/languages");
const { useProject } = await import("@/platform/project");
const { fetchUsages } = await import("./usages");
const { incompleteNote } = await import("@/editor/lsp/lsp");
const { LOCAL_NOTE, TEXT_NOTE } = await import("./syntaxUsages");

const r = (line: number, col: number, endCol: number): Range => ({ start: { line, col }, end: { line, col: endCol } });
const view = new EditorView({ state: EditorState.create({ doc: "let x = 1;\nx + y;" }) });
_addEditor({ view, ctx: { doc: 3, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false } });
const caret = { doc: 3, path: "/p/a.ts", line: 1, col: 0, word: "x", view };

beforeEach(() => {
  for (const f of Object.values(cmd)) f.mockClear();
  filesMentioning.mockClear();
});

describe("Find Usages fallback", () => {
  it("uses the server when it answers, even with nothing", async () => {
    cmd.lspReferences.mockReturnValueOnce(ok({ locations: [], incomplete: null }));
    expect(await fetchUsages(caret)).toEqual({ groups: [], note: null, librariesSkipped: false });
    expect(cmd.syntaxLocals).not.toHaveBeenCalled();
  });

  it("keeps indexed results and names a failed language-server query accurately", async () => {
    const usage = { path: "/p/a.ts", range: r(1, 0, 1) };
    cmd.lspReferences.mockReturnValueOnce(ok({ locations: [usage], incomplete: "serverFailed" }));
    const result = await fetchUsages(caret);
    expect(result.groups[0]!.usages).toHaveLength(1);
    expect(result.note).toBe("May be incomplete: the language server could not check this name");
    expect(cmd.syntaxLocals).not.toHaveBeenCalled();
  });

  it("searches project-wide under the given request and says when results may be incomplete", async () => {
    const usage = { path: "/p/a.ts", range: r(1, 0, 1) };
    cmd.lspReferences.mockReturnValueOnce(ok({ locations: [usage], incomplete: "indexing" }));
    const res = await fetchUsages(caret, 42 as never);
    expect(cmd.lspReferences).toHaveBeenCalledWith(42, 3, { line: 1, col: 0 }, false, true, false, expect.anything());
    expect(res.groups[0]!.usages.length).toBe(1);
    expect(res.note).toBe(incompleteNote("indexing", "x"));
    expect(incompleteNote("tooManyFiles", "x")).toBe(
      "May be incomplete: too many files mention 'x' to search them all",
    );
    expect(incompleteNote("filesSkipped", "x")).toBe(
      "May be incomplete: some files that mention 'x' are too large or unreadable",
    );
  });

  it("lists a certain local's references when the server is not ready", async () => {
    cmd.syntaxLocals.mockReturnValueOnce(
      ok({
        status: "local",
        symbol: {
          name: "x",
          kind: "var",
          definition: r(0, 4, 5),
          scope: r(0, 0, 20),
          references: [r(1, 0, 1)],
          certain: true,
          conflicts: [],
        },
      }),
    );
    const res = await fetchUsages(caret);
    expect(res.note).toBe(LOCAL_NOTE);
    expect(res.groups.map((g) => [g.path, g.usages.map((u) => [u.line, u.col, u.text])])).toEqual([
      ["/p/a.ts", [[1, 0, "x + y;"]]],
    ]);
    expect(filesMentioning).not.toHaveBeenCalled();
  });

  it("searches the project for identifier occurrences of non-locals", async () => {
    cmd.lspReferences.mockReturnValueOnce(err("internal"));
    cmd.syntaxLocals.mockReturnValueOnce(
      ok({ status: "notLocal", name: "y", range: r(1, 4, 5), reason: "unresolved" }),
    );
    cmd.syntaxIdentifiersInFiles.mockReturnValueOnce(
      ok([
        { path: "/p/b.ts", occurrences: [{ range: r(2, 0, 1), kind: "identifier", qualified: false }] },
        { path: "/p/a.ts", occurrences: [{ range: r(1, 4, 5), kind: "identifier", qualified: false }] },
      ]),
    );
    const res = await fetchUsages(caret);
    expect(res.note).toBe(TEXT_NOTE);
    expect(cmd.syntaxIdentifiersInFiles.mock.calls[0]).toEqual(expect.arrayContaining([["/p/b.ts", "/p/a.ts"], "y"]));
    expect(res.groups.map((g) => g.path)).toEqual(["/p/a.ts", "/p/b.ts"]);
  });

  it("forwards the caller request id and language file masks to the fallback search", async () => {
    _resetLanguages();
    await loadLanguageInfos({
      languages: async () => [
        {
          id: "csharp",
          name: "C#",
          extensions: ["cs", "csx"],
          uiMode: "C#",
          lineComment: "//",
          blockComment: ["/*", "*/"],
          indent: null,
          languageServers: ["roslyn-language-server", "csharp-ls"],
        },
        {
          id: "razor",
          name: "Razor",
          extensions: ["cshtml", "razor"],
          uiMode: "HTML",
          lineComment: null,
          blockComment: null,
          indent: null,
          languageServers: ["roslyn-language-server", "tailwindcss-language-server"],
        },
        {
          id: "json",
          name: "JSON",
          extensions: ["json"],
          uiMode: "JSON",
          lineComment: null,
          blockComment: null,
          indent: null,
          languageServers: ["biome"],
        },
        {
          id: "html",
          name: "HTML",
          extensions: ["html"],
          uiMode: "HTML",
          lineComment: null,
          blockComment: null,
          indent: null,
          languageServers: ["tailwindcss-language-server"],
        },
        {
          id: "yaml",
          name: "YAML",
          extensions: ["yaml", "yml"],
          uiMode: "YAML",
          lineComment: "#",
          blockComment: null,
          indent: null,
          languageServers: [],
        },
        {
          id: "typescript",
          name: "TypeScript",
          extensions: ["ts"],
          uiMode: "TypeScript",
          lineComment: "//",
          blockComment: ["/*", "*/"],
          indent: null,
          languageServers: [],
        },
        {
          id: "typescriptreact",
          name: "TSX",
          extensions: ["tsx"],
          uiMode: "TSX",
          lineComment: "//",
          blockComment: ["/*", "*/"],
          indent: null,
          languageServers: [],
        },
        {
          id: "javascript",
          name: "JavaScript",
          extensions: ["js"],
          uiMode: "JavaScript",
          lineComment: "//",
          blockComment: ["/*", "*/"],
          indent: null,
          languageServers: [],
        },
        {
          id: "javascriptreact",
          name: "JSX",
          extensions: ["jsx"],
          uiMode: "JSX",
          lineComment: "//",
          blockComment: ["/*", "*/"],
          indent: null,
          languageServers: [],
        },
      ],
    } as never);
    const prevSettings = useProject.getState().settings;
    useProject.setState({
      settings: {
        files: {
          fileTypes: {
            csharp: { patterns: ["*.mycs", "!bad", "a,b", "bad\\"], removedPatterns: ["*.csx"], hashbangs: [] },
          },
        },
      } as never,
    });
    try {
      const csView = new EditorView({ state: EditorState.create({ doc: "class A { void Foo() {} }" }) });
      _addEditor({ view: csView, ctx: { doc: 9, path: "/p/A.cs", language: "csharp", uiMode: "C#", readOnly: false } });
      cmd.lspReferences.mockReturnValueOnce(err("protocol"));
      cmd.syntaxLocals.mockReturnValueOnce(
        ok({ status: "notLocal", name: "Foo", range: r(0, 15, 18), reason: "unresolved" }),
      );
      cmd.syntaxIdentifiersInFiles.mockReturnValueOnce(
        ok([{ path: "/p/A.cs", occurrences: [{ range: r(0, 15, 18), kind: "identifier", qualified: false }] }]),
      );
      await fetchUsages({ doc: 9, path: "/p/A.cs", line: 0, col: 15, word: "Foo", view: csView }, 77 as never);
      expect(cmd.syntaxLocals).toHaveBeenCalledWith(9, { line: 0, col: 15 }, 77);
      expect(filesMentioning).toHaveBeenCalledWith(77, "Foo", ["*.cs", "*.mycs", "*.cshtml", "*.razor"], undefined);
      expect(cmd.syntaxIdentifiersInFiles).toHaveBeenCalledWith(["/p/b.ts", "/p/A.cs"], "Foo", 77);
      // Shared auxiliary servers (e.g. tailwindcss) must not pull unrelated asset languages into masks.
      expect(languageFileMasks("razor")).toEqual(["*.cs", "*.csx", "*.cshtml", "*.razor"]);
      expect(languageFileMasks("typescript")).toEqual(["*.ts", "*.tsx", "*.js", "*.jsx"]);
      expect(languageFileMasks("typescriptreact")).toEqual(["*.ts", "*.tsx", "*.js", "*.jsx"]);
      expect(languageFileMasks("unknown")).toEqual([]);
    } finally {
      useProject.setState({ settings: prevSettings });
      _resetLanguages();
    }
  });

  it("stops before starting fallback stages when the abort signal fires", async () => {
    const abort = new AbortController();
    cmd.lspReferences.mockReturnValueOnce(err("protocol"));
    cmd.syntaxLocals.mockImplementationOnce(async () => {
      abort.abort();
      return { status: "ok", data: { status: "notLocal", name: "y", range: r(1, 4, 5), reason: "unresolved" } };
    });
    await expect(fetchUsages(caret, 88 as never, undefined, false, abort.signal)).rejects.toMatchObject({
      kind: "cancelled",
    });
    expect(filesMentioning).not.toHaveBeenCalled();
    expect(cmd.syntaxIdentifiersInFiles).not.toHaveBeenCalled();
  });

  it("keeps the server error when the language has no grammar", async () => {
    cmd.syntaxSupport.mockReturnValueOnce(ok({ tree: false, locals: false }));
    const other = new EditorView({ state: EditorState.create({ doc: "x" }) });
    _addEditor({
      view: other,
      ctx: { doc: 4, path: "/p/a.txt", language: "plaintext", uiMode: null, readOnly: false },
    });
    await expect(
      fetchUsages({ doc: 4, path: "/p/a.txt", line: 0, col: 0, word: "x", view: other }),
    ).rejects.toMatchObject({
      kind: "unavailable",
    });
  });
});
