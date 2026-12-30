import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { WorkspaceEdit } from "@/bindings";
import type { commands } from "@/platform/ipc";

const { lspPrepareRename, lspRename, applyWorkspaceEdit, ask } = vi.hoisted(() => ({
  lspPrepareRename: vi.fn<typeof commands.lspPrepareRename>(),
  lspRename: vi.fn<typeof commands.lspRename>(),
  applyWorkspaceEdit: vi.fn<typeof commands.applyWorkspaceEdit>(),
  ask: vi.fn<typeof import("@/workbench/messages").ask>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, lspPrepareRename, lspRename, applyWorkspaceEdit },
  };
});
vi.mock("@/workbench/messages", async (orig) => ({
  ...(await orig<typeof import("@/workbench/messages")>()),
  ask,
}));

const { changeSignature, startChangeSignature } = await import("./signature");
const { useSignatureDialog } = await import("./dialogStores");
const { lspDoc } = await import("@/editor/lsp/lsp");

const range = { start: { line: 2, col: 6 }, end: { line: 5, col: 1 } };
const edit: WorkspaceEdit = {
  files: [{ kind: "edit", path: "/p/a.go", edits: [{ range, new_text: "b string, a int" }] }],
};

let view: EditorView;
async function reversed(doc: string) {
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.indexOf("Load") + 1 },
      extensions: [lspDoc.of({ doc: 1, path: "/p/a.go", language: "go", uiMode: "Go", readOnly: false })],
    }),
    parent: document.body,
  });
  await startChangeSignature(view);
  const request = useSignatureDialog.getState().request;
  if (!request) throw new Error("the dialog did not open");
  const parameters = [...request.info.parameters].reverse();
  return (preview = false) => changeSignature(request, { ...request.info, parameters }, false, preview);
}

beforeEach(() => {
  const start = { line: 2, col: 0 };
  lspPrepareRename.mockResolvedValue({ status: "ok", data: { start, end: { line: 2, col: 4 } } });
  lspRename.mockResolvedValue({ status: "ok", data: { edit, incomplete: null } });
  applyWorkspaceEdit.mockResolvedValue({ status: "ok", data: null });
});
afterEach(() => {
  view.destroy();
  useSignatureDialog.setState({ request: null });
  vi.clearAllMocks();
});

const COMMENTED = "package p\n\nfunc Load(\n\ta int, // first\n\tb string, // second\n) error {\n\treturn nil\n}\n";

it("asks before Change Signature drops the comments of a Go parameter list", async () => {
  const change = await reversed(COMMENTED);
  ask.mockResolvedValueOnce({ button: "cancel" } as Awaited<ReturnType<typeof ask>>);
  expect(await change()).toEqual({ status: "stay" });
  expect(ask.mock.calls[0]![0].body).toBe("Comments in the parameter list may be removed");
  expect(applyWorkspaceEdit).not.toHaveBeenCalled();

  ask.mockResolvedValueOnce({ button: "continue" } as Awaited<ReturnType<typeof ask>>);
  expect(await change()).toEqual({ status: "done" });
  expect(lspRename.mock.lastCall![3]).toBe("func(b string, a int) error");
  expect(applyWorkspaceEdit).toHaveBeenCalledWith(edit);
});

it("doesn't ask for a Go parameter list without comments", async () => {
  const change = await reversed("package p\n\nfunc Load(a int, b string) error { // body\n\treturn nil\n}\n");
  expect(await change()).toEqual({ status: "done" });
  expect(ask).not.toHaveBeenCalled();
  expect(applyWorkspaceEdit).toHaveBeenCalledWith(edit);
});
