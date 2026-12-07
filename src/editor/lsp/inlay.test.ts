import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { InlayHint } from "@/bindings";

const openFile = vi.fn(async () => undefined);
const gotoTargets = vi.fn(async () => undefined);
vi.mock("./navigation", () => ({ gotoTargets }));
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return { ...actual, maybeEditorService: () => ({ openFile }) };
});
const ipc = vi.hoisted(() => ({
  lspInlayHints: vi.fn(),
  settingsSet: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const { inlayDecorations, inlayExtension, inlayMenuItems, truncateParts, MAX_LABEL_LENGTH } = await import("./inlay");
const { lspDoc } = await import("./lsp");
const { usePlatform } = await import("@/platform/platformInfo");
const { resetNavigationModifier } = await import("@/platform/navigationModifier");
const { useContextMenuStore } = await import("@/ui");
const { emitLocalIdeEvent } = await import("@/platform/ipc");
const { useProject } = await import("@/platform/project");

const hint: InlayHint = {
  position: { line: 0, col: 5 },
  label: ": Foo",
  kind: "type",
  paddingLeft: false,
  paddingRight: false,
  tooltip: null,
  parts: [
    { value: ": ", tooltip: null, location: null },
    {
      value: "Foo",
      tooltip: "struct Foo",
      location: { path: "/p/foo.rs", range: { start: { line: 4, col: 7 }, end: { line: 4, col: 10 } } },
    },
  ],
  textEdits: [],
};

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  resetNavigationModifier();
  vi.clearAllMocks();
});

const ctx = { doc: 7, path: "/p/a.rs", language: "rust", uiMode: "Rust", readOnly: false };
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const unavailable = {
  status: "error" as const,
  error: { kind: "unavailable" as const, message: "zls is not running", data: null },
};

/** An editor whose background hint plugin talks to the mocked backend. */
function editor() {
  const view = new EditorView({
    state: EditorState.create({ doc: "let x = foo();", extensions: [lspDoc.of(ctx), inlayExtension()] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const shown = (view: EditorView) => view.dom.querySelectorAll(".cm-lsp-inlay").length;
const afterPass = () => vi.advanceTimersByTimeAsync(500);

describe("background inlay hints", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ipc.lspInlayHints.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("shows hints for the visible range once fetched", async () => {
    ipc.lspInlayHints.mockResolvedValue(ok([hint]));
    const view = editor();
    await afterPass();
    expect(ipc.lspInlayHints).toHaveBeenCalledWith(7, expect.anything());
    expect(shown(view)).toBe(1);
  });

  it("updates hint and part tooltips while keeping the full truncated label", async () => {
    const label = ": " + "InferredType".repeat(5);
    const withTooltips = (tooltip: string, partTooltip: string) => ({
      ...hint,
      label,
      tooltip,
      parts: [{ value: label, tooltip: partTooltip, location: null }],
    });
    ipc.lspInlayHints.mockResolvedValue(ok([withTooltips("Old hint", "Old part")]));
    const view = editor();
    await afterPass();
    const widget = () => view.dom.querySelector<HTMLElement>(".cm-lsp-inlay")!;
    expect(widget().title).toBe(`${label}\n\nOld hint`);
    expect(widget().querySelector("span")!.title).toBe(`${label}\n\nOld part`);

    ipc.lspInlayHints.mockResolvedValue(ok([withTooltips("New hint", "New part")]));
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await afterPass();
    expect(widget().textContent).toHaveLength(MAX_LABEL_LENGTH);
    expect(widget().title).toBe(`${label}\n\nNew hint`);
    expect(widget().querySelector("span")!.title).toBe(`${label}\n\nNew part`);
  });

  it("keeps the shown hints while the server is busy answering empty, and clears once it settles", async () => {
    ipc.lspInlayHints.mockResolvedValue(ok([hint]));
    const view = editor();
    await afterPass();
    expect(shown(view)).toBe(1);
    // zls reloading its build configuration answers with nothing while busy.
    ipc.lspInlayHints.mockResolvedValue(ok([]));
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "zls", status: "busy", message: null });
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await afterPass();
    // The hints stay (mapped through the edit) instead of blinking away.
    expect(shown(view)).toBe(1);
    // Once the spell ends (LONG_BUSY_MS in availability.ts), a settled empty answer applies.
    await vi.advanceTimersByTimeAsync(1600);
    emitLocalIdeEvent({ type: "languageServer", server: 1, name: "zls", status: "ready", message: null });
    await afterPass();
    expect(shown(view)).toBe(0);
  });

  it("keeps the shown hints while the server restarts instead of wiping them", async () => {
    ipc.lspInlayHints.mockResolvedValue(ok([hint]));
    const view = editor();
    await afterPass();
    expect(shown(view)).toBe(1);
    // A failed pass while the server is starting marks the back-off; further refreshes keep what is shown.
    emitLocalIdeEvent({ type: "languageServer", server: 2, name: "zls", status: "starting", message: null });
    ipc.lspInlayHints.mockResolvedValue(unavailable);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await afterPass();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    await afterPass();
    expect(shown(view)).toBe(1);
    // Once the back-off expires (DEFAULT_BACKOFF_MS in availability.ts), the next refresh applies the fresh answer.
    emitLocalIdeEvent({ type: "languageServer", server: 2, name: "zls", status: "ready", message: null });
    ipc.lspInlayHints.mockResolvedValue(ok([]));
    await vi.advanceTimersByTimeAsync(15_100);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await afterPass();
    expect(shown(view)).toBe(0);
  });

  it("shows closing labels at the end of the line unless they are turned off", async () => {
    const closing: InlayHint = {
      ...hint,
      kind: "closingLabel",
      label: "// foo",
      position: { line: 0, col: 14 },
      parts: [],
    };
    ipc.lspInlayHints.mockResolvedValue(ok([hint, closing]));
    const view = editor();
    await afterPass();
    expect(view.dom.querySelector(".cm-lsp-inlay-closingLabel")?.textContent).toBe("// foo");
    useProject.setState({ settings: { editor: { inlay: { closingLabels: false } } } as never });
    await afterPass();
    expect(shown(view)).toBe(1);
    expect(view.dom.querySelector(".cm-lsp-inlay-closingLabel")).toBeNull();
    useProject.setState({ settings: null });
  });

  it("clears the hints of a server that is down and not coming back", async () => {
    ipc.lspInlayHints.mockResolvedValue(ok([hint]));
    const view = editor();
    await afterPass();
    expect(shown(view)).toBe(1);
    emitLocalIdeEvent({ type: "languageServer", server: 3, name: "zls", status: "stopped", message: null });
    ipc.lspInlayHints.mockResolvedValue(unavailable);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " " } });
    await afterPass();
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    await afterPass();
    expect(shown(view)).toBe(0);
  });
});

function editorWith(hints: InlayHint[]) {
  const view = new EditorView({ state: EditorState.create({ doc: "let x = foo();" }), parent: document.body });
  views.push(view);
  view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.decorations.of(inlayDecorations(view, hints))) });
  return view;
}

describe("inlay hints", () => {
  it("renders label parts; ⌘-click on a part with a location navigates there", () => {
    const view = editorWith([hint]);
    const part = view.dom.querySelector<HTMLElement>(".cm-lsp-inlay-part")!;
    expect(part.textContent).toBe("Foo");
    expect(part.title).toBe("struct Foo");
    expect(view.dom.querySelector(".cm-lsp-inlay")!.textContent).toBe(": Foo");
    part.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(openFile).not.toHaveBeenCalled();
    usePlatform.setState({ os: "windows" });
    // ⌘ is not the navigation modifier off macOS.
    part.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
    expect(openFile).not.toHaveBeenCalled();
    part.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    expect(openFile).toHaveBeenCalledWith("/p/foo.rs", { selection: { line: 4, col: 7 }, focus: true });
  });

  it("cuts a long label to the maximum length, with the full text on hover", () => {
    // vtsls' type of an optional-chained object: `{ id: number; title: string; … }`.
    const long = `: { ${Array.from({ length: 12 }, (_, i) => `field${i}: string;`).join(" ")} }`;
    const view = editorWith([{ ...hint, label: long, parts: [] }]);
    const el = view.dom.querySelector<HTMLElement>(".cm-lsp-inlay")!;
    expect(el.textContent).toHaveLength(MAX_LABEL_LENGTH);
    expect(el.textContent).toBe(`${long.slice(0, MAX_LABEL_LENGTH - 1)}…`);
    expect(el.title).toBe(long);
    // The server's tooltip stays, below the full label.
    const withTooltip = editorWith([{ ...hint, label: long, parts: [], tooltip: "Inferred type" }]);
    expect(withTooltip.dom.querySelector<HTMLElement>(".cm-lsp-inlay")!.title).toBe(`${long}\n\nInferred type`);
    // A short label is shown whole, with no hover text of its own.
    const short = editorWith([{ ...hint, label: ": number", parts: [] }]).dom.querySelector<HTMLElement>(
      ".cm-lsp-inlay",
    )!;
    expect(short.textContent).toBe(": number");
    expect(short.title).toBe("");
  });

  it("cuts long label parts, keeping the navigable parts before the cut", () => {
    const tail = "x".repeat(80);
    const parts = [...hint.parts, { value: tail, tooltip: null, location: null }];
    const view = editorWith([{ ...hint, label: parts.map((p) => p.value).join(""), parts }]);
    const el = view.dom.querySelector<HTMLElement>(".cm-lsp-inlay")!;
    expect(el.textContent).toHaveLength(MAX_LABEL_LENGTH);
    expect(el.querySelector(".cm-lsp-inlay-part")!.textContent).toBe("Foo");
    expect(el.title).toBe(`: Foo${tail}`);
    // The navigable part keeps its tooltip, below the full label.
    expect(el.querySelector<HTMLElement>(".cm-lsp-inlay-part")!.title).toBe(`: Foo${tail}\n\nstruct Foo`);
  });

  it("truncates across parts at exactly the maximum length", () => {
    expect(truncateParts(["abc", "def"], 6)).toEqual(["abc", "def"]);
    expect(truncateParts(["abc", "def"], 5)).toEqual(["abc", "d…"]);
    expect(truncateParts(["abcd", "ef"], 5)).toEqual(["abcd…"]);
    expect(truncateParts(["abcdef"], 3)).toEqual(["ab…"]);
    expect(truncateParts([], 3)).toEqual([]);
  });

  it("offers to disable hints of the clicked kind", () => {
    const view = editorWith([hint]);
    view.dom
      .querySelector(".cm-lsp-inlay")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const items = useContextMenuStore.getState().menu?.items ?? [];
    expect(items.map((i) => ("label" in i ? i.label : i.kind))).toEqual([
      "Disable Type hints",
      "separator",
      "Inlay Hints Settings…",
    ]);
    expect((inlayMenuItems("parameter")[0] as { label: string }).label).toBe("Disable Parameter name hints");
  });

  it.each([
    ["type", "types"],
    ["closingLabel", "closingLabels"],
  ] as const)("turns %s hints off with the editor.inlay.%s setting", async (kind, key) => {
    ipc.settingsSet.mockResolvedValue(ok({}));
    const disable = inlayMenuItems(kind)[0] as { run: () => void };
    disable.run();
    await vi.waitFor(() => expect(ipc.settingsSet).toHaveBeenCalledWith("global", `editor.inlay.${key}`, "false"));
  });

  it("uses type declaration navigation for a plain type hint after an identifier", () => {
    usePlatform.setState({ os: "macos" });
    const view = editorWith([{ ...hint, label: ": Foo", parts: [] }]);
    const el = view.dom.querySelector<HTMLElement>(".cm-lsp-inlay")!;
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(gotoTargets).not.toHaveBeenCalled();
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
    expect(gotoTargets).toHaveBeenCalledWith(view, "typeDefinition", 4);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("does not treat parameter hints or type hints away from an identifier as type links", () => {
    const view = editorWith([
      { ...hint, kind: "parameter", parts: [] },
      { ...hint, position: { line: 0, col: 6 }, parts: [] },
    ]);
    expect(view.dom.querySelectorAll(".cm-lsp-inlay-part")).toHaveLength(0);
  });

  it.each([
    { os: "macos", key: "Meta", modifier: "metaKey" },
    { os: "windows", key: "Control", modifier: "ctrlKey" },
  ] as const)("tracks the navigation modifier for inlay cursors on $os", ({ os, key, modifier }) => {
    usePlatform.setState({ os });
    const view = new EditorView({
      state: EditorState.create({ doc: "let x = foo();", extensions: [inlayExtension()] }),
      parent: document.body,
    });
    views.push(view);
    expect(view.contentDOM.classList.contains("cm-lsp-navigation-modifier")).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key, [modifier]: true }));
    expect(view.contentDOM.classList.contains("cm-lsp-navigation-modifier")).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keyup", { key }));
    expect(view.contentDOM.classList.contains("cm-lsp-navigation-modifier")).toBe(false);
  });
});
