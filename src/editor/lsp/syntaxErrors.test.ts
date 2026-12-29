import { deferred } from "@/test/deferred";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const published: Array<[string, string, unknown[]]> = [];
let servers: Array<{ status: string; languages: string[] }> = [];
const serverListeners = new Set<() => void>();
const syntaxResponse = vi.hoisted(() => vi.fn());
const listServers = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", () => ({
  isTauri: () => true,
  call: (p: Promise<unknown>) => p,
  commands: {
    lspServers: () => {
      listServers();
      return Promise.resolve(servers);
    },
  },
  onIdeEvent: (_type: string, l: () => void) => {
    serverListeners.add(l);
    return () => serverListeners.delete(l);
  },
}));
vi.mock("@/editor/api", async () => ({
  mirroredChange: (await import("@codemirror/state")).Annotation.define<boolean>(),
  whenSynced: () => Promise.resolve(),
}));
vi.mock("@/editor/structure", () => ({
  structure: {
    syntaxErrors: (_doc: number, opts?: { signal: AbortSignal }) =>
      syntaxResponse(opts?.signal) ??
      Promise.resolve({
        errors: [
          {
            kind: "unexpected",
            range: { start: { line: 1, col: 4 }, end: { line: 1, col: 10 } },
            expected: null,
            message: "unexpected `iqTask`",
          },
          {
            kind: "missing",
            range: { start: { line: 2, col: 3 }, end: { line: 2, col: 3 } },
            expected: ";",
            message: "missing `;`",
          },
        ],
        truncated: false,
      }),
  },
}));
vi.mock("./diagnostics", () => ({
  holdFileDiagnostics: () => () => {},
  setFileDiagnostics: (path: string, source: string, items: unknown[]) => published.push([path, source, items]),
}));

const { useProject } = await import("@/platform/project");
const { lspDoc } = await import("./lsp");
const { syntaxErrorsExtension } = await import("./syntaxErrors");
const { SYNTAX_ERRORS_PRODUCER } = await import("@/platform/inspections");

const ctx = { doc: 1, path: "/p/a.php", language: "php", uiMode: null, readOnly: false };
const views: EditorView[] = [];
function open(doc = ctx, text = "<?php\n$a = A::geUn iqTask\nb()\n") {
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of(doc), syntaxErrorsExtension()],
    }),
  });
  views.push(view);
  return view;
}
const settle = () => vi.advanceTimersByTimeAsync(600);
const last = () => published.filter(([, s]) => s === SYNTAX_ERRORS_PRODUCER).at(-1)?.[2];

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ project: null });
  published.length = 0;
  vi.useRealTimers();
});

describe("syntax errors without a language server", () => {
  it("uses Python parser messages without waiting for the running servers", async () => {
    vi.useFakeTimers();
    listServers.mockClear();
    servers = [{ status: "ready", languages: ["python"] }];
    open({ ...ctx, language: "python", path: "/p/demo.py" }, "if True");
    await vi.advanceTimersByTimeAsync(1);
    expect(last()?.[0]).toMatchObject({ message: "unexpected `iqTask`" });
    expect(listServers).not.toHaveBeenCalled();
  });

  it("discards a previous parse even during the debounce window after a correction", async () => {
    vi.useFakeTimers();
    servers = [];
    const pending = deferred<unknown>();
    syntaxResponse.mockReturnValueOnce(pending.promise);
    const view = open({ ...ctx, language: "python", path: "/p/demo.py" }, "print(");
    await settle();
    const signal = syntaxResponse.mock.lastCall?.[0] as AbortSignal;
    view.dispatch({ changes: { from: 6, insert: ")" } });
    expect(signal.aborted).toBe(true);
    pending.resolve({ errors: [{ kind: "missing", expected: ")" }] });
    await vi.advanceTimersByTimeAsync(1);
    expect(last()).toBeUndefined();
  });

  it("reports the parser's errors when no server checks the language", async () => {
    vi.useFakeTimers();
    servers = [{ status: "missing", languages: ["php"] }];
    open();
    await settle();
    expect(last()).toEqual([
      expect.objectContaining({ severity: "error", message: "Unexpected token", source: "Syntax" }),
      expect.objectContaining({ severity: "error", message: "';' expected" }),
    ]);
  });

  it("filters HTML fallback errors within complete FreeMarker directives", async () => {
    vi.useFakeTimers();
    servers = [];
    serverListeners.forEach((l) => l());
    const html = ['<#include "${APP_INCLUDE}/static.html" />', "<#if x>", "<div></bad>", "</#if>"];
    syntaxResponse.mockResolvedValueOnce({
      errors: [
        { start: { line: 0, col: 0 }, end: { line: 1, col: html[1]!.length } },
        { start: { line: 2, col: 0 }, end: { line: 2, col: html[2]!.length } },
        { start: { line: 3, col: 0 }, end: { line: 3, col: html[3]!.length } },
      ].map((range) => ({
        kind: "unexpected",
        range,
        expected: null,
        message: "unexpected token",
      })),
    });
    open({ ...ctx, path: "/p/template.html", language: "html" }, html.join("\n"));
    await settle();
    await vi.waitFor(() =>
      expect(last()).toEqual([
        expect.objectContaining({ range: { start: { line: 2, col: 0 }, end: { line: 2, col: 11 } } }),
      ]),
    );
  });

  it("skips Django templates, whose tags the borrowed HTML grammar can't read", async () => {
    vi.useFakeTimers();
    servers = [{ status: "missing", languages: ["django-html"] }];
    open({ ...ctx, path: "/p/templates/a.html", language: "django-html" });
    await settle();
    expect(last()).toBeUndefined();
  });

  it.each([
    ["objective-c", "/p/Person.m"],
    ["objective-cpp", "/p/Bridge.mm"],
  ])("skips %s, whose Apple macros and C++ the grammar misreads", async (language, path) => {
    vi.useFakeTimers();
    servers = [{ status: "missing", languages: [language] }];
    open({ ...ctx, path, language });
    await settle();
    expect(last()).toBeUndefined();
  });

  it("leaves them to a running server, and checks again when the server stops", async () => {
    vi.useFakeTimers();
    servers = [{ status: "ready", languages: ["php"] }];
    serverListeners.forEach((l) => l());
    open();
    await settle();
    expect(last()).toEqual([]);
    servers = [{ status: "crashed", languages: ["php"] }];
    serverListeners.forEach((l) => l());
    await settle();
    expect(last()).toHaveLength(2);
  });
});
