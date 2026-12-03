import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { closeBrackets } from "@codemirror/autocomplete";

const help = {
  signatures: [{ label: "f(a: number)", documentation: null, parameters: [[2, 11]] }],
  activeSignature: 0,
  activeParameter: 0,
};
const lspSignatureHelp = vi.fn(async () => ({ status: "ok" as const, data: help }));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, lspSignatureHelp } };
});

const {
  signatureExtension,
  acceptsParameter,
  parameterAt,
  argumentSpans,
  argumentStop,
  parameterInfoOrLeave,
  parameterTabKeys,
  triggerSignatureHelp,
} = await import("./signature");
const { lspDoc } = await import("./lsp");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  lspSignatureHelp.mockClear();
});

function typeChar(view: EditorView, ch: string) {
  const { from, to } = view.state.selection.main;
  const insert = () =>
    view.state.update({ changes: { from, to, insert: ch }, selection: { anchor: from + 1 }, userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert))) view.dispatch(insert());
}

describe("parameter info auto-popup", () => {
  it("opens after typing `(` even when the closing paren is auto-inserted", async () => {
    vi.useFakeTimers();
    try {
      const view = new EditorView({
        state: EditorState.create({
          doc: "f",
          selection: { anchor: 1 },
          extensions: [
            closeBrackets(),
            lspDoc.of({ doc: 1, path: "/a.ts", language: "typescript", uiMode: null, readOnly: false }),
            signatureExtension(),
          ],
        }),
        parent: document.body,
      });
      views.push(view);
      typeChar(view, "(");
      expect(view.state.doc.toString()).toBe("f()");
      await vi.advanceTimersByTimeAsync(1000);
      expect(lspSignatureHelp).toHaveBeenCalledTimes(1);
      expect(view.dom.querySelector(".cm-lsp-signature b")?.textContent).toBe("a: number");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("parameter info replies", () => {
  const named = (name: string) => ({
    status: "ok" as const,
    data: {
      signatures: [{ label: `${name}(arg)`, documentation: null, parameters: [[2, 5]] }],
      activeSignature: 0,
      activeParameter: 0,
    },
  });
  function pending() {
    let resolve!: (v: ReturnType<typeof named>) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<ReturnType<typeof named>>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  }
  function editor(doc = "f(x); g(y)", anchor = 2) {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor },
        extensions: [
          lspDoc.of({ doc: 1, path: "/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          signatureExtension(),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }
  const shown = (view: EditorView) => view.dom.querySelector(".cm-lsp-signature")?.textContent ?? null;
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("keeps a newer reply when the older one arrives after it", async () => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("g") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("g(arg)"));
    first.resolve(named("f"));
    await settle();
    expect(shown(view)).toBe("g(arg)");
  });

  it("keeps a newer reply when the older request fails after it", async () => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("g") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("g(arg)"));
    first.reject(new Error("server gone"));
    await settle();
    expect(shown(view)).toBe("g(arg)");
  });

  it("still shows an older explicit reply when the newer one was dropped for an edit", async () => {
    const first = pending();
    const second = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockReturnValueOnce(second.promise as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    triggerSignatureHelp(view, false);
    view.dispatch({ changes: { from: 3, insert: " " } });
    second.resolve(named("g"));
    await settle();
    expect(shown(view)).toBeNull();
    first.resolve(named("f"));
    await vi.waitFor(() => expect(shown(view)).toBe("f(arg)"));
  });

  it.each([
    ["a signature", () => Promise.resolve(named("g"))],
    ["no signature", () => Promise.resolve({ status: "ok" as const, data: null })],
    ["an error", () => Promise.reject(new Error("server gone"))],
  ])("shows an older reply for the caret when the newer one answered %s for another place", async (_, newer) => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockReturnValueOnce(newer() as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, false);
    view.dispatch({ selection: { anchor: 2 } });
    await settle();
    first.resolve(named("f"));
    await vi.waitFor(() => expect(shown(view)).toBe("f(arg)"));
  });

  it.each([
    ["no signature", (p: ReturnType<typeof pending>) => p.resolve({ status: "ok", data: null } as never)],
    ["an error", (p: ReturnType<typeof pending>) => p.reject(new Error("server gone"))],
  ])("leaves a newer reply alone, without a hint, when an older one brings %s", async (_, settleOlder) => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("g") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("g(arg)"));
    settleOlder(first);
    await settle();
    expect(shown(view)).toBe("g(arg)");
    expect(view.dom.textContent).not.toContain("No parameters");
    expect(view.dom.textContent).not.toContain("server gone");
  });

  it("lets a reply through once another source replaced the newer reply's tooltip", async () => {
    const inside = pending();
    const a = pending();
    lspSignatureHelp
      .mockReturnValueOnce(inside.promise as never)
      .mockReturnValueOnce(a.promise as never)
      .mockResolvedValueOnce(named("g") as never);
    const view = editor();
    const left = parameterInfoOrLeave(view, 2);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, true);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("g(arg)"));
    view.dispatch({ selection: { anchor: 2 } });
    inside.resolve(named("f"));
    await left;
    await vi.waitFor(() => expect(shown(view)).toBe("f(arg)"));
    view.dispatch({ selection: { anchor: 8 } });
    a.resolve(named("g2"));
    await vi.waitFor(() => expect(shown(view)).toBe("g2(arg)"));
  });

  it("shows an older reply asked at the same caret after a newer one", async () => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("f") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f(arg)"));
    first.resolve(named("f2"));
    await vi.waitFor(() => expect(shown(view)).toBe("f2(arg)"));
  });

  it("orders replies per editor, so a split's reply doesn't hide another's", async () => {
    const left = pending();
    lspSignatureHelp.mockReturnValueOnce(left.promise as never).mockResolvedValueOnce(named("g") as never);
    const a = editor();
    const b = editor("f(x); g(y)", 8);
    triggerSignatureHelp(a, true);
    triggerSignatureHelp(b, true);
    await vi.waitFor(() => expect(shown(b)).toBe("g(arg)"));
    left.resolve(named("f"));
    await vi.waitFor(() => expect(shown(a)).toBe("f(arg)"));
    expect(shown(b)).toBe("g(arg)");
  });
});

describe("C# parameter info", () => {
  // What Roslyn answers: parameters by name, `activeParameter` counting past a `params` array.
  const log = {
    label: "void Demo.Log(string format, params object[] args)",
    documentation: null,
    parameters: [[21, 27] as [number, number], [45, 49] as [number, number]],
  };
  const reply = (activeParameter: number) => ({
    status: "ok" as const,
    data: { signatures: [log], activeSignature: 0, activeParameter },
  });

  it("re-asks on `,`, keeps the params array bold for the arguments after it, and closes on `)`", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "Log(",
        selection: { anchor: 4 },
        extensions: [
          closeBrackets(),
          lspDoc.of({ doc: 1, path: "/a.cs", language: "csharp", uiMode: null, readOnly: false }),
          signatureExtension(),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    const bold = () => view.dom.querySelector(".cm-lsp-signature b")?.textContent ?? null;
    lspSignatureHelp.mockResolvedValueOnce(reply(0) as never);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(bold()).toBe("format"));
    const comma = async (active: number) => {
      lspSignatureHelp.mockResolvedValueOnce(reply(active) as never);
      typeChar(view, ",");
      await vi.waitFor(() => expect(lspSignatureHelp).toHaveBeenCalledTimes(active + 1));
      await vi.waitFor(() => expect(bold()).toBe("args"));
    };
    await comma(1);
    await comma(2);
    lspSignatureHelp.mockResolvedValueOnce({ status: "ok", data: null } as never);
    typeChar(view, ")");
    expect(view.state.doc.toString()).toBe("Log(,,)");
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-signature")).toBeNull());
  });

  it("takes any number of arguments in a `params` array, but not in an ordinary last parameter", () => {
    expect(parameterAt(log, 5)).toBe(1);
    expect(acceptsParameter(log, 5)).toBe(true);
    // A parameter named `params` isn't the keyword.
    const named = {
      label: "f(a, params: object)",
      parameters: [[2, 3] as [number, number], [5, 19] as [number, number]],
    };
    expect(parameterAt(named, 2)).toBe(2);
    expect(acceptsParameter(named, 2)).toBe(false);
  });
});

describe("acceptsParameter", () => {
  it("rejects overloads with too few parameters unless the last is variadic", () => {
    expect(acceptsParameter({ label: "println() : void", parameters: [] }, 0)).toBe(false);
    expect(acceptsParameter({ label: "println(Object x) : void", parameters: [[8, 16]] }, 0)).toBe(true);
    expect(acceptsParameter({ label: "println(Object x) : void", parameters: [[8, 16]] }, 1)).toBe(false);
    expect(
      acceptsParameter(
        {
          label: "format(String f, Object... a)",
          parameters: [
            [7, 15],
            [17, 28],
          ],
        },
        4,
      ),
    ).toBe(true);
  });
});

describe("argument navigation", () => {
  const at = (src: string) => ({ text: src.replace("|", ""), pos: src.indexOf("|") });
  const stop = (src: string, dir: 1 | -1) => {
    const { text, pos } = at(src);
    const to = argumentStop(text, pos, dir);
    return to === null ? null : `${text.slice(0, to)}|${text.slice(to)}`;
  };

  it("splits arguments at top-level commas, outside strings and nested brackets", () => {
    const text = 'f(a, g(b, c), "x, y", [1, 2])';
    expect(argumentSpans(text, 1).map((s) => text.slice(s.from, s.to))).toEqual(["a", "g(b, c)", '"x, y"', "[1, 2]"]);
    expect(argumentSpans("f()", 1)).toEqual([]);
  });

  it("moves to the start of the next / previous argument, not past the ends", () => {
    expect(stop("f(a|b, c)", 1)).toBe("f(ab, |c)");
    expect(stop("f(ab, c|)", -1)).toBe("f(|ab, c)");
    expect(stop("f(ab,| c)", 1)).toBeNull();
    expect(stop("f(ab, c|)", 1)).toBeNull();
    expect(stop("f(a, |)", -1)).toBe("f(|a, )");
    expect(stop("f(a, g(|x, y), z)", 1)).toBe("f(a, g(x, |y), z)");
    expect(stop('f("(", |b)', -1)).toBe('f(|"(", b)');
  });

  it("⇥ moves while parameter info is shown and is left alone otherwise", async () => {
    const text = "f(a, b)";
    const view = new EditorView({
      state: EditorState.create({
        doc: text,
        selection: { anchor: 3 },
        extensions: [
          lspDoc.of({ doc: 1, path: "/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          signatureExtension(),
          parameterTabKeys,
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    const tab = () =>
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", keyCode: 9, bubbles: true, cancelable: true }),
      );
    expect(tab()).toBe(true); // not handled: no parameter info
    expect(view.state.selection.main.head).toBe(3);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-signature")).not.toBeNull());
    expect(tab()).toBe(false);
    expect(view.state.selection.main.head).toBe(5);
  });
});
