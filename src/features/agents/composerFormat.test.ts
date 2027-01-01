import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { referenceExtensions } from "./composerEditor";
import { formatExtensions } from "./composerFormat";
import { chipStyles } from "./ReferenceChip";

let view: EditorView;
const open = (doc: string, caret = doc.length) => {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: { anchor: caret },
      extensions: [referenceExtensions(), formatExtensions()],
    }),
  });
};
afterEach(() => view.destroy());

const shown = (cls: string | undefined) =>
  [...view.contentDOM.querySelectorAll(`.${CSS.escape(cls!)}`)].map((el) => el.textContent);
const type = (insert: string) => {
  const { head } = view.state.selection.main;
  view.dispatch({ changes: { from: head, insert }, selection: { anchor: head + insert.length }, userEvent: "input" });
};
const compose = (event: "compositionstart" | "compositionend") =>
  view.contentDOM.dispatchEvent(new CompositionEvent(event));

describe("formatExtensions", () => {
  it("styles the marks of a sent message, still visible, and leaves the text as typed", () => {
    const text = "## Goal\n- **not** *now*, `pnpm test`";
    open(text);
    expect(shown(chipStyles.liveStrong)).toEqual(["Goal", "not"]);
    expect(shown(chipStyles.liveEm)).toEqual(["now"]);
    expect(shown(chipStyles.code)).toEqual(["pnpm test"]);
    expect(shown(chipStyles.liveMark)).toEqual(["## ", "-", "**", "**", "*", "*", "`", "`"]);
    expect(view.state.doc.toString()).toBe(text);
  });

  it("styles a mark once it is closed", () => {
    open("**bol");
    expect(shown(chipStyles.liveMark)).toEqual([]);
    type("d**");
    expect(shown(chipStyles.liveStrong)).toEqual(["bold"]);
  });

  it.each([
    "__init__ snake_case_names *.ts src/** **kwargs a * b * c",
    "# a comment\n* Connected to localhost",
    "@@ -1 +1 @@\n- **old**\n+ `new`",
    "!echo **a** `date`",
    "> **quoted**",
    "```\n**zone** `code`\n```",
    "[a *b* c](https://x.y) **see",
  ])("leaves %j as it is", (text) => {
    open(text);
    expect(shown(chipStyles.liveMark)).toEqual([]);
  });

  it("leaves a very long draft as it is, to keep typing fast", () => {
    open(`**a** ${"x".repeat(20_000)}`);
    expect(shown(chipStyles.liveMark)).toEqual([]);
  });

  it("reads the lines around a block or a quote on their own", () => {
    open("+1 for **a**\n```ts\n**b**\n```\n**c**\n> q\n`d`");
    expect(shown(chipStyles.liveStrong)).toEqual(["c"]);
    expect(shown(chipStyles.code)).toEqual(["d"]);
  });

  it("highlights the code of the open block, and again as it changes", async () => {
    open("```ts\nconst a = 1;\n```", 18);
    await vi.waitFor(() => expect(shown("tok-keyword")).toEqual(["const"]));
    type(" let b;");
    expect(shown("tok-keyword")).toContain("const");
    await vi.waitFor(() => expect(shown("tok-keyword")).toEqual(["const", "let"]));
  });

  it("highlights the open block also when the text after it changes meanwhile", async () => {
    open("```ts\nconst a = 1;\n```\nend", 18);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" } });
    await vi.waitFor(() => expect(shown("tok-keyword")).toEqual(["const"]));
  });

  it("adds no elements while an input method composes, and styles the text after it", async () => {
    open("**bol");
    compose("compositionstart");
    type("d**");
    expect(shown(chipStyles.liveStrong)).toEqual([]);
    compose("compositionend");
    await vi.waitFor(() => expect(shown(chipStyles.liveStrong)).toEqual(["bold"]));
  });
});
