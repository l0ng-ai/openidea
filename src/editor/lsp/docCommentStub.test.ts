import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";

const ipc = vi.hoisted(() => ({ lspDocCommentStub: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { docCommentStubExtension } = await import("./docCommentStub");
const { lspDoc } = await import("./lsp");
const { useProject } = await import("@/platform/project");
const { registerPendingEdits } = await import("@/editor/api");

const ctx = { doc: 3, path: "/p/A.cs", language: "csharp", uiMode: "C#", readOnly: false };
const views: EditorView[] = [];

/** Roslyn's reply for `///` typed at `col` of line 0. */
const stub = (col: number, newText: string) => ({
  status: "ok" as const,
  data: { range: { start: { line: 0, col }, end: { line: 0, col } }, new_text: newText },
});

function editor(text: string, extensions: Extension[] = []) {
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: EditorSelection.cursor(text.indexOf("|")),
      extensions: [history(), lspDoc.of(ctx), docCommentStubExtension, ...extensions],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const doc = view.state.doc.toString();
  const head = view.state.selection.main.head;
  return doc.slice(0, head) + "|" + doc.slice(head);
}

function type(view: EditorView, ch: string, userEvent = "input.type") {
  view.dispatch(view.state.replaceSelection(ch), { userEvent });
}

/** Lets the reply arrive. */
const settle = () => new Promise((done) => setTimeout(done, 0));

beforeEach(() => {
  ipc.lspDocCommentStub.mockReset();
  ipc.lspDocCommentStub.mockResolvedValue(
    stub(7, ' <summary>\n    /// $0\n    /// </summary>\n    /// <param name="a"></param>'),
  );
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ settings: null });
});

describe("C# documentation comment stub", () => {
  const typed = "    ///|\n    void F(int a) {}";
  const stubbed =
    '    /// <summary>\n    /// |\n    /// </summary>\n    /// <param name="a"></param>\n    void F(int a) {}';

  it("is inserted on the third slash, the caret in the summary, and removed by one undo", async () => {
    const view = editor("    //|\n    void F(int a) {}");
    type(view, "/");
    await settle();
    expect(ipc.lspDocCommentStub).toHaveBeenCalledExactlyOnceWith(3, { line: 0, col: 7 }, 4, true);
    expect(show(view)).toBe(stubbed);
    undo(view);
    expect(show(view)).toBe(typed);
    await settle();
    expect(ipc.lspDocCommentStub).toHaveBeenCalledOnce();
  });

  it("asks only once the typed slash reached the backend", async () => {
    let synced = true;
    let sending = Promise.resolve();
    const unregister = registerPendingEdits(() => sending);
    // As the editor's own sync listener, which runs after the stub's.
    const sync = EditorView.updateListener.of((u) => {
      if (!u.docChanged) return;
      synced = false;
      sending = new Promise((done) => setTimeout(() => ((synced = true), done())));
    });
    const seen: boolean[] = [];
    ipc.lspDocCommentStub.mockImplementation(async () => (seen.push(synced), { status: "ok", data: null }));
    type(editor("    //|", [sync]), "/");
    await settle();
    await settle();
    unregister();
    expect(seen).toEqual([true]);
  });

  it("asks with the file's indent", async () => {
    const view = editor("\t//|", [indentUnit.of("\t"), EditorState.tabSize.of(8)]);
    type(view, "/");
    await settle();
    expect(ipc.lspDocCommentStub).toHaveBeenCalledWith(3, { line: 0, col: 4 }, 8, false);
  });

  it("asks only for a typed /// that is alone on its line", async () => {
    for (const [text, ch, userEvent] of [
      ["    /|", "/"],
      ["    ///|", "/"],
      ["    int x; //|", "/"],
      ["    //| text", "/"],
      ["    ///|", " "],
      ["    |", "///", "input.paste"],
    ] as const) {
      type(editor(text), ch, userEvent);
    }
    await settle();
    expect(ipc.lspDocCommentStub).not.toHaveBeenCalled();
  });

  it("stays off with Insert documentation comment stub turned off", async () => {
    useProject.setState({ settings: { editor: { smartKeys: { insertDocStub: false } } } as never });
    const view = editor("    //|");
    type(view, "/");
    await settle();
    expect(ipc.lspDocCommentStub).not.toHaveBeenCalled();
  });

  it("leaves the /// alone without an answer, or when typing went on", async () => {
    // csharp-ls: no such request.
    ipc.lspDocCommentStub.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "unsupported" },
    });
    const fallback = editor("    //|");
    type(fallback, "/");
    await settle();
    expect(show(fallback)).toBe("    ///|");

    // Documented already.
    ipc.lspDocCommentStub.mockResolvedValueOnce({ status: "ok", data: null });
    const documented = editor("    //|");
    type(documented, "/");
    await settle();
    expect(show(documented)).toBe("    ///|");

    const moved = editor("    //|");
    type(moved, "/");
    type(moved, " x");
    await settle();
    expect(show(moved)).toBe("    /// x|");
  });
});
