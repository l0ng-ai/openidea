import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { RenameCheckError, WorkspaceEdit } from "@/bindings";

function ok<T>(data: T) {
  return Promise.resolve({ status: "ok" as const, data });
}
const at = (line: number) => ({ range: { start: { line, col: 0 }, end: { line, col: 1 } }, new_text: "b" });
const singleFile: WorkspaceEdit = {
  files: [{ kind: "edit", path: "/p/a.ts", edits: [at(0)] }],
};
const multiFile: WorkspaceEdit = {
  files: [
    { kind: "edit", path: "/p/a.ts", edits: [at(0)] },
    { kind: "edit", path: "/p/b.ts", edits: [at(0)] },
  ],
};

const history = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/editor/api", async (orig) => {
  const actual = await orig<typeof import("@/editor/api")>();
  return { ...actual, workspaceEditHistory: history };
});

const notify = vi.hoisted(() => vi.fn());
const emptyCheck = () => ok<{ errors: RenameCheckError[] }>({ errors: [] });
const cmd = {
  lspPrepareRename: vi.fn(() => ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } })),
  lspRename: vi.fn(() => ok({ edit: singleFile, incomplete: null })),
  lspDocumentHighlights: vi.fn(() => ok([])),
  lspRenameBaseline: vi.fn(() => ok({ token: 7 })),
  lspRenameCheck: vi.fn(emptyCheck),
  applyWorkspaceEdit: vi.fn(() => ok(42)),
  cancelRequest: vi.fn(() => ok(null)),
};

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});

const { renameNamePart } = await import("./rename");
const { lspDoc } = await import("./lsp");
const { closePopup } = await import("./popupStore");
const { LspPopups } = await import("./Popups");
const { provideNotificationService } = await import("@/workbench/contributions");
provideNotificationService({ notify });

async function startRename(language = "typescript") {
  const view = new EditorView({
    state: EditorState.create({
      doc: "a = 1;\n",
      extensions: lspDoc.of({ doc: 7, path: "/p/a.ts", language, uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await renameNamePart(view, { from: 0, to: 1 }, "b");
  return view;
}

const errors: RenameCheckError[] = [
  { path: "/p/b.ts", line: 4, message: "Conversion of type 'Owner' may be a mistake", code: "2352" },
];

beforeEach(() => {
  localStorage.clear();
  for (const f of Object.values(cmd)) f.mockClear();
  history.mockClear();
  notify.mockClear();
  cmd.lspRename.mockImplementation(() => ok({ edit: singleFile, incomplete: null }));
  cmd.lspRenameBaseline.mockImplementation(() => ok({ token: 7 }));
  cmd.lspRenameCheck.mockImplementation(emptyCheck);
  cmd.applyWorkspaceEdit.mockImplementation(() => ok(42));
  closePopup();
});

afterEach(() => {
  closePopup();
  cleanup();
  vi.useRealTimers();
});

describe("TypeScript rename error check after applying", () => {
  it("keeps the preview unchanged and does not check before the rename is applied", async () => {
    cmd.lspRename.mockReturnValueOnce(ok({ edit: multiFile, incomplete: null }));
    const view = await startRename();
    render(<LspPopups />);
    const confirm = screen.getByRole("button", { name: "Do Refactor" }) as HTMLButtonElement;
    expect(confirm).not.toBeDisabled();
    expect(screen.queryByText("Checking for TypeScript errors…")).toBeNull();
    expect(cmd.lspRenameBaseline).not.toHaveBeenCalled();
    expect(cmd.lspRenameCheck).not.toHaveBeenCalled();

    fireEvent.click(confirm);
    await vi.waitFor(() => expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(multiFile));
    await vi.waitFor(() => expect(cmd.lspRenameCheck).toHaveBeenCalledWith(7, 7));
    expect(cmd.lspRenameBaseline).toHaveBeenCalledWith(7, multiFile);
    view.destroy();
  });

  it("notifies about added errors with links and Undo restoring the rename", async () => {
    cmd.lspRenameCheck.mockReturnValueOnce(ok({ errors }));
    const view = await startRename();
    await vi.waitFor(() => expect(cmd.lspRenameCheck).toHaveBeenCalledWith(7, 7));
    await vi.waitFor(() => expect(notify).toHaveBeenCalled());
    const shown = notify.mock.calls[0]![0];
    expect(shown.title).toBe("Rename added 1 error");
    expect(shown.actions).toEqual([expect.objectContaining({ label: "Undo" })]);

    render(<>{shown.body}</>);
    expect(screen.getByRole("button", { name: /b\.ts:5/ })).toBeTruthy();
    expect(screen.getByText(/Conversion of type 'Owner' may be a mistake/)).toBeTruthy();
    expect(screen.getByText(/2352/)).toBeTruthy();

    shown.actions[0].run();
    await vi.waitFor(() => expect(history).toHaveBeenCalledWith(42));
    view.destroy();
  });

  it("does not notify when the rename adds no errors", async () => {
    const view = await startRename();
    await vi.waitFor(() => expect(cmd.lspRenameCheck).toHaveBeenCalled());
    await Promise.resolve();
    expect(notify).not.toHaveBeenCalled();
    view.destroy();
  });

  it("stays silent when the check fails or times out", async () => {
    cmd.lspRenameCheck.mockReturnValueOnce(Promise.reject(new Error("TypeScript rename check timed out")));
    const view = await startRename();
    await vi.waitFor(() => expect(cmd.lspRenameCheck).toHaveBeenCalled());
    await Promise.resolve();
    expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(singleFile);
    expect(notify).not.toHaveBeenCalled();
    view.destroy();
  });

  it("stays silent when the baseline cannot be captured and still applies the rename", async () => {
    cmd.lspRenameBaseline.mockReturnValueOnce(Promise.reject(new Error("no server")));
    const view = await startRename();
    expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(singleFile);
    expect(cmd.lspRenameCheck).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    view.destroy();
  });

  it("does not check non-TypeScript renames", async () => {
    const view = await startRename("python");
    expect(cmd.lspRenameBaseline).not.toHaveBeenCalled();
    expect(cmd.lspRenameCheck).not.toHaveBeenCalled();
    expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(singleFile);
    view.destroy();
  });
});
