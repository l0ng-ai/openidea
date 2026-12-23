import { afterEach, describe, expect, it } from "vitest";
import { defaultKeymap, history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { validateEditorExtras } from "@/platform/editorSettings";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";

const yaml = (await loadSupport(findLanguageDescription("YAML", "test.yaml")!))!;

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** The editor as the IDE sets it up for YAML, a caret at each `¦` (`|` starts a block scalar). */
function editor(text: string, options: { readOnly?: boolean; smartIndent?: boolean } = {}): EditorView {
  const parts = text.split("¦");
  const carets = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("").length);
  const prefs = validateEditorExtras({});
  if (options.smartIndent !== undefined) prefs.smartKeys.smartIndent = options.smartIndent;
  const readOnly = options.readOnly ?? false;
  const view = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets.map((c) => EditorSelection.cursor(c))),
      extensions: [
        yaml,
        history(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
        prefsExtension({ prefs, path: "", showWhitespace: false, hardWrapAt: 120, readOnly, language: "yaml" }),
        keymap.of(defaultKeymap),
      ],
    }),
  });
  views.push(view);
  return view;
}

function shown(view: EditorView): string {
  let text = view.state.doc.toString();
  for (const r of [...view.state.selection.ranges].reverse()) text = `${text.slice(0, r.head)}¦${text.slice(r.head)}`;
  return text;
}

function press(view: EditorView, key: "Enter" | "Backspace"): string {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key, keyCode: key === "Enter" ? 13 : 8 }), "editor");
  return shown(view);
}

describe("Enter after a YAML sequence item", () => {
  it.each([
    ["at the root", "- web¦", "- web\n- ¦"],
    ["under a key", "hosts:\n  - web¦", "hosts:\n  - web\n  - ¦"],
    ["not indented under its key", "hosts:\n- web¦\nport: 1", "hosts:\n- web\n- ¦\nport: 1"],
    ["between two items", "- a¦\n- b", "- a\n- ¦\n- b"],
    ["in a nested sequence", "- - a¦", "- - a\n  - ¦"],
    ["with a wider marker", "-   web¦", "-   web\n-   ¦"],
    ["with a trailing comment", "- web # main¦", "- web # main\n- ¦"],
    ["with spaces after the caret", "- web¦  ", "- web\n- ¦"],
    ["with a quoted value", '- "a: \\"b\\""¦', '- "a: \\"b\\""\n- ¦'],
    ["with a single-quoted value", "- 'it''s'¦", "- 'it''s'\n- ¦"],
    ["with a colon in the value", "- http://x:80¦", "- http://x:80\n- ¦"],
    ["with a flow sequence", "- [a, b]¦", "- [a, b]\n- ¦"],
    ["with a flow mapping", "- {a: 1}¦", "- {a: 1}\n- ¦"],
    ["with an alias", "- *base¦", "- *base\n- ¦"],
    ["with an anchor and a tag", "- &a !!str web¦", "- &a !!str web\n- ¦"],
    ["at several carets", "a:\n  - x¦\nb:\n  - y¦", "a:\n  - x\n  - ¦\nb:\n  - y\n  - ¦"],
  ])("starts a new one %s", (_name, text, expected) => {
    expect(press(editor(text), "Enter")).toBe(expected);
  });

  it.each([
    ["a mapping goes on under its first key", "- name: web¦", "- name: web\n  ¦"],
    ["a key without a value takes a child", "- env:¦", "- env:\n    ¦"],
    ["a block scalar takes its text", "- |¦", "- |\n  ¦"],
    ["`- ` in the text of a block scalar", "run: |\n  - web¦", "run: |\n  - web\n  ¦"],
    ["a mapping value", "a:\n  - x\nb: c¦", "a:\n  - x\nb: c\n¦"],
    ["a scalar that goes on below", "- foo¦\n  bar", "- foo\n¦\n  bar"],
    ["a comment that looks like an item", "# - web¦", "# - web\n¦"],
  ])("adds no marker: %s", (_name, text, expected) => {
    expect(press(editor(text), "Enter")).toBe(expected);
  });

  it.each([
    ["the caret inside the value", "- we¦b"],
    ["an open quote", '- "web¦'],
    ["an open quote after an escaped one", '- "web\\"¦'],
    ["an open flow sequence", "- [a, b¦"],
    ["an open flow mapping", "- {a: 1¦"],
    ["an anchor waiting for its value", "- &base¦"],
    ["a tag waiting for its value", "- !include¦"],
    ["the last line of a wrapped scalar", "- foo\n  bar¦"],
    ["a dash without its space", "-¦"],
  ])("adds no marker: %s", (_name, text) => {
    const lines = press(editor(text), "Enter").split("\n");
    expect(lines.at(-1)!.trimStart()).not.toMatch(/^-/);
    expect(lines).toHaveLength(text.split("\n").length + 1);
  });

  it("is one step to undo", () => {
    const view = editor("- web¦");
    press(view, "Enter");
    undo(view);
    expect(shown(view)).toBe("- web¦");
  });

  it("only breaks the line with smart indent off", () => {
    expect(press(editor("  - web¦", { smartIndent: false }), "Enter")).toBe("  - web\n  ¦");
  });

  it("leaves a read-only file alone", () => {
    expect(press(editor("- web¦", { readOnly: true }), "Enter")).toBe("- web¦");
    expect(press(editor("- a\n- ¦", { readOnly: true }), "Backspace")).toBe("- a\n- ¦");
  });
});

describe("Enter on an empty YAML sequence item", () => {
  it.each([
    ["at the root", "- a\n- ¦", "- a\n¦"],
    ["under a key", "hosts:\n  - a\n  - ¦", "hosts:\n  - a\n¦"],
    ["under a nested key", "x:\n  hosts:\n    - a\n    - ¦\ny: 1", "x:\n  hosts:\n    - a\n  ¦\ny: 1"],
    ["under a key of an item", "- name: web\n  tags:\n    - a\n    - ¦", "- name: web\n  tags:\n    - a\n  ¦"],
    ["in a sequence in a sequence", "- - a\n  - ¦", "- - a\n¦"],
    ["under a tagged key", "a:\n  hosts: !!set\n    - a\n    - ¦", "a:\n  hosts: !!set\n    - a\n  ¦"],
    ["in a sequence below a commented marker", "- # note\n  - a\n  - ¦", "- # note\n  - a\n¦"],
    [
      "in YAML injected into a block scalar",
      "# language=yaml\nrun: |\n  - web\n  - ¦",
      "# language=yaml\nrun: |\n  - web\n  ¦",
    ],
    [
      "under a key of YAML injected into a block scalar",
      "# language=yaml\nrun: |\n  a:\n    - web\n    - ¦",
      "# language=yaml\nrun: |\n  a:\n    - web\n  ¦",
    ],
    ["on the line of the outer item", "- - ¦", "- ¦"],
    ["with spaces after the caret", "a:\n  - x\n  - ¦  ", "a:\n  - x\n¦"],
  ])("removes the marker %s", (_name, text, expected) => {
    expect(press(editor(text), "Enter")).toBe(expected);
  });

  it("leaves an item whose value is on the next line", () => {
    expect(press(editor("- ¦\n  name: web"), "Enter")).toMatch(/^- \n/);
    expect(press(editor("- ¦\n  # note\n  name: web"), "Enter")).toMatch(/^- \n/);
  });

  it("keeps a comment that ends in a dash", () => {
    expect(press(editor("- a\n- # todo - ¦"), "Enter")).toContain("- # todo - \n");
  });

  it("ends the list typed with Enter alone", () => {
    const view = editor("hosts:\n  - web¦");
    press(view, "Enter");
    expect(press(view, "Enter")).toBe("hosts:\n  - web\n¦");
  });
});

describe("Backspace after a YAML sequence marker", () => {
  it.each([
    ["a marker and its space", "a:\n  - x\n  - ¦", "a:\n  - x\n  ¦"],
    ["a wider marker", "-   ¦", "¦"],
    ["the inner of two markers", "- - ¦", "- ¦"],
    ["one of the middle", "- a\n- ¦\n- b", "- a\n¦\n- b"],
  ])("removes %s", (_name, text, expected) => {
    expect(press(editor(text), "Backspace")).toBe(expected);
  });

  it.each([
    ["before a value", "- ¦web", "-¦web"],
    ["before a comment", "- ¦# note", "-¦# note"],
    ["in a comment that ends in a dash", "- a\n- # todo - ¦", "- a\n- # todo -¦"],
    ["with the value on the next line", "- ¦\n  name: web", "-¦\n  name: web"],
    ["in a block scalar", "run: |\n  - ¦", "run: |\n  -¦"],
    ["after a value", "- web¦", "- we¦"],
    ["right after the dash", "- a\n-¦", "- a\n¦"],
  ])("deletes one character %s", (_name, text, expected) => {
    expect(press(editor(text), "Backspace")).toBe(expected);
  });
});
