import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { PluginEvent } from "@/bindings";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { setPluginsBackend, createMemoryPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";

const mocks = vi.hoisted(() => ({ openPopup: vi.fn(), answerPrompt: vi.fn() }));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: mocks.openPopup }));

const doc = "first\nsecond\nthird\nfourth\nfifth";
const GUTTER_LEFT = 120;
const CONTENT_TOP = 100;
const CONTENT_BOTTOM = 300;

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
  mocks.answerPrompt.mockResolvedValue(undefined);
  setPluginsBackend({ ...createMemoryPluginsBackend(), answerPrompt: mocks.answerPrompt });
  view = new EditorView({ state: EditorState.create({ doc }), parent: document.body });
  const gutter = document.createElement("div");
  gutter.className = "cm-gutters";
  gutter.getBoundingClientRect = () => rect(GUTTER_LEFT, CONTENT_TOP, 200, CONTENT_BOTTOM);
  view.dom.prepend(gutter);
  view.contentDOM.getBoundingClientRect = () => rect(0, CONTENT_TOP, 800, CONTENT_BOTTOM);
  vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
    const line = view.state.doc.lineAt(pos).number;
    if (line !== 2) return null;
    return rect(240, CONTENT_TOP + line * 20 - 20, 241, CONTENT_TOP + line * 20);
  });
  editor = { view, ctx: { doc: 1, path: "/work/a.ts", language: "typescript", uiMode: null, readOnly: false } };
  _setActiveEditor(editor);
  _addEditor(editor);
});

afterEach(() => {
  _setActiveEditor(null);
  _removeEditor(editor);
  view.destroy();
  view.dom.remove();
  vi.restoreAllMocks();
});

function pickAtEvent(
  overrides: { path?: string; line?: number; title?: string; items?: unknown[]; multiple?: boolean } = {},
) {
  return {
    type: "promptRequested" as const,
    pluginId: "demo",
    promptId: "p1",
    prompt: {
      kind: "quickPick" as const,
      title: overrides.title ?? "Choose action",
      multiple: overrides.multiple ?? false,
      anchor: { path: overrides.path ?? "/work/a.ts", line: overrides.line ?? 1 },
      items: overrides.items ?? [
        { key: "rename", label: "Rename", description: "F2" },
        { key: "format", label: "Format", description: null },
      ],
    },
  } as unknown as PluginEvent;
}

async function ask(overrides: Parameters<typeof pickAtEvent>[0] = {}): Promise<void> {
  act(() => {
    handleRuntimeEvent(pickAtEvent(overrides));
  });
  await waitFor(() => expect(mocks.openPopup).toHaveBeenCalled());
}

describe("ui.pick-at anchored pick", () => {
  it("opens a list popup at the gutter edge and reports the chosen key", async () => {
    await ask();
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.kind).toBe("list");
    expect(popup.title).toBe("Choose action");
    expect(popup.anchor).toEqual({ x: GUTTER_LEFT, y: 142 });
    expect(popup.items).toHaveLength(2);
    expect(popup.items[0]).toMatchObject({ id: "rename", label: "Rename", detail: "F2" });
    expect(popup.items[1]).toMatchObject({ id: "format", label: "Format", detail: undefined });
    await act(async () => {
      popup.items[0].run();
    });
    await waitFor(() => expect(mocks.answerPrompt).toHaveBeenCalledWith("p1", ["rename"]));
  });

  it("reports the chosen key when the popup closes before the row runs", async () => {
    await ask();
    const popup = mocks.openPopup.mock.calls[0]![0];
    await act(async () => {
      popup.onClose?.();
      popup.items[1].run();
    });
    await waitFor(() => expect(mocks.answerPrompt).toHaveBeenCalled());
    expect(mocks.answerPrompt.mock.calls).toEqual([["p1", ["format"]]]);
  });

  it("reports null on dismissal without a choice", async () => {
    await ask();
    const popup = mocks.openPopup.mock.calls[0]![0];
    await act(async () => {
      popup.onClose?.();
    });
    await waitFor(() => expect(mocks.answerPrompt).toHaveBeenCalledWith("p1", null));
  });

  it("falls back to the centred pick when the path is not open in an editor", () => {
    act(() => {
      handleRuntimeEvent(pickAtEvent({ path: "/work/other.ts" }));
    });
    expect(mocks.openPopup).not.toHaveBeenCalled();
  });

  it("falls back to the centred pick when the line is out of range", () => {
    act(() => {
      handleRuntimeEvent(pickAtEvent({ line: 999 }));
    });
    expect(mocks.openPopup).not.toHaveBeenCalled();
  });

  it("clamps an offscreen line ABOVE the viewport to the content top edge", async () => {
    vi.spyOn(Object.getPrototypeOf(view) as EditorView, "viewport", "get").mockReturnValue({
      from: view.state.doc.line(5).from,
      to: view.state.doc.line(5).to,
    });
    await ask({ line: 3 });
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.anchor.x).toBe(GUTTER_LEFT);
    expect(popup.anchor.y).toBeCloseTo(CONTENT_TOP, 0);
    expect(popup.anchor.y).toBeGreaterThan(50);
  });

  it("clamps an offscreen line BELOW the viewport to the content bottom edge", async () => {
    vi.spyOn(Object.getPrototypeOf(view) as EditorView, "viewport", "get").mockReturnValue({
      from: view.state.doc.line(1).from,
      to: view.state.doc.line(1).to,
    });
    await ask({ line: 4 });
    const popup = mocks.openPopup.mock.calls[0]![0];
    expect(popup.anchor.x).toBe(GUTTER_LEFT);
    expect(popup.anchor.y).toBeCloseTo(CONTENT_BOTTOM - 2, 0);
    expect(popup.anchor.y).toBeGreaterThan(50);
  });
});
