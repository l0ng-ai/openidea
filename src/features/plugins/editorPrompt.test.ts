import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Range } from "@/bindings";
import { editorPromptExtension, showEditorPrompt } from "./editorPrompt";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function makeView(doc = "first\nsecond\nthird", withExtension = true) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: withExtension ? [editorPromptExtension()] : [],
    }),
  });
  views.push(view);
  return view;
}

const rangeAt = (line: number, col = 0): Range => ({ start: { line, col }, end: { line, col } });

const inputOf = (view: EditorView) => view.dom.querySelector<HTMLTextAreaElement>(".cm-plugin-prompt-at-input");

async function openPrompt(view: EditorView, line: number, placeholder = "Type something") {
  const promise = showEditorPrompt(view, rangeAt(line), placeholder);
  await vi.waitFor(() => expect(inputOf(view)).not.toBeNull());
  return { promise, field: inputOf(view)! };
}

const key = (field: HTMLTextAreaElement, k: string) =>
  field.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

describe("editor prompt-at", () => {
  it("opens above the requested line with the placeholder and focus", async () => {
    const view = makeView();
    const { promise } = await openPrompt(view, 1, "Rename to");
    const tooltip = view.dom.querySelector(".cm-tooltip");
    expect(tooltip).not.toBeNull();
    expect(tooltip!.contains(inputOf(view)!)).toBe(true);
    expect(inputOf(view)!.placeholder).toBe("Rename to");
    await vi.waitFor(() => expect(document.activeElement).toBe(inputOf(view)));
    inputOf(view)!.blur();
    await expect(promise).resolves.toBeNull();
  });

  it("submits the typed text on Enter and returns focus to the editor", async () => {
    const view = makeView();
    const { promise, field } = await openPrompt(view, 0);
    field.value = "hello";
    key(field, "Enter");
    await expect(promise).resolves.toBe("hello");
    expect(inputOf(view)).toBeNull();
    expect(view.hasFocus).toBe(true);
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("cancels on Escape and returns focus to the editor", async () => {
    const view = makeView();
    const { promise, field } = await openPrompt(view, 2);
    field.value = "discard me";
    key(field, "Escape");
    await expect(promise).resolves.toBeNull();
    expect(inputOf(view)).toBeNull();
    expect(view.hasFocus).toBe(true);
  });

  it("cancels when focus is lost", async () => {
    const view = makeView();
    const { promise, field } = await openPrompt(view, 1);
    field.value = "unfinished";
    field.blur();
    await expect(promise).resolves.toBeNull();
    expect(inputOf(view)).toBeNull();
    expect(view.hasFocus).toBe(true);
  });

  it("resolves null without opening for a line past the end", async () => {
    const view = makeView();
    await expect(showEditorPrompt(view, rangeAt(99), "Nope")).resolves.toBeNull();
    expect(inputOf(view)).toBeNull();
  });

  it("resolves null when the signal aborts", async () => {
    const view = makeView();
    const controller = new AbortController();
    const promise = showEditorPrompt(view, rangeAt(0), "Type something", controller.signal);
    await vi.waitFor(() => expect(inputOf(view)).not.toBeNull());
    controller.abort();
    await expect(promise).resolves.toBeNull();
    expect(inputOf(view)).toBeNull();
  });

  it("installs its extension when the view has none yet", async () => {
    const view = makeView("only line", false);
    const { promise, field } = await openPrompt(view, 0);
    field.value = "installed";
    key(field, "Enter");
    await expect(promise).resolves.toBe("installed");
  });
});
