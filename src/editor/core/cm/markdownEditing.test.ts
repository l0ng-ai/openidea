import { afterEach, expect, it, vi } from "vitest";
import { editorContributions, type EditorDocContext } from "@/editor/api";
import { installMarkdownEditing, markdownEditing } from "./markdownEditing";

const open = (language: string) => {
  const ctx: EditorDocContext = { doc: 1, path: "/p/a", language, uiMode: null, readOnly: false };
  editorContributions().forEach((c) => c.extensions(ctx));
};
let dispose = () => {};
afterEach(() => dispose());

it("loads the Markdown actions with the first Markdown editor", async () => {
  dispose = installMarkdownEditing();
  open("java");
  await vi.dynamicImportSettled();
  expect(markdownEditing()).toBeNull();

  open("markdown");
  await vi.waitFor(() => expect(markdownEditing()).toMatchObject({ toggleMarkdownStyle: expect.any(Function) }));
});
