import { afterEach, expect, it, vi } from "vitest";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { html } from "@codemirror/lang-html";
import { colorPreviewBackground } from "@/editor/core/cm/localAppearance";
import { prefsExtension } from "@/editor/core/cm/prefs";
import { validateEditorExtras } from "@/platform/editorSettings";
import { colorPreviewGutter } from "./gutter";
import { colorPreviewBackgrounds, textOn } from "./background";

const ipc = vi.hoisted(() => ({
  webCssVariables: vi.fn(),
  isTauri: vi.fn(() => false),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: ipc,
  isTauri: ipc.isTauri,
}));

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  vi.useRealTimers();
  vi.clearAllMocks();
  ipc.isTauri.mockReturnValue(false);
});

const toggle = new Compartment();

function open(doc: string, { on = true, language = "css", extra = [] as Extension[] } = {}) {
  const ctx = { doc: 1, path: `/p/a.${language}`, language, uiMode: null, readOnly: false };
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        extra,
        toggle.of(colorPreviewBackground.of(on)),
        colorPreviewGutter(ctx),
        colorPreviewBackgrounds(ctx),
      ],
    }),
    parent: document.body,
  });
  return view;
}

/** The painted values: their text, fill and the text color forced on them. */
const painted = (v: EditorView) =>
  [...v.contentDOM.querySelectorAll<HTMLElement>(".cm-openidea-colorBackground")].map((el) => ({
    text: el.textContent,
    background: el.style.getPropertyValue("--openidea-color-preview-bg"),
    textColor: el.classList.contains("cm-openidea-colorBackground-text")
      ? el.style.getPropertyValue("--openidea-color-preview-fg")
      : null,
  }));

it("paints nothing while the option is off", () => {
  expect(painted(open("color: #112233;", { on: false }))).toEqual([]);
});

it("paints each color value of a style sheet with its color, in black or white text", () => {
  const v = open("a { color: #112233; border: 1px solid #ffee00; }");
  expect(painted(v)).toEqual([
    { text: "#112233", background: "#112233", textColor: "#ffffff" },
    { text: "#ffee00", background: "#ffee00", textColor: "#000000" },
  ]);
});

it("keeps the theme's text color on a mostly transparent color", () => {
  const v = open("a { color: rgba(0, 0, 0, 0.2); background: rgba(0, 0, 0, 0.8); }");
  expect(painted(v).map((p) => [p.text, p.textColor])).toEqual([
    ["rgba(0, 0, 0, 0.2)", null],
    ["rgba(0, 0, 0, 0.8)", "#ffffff"],
  ]);
});

it("paints a var() usage with the color it resolves to across the project", async () => {
  vi.useFakeTimers();
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({
    status: "ok",
    data: [
      {
        name: "--surface",
        value: "#112233",
        location: { path: "/p/tokens.css", range: { start: { line: 0, col: 2 }, end: { line: 0, col: 11 } } },
      },
    ],
  });
  const v = open(".a {\n  background: var(--surface);\n  color: var(--missing);\n}");
  expect(painted(v)).toEqual([]);
  await vi.advanceTimersByTimeAsync(300);
  expect(painted(v)).toEqual([{ text: "var(--surface)", background: "#112233", textColor: "#ffffff" }]);
});

it("in HTML, paints colors inside a style only, as the gutter shows them", () => {
  const v = open("<p>#ff0000</p>\n<style>p { color: #00ff00; }</style>", { language: "html", extra: [html()] });
  expect(painted(v).map((p) => p.text)).toEqual(["#00ff00"]);
});

it("paints a whole var() call with the value it resolves to, not its fallbacks", async () => {
  vi.useFakeTimers();
  ipc.isTauri.mockReturnValue(true);
  const at = { path: "/p/tokens.css", range: { start: { line: 0, col: 2 }, end: { line: 0, col: 9 } } };
  ipc.webCssVariables.mockResolvedValue({
    status: "ok",
    data: [
      { name: "--accent", value: "#123456", location: at },
      { name: "--b", value: "#abcdef", location: at },
    ],
  });
  const v = open("a { color: var(--accent, #ffffff); border-color: var(--missing, var( --b )); }");
  await vi.advanceTimersByTimeAsync(300);
  expect(painted(v).map((p) => [p.text, p.background])).toEqual([
    ["var(--accent, #ffffff)", "#123456"],
    ["var( --b )", "#abcdef"],
  ]);
});

it.each(["scss", "sass", "less", "stylus", "postcss"])("paints colors in %s files", (language) => {
  expect(painted(open("a\n  color: #112233", { language })).map((p) => p.text)).toEqual(["#112233"]);
});

it("leaves colors outside style sheets unpainted, though the gutter shows them", () => {
  for (const [language, doc] of [
    ["typescript", 'const accent = "#ff0000";'],
    ["xml", '<color name="accent">#ff0000</color>'],
  ]) {
    const other = open(doc!, { language });
    expect(painted(other)).toEqual([]);
    other.destroy();
  }
  view = null;
  const v = open('<script>const c = "#ff0000";</script>\n<style>p { color: #00ff00; }</style>', {
    language: "html",
    extra: [html()],
  });
  expect(v.dom.querySelectorAll(".cm-openidea-gutter-colors span[title]")).toHaveLength(2);
  expect(painted(v).map((p) => p.text)).toEqual(["#00ff00"]);
});

it("follows the option when it is switched while the editor is open", () => {
  const v = open("color: #112233;", { on: false });
  v.dispatch({ effects: toggle.reconfigure(colorPreviewBackground.of(true)) });
  expect(painted(v).map((p) => p.text)).toEqual(["#112233"]);
  v.dispatch({ effects: toggle.reconfigure(colorPreviewBackground.of(false)) });
  expect(painted(v)).toEqual([]);
});

it("repaints an edited value", () => {
  const v = open("color: #112233;");
  v.dispatch({ changes: { from: 8, to: 14, insert: "eeeeee" } });
  expect(painted(v)).toEqual([{ text: "#eeeeee", background: "#eeeeee", textColor: "#000000" }]);
});

it("is turned on by the Appearance setting, which is off by default", () => {
  const facetOf = (appearance: Record<string, unknown>) =>
    EditorState.create({
      extensions: prefsExtension({
        prefs: validateEditorExtras({ appearance }),
        path: "/p/a.css",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
      }),
    }).facet(colorPreviewBackground);
  expect(facetOf({})).toBe(false);
  expect(facetOf({ colorPreviewBackground: true })).toBe(true);
});

it.each([
  ["#000000", "#ffffff"],
  ["#ffffff", "#000000"],
  ["#808080", "#000000"],
  ["#7f7f7f", "#ffffff"],
  ["transparent", null],
])("text on %s is %s", (fill, text) => {
  expect(textOn(fill)).toBe(text);
});

it.each([
  ["oklch(0.97 0.02 90)", [250, 245, 230, 255], "#000000"],
  ["color-mix(in oklab, navy 80%, white)", [40, 40, 120, 255], "#ffffff"],
  ["not-a-color(1)", [0, 0, 0, 0], null],
])("reads %s, which the computed style keeps in its own space, from a canvas pixel", (fill, pixel, text) => {
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillStyle: "",
    fillRect() {},
    getImageData: () => ({ data: Uint8ClampedArray.from(pixel) }),
  } as unknown as CanvasRenderingContext2D);
  expect(textOn(fill)).toBe(text);
  expect(getContext).toHaveBeenCalledWith("2d", { willReadFrequently: true });
  getContext.mockRestore();
});
