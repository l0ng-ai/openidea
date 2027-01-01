import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { previewExtensions } from "./preview";
import { baseExtensions } from "./setup";
import { WINDOWS_TEXT_CURSOR, textCursorFor } from "./theme";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

describe("the editor's I-beam on Windows (#8458)", () => {
  it("is drawn, not left to the system's inverted pointer", () => {
    expect(WINDOWS_TEXT_CURSOR.startsWith('url("data:image/svg+xml,')).toBe(true);
    // `text` stays as the fallback for a browser that cannot paint the image.
    expect(WINDOWS_TEXT_CURSOR.endsWith(", text")).toBe(true);
    // Both strokes: the dark one shows on a light background, the white one on a dark theme.
    expect(WINDOWS_TEXT_CURSOR).toContain("stroke='%23000'");
    expect(WINDOWS_TEXT_CURSOR).toContain("stroke='%23fff'");
  });

  it("is drawn at the size of the system I-beam it stands in for", () => {
    // Windows' own I-beam is about 16x20 CSS px; drawing 24x32 left the editor's half
    // again as tall as the one every other input in the window shows (#14281).
    expect(WINDOWS_TEXT_CURSOR).toContain("width='16' height='20'");
  });

  it("puts the hotspot in the middle of the drawn bar", () => {
    const size = /width='(\d+)' height='(\d+)'/.exec(WINDOWS_TEXT_CURSOR);
    const hotspot = /"\) (\d+) (\d+), text$/.exec(WINDOWS_TEXT_CURSOR);
    expect(hotspot?.[1]).toBe(String(Number(size?.[1]) / 2));
    expect(hotspot?.[2]).toBe(String(Number(size?.[2]) / 2));
  });

  it("is used by the Windows editor only", () => {
    expect(textCursorFor("windows")).not.toEqual([]);
    for (const os of ["macos", "linux", "web"]) expect(textCursorFor(os)).toEqual([]);
  });

  it("wins over the editor theme's own pointer", () => {
    const os = usePlatform.getState().os;
    try {
      usePlatform.setState({ os: "windows" });
      const view = new EditorView({
        state: EditorState.create({
          extensions: baseExtensions({
            ctx: { doc: 1, path: "/a.txt", language: "plaintext", uiMode: null, readOnly: false },
            settings: undefined,
            info: null as never,
            indent: { tabSize: 4, insertSpaces: true },
            language: null,
            docLength: 0,
            contributions: [],
          }),
        }),
        parent: document.body,
      });
      views.push(view);
      expect(getComputedStyle(view.contentDOM).cursor).toContain("url(");
    } finally {
      usePlatform.setState({ os });
    }
  });

  it("is used by read-only previews too", async () => {
    const os = usePlatform.getState().os;
    try {
      usePlatform.setState({ os: "windows" });
      const extensions = await previewExtensions("/a.txt", undefined);
      const view = new EditorView({ state: EditorState.create({ extensions }), parent: document.body });
      views.push(view);
      expect(getComputedStyle(view.contentDOM).cursor).toContain("url(");
    } finally {
      usePlatform.setState({ os });
    }
  });
});
