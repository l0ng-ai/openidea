import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { WorkspaceEdit } from "@/bindings";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const at = (line: number) => ({ range: { start: { line, col: 0 }, end: { line, col: 1 } }, new_text: "b" });
const server: WorkspaceEdit = { files: [{ kind: "edit", path: "/p/a.py", edits: [at(0)] }] };
const withMentions: WorkspaceEdit = { files: [{ kind: "edit", path: "/p/a.py", edits: [at(0), at(1)] }] };

const cmd = {
  lspPrepareRename: vi.fn(() => ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } })),
  lspRename: vi.fn(() => ok({ edit: server, incomplete: null })),
  lspDocumentHighlights: vi.fn(() => ok([])),
  refactorPythonMentionEdits: vi.fn(() =>
    ok({ edit: withMentions, mentions: [{ path: "/p/a.py", range: at(1).range, line: "# a" }] }),
  ),
  // A notebook rename adds nothing here: these tests are about a `.py` file's text matches.
  refactorPythonNotebookRename: vi.fn((_request, _old, _new, edit) => ok(edit)),
  applyWorkspaceEdit: vi.fn(() => ok(null)),
};

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});

const { renameNamePart } = await import("./rename");
const { lspDoc } = await import("./lsp");
const { useLspPopup, closePopup } = await import("./popupStore");
const options = await import("./renameOptions");

async function rename(path: string) {
  const view = new EditorView({
    state: EditorState.create({
      doc: "a = 1\n# a\n",
      extensions: lspDoc.of({ doc: 7, path, language: "python", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await renameNamePart(view, { from: 0, to: 1 }, "b");
  view.destroy();
}

beforeEach(() => {
  localStorage.clear();
  for (const f of Object.values(cmd)) f.mockClear();
  closePopup();
});

describe("Search in comments and strings", () => {
  it("is off by default and offered for Python files only", () => {
    expect(options.searchInComments()).toBe(false);
    expect(options.searchInCommentsAvailable("/p/a.py")).toBe(true);
    expect(options.searchInCommentsAvailable("/p/a.pyi")).toBe(true);
    expect(options.searchInCommentsAvailable("/p/a.ts")).toBe(false);
  });

  it("applies the server's edit directly when off", async () => {
    await rename("/p/a.py");
    expect(cmd.refactorPythonMentionEdits).not.toHaveBeenCalled();
    expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(server);
  });

  it("previews the mentions it adds", async () => {
    options.setSearchInComments(true);
    await rename("/p/a.py");
    expect(cmd.refactorPythonMentionEdits).toHaveBeenCalledWith(expect.anything(), "a", "b", server);
    expect(cmd.applyWorkspaceEdit).not.toHaveBeenCalled();
    expect(useLspPopup.getState().popup).toMatchObject({ kind: "preview", summary: { occurrences: 2 } });
  });

  it("shows each match and leaves out the unchecked ones", async () => {
    options.setSearchInComments(true);
    await rename("/p/a.py");
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "preview") throw new Error("no preview");
    expect(popup.textMatches).toEqual([{ path: "/p/a.py", line: 1, text: "# a", from: 0, to: 1 }]);
    popup.onConfirm(new Set([0]));
    await vi.waitFor(() => expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(server));
  });

  it("leaves other languages alone when on", async () => {
    options.setSearchInComments(true);
    await rename("/p/a.ts");
    expect(cmd.refactorPythonMentionEdits).not.toHaveBeenCalled();
  });
});
