import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { installColorScheme } from "@/editor/core/colorSchemeRuntime";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { viewerBase } from "../cm";

const previous = useProject.getState().settings;
const views: EditorView[] = [];

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useProject.setState({ settings: previous });
});

const setEditor = (editor: object) => useProject.setState({ settings: { editor } as unknown as Settings });

describe("viewer font", () => {
  it("follows the editor's font settings on the root, also when they change", () => {
    const stop = installColorScheme();
    try {
      setEditor({ fontFamily: "Fira Code", fontSize: 16, lineHeight: 22 });
      const view = new EditorView({
        state: EditorState.create({ doc: "a", extensions: viewerBase({ readOnly: true }) }),
      });
      views.push(view);
      const root = () => document.documentElement.style;
      expect(root().getPropertyValue("--openidea-editor-font")).toContain("Fira Code");
      expect(root().getPropertyValue("--openidea-editor-font-size")).toBe("16px");
      expect(root().getPropertyValue("--openidea-editor-line-height")).toBe("22px");
      // The pane keeps none of its own, so it inherits every change.
      expect(view.dom.style.getPropertyValue("--openidea-editor-font")).toBe("");
      expect(view.dom.style.getPropertyValue("--openidea-editor-font-size")).toBe("");

      setEditor({ fontSize: 11 });
      expect(root().getPropertyValue("--openidea-editor-font")).toBe("");
      expect(root().getPropertyValue("--openidea-editor-font-size")).toBe("11px");
      expect(root().getPropertyValue("--openidea-editor-line-height")).toBe("");
    } finally {
      stop();
    }
    expect(document.documentElement.style.getPropertyValue("--openidea-editor-font-size")).toBe("");
  });
});
