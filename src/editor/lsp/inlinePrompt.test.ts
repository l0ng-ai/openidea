import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { AiCatalog } from "@/bindings";

const ipc = vi.hoisted(() => ({
  agentModelServices: vi.fn(),
  agentCompletePrompt: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const {
  acceptPreview,
  cancelPrompt,
  inlinePromptExtension,
  openInlinePrompt,
  promptField,
  previewField,
  rejectPreview,
} = await import("./inlinePrompt");
const { lspDoc } = await import("./lsp");

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.clearAllMocks();
});

function editor(doc: string, selection?: { from: number; to: number }) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: selection ? EditorSelection.range(selection.from, selection.to) : EditorSelection.cursor(doc.length),
      extensions: [
        lspDoc.of({ doc: 3, path: "/p/main.rs", language: "rust", virtual: false } as never),
        inlinePromptExtension(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const catalog: AiCatalog = {
  revision: "",
  services: [
    {
      id: "svc",
      name: "Provider",
      preset: "",
      baseUrl: "https://example.test",
      protocol: "chatCompletions",
      models: [{ id: "model-1", protocol: "chatCompletions", enabled: true }],
      openaiPath: "",
      anthropicPath: "",
      geminiPath: "",
      timeoutSeconds: 30,
      apiKey: null,
      hasKey: false,
    },
  ],
  bindings: {},
};

function mockModel(reply: string) {
  ipc.agentModelServices.mockResolvedValue({ status: "ok", data: catalog });
  ipc.agentCompletePrompt.mockResolvedValue({ status: "ok", data: reply });
}

const promptBar = (v: EditorView) => v.dom.querySelector<HTMLElement>(".cm-inline-prompt");
const promptInput = (v: EditorView) => v.dom.querySelector<HTMLTextAreaElement>(".cm-inline-prompt-input");

async function submit(view: EditorView, text: string) {
  openInlinePrompt(view);
  await Promise.resolve();
  const input = promptInput(view)!;
  input.value = text;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(view.state.field(previewField, false)).not.toBeNull());
}

describe("inline prompting", () => {
  it("opens a prompt bar above the caret line", () => {
    const view = editor("fn main() {\n}");
    expect(openInlinePrompt(view)).toBe(true);
    expect(promptBar(view)).not.toBeNull();
    expect(promptInput(view)?.placeholder).toBe("Ask AI to write code…");
    expect(view.state.field(promptField)?.phase).toBe("editing");
  });

  it("inserts the reply as a preview at the caret; Enter accepts it", async () => {
    const view = editor("fn main() {\n}", { from: 12, to: 12 });
    mockModel("```rust\n    let x = 1;\n```");
    await submit(view, "declare x");
    expect(view.state.doc.toString()).toBe("fn main() {\n    let x = 1;}");
    expect(view.dom.querySelector(".cm-inline-prompt-preview")).not.toBeNull();
    expect(acceptPreview(view)).toBe(true);
    expect(view.state.field(previewField, false)).toBeNull();
    expect(view.state.doc.toString()).toBe("fn main() {\n    let x = 1;}");
  });

  it("rejects the preview and restores the selection", async () => {
    const view = editor("let x = 1;\nlet y = 2;", { from: 0, to: 10 });
    mockModel("let x = compute();");
    await submit(view, "compute x");
    expect(view.state.doc.toString()).toBe("let x = compute();\nlet y = 2;");
    expect(ipc.agentCompletePrompt.mock.calls[0]![3]).toContain("<selection>\nlet x = 1;\n</selection>");
    expect(rejectPreview(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("let x = 1;\nlet y = 2;");
    expect(view.state.field(previewField, false)).toBeNull();
  });

  it("closes the bar when the selection moves", () => {
    const view = editor("fn main() {\n}");
    openInlinePrompt(view);
    expect(promptBar(view)).not.toBeNull();
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(promptBar(view)).toBeNull();
    expect(view.state.field(promptField, false)).toBeNull();
  });

  it("keeps text typed at the preview's end outside it, so rejecting keeps it", async () => {
    const view = editor("fn main() {\n}", { from: 12, to: 12 });
    mockModel("    let x = 1;");
    await submit(view, "declare x");
    const p = view.state.field(previewField)!;
    expect([p.from, p.to]).toEqual([12, 26]);
    view.dispatch({
      changes: { from: 26, insert: "!" },
      selection: EditorSelection.cursor(27),
      userEvent: "input.type",
    });
    expect(view.state.doc.toString()).toBe("fn main() {\n    let x = 1;!}");
    expect([view.state.field(previewField)!.from, view.state.field(previewField)!.to]).toEqual([12, 26]);
    expect(rejectPreview(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("fn main() {\n!}");
  });

  it("accepts the preview when the user edits inside it", async () => {
    const view = editor("fn main() {\n}", { from: 12, to: 12 });
    mockModel("    let x = 1;");
    await submit(view, "declare x");
    view.dispatch({
      changes: { from: 15, insert: " " },
      selection: EditorSelection.cursor(16),
      userEvent: "input.type",
    });
    expect(view.state.field(previewField, false)).toBeNull();
    expect(view.state.doc.toString()).toBe("fn main() {\n     let x = 1;}");
  });

  it("cancels the bar on Escape without asking the model", () => {
    const view = editor("x");
    openInlinePrompt(view);
    const input = promptInput(view)!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(promptBar(view)).toBeNull();
    expect(ipc.agentCompletePrompt).not.toHaveBeenCalled();
    expect(cancelPrompt(view)).toBe(false);
  });

  it("shows a hint with a settings link and asks nothing when no model is set up", async () => {
    const view = editor("x");
    ipc.agentModelServices.mockResolvedValue({ status: "ok", data: { ...catalog, services: [] } });
    openInlinePrompt(view);
    await Promise.resolve();
    const input = promptInput(view)!;
    input.value = "write code";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(promptBar(view)).toBeNull());
    expect(ipc.agentCompletePrompt).not.toHaveBeenCalled();
    const link = view.dom.querySelector<HTMLButtonElement>(".cm-lsp-hint-link");
    expect(link?.textContent).toBe("Open Settings");
  });

  it("ignores a late reply after cancelling while generating", async () => {
    const view = editor("x");
    ipc.agentModelServices.mockResolvedValue({ status: "ok", data: catalog });
    let resolve!: (v: { status: "ok"; data: string }) => void;
    ipc.agentCompletePrompt.mockReturnValue(new Promise((r) => (resolve = r)));
    openInlinePrompt(view);
    await Promise.resolve();
    const input = promptInput(view)!;
    input.value = "write z";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(view.state.field(promptField)?.phase).toBe("generating"));
    cancelPrompt(view);
    resolve({ status: "ok", data: "let z = 3;" });
    await Promise.resolve();
    await Promise.resolve();
    expect(view.state.doc.toString()).toBe("x");
    expect(view.state.field(previewField, false)).toBeNull();
  });
});
