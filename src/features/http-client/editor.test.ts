import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEditorRegistry } from "@/editor/api";
import {
  copyAsCurlMenuItems,
  copyAtCaret,
  httpEditorExtension,
  refreshRequests,
  requestAtCaret,
  requestBlockAtLine,
  requestsField,
  runAtCaret,
} from "./editor";
import { copyAsCurl, parseRequests, runRequest } from "./store";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  copyAsCurl: vi.fn(),
  parseRequests: vi.fn(),
  runRequest: vi.fn(),
}));

const getRequest = {
  index: 0,
  kind: "request" as const,
  name: null,
  method: "GET",
  url: "/",
  line: 0,
  startLine: 0,
  endLine: 0,
};

it("clears stale gutter markers when parsing fails", async () => {
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests).mockResolvedValueOnce([getRequest]).mockRejectedValueOnce(new Error("unclosed"));
  try {
    await refreshRequests(view);
    expect(view.state.field(requestsField)).toHaveLength(1);
    view.dispatch({ changes: { from: 0, insert: "< {%\n" } });
    await expect(refreshRequests(view)).rejects.toThrow("unclosed");
    expect(view.state.field(requestsField)).toEqual([]);
  } finally {
    view.destroy();
  }
});

it.each([runAtCaret, copyAtCaret])("aborts %s when the document changes during parsing", async (action) => {
  vi.clearAllMocks();
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests).mockResolvedValueOnce([getRequest]).mockResolvedValueOnce([]);
  try {
    await refreshRequests(view);
    expect(requestAtCaret(view)?.url).toBe("/");
    const refreshed = action(view, null);
    view.dispatch({ changes: { from: 0, insert: "GET /new\n###\n" } });
    expect(requestAtCaret(view)).toBeNull();
    await refreshed;
    expect(runRequest).not.toHaveBeenCalled();
    expect(copyAsCurl).not.toHaveBeenCalled();
  } finally {
    view.destroy();
  }
});

describe.each(["request", "run"] as const)("%s gutter", (kind) => {
  it.each(["mapped", "removed", "edited again"])(
    "handles a gutter click before the debounce (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      vi.mocked(runRequest).mockClear();
      const directive = kind === "run";
      const original = {
        index: 0,
        kind,
        name: null,
        method: directive ? "RUN" : "GET",
        url: directive ? "#login" : "/",
        line: 0,
        startLine: 0,
        endLine: 0,
      };
      const mapped = {
        ...original,
        index: 1,
        line: 2,
        startLine: 2,
        endLine: 2,
      };
      const current: (typeof original)[] = [{ ...getRequest, url: "/new" }];
      if (scenario !== "removed") current.push(mapped);
      vi.mocked(parseRequests).mockResolvedValueOnce([original]).mockResolvedValueOnce(current);
      const view = new EditorView({
        doc: directive ? "run #login" : "GET /",
        extensions: httpEditorExtension({
          doc: 1,
          path: "api.http",
          language: "http",
          uiMode: null,
          readOnly: false,
          virtual: true,
        }),
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        view.dispatch({ changes: { from: 0, insert: "GET /new\n###\n" } });
        if (scenario === "removed")
          view.dispatch({
            changes: { from: view.state.doc.line(3).from, insert: "# " },
          });
        const doc = view.state.doc;
        vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(doc.line(3).from));
        view.dom.querySelector(".cm-openidea-gutter-http")!.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
        if (scenario === "edited again") view.dispatch({ changes: { from: 0, insert: "\n" } });
        await vi.advanceTimersByTimeAsync(0);
        expect(parseRequests).toHaveBeenLastCalledWith(doc.toString());
        if (scenario === "mapped") expect(runRequest).toHaveBeenCalledExactlyOnceWith(null, doc.toString(), 1);
        else expect(runRequest).not.toHaveBeenCalled();
      } finally {
        view.destroy();
        vi.useRealTimers();
      }
    },
  );
});

describe("Copy / Paste Special for HTTP request blocks", () => {
  const path = "/project/api.http";
  const doc = [
    "import ./auth.http",
    "### First",
    "GET https://example.test/one",
    "Accept: application/json",
    "",
    "### Second",
    "# comment",
    "POST https://example.test/two",
    "Content-Type: application/json",
    "",
    '{"name": "Ada"}',
    "",
    "### Run",
    "run #login",
  ].join("\n");
  const blocks = [
    {
      index: 0,
      kind: "request",
      name: "First",
      method: "GET",
      url: "https://example.test/one",
      line: 2,
      startLine: 2,
      endLine: 3,
    },
    {
      index: 1,
      kind: "request",
      name: "Second",
      method: "POST",
      url: "https://example.test/two",
      line: 7,
      startLine: 6,
      endLine: 10,
    },
    {
      index: 2,
      kind: "run",
      name: null,
      method: "RUN",
      url: "#login",
      line: 13,
      startLine: 13,
      endLine: 13,
    },
  ];

  it("offers Convert to cURL and Copy only on HTTP request blocks", async () => {
    vi.mocked(parseRequests).mockResolvedValueOnce(blocks);
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [requestsField] }) });
    useEditorRegistry.setState({ active: { ctx: { doc: 1, path, language: "http" }, view } as never });
    try {
      await refreshRequests(view);
      // Lines inside request blocks: request line, headers, preamble comment, JSON body.
      for (const line of [2, 3, 6, 7, 8, 9, 10]) {
        expect(copyAsCurlMenuItems({ paths: [path], text: doc, line })).toEqual([
          { kind: "action", action: "http.copyAsCurl" },
        ]);
      }
      // Outside request blocks: import directive, separators, blank lines, run directive.
      for (const line of [0, 1, 4, 5, 11, 12, 13]) {
        expect(copyAsCurlMenuItems({ paths: [path], text: doc, line })).toEqual([]);
      }
      // Wrong path or non-HTTP language.
      expect(copyAsCurlMenuItems({ paths: ["/project/other.http"], text: doc, line: 2 })).toEqual([]);
      useEditorRegistry.setState({ active: { ctx: { doc: 1, path, language: "plaintext" }, view } as never });
      expect(copyAsCurlMenuItems({ paths: [path], text: doc, line: 2 })).toEqual([]);
    } finally {
      useEditorRegistry.setState({ active: null });
      view.destroy();
    }
  });

  it("keeps matching an edited request block before debounce re-parse and ignores deleted blocks", async () => {
    vi.mocked(parseRequests).mockResolvedValueOnce(blocks);
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [requestsField] }) });
    try {
      await refreshRequests(view);
      // Insert a line inside the second request's JSON body: block becomes stale until re-parsed.
      const bodyLine = view.state.doc.line(11);
      view.dispatch({ changes: { from: bodyLine.from, insert: '  "role": "admin",\n' } });
      expect(requestBlockAtLine(view.state, 10)?.index).toBe(1);
      expect(requestBlockAtLine(view.state, 11)?.index).toBe(1);
      expect(requestAtCaret(view)).toBeNull();

      // Deleting the first request entirely leaves an empty line that should not match.
      const firstFrom = view.state.doc.line(3).from;
      const firstTo = view.state.doc.line(4).to;
      view.dispatch({ changes: { from: firstFrom, to: firstTo, insert: "" } });
      expect(requestBlockAtLine(view.state, 2)).toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("copies the specific request block at the caret when invoked on a multi-request file", async () => {
    vi.clearAllMocks();
    vi.mocked(parseRequests).mockResolvedValue(blocks);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: doc.indexOf('"Ada"') },
        extensions: [requestsField],
      }),
    });
    try {
      await copyAtCaret(view, path);
      expect(copyAsCurl).toHaveBeenCalledExactlyOnceWith(path, doc, 1);
    } finally {
      view.destroy();
    }
  });
});
