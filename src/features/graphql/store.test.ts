import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { schemaProblems } from "./model";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";

let onOpen: (path: string) => void = () => {};
const openFile = vi.fn(async (path: string) => onOpen(path));
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return { ...actual, editorService: () => ({ openFile }) };
});

const ipc = vi.hoisted(() => ({
  findFiles: vi.fn(),
  fsReadText: vi.fn(),
  fsCreateFileBytes: vi.fn(),
  httpExecute: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, ...ipc } };
});

const {
  addSchemaConfiguration,
  discoverSchemasNow,
  introspectEndpoint,
  replaceFileText,
  rerunIntrospection,
  resetGraphQL,
  useGraphQL,
} = await import("./store");

function editorOf(path: string, text: string): TextEditorHandle {
  const view = new EditorView({ state: EditorState.create({ doc: text }) });
  return { view, ctx: { path } as TextEditorHandle["ctx"] };
}

describe("replaceFileText", () => {
  it("replaces the text once the tab just opened has created its editor", async () => {
    const editor = editorOf("/p/schema.graphql", "type Query { a: Int }");
    // The tab mounts its editor after openFile resolves, as for a file that was not open.
    onOpen = () => void setTimeout(() => _addEditor(editor), 10);
    try {
      expect(await replaceFileText("/p/schema.graphql", "type Query { b: Int }")).toBe(true);
      expect(editor.view.state.doc.toString()).toBe("type Query { b: Int }");
    } finally {
      _removeEditor(editor);
      editor.view.destroy();
    }
  });

  it("reports when no editor shows the file", async () => {
    onOpen = () => {};
    expect(await replaceFileText("/p/missing.graphql", "x", 50)).toBe(false);
  });
});

describe("addSchemaConfiguration", () => {
  it.each([".graphqlrc.ts", "graphql.config.mjs"])(
    "opens the project's %s instead of adding a second",
    async (name) => {
      onOpen = () => {};
      openFile.mockClear();
      const files = [name, "schema.graphql"].map((f) => ({ path: `/p/${f}`, relPath: f, score: 1, indices: [] }));
      ipc.findFiles.mockResolvedValue({ status: "ok", data: files });
      ipc.fsReadText.mockResolvedValue({ status: "ok", data: "" });
      ipc.fsCreateFileBytes.mockResolvedValue({ status: "ok", data: null });
      useProject.setState({ project: { root: "/p" } as never });
      resetGraphQL();
      try {
        await addSchemaConfiguration();
        expect(ipc.fsCreateFileBytes).not.toHaveBeenCalled();
        expect(openFile.mock.calls).toEqual([[`/p/${name}`]]);
        expect(useGraphQL.getState().projects).toMatchObject([{ configPath: `/p/${name}`, dynamic: true }]);
      } finally {
        resetGraphQL();
        useProject.setState({ project: null });
      }
    },
  );
});

describe("a config with projects", () => {
  const config = `projects:
  app:
    schema: ["shared*.graphql", app/*.graphql]
    extensions: { }
  admin:
    schema: ["shared*.graphql", admin/*.graphql]
    extensions:
      endpoints:
        default: http://admin/graphql
  shop:
    schema: shop/*.graphql
    extensions:
      endpoints:
        default: http://shop/graphql
`;
  const texts: Record<string, string> = {
    "/p/.graphqlrc.yml": config,
    "/p/shared.graphql": "type Shared { a: Missing }",
    "/p/shop/shop.graphql": "type Query { a: Int }",
  };
  const ok = (data: unknown) => ({ status: "ok", data });

  beforeEach(async () => {
    onOpen = () => {};
    ipc.findFiles.mockImplementation(async () => ok(Object.keys(texts).map((path) => ({ path }))));
    ipc.fsReadText.mockImplementation(async (path: string) =>
      path in texts ? ok(texts[path]) : { status: "error", error: "not found" },
    );
    ipc.fsCreateFileBytes.mockReset().mockResolvedValue(ok(null));
    const body = JSON.stringify({ data: { __schema: { queryType: { name: "Query" }, types: [] } } });
    ipc.httpExecute.mockReset().mockResolvedValue(ok({ entry: { error: null }, response: { status: 200, body } }));
    useProject.setState({ project: { root: "/p" } as never });
    resetGraphQL();
    await discoverSchemasNow();
  });
  afterEach(() => {
    resetGraphQL();
    useProject.setState({ project: null });
  });

  const requested = () => ipc.httpExecute.mock.calls.map((c) => String(c[2]).split("\n")[0]);

  it("introspects the endpoint of the project it was run for, into that project's file", async () => {
    await introspectEndpoint("/p/.graphqlrc.yml", "default", "shop");
    expect(requested()).toEqual(["POST http://shop/graphql"]);
    expect(ipc.fsCreateFileBytes.mock.calls.map((c) => c[0])).toEqual(["/p/shop.schema.graphql"]);
  });

  it("reruns the last introspection only for a file of the same project", async () => {
    await introspectEndpoint("/p/.graphqlrc.yml", "default", "admin");
    await rerunIntrospection("/p/shop/shop.graphql");
    expect(requested()).toEqual(["POST http://admin/graphql", "POST http://shop/graphql"]);
  });

  it("runs nothing for a project without endpoints", async () => {
    await introspectEndpoint("/p/.graphqlrc.yml", "default", "app");
    expect(requested()).toEqual([]);
  });

  it("finds a project added to the config since the last discovery", async () => {
    texts["/p/.graphqlrc.yml"] = config.replace("  shop:", "  store:");
    try {
      await introspectEndpoint("/p/.graphqlrc.yml", "default", "store");
      expect(requested()).toEqual(["POST http://shop/graphql"]);
    } finally {
      texts["/p/.graphqlrc.yml"] = config;
    }
  });

  it("does not list a type as missing in the project that defines it", async () => {
    texts["/p/app/types.graphql"] = "type Missing { a: Int }";
    try {
      await discoverSchemasNow(true);
      const problems = useGraphQL.getState().projects!.map((p) => [p.name, schemaProblems(p, diagnosticsFor).length]);
      expect(problems).toEqual([
        ["app", 0],
        ["admin", 1],
        ["shop", 0],
      ]);
    } finally {
      delete texts["/p/app/types.graphql"];
    }
  });

  it("reports the error of a file two projects share once", () => {
    expect(diagnosticsFor("/p/shared.graphql")).toHaveLength(1);
  });
});
