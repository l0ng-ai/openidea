import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginEvent } from "@/bindings";
import { _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { handleRuntimeEvent } from "../runtimeUi";

const mocks = vi.hoisted(() => ({ openPopup: vi.fn(), runPluginCommand: vi.fn() }));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: mocks.openPopup }));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  runPluginCommand: mocks.runPluginCommand,
}));

const doc = "first\nsecond\nthird\nfourth\nfifth";
const GUTTER_LEFT = 120;
const CONTENT_TOP = 100;
const CONTENT_BOTTOM = 300;

/** One 20px line tall, matching the mocked coordinates below. */
let view: EditorView;
let editor: TextEditorHandle;

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

beforeEach(() => {
  vi.clearAllMocks();
  view = new EditorView({ state: EditorState.create({ doc }), parent: document.body });
  const gutter = document.createElement("div");
  gutter.className = "cm-gutters";
  gutter.getBoundingClientRect = () => rect(GUTTER_LEFT, CONTENT_TOP, 200, CONTENT_BOTTOM);
  view.dom.prepend(gutter);
  view.contentDOM.getBoundingClientRect = () => rect(0, CONTENT_TOP, 800, CONTENT_BOTTOM);
  // Only line 2 has coordinates; offscreen lines have none (as in jsdom).
  vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
    const line = view.state.doc.lineAt(pos).number;
    if (line !== 2) return null;
    return rect(240, CONTENT_TOP + line * 20 - 20, 241, CONTENT_TOP + line * 20);
  });
  editor = { view, ctx: { doc: 1, path: "/work/a.ts", language: "typescript", uiMode: null, readOnly: false } };
  _setActiveEditor(editor);
});

afterEach(() => {
  _setActiveEditor(null);
  view.destroy();
  view.dom.remove();
  vi.restoreAllMocks();
});

/** The wire event shape emitted by Rust `PluginEvent::ShowPopup`. */
function showPopupEvent(overrides: Partial<{ pluginId: string; title: string; line: number; items: unknown[] }> = {}) {
  return {
    type: "showPopup",
    pluginId: "demo",
    title: "Choose action",
    line: 1,
    items: [
      { label: "Rename", detail: "F2", command: "rename", argument: "x" },
      { label: "Format", detail: null, command: "format", argument: null },
    ],
    ...overrides,
  } as unknown as PluginEvent;
}

describe("handleRuntimeEvent showPopup", () => {
  it("opens a list popup at the gutter edge just below the requested line", () => {
    expect(handleRuntimeEvent(showPopupEvent())).toBe(true);
    expect(mocks.openPopup).toHaveBeenCalledTimes(1);
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.kind).toBe("list");
    expect(popup.title).toBe("Choose action");
    // 0-based line 1 => doc line 2 => coordsAtPos bottom = 100 + 2*20 = 140.
    expect(popup.anchor).toEqual({ x: GUTTER_LEFT, y: 142 });
    expect(popup.items).toHaveLength(2);
    expect(popup.items[0]).toMatchObject({ id: "demo/rename/0", label: "Rename", detail: "F2" });
    expect(popup.items[1]).toMatchObject({ id: "demo/format/1", label: "Format", detail: undefined });

    popup.items[0].run();
    expect(mocks.runPluginCommand).toHaveBeenCalledWith("demo", "rename", "x");
    popup.items[1].run();
    expect(mocks.runPluginCommand).toHaveBeenCalledWith("demo", "format", null);
  });

  it("does nothing when no editor is focused", () => {
    _setActiveEditor(null);
    expect(handleRuntimeEvent(showPopupEvent())).toBe(true);
    expect(mocks.openPopup).not.toHaveBeenCalled();
  });

  it("does nothing when the line is out of the document", () => {
    expect(handleRuntimeEvent(showPopupEvent({ line: 999 }))).toBe(true);
    expect(mocks.openPopup).not.toHaveBeenCalled();
  });

  it("clamps an offscreen line ABOVE the viewport to the content top edge", () => {
    // Force the viewport to render only line 5, so line 4 is above it. The old
    // fallback put the popup at the editor's top-left (y≈0 in jsdom).
    vi.spyOn(Object.getPrototypeOf(view) as EditorView, "viewport", "get").mockReturnValue({
      from: view.state.doc.line(5).from,
      to: view.state.doc.line(5).to,
    });
    handleRuntimeEvent(showPopupEvent({ line: 3 }));
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.anchor.x).toBe(GUTTER_LEFT);
    expect(popup.anchor.y).toBeCloseTo(CONTENT_TOP, 0);
    expect(popup.anchor.y).toBeGreaterThan(50); // not window top / y≈0
  });

  it("clamps an offscreen line BELOW the viewport to the content bottom edge", () => {
    // Force the viewport to render only line 1, so line 5 is below it.
    vi.spyOn(Object.getPrototypeOf(view) as EditorView, "viewport", "get").mockReturnValue({
      from: view.state.doc.line(1).from,
      to: view.state.doc.line(1).to,
    });
    handleRuntimeEvent(showPopupEvent({ line: 4 }));
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.anchor.x).toBe(GUTTER_LEFT);
    expect(popup.anchor.y).toBeCloseTo(CONTENT_BOTTOM - 2, 0);
    expect(popup.anchor.y).toBeGreaterThan(50); // not window top / y≈0
  });
});
