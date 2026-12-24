import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { setInvokeRoute } from "@/platform/tauriCore";
import { clipboardDocumentPath } from "./clipboard";
import { documentLanguage, renderedDocsExtension, renderDocComments } from "./renderedDocs";

const mocks = vi.hoisted(() => ({
  openCodeLocation: vi.fn(async () => {}),
}));

vi.mock("@/editor/api", () => ({ openCodeLocation: mocks.openCodeLocation }));

/** WorkspaceSymbol fixture: 0-based line/col, as the backend reports them. */
const sym = (name: string, path: string, line = 4, col = 6) => ({
  name,
  kind: "variable",
  container: null,
  location: { path, range: { start: { line, col }, end: { line, col: col + name.length } } },
});

let index: Record<string, Array<ReturnType<typeof sym>>> = {};
let queried: string[] = [];

beforeEach(() => {
  index = {};
  queried = [];
  mocks.openCodeLocation.mockClear();
  setInvokeRoute((cmd, args) => {
    if (cmd === "lsp_workspace_symbols") {
      const query = (args as { query: string }).query;
      queried.push(query);
      return Promise.resolve(index[query] ?? []);
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  setInvokeRoute(null);
});

describe("openRenderedDocLink", () => {
  it("opens the one declaration the target names", async () => {
    index.baseColor = [sym("baseColor", "/proj/demo.js")];
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("baseColor");
    expect(mocks.openCodeLocation).toHaveBeenCalledWith("/proj/demo.js", { line: 4, col: 6 });
  });

  it("queries the simple name of a qualified or member target", async () => {
    index.baz = [sym("baz", "/proj/Other.java")];
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("com.x.Bar#baz(int)");
    expect(mocks.openCodeLocation).toHaveBeenCalledWith("/proj/Other.java", { line: 4, col: 6 });
  });

  it("ignores symbols the target did not name exactly", async () => {
    index.base = [sym("base", "/proj/a.js"), sym("baseColor", "/proj/b.js")];
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("base");
    expect(mocks.openCodeLocation).toHaveBeenCalledWith("/proj/a.js", { line: 4, col: 6 });
  });

  it("does not guess between several distinct declarations", async () => {
    index.baseColor = [sym("baseColor", "/proj/a.js"), sym("baseColor", "/proj/b.js")];
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("baseColor");
    expect(mocks.openCodeLocation).not.toHaveBeenCalled();
  });

  it("counts a location listed twice once", async () => {
    index.baseColor = [sym("baseColor", "/proj/demo.js"), sym("baseColor", "/proj/demo.js")];
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("baseColor");
    expect(mocks.openCodeLocation).toHaveBeenCalledTimes(1);
  });

  it("leaves a non-identifier target alone", async () => {
    const { openRenderedDocLink } = await import("./docLinkNav");
    await openRenderedDocLink("foo bar.py");
    expect(queried).toEqual([]);
    expect(mocks.openCodeLocation).not.toHaveBeenCalled();
  });
});

describe("rendered doc link clicks", () => {
  it("navigates from the rendered {@link} element", async () => {
    index.baseColor = [sym("baseColor", "/proj/demo.js", 0, 6)];
    const doc = [
      'const baseColor = "blue";',
      "",
      "/** See {@link baseColor} for the original value. */",
      "const copy = baseColor;",
    ].join("\n");
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [
          javascript(),
          renderedDocsExtension,
          renderDocComments.of(true),
          clipboardDocumentPath.of("/proj/demo.js"),
          documentLanguage.of("javascript"),
        ],
      }),
    });
    try {
      const link = view.dom.querySelector<HTMLElement>("code.cm-openidea-docLink[data-doc-link-target]")!;
      expect(link).not.toBeNull();
      expect(link.getAttribute("data-doc-link-target")).toBe("baseColor");
      link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await vi.waitFor(() => expect(mocks.openCodeLocation).toHaveBeenCalledWith("/proj/demo.js", { line: 0, col: 6 }));
    } finally {
      view.destroy();
    }
  });
});
