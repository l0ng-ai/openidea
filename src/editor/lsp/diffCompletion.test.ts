import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completionStatus, currentCompletions } from "@codemirror/autocomplete";
import type { CompletionItem } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { setInvokeRoute } from "@/platform/tauriCore";
import { completionExtension } from "./completion";
import { lspDoc } from "./lsp";
import { registerLspActions } from "./actions";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

const DOC = { doc: 7, path: "/p/Main.java", language: "java", uiMode: "Java", readOnly: false };

const item = (over: Partial<CompletionItem> = {}): CompletionItem => ({
  label: "println",
  labelDetail: null,
  labelDescription: null,
  detail: null,
  kind: "method",
  documentation: null,
  sortText: null,
  filterText: null,
  preselect: false,
  deprecated: false,
  insertText: "println",
  isSnippet: false,
  replaceRange: null,
  replaceRangeTab: null,
  additionalEdits: [],
  commitCharacters: [],
  command: null,
  data: null,
  server: 1,
  ...over,
});

let uninstall: () => void;
let unregister: () => void;
let wrapper: HTMLElement;

beforeEach(() => {
  useKeymap.setState({ preset: "intellij-windows", overrides: {} });
  unregister = registerLspActions();
  uninstall = installKeyboardDispatcher(window);
  wrapper = document.createElement("div");
  wrapper.addEventListener("focusin", () => setContext("diffEditorFocus", true));
  wrapper.addEventListener("focusout", (e) => {
    if (!wrapper.contains(e.relatedTarget as Node | null)) setContext("diffEditorFocus", false);
  });
  document.body.append(wrapper);
});

afterEach(() => {
  uninstall();
  unregister();
  setContext("diffEditorFocus", false);
  setInvokeRoute(null);
  wrapper.remove();
});

function serveCompletion(counter: { calls: number }) {
  setInvokeRoute((cmd) => {
    if (cmd === "cancel_request") return Promise.resolve(null);
    if (cmd === "lsp_completion") {
      counter.calls++;
      return Promise.resolve({ isIncomplete: false, items: [item()] });
    }
    return Promise.resolve(null);
  });
}

function pane() {
  return new EditorView({
    parent: wrapper,
    state: EditorState.create({
      doc: "pri",
      selection: { anchor: 3 },
      extensions: [lspDoc.of(DOC), completionExtension()],
    }),
  });
}

describe("completion in a focused diff pane", () => {
  it("runs Basic Completion on the pane's document", async () => {
    const counter = { calls: 0 };
    serveCompletion(counter);
    const view = pane();
    view.contentDOM.focus();
    await executeAction("code.completion");
    await vi.waitFor(() => expect(currentCompletions(view.state).map((option) => option.label)).toContain("println"));
    expect(counter.calls).toBe(1);
    expect(completionStatus(view.state)).toBe("active");
    view.destroy();
  });

  it("does not complete in a read-only pane", async () => {
    const counter = { calls: 0 };
    serveCompletion(counter);
    const view = new EditorView({
      parent: wrapper,
      state: EditorState.create({
        doc: "pri",
        selection: { anchor: 3 },
        extensions: [
          lspDoc.of(DOC),
          completionExtension(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ tabindex: "0" }),
        ],
      }),
    });
    view.contentDOM.focus();
    expect(await executeAction("code.completion")).toBe(false);
    expect(counter.calls).toBe(0);
    view.destroy();
  });
});
