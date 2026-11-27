import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { openideaHighlightStyle } from "../../core/cm/highlight";
import { setSyntaxHighlights, syntaxHighlightField } from "../../core/cm/syntaxHighlight";

// One `property` token over the whole word, as jdtls reports an instance field.
const lspSemanticTokens = vi.fn(async () => ({
  status: "ok" as const,
  data: { data: [0, 0, 13, 0, 0], tokenTypes: ["property"], tokenModifiers: [] as string[] },
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, lspSemanticTokens } };
});

const { semanticExtension } = await import("./index");
const { lspDoc } = await import("../lsp");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.clearAllMocks();
  vi.useRealTimers();
});

/** A syntax-highlighter mark at the same precedence CodeMirror's `treeHighlighter` uses. */
const syntaxMark = (cls: string, from = 0, to = 13): Extension =>
  Prec.high(EditorView.decorations.of(Decoration.set([Decoration.mark({ class: cls }).range(from, to)])));

async function editor(extensions: Extension[]) {
  const view = new EditorView({
    state: EditorState.create({
      doc: "nasProperties",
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

describe("format string directives", () => {
  it("styles a gopls string token carrying the format modifier", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValueOnce({
      status: "ok",
      data: { data: [0, 0, 13, 0, 1], tokenTypes: ["string"], tokenModifiers: ["format"] },
    });
    const view = await editor([syntaxMark("tok-string"), semanticExtension()]);
    const sem = view.contentDOM.querySelector(".cm-sem-format")!;
    expect(sem).not.toBeNull();
    expect(sem.textContent).toBe("nasProperties");
  });

  it("leaves a plain string token unstyled", async () => {
    vi.useFakeTimers();
    lspSemanticTokens.mockResolvedValueOnce({
      status: "ok",
      data: { data: [0, 0, 13, 0, 0], tokenTypes: ["string"], tokenModifiers: [] },
    });
    const view = await editor([semanticExtension()]);
    expect(view.contentDOM.querySelector(".cm-sem-format")).toBeNull();
  });
});

describe("semantic decorations vs the syntax highlighter", () => {
  it("keeps semantic roles inside supplemental backend syntax marks", async () => {
    vi.useFakeTimers();
    const view = await editor([syntaxHighlightField, syntaxHighlighting(openideaHighlightStyle), semanticExtension()]);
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
