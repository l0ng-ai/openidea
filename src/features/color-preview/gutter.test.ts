import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, screen } from "@testing-library/react";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo, undoDepth } from "@codemirror/commands";
import { vue } from "@codemirror/lang-vue";
import { html } from "@codemirror/lang-html";
import { syntaxTreeAvailable } from "@codemirror/language";
import { jinjaHtml } from "@/editor/core/cm/jinja";
import { localAppearanceField, setLocalAppearance } from "@/editor/core/cm/localAppearance";
import { colorPreviewGutter } from "./gutter";
import { disposeColorPicker } from "./ColorPicker";

const ipc = vi.hoisted(() => ({
  webCssVariables: vi.fn(),
  isTauri: vi.fn(() => false),
}));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock("@/editor/lsp/navigation", async (original) => ({
  ...(await original<typeof import("@/editor/lsp/navigation")>()),
  navigateTo: nav.navigateTo,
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
  disposeColorPicker();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  ipc.isTauri.mockReturnValue(false);
  localStorage.removeItem("openidea.colorPicker.recent.v1");
});

async function openPicker(doc = "color: #112233;", path = "/p/a.css", language = "css") {
  view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [history(), colorPreviewGutter({ doc: 1, path, language, uiMode: null, readOnly: false })],
    }),
    parent: document.body,
  });
  const swatch = view.dom.querySelector(".cm-openidea-gutter-colors .cm-gutterElement span[title]")!;
  await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));
  return view;
}

const changeHex = async (value: string) =>
  act(async () => fireEvent.change(screen.getByRole("textbox", { name: "Hexadecimal" }), { target: { value } }));

it("discards the preview on Escape and leaves other edits in the document and undo history", async () => {
  const view = await openPicker();
  await changeHex("445566");
  expect(view.contentDOM.textContent).toContain("#445566");
  expect(view.state.doc.toString()).toBe("color: #112233;");
  view.dispatch({ changes: { from: 0, insert: "/* note */ " }, userEvent: "input.type" });
  expect(view.contentDOM.textContent).toContain("#445566");
  await act(async () => fireEvent.keyDown(document, { key: "Escape" }));
  expect(view.state.doc.toString()).toBe("/* note */ color: #112233;");
  expect(undoDepth(view.state)).toBe(1);
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe("color: #112233;");
  expect(localStorage.getItem("openidea.colorPicker.recent.v1")).toBeNull();
});

it.each([
  { dismissal: "Apply", dismiss: () => fireEvent.click(screen.getByRole("button", { name: "Apply" })), commit: true },
  { dismissal: "outside click", dismiss: () => fireEvent.pointerDown(document.body), commit: true },
  {
    dismissal: "Cancel",
    dismiss: () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })),
    commit: false,
  },
  { dismissal: "scroll", dismiss: (view: EditorView) => fireEvent.scroll(view.scrollDOM), commit: false },
])("$dismissal closes the picker and preserves independent edits", async ({ dismiss, commit }) => {
  const view = await openPicker();
  view.dispatch({ changes: { from: 0, insert: "/* note */ " }, userEvent: "input.type" });
  await changeHex("aabbcc");
  await changeHex("445566");
  expect(view.contentDOM.textContent).toContain("#445566");
  await act(async () => dismiss(view));
  expect(screen.queryByRole("dialog", { name: "Color picker" })).not.toBeInTheDocument();
  expect(view.state.doc.toString()).toBe(`/* note */ color: ${commit ? "#445566" : "#112233"};`);
  expect(undoDepth(view.state)).toBe(commit ? 2 : 1);
  if (commit) {
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("/* note */ color: #112233;");
  }
});

it("keeps the alpha of an Android color first when another color is picked", async () => {
  const view = await openPicker('val c = Color.parseColor("#80FF0000")', "/p/Theme.kt", "kotlin");
  expect(screen.getByRole("textbox", { name: "Hexadecimal" })).toHaveValue("FF000080");
  await changeHex("0000FF80");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  expect(view.state.doc.toString()).toBe('val c = Color.parseColor("#800000FF")');
});

it("discards a preview whose color was changed by another edit", async () => {
  const view = await openPicker();
  await changeHex("445566");
  view.dispatch({ changes: { from: 7, to: 14, insert: "#aabbcc" }, userEvent: "input.type" });
  expect(view.contentDOM.textContent).toContain("#aabbcc");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  expect(view.state.doc.toString()).toBe("color: #aabbcc;");
  expect(undoDepth(view.state)).toBe(1);
});

it("samples a screen color and offers it again as a recent color", async () => {
  vi.stubGlobal(
    "EyeDropper",
    class {
      async open() {
        return { sRGBHex: "#4c78ce" };
      }
    },
  );
  view = new EditorView({
    state: EditorState.create({
      doc: "color: #abcdef;",
      extensions: colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  const open = async () => {
    const swatch = view!.dom.querySelector(".cm-openidea-gutter-colors .cm-gutterElement span[title]")!;
    await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));
  };
  await open();
  await act(async () => fireEvent.click(document.querySelector('button[aria-label="Pick screen color"]')!));
  expect(view.contentDOM.textContent).toContain("#4c78ce");

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  expect(view.state.doc.toString()).toBe("color: #4c78ce;");
  expect(JSON.parse(localStorage.getItem("openidea.colorPicker.recent.v1")!)).toEqual(["#4c78ceff"]);

  await open();
  expect(document.querySelector('button[aria-label="Recent color #4C78CEFF"]')).not.toBeNull();
  await act(async () =>
    fireEvent.change(document.querySelector('input[aria-label="Hexadecimal"]')!, { target: { value: "FF0000" } }),
  );
  await act(async () => fireEvent.click(document.querySelector('button[aria-label="Recent color #4C78CEFF"]')!));
  expect(view.state.doc.toString()).toBe("color: #4c78ce;");
});

it("ignores color-like Vue template text while previewing embedded styles", async () => {
  view = new EditorView({
    state: EditorState.create({
      doc: '<template>\n<h1>Issue #1811: ConfigProvider z-index</h1>\n<div style="color: #abc">Text</div>\n</template>\n<style>\nh1 { color: #ff0080; }\n</style>',
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  // Shown once the background parse reaches the styles (it may finish after the editor opened).
  await vi.waitFor(() => {
    const swatches = [...view!.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement span[title]")];
    expect(swatches.map((swatch) => swatch.getAttribute("title"))).toEqual(["#abc", "#ff0080"]);
  });
});

it("shows a markup file's style colors once a parse that outlasted opening the editor finishes", async () => {
  const styles = Array.from({ length: 4000 }, (_, i) => `.c${i} { margin: ${i}px; }`).join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: `<style>\n${styles}\n.last { color: #ff0080; }\n</style>`,
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  view.scrollDOM.style.height = "100px";
  view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.length) });
  // The parse runs in idle time, which a busy machine gives out slowly.
  await vi.waitFor(
    () => expect(view!.dom.querySelector('.cm-openidea-gutter-colors span[title="#ff0080"]')).not.toBeNull(),
    { timeout: 10_000 },
  );
});

it("ignores color-like HTML text while previewing inline styles", () => {
  view = new EditorView({
    state: EditorState.create({
      doc: '<h1>Issue #1811: ConfigProvider z-index</h1>\n<div style="color: #abc">Text</div>',
      extensions: [
        html(),
        colorPreviewGutter({ doc: 1, path: "/p/a.html", language: "html", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  const swatches = [...view.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement span[title]")];
  expect(swatches.map((swatch) => swatch.getAttribute("title"))).toEqual(["#abc"]);
});

it("previews named colors in HTML styles and quoted colors in embedded scripts by code rules", () => {
  const swatchTitles = (doc: string, language: "html" | "vue") => {
    view?.destroy();
    view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          language === "html" ? html() : vue(),
          colorPreviewGutter({ doc: 1, path: `/p/a.${language}`, language, uiMode: null, readOnly: false }),
        ],
      }),
      parent: document.body,
    });
    return [...view.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement span[title]")].map((swatch) =>
      swatch.getAttribute("title"),
    );
  };
  expect(
    swatchTitles(
      [
        "<style>",
        "h1 { color: white; }",
        "</style>",
        "<script>",
        '  const data = [{ "name": "aliceblue", "code": "#f0f8ff" }];',
        "  // see #123 and #add",
        "  class A { #fab = 1; f() { return this.#fab; } }",
        "  const c = cond ? a : red;",
        "  const d = { color: red };",
        "</script>",
        '<div style="background: red;color:blue;"></div>',
        "<p onclick=\"paint('#abc')\">red: blue</p>",
      ].join("\n"),
      "html",
    ),
  ).toEqual(["white", "#f0f8ff", "red", "blue", "#abc"]);
  expect(
    swatchTitles(
      '<script setup>\nconst accent = "#1b766c";\n</script>\n<template><b style="color: red">x</b></template>',
      "vue",
    ),
  ).toEqual(["#1b766c", "red"]);
});

it("updates a CSS literal from alpha and hex fields and ignores invalid input", async () => {
  view = new EditorView({
    state: EditorState.create({
      doc: "color: #abcdef;",
      extensions: colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  const swatch = view.dom.querySelector(".cm-openidea-gutter-colors .cm-gutterElement span[title]")!;
  await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));

  const field = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
  await act(async () => fireEvent.change(field("Alpha percent"), { target: { value: "50" } }));
  expect(view.contentDOM.textContent).toContain("#abcdef80");
  expect(field("Hexadecimal").value).toBe("ABCDEF80");

  await act(async () => fireEvent.change(field("Hexadecimal"), { target: { value: "00FF0080" } }));
  expect(view.contentDOM.textContent).toContain("#00ff0080");
  expect(field("Green").value).toBe("255");

  await act(async () => fireEvent.change(field("Red"), { target: { value: "256" } }));
  expect(view.contentDOM.textContent).toContain("#00ff0080");
  expect(view.state.doc.toString()).toBe("color: #abcdef;");
  expect(field("Red").getAttribute("aria-invalid")).toBe("true");
});

it("edits a Java int color through the picker in its 0x form", async () => {
  view = new EditorView({
    state: EditorState.create({
      doc: "Color c = new Color(0xFF00FF);",
      extensions: colorPreviewGutter({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  const swatch = view.dom.querySelector(".cm-openidea-gutter-colors .cm-gutterElement span[title]")!;
  expect(swatch.getAttribute("title")).toBe("0xFF00FF");
  await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));
  expect(screen.getByRole("textbox", { name: "Hexadecimal" })).toHaveValue("FF00FFFF");
  await changeHex("123456");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  expect(view.state.doc.toString()).toBe("Color c = new Color(0x123456);");
});

const variable = (name: string, value: string, line = 0) => ({
  name,
  value,
  location: { path: "/p/tokens.css", range: { start: { line, col: 2 }, end: { line, col: name.length + 2 } } },
});
const titles = (v: EditorView) =>
  [...v.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement span[title]")].map((s) =>
    s.getAttribute("title"),
  );

it("resolves var() usages to project colors with one swatch per fallback member", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { supports: (_p: string, value: string) => /^#/.test(value) });
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({
    status: "ok",
    data: [variable("--surface", "#112233"), variable("--accent", "#abcdef")],
  });
  view = new EditorView({
    state: EditorState.create({
      doc: ".a {\n  background: var(--surface);\n  color: var(--missing, var(--accent));\n}",
      extensions: [colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false })],
    }),
    parent: document.body,
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(ipc.webCssVariables).toHaveBeenCalledWith(1);
  expect(titles(view!)).toEqual(["var(--surface) = #112233", "var(--accent) = #abcdef"]);
  // Editing a declaration refreshes the usages after the debounced refetch:
  ipc.webCssVariables.mockResolvedValue({ status: "ok", data: [variable("--surface", "#445566")] });
  view!.dispatch({ changes: { from: 0, insert: " " }, userEvent: "input.type" });
  await vi.advanceTimersByTimeAsync(300);
  expect(titles(view!)).toEqual(["var(--surface) = #445566"]);
});

it("keeps the picker on literals next to resolved variables", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { supports: (_p: string, value: string) => /^#/.test(value) });
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({ status: "ok", data: [variable("--surface", "#112233")] });
  view = new EditorView({
    state: EditorState.create({
      doc: "color: #eeeeee;\nborder-color: var(--surface);",
      extensions: colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(titles(view!)).toEqual(["#eeeeee", "var(--surface) = #112233"]);
  const literal = view!.dom.querySelector('.cm-openidea-gutter-colors .cm-gutterElement span[title="#eeeeee"]')!;
  await act(async () => fireEvent.mouseDown(literal, { button: 0 }));
  expect(screen.getByRole("dialog", { name: "Color picker" })).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Hexadecimal" })).toHaveValue("EEEEEEFF");
});

it("fills a color function with var() inside from the project's values, never the IDE's own", async () => {
  vi.useFakeTimers();
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({ status: "ok", data: [variable("--accent", "#ff0000")] });
  view = new EditorView({
    state: EditorState.create({
      doc: [
        "a { color: color-mix(in srgb, var(--accent) 50%, blue); }",
        "b { color: color-mix(in srgb, var(--border) 50%, blue); }",
      ].join("\n"),
      extensions: colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(titles(view!)).toEqual([
    "color-mix(in srgb, var(--accent) 50%, blue) = color-mix(in srgb, #ff0000 50%, blue)",
  ]);
});

it("opens the declaration of a resolved variable on click instead of a picker, also in read-only editors", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("CSS", { supports: (_p: string, value: string) => /^#/.test(value) });
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({
    status: "ok",
    data: [variable("--surface", "#112233", 4), variable("--ref", "var(--surface)", 9)],
  });
  view = new EditorView({
    state: EditorState.create({
      doc: "color: var(--missing, var(--ref));",
      extensions: [
        EditorState.readOnly.of(true),
        colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: true }),
      ],
    }),
    parent: document.body,
  });
  await vi.advanceTimersByTimeAsync(300);
  const swatch = view!.dom.querySelector('.cm-openidea-gutter-colors span[title="var(--ref) = #112233"]')!;
  expect(swatch).toHaveClass(/editable/);
  await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));
  expect(screen.queryByRole("dialog", { name: "Color picker" })).not.toBeInTheDocument();
  // The variable written at the usage, not the end of its chain:
  expect(nav.navigateTo).toHaveBeenCalledWith(variable("--ref", "", 9).location);
});

it("opens neither a picker nor a declaration from a color function with var() inside", async () => {
  vi.useFakeTimers();
  ipc.isTauri.mockReturnValue(true);
  ipc.webCssVariables.mockResolvedValue({ status: "ok", data: [variable("--accent", "#ff0000")] });
  view = new EditorView({
    state: EditorState.create({
      doc: "a { color: color-mix(in srgb, var(--accent) 50%, blue); }",
      extensions: colorPreviewGutter({ doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  await vi.advanceTimersByTimeAsync(300);
  const swatch = view!.dom.querySelector(".cm-openidea-gutter-colors .cm-gutterElement span[title]")!;
  await act(async () => fireEvent.mouseDown(swatch, { button: 0 }));
  expect(nav.navigateTo).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog", { name: "Color picker" })).not.toBeInTheDocument();
});

/** Stops the clock the parse budget reads: a slow machine can't run out of it while the editor opens. */
const stopClock = () => vi.spyOn(Date, "now").mockReturnValue(Date.now());

/** The swatches of width the gutter keeps (its hidden spacer). */
const keptSwatches = (view: EditorView) =>
  view.dom.querySelectorAll('.cm-openidea-gutter-colors .cm-gutterElement[style*="hidden"] span > span').length;

const longTemplate = (lines: number) =>
  `<template>\n  <div>\n${Array.from({ length: lines }, (_, i) => `    <p>Line ${i}</p>`).join("\n")}\n  </div>\n</template>`;

it("keeps room for a Vue style block below a long template from the start (#10012)", async () => {
  const clock = stopClock();
  view = new EditorView({
    state: EditorState.create({
      doc: `${longTemplate(1000)}\n\n<style scoped>\n.demo {\n  color: #409eff;\n}\n</style>`,
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(view.dom.querySelector('.cm-openidea-gutter-colors span[title="#409eff"]')).toBeNull();
  expect(keptSwatches(view)).toBe(1);
  clock.mockRestore();
  // Nor does it widen when the background parse would have reached the style block (#9019).
  await new Promise((r) => setTimeout(r, 500));
  expect(keptSwatches(view)).toBe(1);
});

it("keeps room for a style attribute's colors below the visible lines (#10012)", () => {
  stopClock();
  const lines = Array.from({ length: 1000 }, (_, i) => `<p>Line ${i}</p>`).join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: `${lines}\n<div style="color: #abc; background: #fff">x</div>`,
      extensions: [
        html(),
        colorPreviewGutter({ doc: 1, path: "/p/a.html", language: "html", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(keptSwatches(view)).toBe(2);
});

it.each([["an uppercase style element", "<STYLE>\n.a { color: #abc; }\n</STYLE>"]])(
  "keeps room for the colors of %s below the visible lines (#10012)",
  (_name, styled) => {
    stopClock();
    const lines = Array.from({ length: 1000 }, (_, i) => `<p>Line ${i}</p>`).join("\n");
    view = new EditorView({
      state: EditorState.create({
        doc: `${lines}\n${styled}`,
        extensions: [
          html(),
          colorPreviewGutter({ doc: 1, path: "/p/a.html", language: "html", uiMode: null, readOnly: false }),
        ],
      }),
      parent: document.body,
    });
    expect(keptSwatches(view)).toBe(1);
  },
);

it("keeps room for a style attribute's colors on its later lines (#10012)", () => {
  stopClock();
  const lines = Array.from({ length: 1000 }, (_, i) => `<p>Line ${i}</p>`).join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: `${lines}\n<div style="display: block;\n  color: #abc; background: #fff">x</div>`,
      extensions: [
        html(),
        colorPreviewGutter({ doc: 1, path: "/p/a.html", language: "html", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(keptSwatches(view)).toBe(2);
});

it("keeps room for the colors of a Jinja template's style block below the visible lines (#10012)", () => {
  stopClock();
  const lines = Array.from({ length: 1000 }, (_, i) => `<p>{{ line${i} }}</p>`).join("\n");
  view = new EditorView({
    state: EditorState.create({
      doc: `${lines}\n<style>\n.a { color: #abc; background: #fff; }\n</style>`,
      extensions: [
        jinjaHtml(),
        colorPreviewGutter({ doc: 1, path: "/p/a.html.j2", language: "jinja-html", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(keptSwatches(view)).toBe(2);
});

it("doesn't parse a markup file without styles up front (#10012)", () => {
  view = new EditorView({
    state: EditorState.create({
      doc: `${longTemplate(3000)}\n<div data-style="compact"></div>\n<style-card></style-card>\n<p>Choose your style\ncarefully</p>\n<script setup>\nconst c = "#409eff";\nconst style = c;\n</script>`,
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
  expect(keptSwatches(view)).toBe(0);
});

it("parses a markup file up front only once its colors are shown (#10012)", () => {
  stopClock();
  view = new EditorView({
    state: EditorState.create({
      doc: `${longTemplate(1000)}\n<style>\n.a { color: #409eff; }\n</style>`,
      extensions: [
        localAppearanceField.init(() => ({ gutterIcons: false })),
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
  view.dispatch({ effects: setLocalAppearance.of(null) });
  expect(keptSwatches(view)).toBe(1);
});

it("doesn't parse an XML file up front (#10012)", () => {
  view = new EditorView({
    state: EditorState.create({
      doc: `<Styles>\n${Array.from({ length: 1000 }, (_, i) => `  <Style x:Key="S${i}"><Setter Value="#3F51B5"/></Style>`).join("\n")}\n</Styles>`,
      // Any markup parser: XML documents are skipped by their language.
      extensions: [
        html(),
        colorPreviewGutter({ doc: 1, path: "/p/a.xaml", language: "xml", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
});

it("keeps counting the visible lines only in a very large markup file (#10012)", () => {
  view = new EditorView({
    state: EditorState.create({
      doc: `${longTemplate(6000)}\n<style>\n.a { color: #409eff; }\n</style>`,
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(view.state.doc.length).toBeGreaterThan(100_000);
  expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
  expect(keptSwatches(view)).toBe(0);
});

it("keeps counting the visible lines only when the up-front parse runs out of time (#10012)", () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => (now += 50));
  view = new EditorView({
    state: EditorState.create({
      doc: `${longTemplate(1000)}\n<style>\n.a { color: #409eff; }\n</style>`,
      extensions: [
        vue(),
        colorPreviewGutter({ doc: 1, path: "/p/a.vue", language: "vue", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(false);
  expect(keptSwatches(view)).toBe(0);
});

it("counts the whole document again once its parser loads (#10012)", () => {
  stopClock();
  const lines = Array.from({ length: 300 }, (_, i) => `<p>Line ${i}</p>`).join("\n");
  const parser = new Compartment();
  view = new EditorView({
    state: EditorState.create({
      doc: `${lines}\n<style>\n.a { color: #409eff; }\n</style>`,
      extensions: [
        parser.of([]),
        colorPreviewGutter({ doc: 1, path: "/p/a.html", language: "html", uiMode: null, readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  expect(keptSwatches(view)).toBe(0);
  view.dispatch({ effects: parser.reconfigure(html()) });
  expect(keptSwatches(view)).toBe(1);
});
