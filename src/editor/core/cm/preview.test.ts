import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { language } from "@codemirror/language";
import { selectableText } from "@/ui";
import { DEFAULT_SETTINGS } from "@/features/settings/model/schema";
import type { DocBackend } from "../backend";
import { previewExtensions } from "./preview";

describe("previewExtensions", () => {
  it("keeps the read-only preview selectable and focusable", async () => {
    const view = new EditorView({
      state: EditorState.create({ doc: "let a = 1;", extensions: await previewExtensions("/p/a.txt", undefined) }),
    });
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
    expect(view.contentDOM.getAttribute("tabindex")).toBe("0");
    expect(view.contentDOM.classList.contains(selectableText)).toBe(true);
    view.destroy();
  });

  it("shows a closed file in the mode it would open with", async () => {
    const backend = {
      languageOf: async () => ({ language: "html", uiMode: "Angular Template" }),
    } as Partial<DocBackend> as DocBackend;
    const extensions = await previewExtensions("/p/app.html", undefined, backend);
    expect(EditorState.create({ doc: "@if (a) {}", extensions }).facet(language)?.name).toBe("angular");
  });

  it("follows the editor's soft-wrap settings", async () => {
    const wraps = async (settings: typeof DEFAULT_SETTINGS.editor, path = "/p/a.txt") => {
      const view = new EditorView({
        state: EditorState.create({ doc: "const value = 1;", extensions: await previewExtensions(path, settings) }),
      });
      const wrapping = view.lineWrapping;
      view.destroy();
      return wrapping;
    };
    expect(await wraps(DEFAULT_SETTINGS.editor)).toBe(true);
    expect(await wraps({ ...DEFAULT_SETTINGS.editor, softWrap: false })).toBe(false);
    const markdownOnly = {
      ...DEFAULT_SETTINGS.editor,
      general: { ...DEFAULT_SETTINGS.editor.general, softWrapFiles: "*.md" },
    };
    expect(await wraps(markdownOnly, "/p/a.txt")).toBe(false);
    expect(await wraps(markdownOnly, "/p/README.md")).toBe(true);
  });
});
