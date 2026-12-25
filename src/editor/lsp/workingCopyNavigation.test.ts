import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  pane: null as unknown,
  working: null as unknown,
  openFile: vi.fn(async () => {}),
  shortcut: vi.fn(() => false),
}));

vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<object>()),
  focusedDiffPane: () => h.pane,
  activeEditor: () => h.working,
  editorsFor: () => [],
}));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<object>()),
  editorService: () => ({ openFile: h.openFile }),
}));
vi.mock("@/platform/keymap", async (orig) => ({ ...(await orig<object>()), dispatchMouseShortcut: h.shortcut }));
vi.mock("@/platform/navigationModifier", async (orig) => ({
  ...(await orig<object>()),
  isNavigationGesture: (e: MouseEvent) => e.metaKey,
  isNavigationHoverGesture: (e: MouseEvent) => e.metaKey,
}));

import { alsoInDiff, lspDoc, workingCopyTarget } from "./lsp";
import { workingCopyNavigation } from "./navigation";

const make = (...extensions: Extension[]) => new EditorView({ state: EditorState.create({ doc: "foo", extensions }) });
const action = (run = vi.fn()) => alsoInDiff({ id: "t", title: "t", when: "false", run: () => {} }, run);
const c = { ctx: { diffEditorFocus: true } } as never;
const ctx = { doc: 1, path: "/w/a.ts", language: "", uiMode: null, readOnly: false };

afterEach(() => {
  h.pane = null;
  h.working = null;
  vi.clearAllMocks();
  h.shortcut.mockReturnValue(false);
});

describe("alsoInDiff on a revision pane", () => {
  it("is enabled when the pane navigates through the working copy", () => {
    h.pane = make(workingCopyTarget.of(async () => ({ hint: "x" })));
    expect(action().enabled?.(c)).toBe(true);
  });

  it("stays disabled for a pane with neither a document nor a working copy target", () => {
    h.pane = make();
    expect(action().enabled?.(c)).toBe(false);
  });

  it("runs on the pane itself when it has a document", () => {
    const run = vi.fn();
    h.pane = make(lspDoc.of(ctx));
    action(run).run(c);
    expect(run).toHaveBeenCalledWith(h.pane);
  });

  it("opens the mapped position and runs the action on the working copy editor", async () => {
    const run = vi.fn();
    const working = make(lspDoc.of(ctx));
    h.working = { view: working, ctx, tabId: "t1" };
    h.pane = make(workingCopyTarget.of(async () => ({ path: "/w/a.ts", line: 4, col: 2 })));
    action(run).run(c);
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith(working));
    expect(h.openFile).toHaveBeenCalledWith("/w/a.ts", { selection: { line: 4, col: 2 }, focus: true });
  });

  it("shows no hint and runs nothing when no editor appears", async () => {
    vi.useFakeTimers();
    const run = vi.fn();
    h.pane = make(workingCopyTarget.of(async () => ({ path: "/w/a.ts", line: 0, col: 0 })));
    action(run).run(c);
    await vi.advanceTimersByTimeAsync(4000);
    vi.useRealTimers();
    expect(run).not.toHaveBeenCalled();
    expect(h.openFile).toHaveBeenCalledOnce();
  });
});

describe("workingCopyNavigation", () => {
  const click = (init: MouseEventInit) => {
    const view = make(workingCopyNavigation());
    view.posAtCoords = () => 1;
    const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
    view.contentDOM.dispatchEvent(e);
    return e;
  };

  it("hands a navigation click to the bound action", () => {
    h.shortcut.mockReturnValue(true);
    expect(click({ metaKey: true }).defaultPrevented).toBe(true);
    expect(h.shortcut).toHaveBeenCalledOnce();
  });

  it("leaves a plain click alone", () => {
    click({});
    expect(h.shortcut).not.toHaveBeenCalled();
  });
});
