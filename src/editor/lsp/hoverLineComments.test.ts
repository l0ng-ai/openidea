/** Issue #8541: hover documentation keeps the declaration's `//` comments when the server omits them. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const hover = vi.hoisted(() => vi.fn());
const goto = vi.hoisted(() => vi.fn());
const readText = vi.hoisted(() => vi.fn());

vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: { ...real.commands, lspHover: hover, lspGoto: goto, fsReadText: readText },
  };
});

const { requestHover } = await import("./hover");
const { lspDoc } = await import("./lsp");

const KEYS = "export default {\n  // The usage type of an infusion sheet (1 by default)\n  fykUsage: 'fykUsage',\n};\n";
const SIGNATURE = "```typescript\n(property) fykUsage: string\n```";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  vi.clearAllMocks();
  document.body.replaceChildren();
});

function editor(head: number) {
  view = new EditorView({
    state: EditorState.create({
      doc: KEYS,
      selection: { anchor: head },
      extensions: [
        lspDoc.of({ doc: 1, path: "/p/SysParameterKey.ts", language: "typescript", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body.appendChild(document.createElement("div")),
  });
  return view;
}

describe("hover documentation from line comments", () => {
  it("adds the // lines above the declaration when the server returns only its signature", async () => {
    hover.mockResolvedValue({
      status: "ok",
      data: {
        contents: { kind: "markdown", value: SIGNATURE },
        range: { start: { line: 2, col: 2 }, end: { line: 2, col: 10 } },
      },
    });
    // The usage lives in another file: its declaration comes from the definition request.
    goto.mockResolvedValue({
      status: "ok",
      data: [{ path: "/p/SysParameterKey.ts", range: { start: { line: 2, col: 2 }, end: { line: 2, col: 10 } } }],
    });
    const v = editor(KEYS.indexOf("fykUsage: 'fykUsage'"));
    const result = await requestHover(v, v.state.selection.main.head);
    expect(result?.contents.value).toBe(`${SIGNATURE}\n\nThe usage type of an infusion sheet (1 by default)`);
  });

  it("leaves documentation the server did give alone, without a second request", async () => {
    hover.mockResolvedValue({
      status: "ok",
      data: {
        contents: { kind: "markdown", value: `${SIGNATURE}\n\nWhat the usage type is` },
        range: { start: { line: 2, col: 2 }, end: { line: 2, col: 10 } },
      },
    });
    const v = editor(KEYS.indexOf("fykUsage: 'fykUsage'"));
    const result = await requestHover(v, v.state.selection.main.head);
    expect(result?.contents.value).toBe(`${SIGNATURE}\n\nWhat the usage type is`);
    expect(goto).not.toHaveBeenCalled();
  });

  it("falls back to the hovered line's own comments when the definition cannot be found", async () => {
    hover.mockResolvedValue({
      status: "ok",
      data: {
        contents: { kind: "markdown", value: SIGNATURE },
        range: { start: { line: 2, col: 2 }, end: { line: 2, col: 10 } },
      },
    });
    goto.mockRejectedValue({ kind: "unavailable", message: "no server" });
    readText.mockResolvedValue(KEYS);
    const v = editor(KEYS.indexOf("fykUsage: 'fykUsage'"));
    const result = await requestHover(v, v.state.selection.main.head);
    expect(result?.contents.value).toBe(`${SIGNATURE}\n\nThe usage type of an infusion sheet (1 by default)`);
  });
});
