import { afterEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { vue } from "@codemirror/lang-vue";
import { syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen } from "@testing-library/react";
import type { DocumentColor } from "@/platform/ipc";
const ipc = vi.hoisted(() => ({
  lspDocumentColors: vi.fn(),
  lspColorPresentations: vi.fn(),
  pluginLanguageVisuals: vi.fn(),
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: ipc,
}));
const menu = vi.hoisted(() => vi.fn());
vi.mock("@/ui", async (original) => ({ ...(await original<typeof import("@/ui")>()), showContextMenu: menu }));
// The production budget is a time limit; a loaded test machine can exceed it on a long Vue file.
vi.mock("./gutter", async (original) => {
  const { ensureSyntaxTree } = await import("@codemirror/language");
  return {
    ...(await original<typeof import("./gutter")>()),
    parseUpTo: (state: EditorState, pos: number) => void ensureSyntaxTree(state, pos, 10_000),
  };
});
const { lspColorPreview, serverOnlyColors } = await import("./lspColors");
const { disposeColorPicker } = await import("./ColorPicker");
const { mapColors } = await import("./providerSwatch");
const { colorPreviewGutter } = await import("./gutter");
const { pluginColorPreview } = await import("./pluginColors");
const { useProject } = await import("@/platform/project");
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  disposeColorPicker();
  useProject.setState({ settings: null });
  vi.useRealTimers();
  vi.clearAllMocks();
});

const color = (line: number, start: number, end: number, rgb: [number, number, number]): DocumentColor => ({
  range: { start: { line, col: start }, end: { line, col: end } },
  red: rgb[0],
  green: rgb[1],
  blue: rgb[2],
  alpha: 1,
  server: 7,
  resource: false,
});
const CSS = "a { color: #ff0000; }\n.b { @apply bg-red-500; }";
const literal = color(0, 11, 18, [1, 0, 0]);
const tailwind = color(1, 12, 22, [0.937, 0.267, 0.267]);

function open(doc: string, language: string) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: lspColorPreview({ doc: 1, path: "/p/a.css", language, uiMode: null, readOnly: false }),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const swatches = (view: EditorView) => [
  ...view.dom.querySelectorAll<HTMLButtonElement>('button[data-color-source^="lsp:"]'),
];

it("shares the four gutter slots with server colors on literals and shows the others in the text", async () => {
  vi.useFakeTimers();
  ipc.pluginLanguageVisuals.mockResolvedValue({
    status: "ok",
    data: { version: 1, injections: [], gutterActions: [], colors: [["p", color(1, 8, 10, [1, 0, 0])]] },
  });
  ipc.lspDocumentColors.mockResolvedValue({
    status: "ok",
    data: [
      ...Array.from({ length: 5 }, (_, i) => color(0, i * 8, i * 8 + 7, [1, 0, 0])),
      ...Array.from({ length: 5 }, (_, i) => color(1, 11 + i * 3, 13 + i * 3, [1, 0, 0])),
      ...Array.from({ length: 5 }, (_, i) => color(2, i * 3, i * 3 + 2, [1, 0, 0])),
    ],
  });
  const ctx = { doc: 1, path: "/p/a.css", language: "css", uiMode: null, readOnly: false };
  const view = new EditorView({
    state: EditorState.create({
      doc: `${Array(5).fill("#112233").join(" ")}\n#112233 p0 p1 p2 p3 p4 p5\np0 p1 p2 p3 p4`,
      extensions: [colorPreviewGutter(ctx), pluginColorPreview(ctx), lspColorPreview(ctx)],
    }),
    parent: document.body,
  });
  views.push(view);
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelectorAll(".cm-openidea-gutter-colors span[title]")).toHaveLength(5);
  expect(view.dom.querySelectorAll('button[data-color-source^="plugin:"]')).toHaveLength(1);
  expect(view.dom.querySelectorAll(".cm-gutter.cm-openidea-gutter-colors")).toHaveLength(1);
  const rows = [...view.dom.querySelectorAll(".cm-openidea-gutter-colors .cm-gutterElement")].filter((row) =>
    row.querySelector("[title]"),
  );
  // Line 1: its literals (built-in and server); line 2: a literal and the plugin color. The server
  // colors on `p0`…`p4` aren't literals: they are swatches in the text, as WebStorm shows Tailwind
  // classes' colors.
  expect(rows.map((row) => row.querySelectorAll("[title]").length)).toEqual([4, 2]);
  const inline = view.contentDOM.querySelectorAll('button[data-color-source^="lsp:"]');
  expect(inline).toHaveLength(10);
  expect(view.contentDOM.querySelectorAll(".cm-line")[2]!.firstElementChild).toBe(inline[5]);
  const serverSwatch = inline[0]! as HTMLButtonElement;
  await act(async () => fireEvent.mouseDown(serverSwatch, { button: 0 }));
  expect(screen.queryByRole("dialog", { name: "Color picker" })).not.toBeInTheDocument();
  await act(async () => fireEvent.click(serverSwatch));
  expect(screen.getByRole("dialog", { name: "Color picker" })).toBeInTheDocument();
});

it("drops server colors the built-in literal preview already shows at the same range", () => {
  const state = EditorState.create({ doc: CSS });
  expect(serverOnlyColors(state, "css", [literal, tailwind])).toEqual([tailwind]);
  // Outside style sheets a bare hex value is no literal, so the server's swatch stays.
  expect(serverOnlyColors(state, "javascript", [literal, tailwind])).toEqual([literal, tailwind]);
  // A literal inside a larger server range (`text-[#f00]`) is not the same color.
  const wider = color(0, 10, 18, [1, 0, 0]);
  expect(serverOnlyColors(state, "css", [wider])).toEqual([wider]);
  // Two servers reporting one range show one swatch.
  expect(serverOnlyColors(state, "css", [tailwind, { ...tailwind, server: 8 }])).toEqual([tailwind]);
});

it("drops a server color on a style literal of a Vue file the parser hasn't reached yet", () => {
  // A long template: the initial parse stops well before the style block (#9019).
  const template = Array.from(
    { length: 1500 },
    (_, i) => `    <div class="row-${i}"><span>{{ item${i} }}</span></div>`,
  );
  const doc = [
    "<template>",
    "  <section>",
    ...template,
    "  </section>",
    "</template>",
    "<style>",
    ".b { background: #ffffff; }",
    "</style>",
  ].join("\n");
  const state = EditorState.create({ doc, extensions: vue() });
  const line = state.doc.lines - 2;
  // Precondition: the tree doesn't cover the style rule yet.
  expect(syntaxTree(state).length).toBeLessThan(state.doc.line(line + 1).from);
  const white = color(line, 17, 24, [1, 1, 1]);
  expect(serverOnlyColors(state, "vue", [white])).toEqual([]);
});

it("drops server colors on every literal the gutter shows on a line", () => {
  const state = EditorState.create({ doc: "a { color: #ff0000; background: #00ff00; border: 1px solid #0000ff; }" });
  const second = color(0, 32, 39, [0, 1, 0]);
  const third = color(0, 59, 66, [0, 0, 1]);
  expect(serverOnlyColors(state, "css", [literal, second, third])).toEqual([]);
});

it("shows a Tailwind class's color in the text and a CSS value's in the gutter", async () => {
  vi.useFakeTimers();
  const second = color(0, 0, 1, [0, 0, 1]);
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [literal, tailwind, second] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  const inline = view.contentDOM.querySelectorAll<HTMLButtonElement>('button[data-color-source^="lsp:"]');
  expect([...inline].map((b) => [view.posAtDOM(b), b.title])).toEqual([
    [0, "rgba(0, 0, 255, 1)"],
    [view.state.doc.line(2).from + 12, "rgba(239, 68, 68, 1)"],
  ]);
  expect(view.dom.querySelectorAll('.cm-gutters button[data-color-source^="lsp:"]')).toHaveLength(0);
});

it("keeps valid swatches when a server reports a range outside the document", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [color(2, 0, 6, [0, 1, 0]), tailwind] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  expect(swatches(view).map((swatch) => swatch.title)).toEqual(["rgba(239, 68, 68, 1)"]);
});

it("shows a swatch per server color and writes the server's presentation on commit", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [literal, tailwind] });
  ipc.lspColorPresentations.mockResolvedValue({
    status: "ok",
    data: [{ label: "bg-[#00ff00]", edits: [{ range: tailwind.range, new_text: "bg-[#00ff00]" }] }],
  });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  expect(ipc.lspDocumentColors).toHaveBeenCalledWith(1);
  const [swatch, ...rest] = swatches(view);
  expect(rest).toHaveLength(0);
  expect(swatch!.title).toBe("rgba(239, 68, 68, 1)");
  await act(async () => swatch!.click());
  const hex = document.querySelector<HTMLInputElement>('input[aria-label="Hexadecimal"]')!;
  await act(async () => fireEvent.change(hex, { target: { value: "00FF00" } }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  await vi.advanceTimersByTimeAsync(0);
  expect(ipc.lspColorPresentations).toHaveBeenCalledWith(
    1,
    expect.objectContaining({ range: tailwind.range, red: 0, green: 1, blue: 0, alpha: 1, server: 7 }),
  );
  expect(view.state.doc.line(2).text).toBe(".b { @apply bg-[#00ff00]; }");
});

it("shows a resource's color in the gutter, with no picker", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [{ ...tailwind, resource: true }] });
  const view = open(CSS, "xml");
  await vi.advanceTimersByTimeAsync(300);
  const swatch = view.dom.querySelector<HTMLElement>('.cm-gutters [data-color-source^="lsp:"]')!;
  expect(swatch.getAttribute("role")).toBe("img");
  await act(async () => swatch.click());
  expect(document.querySelector('input[aria-label="Hexadecimal"]')).toBeNull();
});

it("takes colors in any order", async () => {
  vi.useFakeTimers();
  const second = { ...color(1, 0, 2, [1, 0, 0]), resource: true };
  const first = { ...color(0, 0, 1, [0, 1, 0]), resource: true };
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [second, first] });
  const view = open(CSS, "xml");
  await vi.advanceTimersByTimeAsync(300);
  expect(view.dom.querySelectorAll('.cm-gutters [data-color-source^="lsp:"]')).toHaveLength(2);
});

it("offers a choice when the server presents a color several ways", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [tailwind] });
  ipc.lspColorPresentations.mockResolvedValue({
    status: "ok",
    data: ["#00ff00", "rgb(0, 255, 0)"].map((label) => ({
      label,
      edits: [{ range: tailwind.range, new_text: label }],
    })),
  });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  await act(async () => swatches(view)[0]!.click());
  const hex = document.querySelector<HTMLInputElement>('input[aria-label="Hexadecimal"]')!;
  await act(async () => fireEvent.change(hex, { target: { value: "00FF00" } }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  await vi.advanceTimersByTimeAsync(0);
  expect(view.state.doc.toString()).toBe(CSS);
  const items = menu.mock.calls[0]![1] as { label: string; run: () => void }[];
  expect(items.map((i) => i.label)).toEqual(["#00ff00", "rgb(0, 255, 0)"]);
  items[1]!.run();
  expect(view.state.doc.line(2).text).toBe(".b { @apply rgb(0, 255, 0); }");
});

it("says so when the server can't write the picked color", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [tailwind] });
  ipc.lspColorPresentations.mockResolvedValue({ status: "ok", data: [] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  await act(async () => swatches(view)[0]!.click());
  const hex = document.querySelector<HTMLInputElement>('input[aria-label="Hexadecimal"]')!;
  await act(async () => fireEvent.change(hex, { target: { value: "00FF00" } }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
  await vi.advanceTimersByTimeAsync(0);
  expect(view.state.doc.toString()).toBe(CSS);
  expect(view.dom.querySelector(".cm-lsp-hint")?.textContent).toBe("This color can't be changed with the picker");
});

it("asks nothing while color gutter icons are off and drops stale answers", async () => {
  vi.useFakeTimers();
  useProject.setState({ settings: { editor: { gutterIconsDisabled: ["colors"] } } as never });
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [tailwind] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  expect(ipc.lspDocumentColors).not.toHaveBeenCalled();

  useProject.setState({ settings: null });
  let answer!: (v: unknown) => void;
  ipc.lspDocumentColors.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await vi.advanceTimersByTimeAsync(300);
  expect(ipc.lspDocumentColors).toHaveBeenCalledTimes(1);
  view.dispatch({ changes: { from: 0, insert: " " } });
  answer({ status: "ok", data: [tailwind] });
  await vi.advanceTimersByTimeAsync(0);
  expect(swatches(view)).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(300);
  expect(swatches(view)).toHaveLength(1);
});

it("keeps swatches while typing elsewhere so the gutter doesn't collapse until the server answers", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [tailwind] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  expect(swatches(view)).toHaveLength(1);
  ipc.lspDocumentColors.mockReturnValue(new Promise(() => {}));

  view.dispatch({ changes: { from: 2, insert: "x" } });
  expect(swatches(view)).toHaveLength(1);
  view.dispatch({ changes: { from: 0, insert: "\n" } });
  expect(swatches(view)).toHaveLength(1);
});

it("drops only the swatch whose color text is edited", async () => {
  vi.useFakeTimers();
  ipc.lspDocumentColors.mockResolvedValue({ status: "ok", data: [tailwind, color(0, 0, 1, [0, 0, 1])] });
  const view = open(CSS, "css");
  await vi.advanceTimersByTimeAsync(300);
  expect(swatches(view)).toHaveLength(2);
  ipc.lspDocumentColors.mockReturnValue(new Promise(() => {}));
  const at = view.state.doc.line(2).from + 20;
  view.dispatch({ changes: { from: at, insert: "0" } });
  expect(swatches(view).map((s) => s.title)).toEqual(["rgba(0, 0, 255, 1)"]);
});

it("moves colors through edits and drops the ones an edit touches", () => {
  const state = EditorState.create({ doc: CSS });
  const below = state.update({ changes: { from: 0, insert: "\n" } });
  expect(mapColors([tailwind], below)).toEqual([
    { ...tailwind, range: { start: { line: 2, col: 12 }, end: { line: 2, col: 22 } } },
  ]);
  const same = state.update({ changes: { from: state.doc.line(2).from, insert: "ab" } });
  expect(mapColors([tailwind], same)[0]!.range).toEqual({ start: { line: 1, col: 14 }, end: { line: 1, col: 24 } });
  const inside = state.update({ changes: { from: state.doc.line(2).from + 15, insert: "x" } });
  expect(mapColors([tailwind], inside)).toEqual([]);
  const after = state.update({ changes: { from: state.doc.line(2).from + 22, insert: "0" } });
  expect(mapColors([tailwind], after)).toEqual([]);
});
