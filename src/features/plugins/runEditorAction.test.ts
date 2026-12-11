import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { commands } from "@/platform/ipc";
import { runEditorAction } from "./runEditorAction";

const views: EditorView[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const view of views.splice(0)) view.destroy();
});

function editor() {
  const view = new EditorView({ state: EditorState.create({ doc: "a\nb\nc" }), parent: document.body });
  views.push(view);
  return view;
}

const ctx = { doc: 1, path: "/p/A.java" } as never;
const run = { plugin: "p", command: "go", argument: { id: 1 }, title: "Go to Mapper", pos: 2 };
const hint = (view: EditorView) => view.dom.querySelector(".cm-lsp-hint");

it("tells why an action placed for older text does not run", async () => {
  const exec = vi.spyOn(commands, "lspExecuteCommand");
  const view = editor();
  await runEditorAction(view, ctx, { ...run, current: false });
  expect(exec).not.toHaveBeenCalled();
  expect(hint(view)?.textContent).toBe("Plugin actions are updating for the edited text");
});

it("shows a failed action at its line instead of only in the console", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const exec = vi
    .spyOn(commands, "lspExecuteCommand")
    .mockResolvedValue({ status: "error", error: { kind: "Internal", message: "no such mapper" } } as never);
  const view = editor();
  await runEditorAction(view, ctx, { ...run, current: true });
  expect(exec).toHaveBeenCalledWith(1, {
    title: "Go to Mapper",
    command: "openidea.plugin-language:p:go",
    arguments: ['{"id":1}'],
  });
  expect(hint(view)?.textContent).toContain("'Go to Mapper' failed: ");
  expect(hint(view)?.textContent).toContain("no such mapper");
});

it("runs a current action without a hint", async () => {
  vi.spyOn(commands, "lspExecuteCommand").mockResolvedValue({ status: "ok", data: null } as never);
  const view = editor();
  await runEditorAction(view, ctx, { ...run, current: true });
  expect(hint(view)).toBeNull();
});
