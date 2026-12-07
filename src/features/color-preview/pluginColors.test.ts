import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { html } from "@codemirror/lang-html";
import { act, fireEvent, screen } from "@testing-library/react";
import { colorPreviewGutter } from "./gutter";
const ipc = vi.hoisted(() => ({
  pluginLanguageVisuals: vi.fn(),
  pluginColorPresentations: vi.fn(async () => ({ status: "ok", data: ["red"] })),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: ipc,
}));
const { pluginColorPreview } = await import("./pluginColors");
const { disposeColorPicker } = await import("./ColorPicker");
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  disposeColorPicker();
  vi.useRealTimers();
  vi.clearAllMocks();
});
it.each(["css", "html", "text"])("limits combined color previews to four per line in %s", async (language) => {
  vi.useFakeTimers();
  const color = (line: number, col: number) => ({
    range: { start: { line, col }, end: { line, col: col + 7 } },
    red: 1,
    green: col / 100,
    blue: 0,
    alpha: 1,
  });
  ipc.pluginLanguageVisuals.mockResolvedValue({
    status: "ok",
    data: {
      version: 1,
      injections: [],
      gutterActions: [],
      colors: [
        ...Array.from({ length: 3 }, (_, i) => ["first", color(0, i * 8)]),
        ["first", color(1, 0)],
        ...Array.from({ length: 5 }, (_, i) => ["second", color(0, (i + 3) * 8)]),
        ["second", color(1, 8)],
      ],
    },
  });
  const ctx = { doc: 1, path: `/p/a.${language}`, language, uiMode: null, readOnly: false };
  const lines = [Array(8).fill("#112233").join(" "), "#445566 #778899"];
  const view = new EditorView({
    state: EditorState.create({
      doc: lines.map((line) => (language === "html" ? `<div style="color: ${line}"></div>` : line)).join("\n"),
      extensions: [html(), colorPreviewGutter(ctx), pluginColorPreview(ctx)],
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  const pluginRows = [...view.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement")].filter((row) =>
    row.querySelector("button"),
  );
  expect(pluginRows.map((row) => row.querySelectorAll("button").length)).toEqual(language === "text" ? [4, 2] : [2]);
  expect(view.dom.querySelectorAll(".cm-openidea-gutter-colors span[title]")).toHaveLength(language === "text" ? 0 : 6);
});
it.each(["Apply", "Escape"])(
  "uses plugin presentations to replace the reported range only on commit (%s)",
  async (dismissal) => {
    vi.useFakeTimers();
    ipc.pluginLanguageVisuals.mockResolvedValue({
      status: "ok",
      data: {
        version: 1,
        injections: [],
        gutterActions: [],
        colors: [
          [
            "p",
            { range: { start: { line: 0, col: 1 }, end: { line: 0, col: 2 } }, red: 1, green: 0, blue: 0, alpha: 1 },
          ],
        ],
      },
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "xyz",
        extensions: pluginColorPreview({ doc: 1, path: "/p/a", language: "text", uiMode: null, readOnly: false }),
      }),
      parent: document.body,
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(300);
    const swatch = view.dom.querySelector<HTMLButtonElement>("button")!;
    await act(async () => swatch.click());
    const picker = document.querySelector<HTMLInputElement>('input[aria-label="Hexadecimal"]')!;
    await act(async () => fireEvent.change(picker, { target: { value: "00FF0080" } }));
    await act(async () => {
      if (dismissal === "Apply") fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      else fireEvent.keyDown(document, { key: "Escape" });
    });
    await vi.advanceTimersByTimeAsync(0);
    if (dismissal === "Escape") {
      expect(view.state.doc.toString()).toBe("xyz");
      expect(ipc.pluginColorPresentations).not.toHaveBeenCalled();
      return;
    }
    expect(view.state.doc.toString()).toBe("xredz");
    expect(ipc.pluginColorPresentations).toHaveBeenCalledWith(
      1,
      "p",
      expect.objectContaining({ red: 0, green: 1, blue: 0, alpha: 128 / 255 }),
    );
  },
);

it("keeps plugin swatches while typing outside their range", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValue({
    status: "ok",
    data: {
      version: 1,
      injections: [],
      gutterActions: [],
      colors: [
        ["p", { range: { start: { line: 1, col: 1 }, end: { line: 1, col: 2 } }, red: 1, green: 0, blue: 0, alpha: 1 }],
      ],
    },
  });
  const view = new EditorView({
    state: EditorState.create({
      doc: "abc\nxyz",
      extensions: pluginColorPreview({ doc: 1, path: "/p/a", language: "text", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  ipc.pluginLanguageVisuals.mockReturnValue(new Promise(() => {}));
  view.dispatch({ changes: { from: 0, insert: "q" } });
  expect(view.dom.querySelectorAll('button[data-color-source^="plugin:"]')).toHaveLength(1);
  view.dispatch({ changes: { from: 5, to: 6, insert: "Y" } });
  expect(view.dom.querySelectorAll('button[data-color-source^="plugin:"]')).toHaveLength(0);
});
