import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";

let onOpen: (path: string) => void = () => {};
const openFile = vi.fn(async (path: string) => onOpen(path));
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return { ...actual, editorService: () => ({ openFile }) };
});

const ipc = vi.hoisted(() => ({ findFiles: vi.fn(), fsReadText: vi.fn(), fsCreateFileBytes: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, ...ipc } };
});

const { addSchemaConfiguration, replaceFileText, resetGraphQL, useGraphQL } = await import("./store");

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
