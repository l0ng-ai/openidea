import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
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
  argumentStopInDoc,
  parameterInfoOrLeave,
  parameterTabKeys,
  triggerSignatureHelp,
  parameterList,
  signatureOffset,
  switchOverload,
} = await import("./signature");
const { lspDoc } = await import("./lsp");
const { useProject } = await import("@/platform/project");
const { getContext } = await import("@/platform/context");
const { useKeymap, installKeyboardDispatcher } = await import("@/platform/keymap");
const { registerActions } = await import("@/platform/actions");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  lspSignatureHelp.mockClear();
  useProject.setState({ settings: null });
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
      signatures: [{ label: `f(${name})`, documentation: null, parameters: [[2, 2 + name.length]] }],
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
    await vi.waitFor(() => expect(shown(view)).toBe("g"));
    first.resolve(named("f"));
    await settle();
    expect(shown(view)).toBe("g");
  });

  it("keeps a newer reply when the older request fails after it", async () => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("g") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("g"));
    first.reject(new Error("server gone"));
    await settle();
    expect(shown(view)).toBe("g");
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
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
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
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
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
    await vi.waitFor(() => expect(shown(view)).toBe("g"));
    settleOlder(first);
    await settle();
    expect(shown(view)).toBe("g");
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
    await vi.waitFor(() => expect(shown(view)).toBe("g"));
    view.dispatch({ selection: { anchor: 2 } });
    inside.resolve(named("f"));
    await left;
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    view.dispatch({ selection: { anchor: 8 } });
    a.resolve(named("g2"));
    await vi.waitFor(() => expect(shown(view)).toBe("g2"));
  });

  it("shows an older reply asked at the same caret after a newer one", async () => {
    const first = pending();
    lspSignatureHelp.mockReturnValueOnce(first.promise as never).mockResolvedValueOnce(named("f") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    first.resolve(named("f2"));
    await vi.waitFor(() => expect(shown(view)).toBe("f2"));
  });

  it("orders replies per editor, so a split's reply doesn't hide another's", async () => {
    const left = pending();
    lspSignatureHelp.mockReturnValueOnce(left.promise as never).mockResolvedValueOnce(named("g") as never);
    const a = editor();
    const b = editor("f(x); g(y)", 8);
    triggerSignatureHelp(a, true);
    triggerSignatureHelp(b, true);
    await vi.waitFor(() => expect(shown(b)).toBe("g"));
    left.resolve(named("f"));
    await vi.waitFor(() => expect(shown(a)).toBe("f"));
    expect(shown(b)).toBe("g");
  });

  it("keeps the tooltip element when an edit leaves its position unchanged", async () => {
    lspSignatureHelp.mockResolvedValueOnce(named("f") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    const node = view.dom.querySelector(".cm-lsp-signature");
    expect(node).not.toBeNull();
    const next = pending();
    lspSignatureHelp.mockReturnValueOnce(next.promise as never);
    typeChar(view, ",");
    expect(view.state.doc.toString()).toBe("f(,x); g(y)");
    // The refresh is still debounced; the edit didn't move the signature, so the tooltip stays mounted.
    expect(view.dom.querySelector(".cm-lsp-signature")).toBe(node);
    expect(node!.isConnected).toBe(true);
    // Once the refresh answers, the new reply still replaces the tooltip.
    await vi.waitFor(() => expect(lspSignatureHelp).toHaveBeenCalledTimes(2));
    next.resolve(named("f"));
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-signature")).not.toBe(node));
  });

  const escape = (view: EditorView) =>
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

  it("stays closed after Escape while the refresh for the last keystroke is pending", async () => {
    lspSignatureHelp.mockResolvedValueOnce(named("f") as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    typeChar(view, ",");
    escape(view);
    expect(shown(view)).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(shown(view)).toBeNull();
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).not.toBeNull());
  });

  it("stays closed after the editor loses focus while a refresh is pending", async () => {
    lspSignatureHelp.mockResolvedValueOnce(named("f") as never);
    const view = editor();
    view.focus();
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    typeChar(view, ",");
    view.contentDOM.blur();
    await vi.waitFor(() => expect(shown(view)).toBeNull());
    await new Promise((r) => setTimeout(r, 300));
    expect(shown(view)).toBeNull();
  });

  it("doesn't open the auto-popup once the editor lost focus before it showed", async () => {
    const view = editor("f", 1);
    view.focus();
    typeChar(view, "(");
    view.contentDOM.blur();
    await new Promise((r) => setTimeout(r, 1200));
    expect(lspSignatureHelp).not.toHaveBeenCalled();
    expect(shown(view)).toBeNull();
  });

  it("doesn't open parameter info after a completed call once Escape was pressed before the reply", async () => {
    const inside = pending();
    lspSignatureHelp.mockReturnValueOnce(inside.promise as never);
    const view = editor();
    const left = parameterInfoOrLeave(view, 2);
    escape(view);
    inside.resolve(named("f"));
    await left;
    expect(shown(view)).toBeNull();
    expect(view.state.selection.main.head).toBe(2);
  });

  it("stays closed after Escape when an automatic reply was already on its way", async () => {
    const late = pending();
    lspSignatureHelp.mockResolvedValueOnce(named("f") as never).mockReturnValueOnce(late.promise as never);
    const view = editor();
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(shown(view)).toBe("f"));
    triggerSignatureHelp(view, false);
    escape(view);
    late.resolve(named("f2"));
    await settle();
    expect(shown(view)).toBeNull();
  });
});

describe("switching overloads", () => {
  const LABELS = ["f()", "f(a: number)", "f(a: string, b: string)"];
  const PARAMETERS: [number, number][][] = [
    [],
    [[2, 11]],
    [
      [2, 11],
      [13, 22],
    ],
  ];
  const overloads = (activeSignature: number, activeParameter = 0, labels = LABELS) => ({
    status: "ok" as const,
    data: {
      signatures: labels.map((label) => ({
        label,
        documentation: null,
        parameters: PARAMETERS[LABELS.indexOf(label)] ?? [],
      })),
      activeSignature,
      activeParameter,
    },
  });
  /** `|` is the caret; every request is answered by `reply`. */
  async function open(text: string, reply = overloads(1), language = "typescript") {
    lspSignatureHelp.mockResolvedValue(reply as never);
    const view = new EditorView({
      state: EditorState.create({
        doc: text.replace("|", ""),
        selection: { anchor: text.indexOf("|") },
        extensions: [
          lspDoc.of({ doc: 1, path: "/a.ts", language, uiMode: null, readOnly: false }),
          signatureExtension(),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(row(view)).not.toBe(-1));
    return view;
  }
  const row = (view: EditorView) =>
    [...view.dom.querySelectorAll(".cm-lsp-signature-row")].findIndex((r) => r.hasAttribute("aria-current"));
  /** Asks the server again, as moving the caret and typing do. */
  async function refresh(view: EditorView, reply?: ReturnType<typeof overloads>) {
    if (reply) lspSignatureHelp.mockResolvedValue(reply as never);
    triggerSignatureHelp(view, true);
    await new Promise((r) => setTimeout(r, 0));
  }
  afterEach(() => {
    lspSignatureHelp.mockReset();
    lspSignatureHelp.mockImplementation(async () => ({ status: "ok" as const, data: help }));
  });

  it("goes through the signatures in both directions and wraps around", async () => {
    const view = await open("f(|)");
    expect(row(view)).toBe(1);
    expect(switchOverload(view, 1)).toBe(true);
    expect(row(view)).toBe(2);
    expect(view.dom.querySelector(".cm-lsp-signature-active b")?.textContent).toBe("a: string");
    switchOverload(view, 1);
    expect(row(view)).toBe(0);
    switchOverload(view, -1);
    expect(row(view)).toBe(2);
  });

  it("does nothing without parameter info or with one signature", async () => {
    const view = await open("f(|)", overloads(0, 0, ["f(a: number)"]));
    expect(switchOverload(view, 1)).toBe(false);
    expect(getContext().parameterInfoOverloads).toBeFalsy();
    const closed = new EditorView({ state: EditorState.create({ doc: "f()", extensions: signatureExtension() }) });
    views.push(closed);
    expect(switchOverload(closed, 1)).toBe(false);
  });

  it("keeps the picked signature while the arguments of the call are typed", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    view.dispatch({ changes: { from: 2, insert: "x, " }, selection: { anchor: 5 } });
    await refresh(view, overloads(1, 1));
    expect(row(view)).toBe(2);
    expect(view.dom.querySelector(".cm-lsp-signature-active b")?.textContent).toBe("b: string");
  });

  it("keeps it when text is inserted before the call and when the server reorders the signatures", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    view.dispatch({ changes: { from: 0, insert: "x = " } });
    await refresh(view, overloads(1, 0, [LABELS[2]!, LABELS[1]!, LABELS[0]!]));
    expect(row(view)).toBe(0);
  });

  it.each(["f(a, (b + |c))", "f(a, [(|c)])", "f(a, !(|c))", "f(a, x => (|c))", "f(a, not (|c))", "f(a, (int) (|c))"])(
    "keeps it inside parentheses that only group: %s",
    async (text) => {
      const at = text.indexOf("|");
      const view = await open(`f(|${text.slice(2).replace("|", "")}`);
      switchOverload(view, 1);
      view.dispatch({ selection: { anchor: at } });
      await refresh(view);
      expect(row(view)).toBe(2);
    },
  );

  it.each([
    ["the next call", "f(|a); f(b)", 8],
    ["a nested call of the same function", "f(|a, f(b))", 7],
  ])("goes back to the server's choice in %s", async (_, text, to) => {
    const view = await open(text);
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: to } });
    await refresh(view);
    expect(row(view)).toBe(1);
  });

  it("comes back to it after a nested call", async () => {
    const view = await open("f(|a, g(b), c)");
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: 7 } });
    await refresh(view, overloads(0, 0, ["g(x: number)"]));
    expect(row(view)).toBe(0);
    view.dispatch({ selection: { anchor: 11 } });
    await refresh(view, overloads(1, 1));
    expect(row(view)).toBe(2);
  });

  it.each([
    ["inside grouping parentheses", "f(a, (|b), c)", 11],
    ["inside grouping parentheses of a call with type arguments", "f<T>(|a, (c))", 9],
    ["in a call written with a space", "make<Foo> (|a, c)", 14],
    ["after a very long argument", `f("${"x".repeat(5000)}", |a, c)`, 5009],
    ["after a floor division in Python", "f(|a, f(b // 2), c)", 17, "python"],
    ["after a line comment", "f(|a, // (\n c)", 12],
  ])("keeps the signature picked %s", async (_, text, to, language?: string) => {
    const view = await open(text, undefined, language);
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: to } });
    await refresh(view);
    expect(row(view)).toBe(2);
  });

  it("shows the server's choice in a nested call whose signatures read the same", async () => {
    const view = await open("f(|a, g(b))");
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: 7 } });
    await refresh(view);
    expect(row(view)).toBe(1);
  });

  it("remembers the picks of a call and of one nested in it", async () => {
    const view = await open("f(|a, g(b), c)");
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: 7 } });
    await refresh(view);
    switchOverload(view, -1);
    expect(row(view)).toBe(0);
    view.dispatch({ changes: { from: 0, insert: "  " } });
    await refresh(view);
    expect(row(view)).toBe(0);
    view.dispatch({ selection: { anchor: 13 } });
    await refresh(view);
    expect(row(view)).toBe(2);
  });

  it("comes back to it after a completed call opened parameter info of its own", async () => {
    const view = await open("f(|a, g(), c)");
    switchOverload(view, 1);
    view.dispatch({ selection: { anchor: 7 } });
    lspSignatureHelp.mockResolvedValue(overloads(0, 0, ["f(a: number)"]) as never);
    await parameterInfoOrLeave(view, 7);
    expect(row(view)).toBe(0);
    view.dispatch({ selection: { anchor: 10 } });
    await refresh(view, overloads(1, 1));
    expect(row(view)).toBe(2);
  });

  it("keeps a generic signature whose label changes with the inferred types", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    view.dispatch({ changes: { from: 2, insert: "1" }, selection: { anchor: 3 } });
    const inferred = overloads(1, 0, [LABELS[0]!, LABELS[1]!, "f(a: 1, b: string)"]);
    await refresh(view, inferred);
    expect(row(view)).toBe(2);
    view.dispatch({ changes: { from: 3, insert: ", (2" }, selection: { anchor: 7 } });
    await refresh(view, inferred);
    expect(row(view)).toBe(2);
    view.dispatch({ changes: { from: 5, to: 7, insert: "g (2" }, selection: { anchor: 9 } });
    await refresh(view, inferred);
    expect(row(view)).toBe(1);
  });

  it("goes back to the server's choice when another function is called", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    view.dispatch({ changes: { from: 0, to: 1, insert: "g" } });
    await refresh(view);
    expect(row(view)).toBe(1);
  });

  it("goes back to the server's choice once the picked signature is gone", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    await refresh(view, overloads(1, 0, LABELS.slice(0, 2)));
    expect(row(view)).toBe(1);
  });

  it("forgets the pick when parameter info closes", async () => {
    const view = await open("f(|)");
    switchOverload(view, 1);
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await refresh(view);
    expect(row(view)).toBe(1);
  });

  it("doesn't let an older reply for another place replace the picked signature", async () => {
    let late!: (v: unknown) => void;
    lspSignatureHelp.mockReturnValueOnce(new Promise((r) => (late = r)) as never);
    const view = new EditorView({
      state: EditorState.create({
        doc: "g(x); f(y)",
        selection: { anchor: 2 },
        extensions: [
          lspDoc.of({ doc: 1, path: "/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          signatureExtension(),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    triggerSignatureHelp(view, true);
    view.dispatch({ selection: { anchor: 8 } });
    await refresh(view, overloads(1));
    switchOverload(view, 1);
    late(overloads(0, 0, LABELS.slice(0, 2)));
    await new Promise((r) => setTimeout(r, 0));
    expect(row(view)).toBe(2);
  });

  it.each([
    ["intellij-macos", { key: "ArrowDown", code: "ArrowDown", altKey: true }, "code.shrinkSelection"],
    ["intellij-windows", { key: "ArrowDown", code: "ArrowDown", ctrlKey: true }, "editor.scrollDown"],
  ])("has its key only while there are overloads to switch (%s)", async (preset, key, other) => {
    const { registerLspActions } = await import("./actions");
    const { getAction } = await import("@/platform/actions");
    const ran: string[] = [];
    const before = useKeymap.getState();
    const offActions = registerLspActions();
    const next = getAction("code.nextMethodOverload")!;
    const offTest = registerActions([
      { ...next, when: next.keyWhen, enabled: undefined, run: () => void ran.push(next.id) },
      { id: other, title: other, category: "Code", run: () => void ran.push(other) },
    ]);
    const off = installKeyboardDispatcher();
    try {
      useKeymap.setState({ preset, overrides: {} } as never);
      const view = await open("f(|)");
      // Parameter info of an editor without focus doesn't take the keys from the focused one.
      expect(getContext().parameterInfoOverloads).toBeFalsy();
      view.focus();
      await vi.waitFor(() => expect(getContext().parameterInfoOverloads).toBe(true));
      const press = () =>
        view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true }));
      press();
      expect(ran).toEqual(["code.nextMethodOverload"]);
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(getContext().parameterInfoOverloads).toBe(false);
      press();
      expect(ran).toEqual(["code.nextMethodOverload", other]);
    } finally {
      off();
      offTest();
      offActions();
      useKeymap.setState({ preset: before.preset, overrides: before.overrides });
    }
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

describe("full method signatures", () => {
  const fullSignatures = (on: boolean) =>
    useProject.setState({
      settings: { editor: { completion: { showFullMethodSignatures: on } } } as never,
    });
  const rows = (view: EditorView) => [...view.dom.querySelectorAll<HTMLElement>(".cm-lsp-signature-row")];
  const bold = (row: HTMLElement) => row.querySelector("b")?.textContent ?? null;
  /** The text around a row's bold parameter. */
  const split = (row: HTMLElement) => {
    const param = row.querySelector("b");
    if (!param) return null;
    let before = "";
    for (let n = row.firstChild; n && n !== param; n = n.nextSibling) before += n.textContent ?? "";
    let after = "";
    for (let n = param.nextSibling; n; n = n.nextSibling) after += n.textContent ?? "";
    return { before, param: param.textContent ?? "", after };
  };
  type SigReply = { label: string; documentation: null; parameters: number[][] };
  async function show(signatures: SigReply[], activeParameter = 0, activeSignature = 0): Promise<EditorView> {
    const view = new EditorView({
      state: EditorState.create({
        doc: "f(x)",
        selection: { anchor: 2 },
        extensions: [
          lspDoc.of({ doc: 1, path: "/a.ts", language: "typescript", uiMode: null, readOnly: false }),
          signatureExtension(),
        ],
      }),
      parent: document.body,
    });
    views.push(view);
    lspSignatureHelp.mockResolvedValueOnce({
      status: "ok" as const,
      data: { signatures, activeSignature, activeParameter },
    } as never);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-signature")).not.toBeNull());
    return view;
  }

  const add = {
    label: "int Demo.Add(int first, int second)",
    documentation: null,
    parameters: [
      [17, 22],
      [28, 34],
    ],
  };

  it("shows only the parameter list when off (the default)", async () => {
    const view = await show([add], 1);
    const [row] = rows(view);
    expect(row!.textContent).toBe("int first, int second");
    expect(split(row!)).toEqual({ before: "int first, int ", param: "second", after: "" });
  });

  it("shows the whole signature with the active parameter bold when on", async () => {
    fullSignatures(true);
    const view = await show([add], 1);
    const [row] = rows(view);
    expect(row!.textContent).toBe("int Demo.Add(int first, int second)");
    expect(split(row!)).toEqual({
      before: "int Demo.Add(int first, int ",
      param: "second",
      after: ")",
    });
  });

  it("shows the whole signature when there are no parameters", async () => {
    fullSignatures(true);
    const view = await show([{ label: "now() : long", documentation: null, parameters: [] }]);
    const [row] = rows(view);
    expect(row!.textContent).toBe("now() : long");
    expect(bold(row!)).toBeNull();
  });

  it("shows overloads whole and highlights the active parameter in the active one", async () => {
    fullSignatures(true);
    const overloads = [
      { label: "add(a: number): number", documentation: null, parameters: [[4, 13]] },
      {
        label: "add(a: number, b: number): number",
        documentation: null,
        parameters: [
          [4, 13],
          [15, 24],
        ],
      },
    ];
    const view = await show(overloads, 1, 1);
    const [first, second] = rows(view);
    expect(first!.textContent).toBe("add(a: number): number");
    expect(first!.classList.contains("cm-lsp-signature-disabled")).toBe(true);
    expect(bold(first!)).toBeNull();
    expect(second!.textContent).toBe("add(a: number, b: number): number");
    expect(second!.getAttribute("aria-current")).toBe("true");
    expect(split(second!)).toEqual({
      before: "add(a: number, ",
      param: "b: number",
      after: "): number",
    });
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
  const docFor = (text: string) => Text.of(text.split("\n"));
  const stopInDoc = (src: string, dir: 1 | -1) => {
    const { text, pos } = at(src);
    const to = argumentStopInDoc(docFor(text), pos, dir);
    return to === null ? null : `${text.slice(0, to)}|${text.slice(to)}`;
  };
  /** Every caret position, in both directions, agrees between the string and document paths. */
  const expectParity = (text: string) => {
    const doc = docFor(text);
    const flat = doc.toString();
    for (let pos = 0; pos <= flat.length; pos++) {
      for (const dir of [1, -1] as const) {
        expect(argumentStopInDoc(doc, pos, dir), `${JSON.stringify(flat)} at ${pos} dir ${dir}`).toBe(
          argumentStop(flat, pos, dir),
        );
      }
    }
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

  it("moves the same way on the document path", () => {
    expect(stopInDoc("f(a|b, c)", 1)).toBe("f(ab, |c)");
    expect(stopInDoc("f(ab, c|)", -1)).toBe("f(|ab, c)");
    expect(stopInDoc("f(ab,| c)", 1)).toBeNull();
    expect(stopInDoc("f(ab, c|)", 1)).toBeNull();
    expect(stopInDoc("f(a, |)", -1)).toBe("f(|a, )");
    expect(stopInDoc("f(a, g(|x, y), z)", 1)).toBe("f(a, g(x, |y), z)");
    expect(stopInDoc('f("(", |b)', -1)).toBe('f(|"(", b)');
  });

  it("matches argumentStop at every caret across unclosed, empty, quoted, nested and commented calls", () => {
    const corpus = [
      "",
      "f()",
      "f(   )",
      "f(a, b)",
      'f(a, g(b, c), "x, y", [1, 2])',
      "f(a, )",
      "f(a,)",
      "f(a,   )",
      "f(a, , b)",
      "f(,,)",
      "f(, a)",
      "f( , , )",
      "f(a, b",
      "f(a, b, c",
      "f(a",
      "f(a, ",
      "f(",
      "f(,",
      "f(a, b, c, ",
      "f(a]",
      "f(a], b)",
      "f(a, [b, c])",
      "f((a), b)",
      "f(a, g(b, c)",
      "f('a, b', c)",
      'f("a, b", c)',
      'f("a\\"b, c", d)',
      "f('a\\'b, c', d)",
      "f(don't, b)",
      "f(caf', b)",
      "f(café', b', c)",
      "f(\\'a, b')",
      "f(a\\'b, c)",
      'f("abc',
      "f('a\n, b)",
      "f(`a, b`, c)",
      "f(`a\nb`, c)",
      "f(`a\\\nb`, c)",
      "f(`a\\`\nb`, c)",
      "f(a, // b, c\n d)",
      "f(// ( )\n a, b)",
      "f(// '\n a, b)",
      "f(a # , b)",
      "f(a, # ( )\n b)",
      "f(a,\r\n b)",
      "f('😀, x', b)",
      "f(g(a, b), [c, d], {e: f})",
      "f((a, b",
      "f(a, (b]",
    ];
    for (const text of corpus) expectParity(text);
  });

  it("matches at the 4000-character enclosing window edge", () => {
    const start = 20;
    const pos = start + 4000;
    const head = `${"x".repeat(start - 1)}a'(`;
    const text = `${head}a, ${" ".repeat(pos - head.length - 3)}b)`;
    expect(text[start]).toBe("'");
    expect(text[pos]).toBe("b");
    // `'` at the window start follows a word char, so it is not a quote start in either path.
    expect(argumentStop(text, pos, -1)).toBe(head.length);
    expect(argumentStopInDoc(Text.of([text]), pos, -1)).toBe(head.length);
    expect(argumentStopInDoc(Text.of([text]), pos, 1)).toBe(argumentStop(text, pos, 1));
    // With a non-word char before the window the same `'` starts a string in both paths.
    const quoted = `${"x".repeat(start - 1)} '(${text.slice(head.length)}`;
    expect(argumentStop(quoted, pos, -1)).toBeNull();
    expect(argumentStopInDoc(Text.of([quoted]), pos, -1)).toBeNull();
    // The call's `(` more than 4000 characters behind the caret is outside the window.
    const far = `f(${"a".repeat(4001)})`;
    expect(argumentStop(far, far.length - 1, -1)).toBeNull();
    expect(argumentStopInDoc(Text.of([far]), far.length - 1, -1)).toBeNull();
  });

  it("matches when the closing bracket is far past the 4000-character window", () => {
    const arg = `"${"x".repeat(5000)}"`;
    const text = `f(${arg}, b)`;
    const pos = 3; // inside the first string argument
    expect(argumentStop(text, pos, 1)).toBe(text.indexOf("b"));
    expect(argumentStopInDoc(Text.of([text]), pos, 1)).toBe(text.indexOf("b"));
    expect(argumentStopInDoc(Text.of([text]), pos, -1)).toBe(argumentStop(text, pos, -1));
    const multiline = Text.of([`f(\`${"x".repeat(3000)}`, "y".repeat(3000), `z\`, b)`]);
    const flat = multiline.toString();
    expect(argumentStop(flat, 4, 1)).toBe(flat.indexOf("b"));
    for (const p of [4, 1000, 3002, 3004, 3500, 4000, 4001, 4002]) {
      for (const dir of [1, -1] as const) {
        expect(argumentStopInDoc(multiline, p, dir), `pos ${p} dir ${dir}`).toBe(argumentStop(flat, p, dir));
      }
    }
  });

  it("matches in a large document with big prefix and suffix", () => {
    const prefix = Array.from({ length: 500 }, (_, i) => `const value${i} = "line ${i}";`);
    const suffix = Array.from({ length: 500 }, (_, i) => `// trailing ${i} (unclosed`);
    const doc = Text.of([...prefix, "result = call(first, second, third);", ...suffix]);
    const text = doc.toString();
    const open = text.indexOf("call(") + 4;
    const first = text.indexOf(",", open);
    const second = text.indexOf(",", first + 1);
    const positions = [
      open + 1,
      first,
      first + 1,
      text.indexOf("second"),
      second,
      second + 1,
      text.indexOf("third"),
      text.indexOf(")", second),
    ];
    for (const pos of positions) {
      for (const dir of [1, -1] as const) {
        expect(argumentStopInDoc(doc, pos, dir), `pos ${pos} dir ${dir}`).toBe(argumentStop(text, pos, dir));
      }
    }
    const unclosed = Text.of(["call(a, b, c", ...suffix]);
    const flat = unclosed.toString();
    for (const pos of [6, 7, 8, 10, 11, 12, flat.length]) {
      for (const dir of [1, -1] as const) {
        expect(argumentStopInDoc(unclosed, pos, dir), `unclosed pos ${pos} dir ${dir}`).toBe(
          argumentStop(flat, pos, dir),
        );
      }
    }
  });

  it("⇥ / ⇧⇥ move while parameter info is shown and are left alone otherwise", async () => {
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
    const key = (shiftKey: boolean) =>
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", keyCode: 9, shiftKey, bubbles: true, cancelable: true }),
      );
    const tab = () => key(false);
    const shiftTab = () => key(true);
    expect(tab()).toBe(true); // not handled: no parameter info
    expect(shiftTab()).toBe(true);
    expect(view.state.selection.main.head).toBe(3);
    triggerSignatureHelp(view, true);
    await vi.waitFor(() => expect(view.dom.querySelector(".cm-lsp-signature")).not.toBeNull());
    expect(tab()).toBe(false);
    expect(view.state.selection.main.head).toBe(5);
    expect(shiftTab()).toBe(false);
    expect(view.state.selection.main.head).toBe(2);
  });
});

describe("parameter list", () => {
  const shown = (label: string, parameters: [number, number][]) => parameterList({ label, parameters });
  it("shows the parameters without the name and return type", () => {
    expect(shown("execute(BatchMethod<Task> batchMethod) : List<String>", [[8, 37]])).toEqual({
      label: "BatchMethod<Task> batchMethod",
      parameters: [[0, 29]],
    });
    // Roslyn names the parameters: the types in front of them stay.
    expect(
      shown("int Demo.Add(int first, int second)", [
        [17, 22],
        [28, 34],
      ]),
    ).toEqual({
      label: "int first, int second",
      parameters: [
        [4, 9],
        [15, 21],
      ],
    });
    expect(
      shown("f(cb: (x: number) => void, n = g()): void", [
        [2, 25],
        [27, 28],
      ]).label,
    ).toBe("cb: (x: number) => void, n = g()");
    expect(
      shown("(a: int, b: list[int]) -> None", [
        [1, 7],
        [9, 21],
      ]).label,
    ).toBe("a: int, b: list[int]");
  });
  it("says when there are none, and shows a label whose parameters it can't place whole", () => {
    expect(shown("now() : long", []).label).toBe("<no parameters>");
    expect(shown("f(a)", [[0, 0]]).label).toBe("f(a)");
  });
});

describe("signature request offset", () => {
  const at = (text: string) => signatureOffset(Text.of(text.replace("|", "").split("\n")), text.indexOf("|"));
  it("asks past the blanks after `(`", () => {
    expect(at("outer(inner(|\n    a, b))")).toBe("outer(inner(\n    ".length);
    expect(at("f(|   a)")).toBe("f(   ".length);
  });
  it("asks at the caret elsewhere", () => {
    expect(at("f(a, | b)")).toBe("f(a, ".length);
    expect(at("f(|)")).toBe(2);
    expect(at("|")).toBe(0);
  });
});
