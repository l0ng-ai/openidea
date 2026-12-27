import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxRewrite } from "@/bindings";

const ipc = vi.hoisted(() => ({ syntaxRewriteAt: vi.fn(), cancelRequest: vi.fn(async () => ({})) }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { lspDoc } = await import("../../lsp");
const { ensureLanguageSemantics, languageSemantics } = await import("../languages");

const ok = (data: SyntaxRewrite | null) => Promise.resolve({ status: "ok" as const, data });
const range = (line: number, from: number, to: number) => ({ start: { line, col: from }, end: { line, col: to } });

const rewrite: SyntaxRewrite = {
  from: "if",
  to: "unless",
  edits: [
    { range: range(1, 9, 11), new_text: "unless" },
    { range: range(1, 12, 18), new_text: "valid" },
  ],
};
const source = "def m\n  return if !valid\nend\n";

let view: EditorView | undefined;
const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));
beforeEach(() => ipc.syntaxRewriteAt.mockReset().mockImplementation(() => ok(rewrite)));

async function intentions(over: { readOnly?: boolean; anchor?: number; head?: number; signal?: AbortSignal } = {}) {
  const head = over.head ?? source.indexOf("if");
  const doc = { doc: 7, path: "/p/a.rb", language: "ruby", uiMode: "Ruby", readOnly: over.readOnly ?? false };
  view = new EditorView({
    state: EditorState.create({
      doc: source,
      selection: { anchor: over.anchor ?? head, head },
      extensions: [lspDoc.of(doc as never)],
    }),
  });
  views.push(view);
  await ensureLanguageSemantics("ruby");
  return languageSemantics("ruby")!.asyncIntentions!(view, over.signal ?? new AbortController().signal);
}

describe("Ruby condition intentions", () => {
  it("offers the backend's rewrite of the statement at the caret and applies it", async () => {
    const found = await intentions();
    expect(ipc.syntaxRewriteAt).toHaveBeenCalledWith(7, { line: 1, col: 9 }, expect.any(Number));
    expect(found.map((i) => i.label)).toEqual(["Replace 'if' with 'unless'"]);
    await found[0]!.run();
    expect(view!.state.doc.toString()).toBe("def m\n  return unless valid\nend\n");
  });

  it("names the delimiters of a block", async () => {
    ipc.syntaxRewriteAt.mockImplementationOnce(() => ok({ from: "{ }", to: "do end", edits: [] }));
    expect((await intentions()).map((i) => i.label)).toEqual(["Replace '{ }' with 'do end'"]);
  });

  it("offers nothing without a rewrite, over a selection or in a read-only file", async () => {
    ipc.syntaxRewriteAt.mockImplementationOnce(() => ok(null));
    expect(await intentions()).toEqual([]);
    ipc.syntaxRewriteAt.mockClear();
    expect(await intentions({ anchor: 0 })).toEqual([]);
    expect(await intentions({ readOnly: true })).toEqual([]);
    expect(ipc.syntaxRewriteAt).not.toHaveBeenCalled();
  });

  it("drops an answer about text that has changed since", async () => {
    ipc.syntaxRewriteAt.mockImplementationOnce(() => {
      view!.dispatch({ changes: { from: 0, insert: "# x\n" } });
      return ok(rewrite);
    });
    expect(await intentions()).toEqual([]);

    const [found] = await intentions();
    view!.dispatch({ changes: { from: 0, insert: "# x\n" } });
    await found!.run();
    expect(view!.state.doc.toString()).toBe(`# x\n${source}`);
  });

  it("offers nothing when the caret moved on or the file has no syntax tree", async () => {
    expect(await intentions({ signal: AbortSignal.abort() })).toEqual([]);
    const error = { kind: "unavailable", message: "file is too large for syntax analysis" };
    ipc.syntaxRewriteAt.mockImplementationOnce(() => Promise.resolve({ status: "error", error }));
    expect(await intentions()).toEqual([]);
  });
});
