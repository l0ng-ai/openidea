import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { foldable } from "@codemirror/language";
import { _provideCodePreview } from "@/editor/api";
import { previewExtensions } from "@/editor/core/cm/preview";
import { provideEditorService, type EditorInput, type EditorService } from "@/workbench/contributions";
import { JsonTextViewer } from "./JsonTextViewer";
import { jsonTextKind, showJsonText } from "./jsonText";

describe("the JSON tab", () => {
  it("is titled JSON without a name, and leaves out the middle of a long one", () => {
    const title = (name: string) => jsonTextKind.title({ kind: "", key: "", data: { json: "{}", name } });
    expect(title("")).toBe("JSON");
    expect(title("x".repeat(50))).toBe("x".repeat(50));
    expect(title(`${"a".repeat(40)}${"b".repeat(40)}`)).toBe(`${"a".repeat(25)}…${"b".repeat(24)}`);
  });

  it("comes back to the open tab of the same text, and opens a new one once it is closed", async () => {
    const openInput = vi.fn<(input: EditorInput) => Promise<void>>(async () => {});
    provideEditorService({ openInput } as unknown as EditorService);
    const show = async (name: string) => {
      await showJsonText.run({ arg: { json: '{"id":1}', name } } as never);
      return openInput.mock.calls.at(-1)![0];
    };
    const first = await show("a");
    expect((await show("b")).key).not.toBe(first.key);
    expect((await show("a")).key).toBe(first.key);
    jsonTextKind.onClose!(first);
    expect((await show("a")).key).not.toBe(first.key);
  });

  it("shows the JSON formatted, read-only and foldable, with numbers and repeated keys as printed", async () => {
    _provideCodePreview((path) => previewExtensions(path, undefined));
    const json = '{"id":12345678901234567890,"tags":["a"],"id":1.0}';
    const { container } = render(<JsonTextViewer input={{ kind: "", key: "", data: { json, name: "" } }} />);
    const view = await waitFor(() => {
      const el = container.querySelector<HTMLElement>(".cm-editor");
      expect(el).not.toBeNull();
      return EditorView.findFromDOM(el!)!;
    });
    expect(view.state.doc.toString()).toBe(
      '{\n  "id": 12345678901234567890,\n  "tags": [\n    "a"\n  ],\n  "id": 1.0\n}',
    );
    expect(view.state.facet(EditorState.readOnly)).toBe(true);
    const line = view.state.doc.line(3);
    expect(foldable(view.state, line.from, line.to)).not.toBeNull();
    expect(container.querySelector(".cm-foldGutter")).not.toBeNull();
    _provideCodePreview(null);
  });

  it("shows JSON that is nested too deep to format as it was printed", async () => {
    _provideCodePreview(async () => []);
    const json = `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`;
    const { container } = render(<JsonTextViewer input={{ kind: "", key: "", data: { json, name: "" } }} />);
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    expect(EditorView.findFromDOM(container.querySelector<HTMLElement>(".cm-editor")!)!.state.doc.length).toBe(
      json.length,
    );
    _provideCodePreview(null);
  });
});
