import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import type { SemanticTokens } from "@/platform/ipc";
import { openideaHighlightStyle } from "../../core/cm/highlight";
import { setSyntaxHighlights, syntaxHighlightField } from "../../core/cm/syntaxHighlight";

// One `property` token over the whole word, as jdtls reports an instance field.
const lspSemanticTokens = vi.fn(async () => ({
  status: "ok" as const,
  data: { data: [0, 0, 13, 0, 0], tokenTypes: ["property"], tokenModifiers: [] },
}));

const lspSemanticTokensRange = vi.fn(async (_request: number, _doc: number, _range: unknown) => ({
  status: "ok" as const,
  data: {
    data: [0, 0, 13, 0, 0],
    tokenTypes: ["property"],
    tokenModifiers: [],
    byRange: false,
  } as SemanticTokens | null,
}));
const cancelRequest = vi.fn(async () => ({ status: "ok" as const, data: null }));

const { settles } = vi.hoisted(() => ({ settles: [] as Array<() => void> }));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, lspSemanticTokens, lspSemanticTokensRange, cancelRequest },
  };
});

vi.mock("../availability", async (orig) => {
  const actual = await orig<typeof import("../availability")>();
  return {
    ...actual,
    onServerSettled: (fn: () => void) => {
      settles.push(fn);
      return () => {
        const i = settles.indexOf(fn);
        if (i >= 0) settles.splice(i, 1);
      };
    },
  };
});

const { semanticExtension, semanticHighlights, missingLines, mergeRangeTokens } = await import("./index");
const { lspDoc } = await import("../lsp");
const { IpcError } = await import("@/platform/ipc");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.clearAllMocks();
  settles.length = 0;
  vi.useRealTimers();
});

/** A syntax-highlighter mark at the same precedence CodeMirror's `treeHighlighter` uses. */
const syntaxMark = (cls: string, from = 0, to = 13): Extension =>
  Prec.high(EditorView.decorations.of(Decoration.set([Decoration.mark({ class: cls }).range(from, to)])));

async function editor(extensions: Extension[], doc = "nasProperties") {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        lspDoc.of({ doc: 1, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false }),
        ...extensions,
      ],
    }),
  });
  document.body.append(view.dom);
  views.push(view);
  await vi.advanceTimersByTimeAsync(1000);
  return view;
}

describe("semantic decorations vs the syntax highlighter", () => {
  it("shares a server mark only for the same style and spelling, keeping each range independent", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValueOnce({
      status: "ok",
      data: {
        data: [0, 0, 4, 0, 0, 0, 5, 4, 0, 0, 0, 10, 4, 1, 0, 0, 15, 4, 0, 0],
        tokenTypes: ["property", "function"],
        tokenModifiers: [],
      },
    });
    const view = await editor([semanticExtension()], "name name name Name");
    const marks: Decoration[] = [];
    semanticHighlights(view.state).between(0, 19, (_from, _to, mark) => void marks.push(mark));
    expect(marks.map((mark) => mark.spec.symbol)).toEqual(["name", "name", "name", "Name"]);
    expect(marks[0]).toBe(marks[1]);
    expect(marks[0]).not.toBe(marks[2]);
    expect(marks[0]).not.toBe(marks[3]);

    view.dispatch({ changes: { from: 1, to: 2, insert: "o" } });
    await vi.advanceTimersByTimeAsync(100);
    const positions: number[] = [];
    semanticHighlights(view.state).between(0, 19, (from) => void positions.push(from));
    expect(positions).toEqual([5, 10, 15]);
  });

  it("skips semantic highlighting for documents above the backend's code insight limit", async () => {
    vi.useFakeTimers();
    const view = await editor([semanticExtension({ large: true })]);
    expect(lspSemanticTokens).not.toHaveBeenCalled();
    expect(view.contentDOM.querySelector(".cm-sem-property")).toBeNull();
  });

  it("keeps semantic roles inside supplemental backend syntax marks", async () => {
    vi.useFakeTimers();
    const view = await editor([syntaxHighlightField, syntaxHighlighting(openideaHighlightStyle), semanticExtension()]);
    expect(lspSemanticTokensRange).not.toHaveBeenCalled();
    view.dispatch({ effects: setSyntaxHighlights.of({ kinds: ["variable"], data: [0, 13, 0] }) });
    const sem = view.contentDOM.querySelector(".cm-sem-property")!;
    expect(sem).not.toBeNull();
    expect(sem.children.length).toBe(0);
    expect(sem.parentElement!.textContent).toBe("nasProperties");
  });

  it("puts the semantic mark inside the syntax span, whichever is added last", async () => {
    vi.useFakeTimers();
    for (const extensions of [
      [semanticExtension(), syntaxMark("tok-variableName")],
      [syntaxMark("tok-variableName"), semanticExtension()],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- fake timers and shared semantic mocks make these two orders a sequence
      const view = await editor(extensions);
      const sem = view.contentDOM.querySelector(".cm-sem-property");
      expect(sem).not.toBeNull();
      // Inner nodes win their own colour: the field must not be wrapped by a
      // syntax span that re-sets `color`.
      expect(sem!.children.length).toBe(0);
      expect(lspSemanticTokens).toHaveBeenCalled();
      view.destroy();
    }
  });
});

describe("semantic tokens after a slow server load", () => {
  it("asks again when the server settles after a long busy spell", async () => {
    vi.useFakeTimers();
    // The request sent while csharp-ls was loading times out; a protocol error, not `unavailable`.
    lspSemanticTokens.mockRejectedValueOnce(
      new IpcError({ kind: "protocol", message: "csharp-ls: textDocument/semanticTokens/full timed out" }),
    );
    const view = await editor([semanticExtension()]);
    expect(lspSemanticTokens).toHaveBeenCalledTimes(1);
    expect(view.contentDOM.querySelector(".cm-sem-property")).toBeNull();
    // csharp-ls sends no `workspace/semanticTokens/refresh` when the load ends;
    // the editor learns of it through the server's long busy spell settling.
    for (const settle of settles) settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(lspSemanticTokens).toHaveBeenCalledTimes(2);
    expect(view.contentDOM.querySelector(".cm-sem-property")).not.toBeNull();
  });
});

describe("semantic tokens by range", () => {
  const byRange = {
    status: "ok" as const,
    data: { data: [], tokenTypes: ["property"], tokenModifiers: [], byRange: true },
  };

  it("asks for the visible lines when the server can't send the whole file, and again after an edit", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValue(byRange);
    const view = await editor([semanticExtension()], "nasProperties\nother");
    expect(lspSemanticTokensRange).toHaveBeenCalledTimes(1);
    expect(lspSemanticTokensRange.mock.calls[0]![2]).toEqual({
      start: { line: 0, col: 0 },
      end: { line: 1, col: 5 },
    });
    expect(view.contentDOM.querySelector(".cm-sem-property")?.textContent).toBe("nasProperties");

    // Lines already answered are not asked again while nothing changed.
    view.dispatch({ selection: { anchor: 3 } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(lspSemanticTokensRange).toHaveBeenCalledTimes(1);

    // An edit drops what was asked: the visible lines are asked again for the new text.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nmore" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(lspSemanticTokensRange).toHaveBeenCalledTimes(2);
    expect(lspSemanticTokensRange.mock.calls[1]![2]).toEqual({
      start: { line: 0, col: 0 },
      end: { line: 2, col: 4 },
    });
    lspSemanticTokens.mockReset();
  });

  it("colours the lines of a later answer too", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValue(byRange);
    const answer = async (_request: number, _doc: number, range: unknown) => {
      const { start, end } = range as { start: { line: number }; end: { line: number } };
      const data: number[] = [];
      for (let line = start.line; line <= end.line; line++) data.push(line, 0, 13, 0, 0);
      return { status: "ok" as const, data: { data, tokenTypes: ["property"], tokenModifiers: [], byRange: false } };
    };
    lspSemanticTokensRange.mockImplementationOnce(answer).mockImplementationOnce(answer);
    const view = await editor([semanticExtension()], Array(1000).fill("nasProperties").join("\n"));
    const coloured = (line: number) => {
      const { from, to } = view.state.doc.line(line);
      let found = false;
      semanticHighlights(view.state).between(from, to, () => void (found = true));
      return found;
    };
    expect([coloured(1), coloured(900)]).toEqual([true, false]);
    view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(900).from, { y: "center" }) });
    await vi.advanceTimersByTimeAsync(500);
    expect(lspSemanticTokensRange).toHaveBeenCalledTimes(2);
    expect([coloured(1), coloured(900)]).toEqual([true, true]);
    lspSemanticTokens.mockReset();
  });

  it("cancels the range request in flight when the text changes", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValue(byRange);
    lspSemanticTokensRange.mockImplementationOnce(() => new Promise(() => {}));
    const view = await editor([semanticExtension()]);
    const request = lspSemanticTokensRange.mock.calls[0]![0];
    view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(cancelRequest).toHaveBeenCalledWith(request);
    lspSemanticTokens.mockReset();
  });
});

describe("range bookkeeping", () => {
  it("finds the lines not asked yet", () => {
    expect(missingLines([], 0, 10)).toEqual([0, 10]);
    expect(missingLines([[0, 4]], 0, 10)).toEqual([5, 10]);
    expect(missingLines([[6, 20]], 0, 10)).toEqual([0, 5]);
    expect(
      missingLines(
        [
          [0, 3],
          [8, 10],
        ],
        0,
        10,
      ),
    ).toEqual([4, 7]);
    expect(missingLines([[0, 10]], 2, 8)).toBeNull();
  });

  it("replaces the tokens of the answered lines and maps them onto the kept legend", () => {
    const into = { data: [0, 0, 1, 0, 0, 5, 0, 1, 0, 1], tokenTypes: ["a"], tokenModifiers: ["m"], byRange: true };
    mergeRangeTokens(
      into,
      { data: [5, 2, 3, 1, 2, 9, 0, 1, 0, 0], tokenTypes: ["a", "b"], tokenModifiers: ["m", "n"], byRange: false },
      4,
      6,
    );
    expect(into.tokenTypes).toEqual(["a", "b"]);
    expect(into.tokenModifiers).toEqual(["m", "n"]);
    // Line 9 is outside the answered lines, so its token is dropped.
    expect(into.data).toEqual([0, 0, 1, 0, 0, 5, 2, 3, 1, 2]);
  });
});
