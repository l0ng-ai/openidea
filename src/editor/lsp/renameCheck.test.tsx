import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { WorkspaceEdit } from "@/bindings";

function ok<T>(data: T) {
  return Promise.resolve({ status: "ok" as const, data });
}
const at = (line: number) => ({ range: { start: { line, col: 0 }, end: { line, col: 1 } }, new_text: "b" });
const multiFile: WorkspaceEdit = {
  files: [
    { kind: "edit", path: "/p/a.ts", edits: [at(0)] },
    { kind: "edit", path: "/p/b.ts", edits: [at(0)] },
  ],
};

const cmd = {
  lspPrepareRename: vi.fn(() => ok({ start: { line: 0, col: 0 }, end: { line: 0, col: 1 } })),
  lspRename: vi.fn(() => ok({ edit: multiFile, incomplete: null })),
  lspDocumentHighlights: vi.fn(() => ok([])),
  lspRenameCheck: vi.fn(() => ok({ errors: [] })),
  applyWorkspaceEdit: vi.fn(() => ok(null)),
  cancelRequest: vi.fn(() => ok(null)),
};

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});

const { renameNamePart } = await import("./rename");
const { lspDoc } = await import("./lsp");
const { useLspPopup, closePopup } = await import("./popupStore");
const { LspPopups } = await import("./Popups");

async function startRename() {
  const view = new EditorView({
    state: EditorState.create({
      doc: "a = 1;\n",
      extensions: lspDoc.of({ doc: 7, path: "/p/a.ts", language: "typescript", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await renameNamePart(view, { from: 0, to: 1 }, "b");
  return view;
}

beforeEach(() => {
  localStorage.clear();
  for (const f of Object.values(cmd)) f.mockClear();
  cmd.lspRename.mockImplementation(() => ok({ edit: multiFile, incomplete: null }));
  cmd.lspRenameCheck.mockImplementation(() => ok({ errors: [] }));
  closePopup();
});

afterEach(() => {
  closePopup();
  cleanup();
  vi.useRealTimers();
});

describe("TypeScript rename check in the preview", () => {
  it("waits for the check, then lists new errors and offers Rename Anyway", async () => {
    let resolveCheck!: (value: unknown) => void;
    const pending = new Promise<unknown>((resolve) => {
      resolveCheck = resolve as (value: unknown) => void;
    });
    cmd.lspRenameCheck.mockReturnValueOnce(pending as never);
    const view = await startRename();
    render(<LspPopups />);
    const confirm = screen.getByRole("button", { name: "Do Refactor" }) as HTMLButtonElement;
    expect(confirm).toBeDisabled();
    expect(screen.getByText("Checking for TypeScript errors…")).toBeTruthy();

    await act(async () => {
      resolveCheck(
        ok({
          errors: [{ path: "/p/b.ts", line: 4, message: "Conversion of type 'Owner' may be a mistake", code: "2352" }],
        }),
      );
    });
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Rename Anyway" })).not.toBeDisabled());
    expect(screen.getByText("This rename would add TypeScript errors")).toBeTruthy();
    expect(screen.getByText("b.ts:5")).toBeTruthy();
    expect(screen.getByText("Conversion of type 'Owner' may be a mistake")).toBeTruthy();
    expect(useLspPopup.getState().popup).toMatchObject({
      kind: "preview",
      renameCheckPending: false,
      renameCheckFailed: false,
      renameErrors: [{ path: "/p/b.ts", line: 4, message: "Conversion of type 'Owner' may be a mistake" }],
    });
    view.destroy();
  });

  it("shows the same preview and applies normally when no error is added", async () => {
    const view = await startRename();
    await vi.waitFor(() => expect(useLspPopup.getState().popup).toMatchObject({ renameCheckPending: false }));
    const popup = useLspPopup.getState().popup;
    if (popup?.kind !== "preview") throw new Error("no preview");
    expect(popup.confirmLabel).toBe("Do Refactor");
    expect(popup.renameCheckFailed).toBe(false);
    expect(popup.renameErrors).toEqual([]);
    render(<LspPopups />);
    expect(screen.queryByText("This rename would add TypeScript errors")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Do Refactor" }));
    await vi.waitFor(() => expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(multiFile));
    view.destroy();
  });

  it("says it couldn't check when the check fails, and still applies", async () => {
    cmd.lspRenameCheck.mockReturnValueOnce(Promise.reject(new Error("no server")));
    const view = await startRename();
    await vi.waitFor(() =>
      expect(useLspPopup.getState().popup).toMatchObject({
        renameCheckPending: false,
        renameCheckFailed: true,
      }),
    );
    render(<LspPopups />);
    expect(screen.getByText(/Couldn't check for TypeScript errors/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Do Refactor" }));
    await vi.waitFor(() => expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(multiFile));
    view.destroy();
  });

  it("stops waiting after 3 seconds and still applies", async () => {
    vi.useFakeTimers();
    cmd.lspRenameCheck.mockReturnValueOnce(new Promise(() => {}));
    const view = await startRename();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(useLspPopup.getState().popup).toMatchObject({
      renameCheckPending: false,
      renameCheckFailed: true,
    });
    render(<LspPopups />);
    expect(screen.getByText(/Couldn't check for TypeScript errors/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Do Refactor" }));
    await vi.waitFor(() => expect(cmd.applyWorkspaceEdit).toHaveBeenCalledWith(multiFile));
    expect(cmd.cancelRequest).toHaveBeenCalled();
    view.destroy();
  });
});
