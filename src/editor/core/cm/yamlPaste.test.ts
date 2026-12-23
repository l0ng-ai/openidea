import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { validateEditorExtras } from "@/platform/editorSettings";
import { dispatchPaste } from "./clipboard";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

const caretMark = (marked: string) => (marked.includes("~") ? "~" : "|");

/** `|` is a caret (or `~`, if the text has one), `«…»` a selection. */
async function make(marked: string, { settings = {}, language = "yaml", readOnly = false } = {}) {
  const caret = caretMark(marked);
  const support = await loadSupport(findLanguageDescription("YAML", "")!);
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = 0;
  for (const ch of marked) {
    if (ch === caret) ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "«") anchor = doc.length;
    else if (ch === "»") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        support!,
        EditorState.allowMultipleSelections.of(true),
        history(),
        prefsExtension({
          prefs: validateEditorExtras(settings),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
      ],
    }),
  });
  views.push(view);
  return view;
}

/** The document with the mark at the caret. */
function shown(view: EditorView, mark = "|") {
  const { head } = view.state.selection.main;
  const doc = view.state.doc.toString();
  return doc.slice(0, head) + mark + doc.slice(head);
}

async function pasted(marked: string, text: string, options?: Parameters<typeof make>[1]) {
  const view = await make(marked, options);
  dispatchPaste(view, text);
  return shown(view, caretMark(marked));
}

describe("pasting a key sequence into YAML", () => {
  it.each([
    ["on a blank line after a mapping", "a: 1\n|", "a: 1\nserver:\n  ssl:\n    enabled:|"],
    ["between two keys", "a: 1\n|\nb: 2\n", "a: 1\nserver:\n  ssl:\n    enabled:|\nb: 2\n"],
    ["above the first key", "|\na: 1\n", "server:\n  ssl:\n    enabled:|\na: 1\n"],
    ["in front of a key", "a: 1\n|b: 2\n", "a: 1\nserver:\n  ssl:\n    enabled:|\nb: 2\n"],
    ["in a nested mapping", "app:\n  a: 1\n  |\nb: 2", "app:\n  a: 1\n  server:\n    ssl:\n      enabled:|\nb: 2"],
    ["above a nested mapping", "app:\n  |\n  a: 1\n", "app:\n  server:\n    ssl:\n      enabled:|\n  a: 1\n"],
    ["back at the outer level", "app:\n  a: 1\n|", "app:\n  a: 1\nserver:\n  ssl:\n    enabled:|"],
    ["under a key without a value", "app:\n  |\nb: 2", "app:\n  server:\n    ssl:\n      enabled:|\nb: 2"],
    ["in a sequence item", "- a: 1\n  |\n- b", "- a: 1\n  server:\n    ssl:\n      enabled:|\n- b"],
    ["in front of an item's key", "- |a: 1\n", "- server:\n    ssl:\n      enabled:|\n  a: 1\n"],
    ["after a sequence", "a:\n- b\n|", "a:\n- b\nserver:\n  ssl:\n    enabled:|"],
    ["after comments", "a: 1 # x\n# y\n|", "a: 1 # x\n# y\nserver:\n  ssl:\n    enabled:|"],
    ["after a block scalar", "a:\n  b: |\n    x\n  ~", "a:\n  b: |\n    x\n  server:\n    ssl:\n      enabled:~"],
    ["in the second document", "a: 1\n---\nb: 2\n|", "a: 1\n---\nb: 2\nserver:\n  ssl:\n    enabled:|"],
    [
      "on a blank line inside another key's mapping",
      "app:\n  a: 1\n|\n  b: 2 # x\nc: 3\n",
      "app:\n  a: 1\n\n  b: 2 # x\nserver:\n  ssl:\n    enabled:|\nc: 3\n",
    ],
  ])("adds nested keys %s", async (_name, before, after) => {
    expect(await pasted(before, "server.ssl.enabled")).toBe(after);
  });

  it.each([
    ["server:\n  port: 1\nb: 2\n|", "server:\n  port: 1\n  ssl:\n    enabled:|\nb: 2\n"],
    ["server:\n  ssl:\n    key: x # k\n\nb: 2\n|", "server:\n  ssl:\n    key: x # k\n    enabled:|\n\nb: 2\n"],
    ["server:\n    port: 1\n|", "server:\n    port: 1\n    ssl:\n      enabled:|\n"],
    ["server:\n|", "server:\n  ssl:\n    enabled:|\n"],
    ["server: # web\nb: 2\n|", "server: # web\n  ssl:\n    enabled:|\nb: 2\n"],
    ["'server':\n  \"ssl\":\n    a: 1\n|", "'server':\n  \"ssl\":\n    a: 1\n    enabled:|\n"],
  ])("adds only the missing keys to %j", async (before, after) => {
    expect(await pasted(before, "server.ssl.enabled")).toBe(after);
  });

  it.each([
    ["server.ssl.enabled: true\nb: 2\n|", "server.ssl.enabled:| true\nb: 2\n"],
    ["server:\n  ssl.enabled: true\n|", "server:\n  ssl.enabled:| true\n"],
    ["server.ssl:\n  a: 1\n|", "server.ssl:\n  a: 1\n  enabled:|\n"],
  ])("finds the keys joined with dots in %j", async (before, after) => {
    expect(await pasted(before, "server.ssl.enabled")).toBe(after);
  });

  it("moves to the last key when every key exists", async () => {
    const doc = "server:\n  ssl:\n    enabled: true\nb: 2\n";
    expect(await pasted(`${doc}|`, "server.ssl.enabled")).toBe("server:\n  ssl:\n    enabled:| true\nb: 2\n");
  });

  it.each(["server.port:", "server.port\n", "server.port: "])("accepts %j", async (text) => {
    expect(await pasted("a: 1\n|", text)).toBe("a: 1\nserver:\n  port:|");
  });

  it("uses the file's names as written", async () => {
    expect(await pasted("a: 1\n|", "spring.jpa.open-in-view.имя_1")).toBe(
      "a: 1\nspring:\n  jpa:\n    open-in-view:\n      имя_1:|",
    );
  });

  it.each(["indentEachLine", "indentBlock", "none"])("does not depend on Reformat on paste: %s", async (mode) => {
    const settings = { smartKeys: { reformatOnPaste: mode } };
    expect(await pasted("app:\n  a: 1\n|", "x.y", { settings })).toBe("app:\n  a: 1\nx:\n  y:|");
  });

  it("is undone in one step", async () => {
    const view = await make("a: 1\n|");
    dispatchPaste(view, "x.y");
    undo(view);
    expect(shown(view)).toBe("a: 1\n|");
  });
});

describe("pastes left as they are in YAML", () => {
  it.each([
    ["a value", "host: |", "example.com", "host: example.com|"],
    ["part of a key", "a|: 1", "x.y", "ax.y|: 1"],
    ["a sequence item", "a:\n  - |", "x.y", "a:\n  - x.y|"],
    ["a flow mapping", "a: {\n|\n}", "x.y", "a: {\n  x.y|\n}"],
    ["a quoted scalar", 'a: "b\n|\nc"', "x.y", 'a: "b\nx.y|\nc"'],
    ["a line of a block scalar", "a: |\n  x\n~\n  y\nb: 1", "x.y", "a: |\n  x\n  x.y~\n  y\nb: 1"],
    ["a comment", "a: 1\n# |", "x.y", "a: 1\n# x.y|"],
    ["an empty file", "|", "x.y", "x.y|"],
    ["a column without a mapping", "a: 1\n    |", "x.y", "a: 1\n    x.y|"],
    ["a parent that has a value", "x: 1\n|", "x.y", "x: 1\nx.y|"],
    ["a parent that is a list", "x:\n- 1\n|", "x.y", "x:\n- 1\nx.y|"],
    ["one key", "a: 1\n|", "server", "a: 1\nserver|"],
    ["a key with a value", "a: 1\n|", "x.y: 2", "a: 1\nx.y: 2|"],
    ["a URL", "a: 1\n|", "http://x.y", "a: 1\nhttp://x.y|"],
    ["a Kubernetes label", "a: 1\n|", "app.kubernetes.io/name", "a: 1\napp.kubernetes.io/name|"],
    ["an IP address", "hosts:\n  a: 1\n  |", "10.0.0.1", "hosts:\n  a: 1\n  10.0.0.1|"],
    ["a version", "a: 1\n|", "1.2.3", "a: 1\n1.2.3|"],
    [
      "a mapping whose last scalar keeps blank lines",
      "x:\n  a: |+\n    b\n\nc: 1\n~",
      "x.y",
      "x:\n  a: |+\n    b\n\nc: 1\nx.y~",
    ],
    ["an ellipsis", "a: 1\n|", "...", "a: 1\n...|"],
    ["several lines", "a: 1\n|", "x.y\nz.w", "a: 1\nx.y\nz.w|"],
  ])("%s", async (_name, before, text, after) => {
    expect(await pasted(before, text)).toBe(after);
  });

  it("replaces a selection with the text", async () => {
    expect(await pasted("a: 1\n«b»: 2", "x.y")).toBe("a: 1\nx.y|: 2");
  });

  it("repeats the text at several carets", async () => {
    const view = await make("a: 1\n|\nb: 1\n|");
    dispatchPaste(view, "x.y");
    expect(view.state.doc.toString()).toBe("a: 1\nx.y\nb: 1\nx.y");
  });

  it("with Paste as Plain Text", async () => {
    const view = await make("a: 1\n|");
    dispatchPaste(view, "x.y", "input.pastePlain");
    expect(shown(view)).toBe("a: 1\nx.y|");
  });

  it("with the option off", async () => {
    const settings = { smartKeys: { yamlExpandKeysOnPaste: false } };
    expect(await pasted("a: 1\n|", "x.y", { settings })).toBe("a: 1\nx.y|");
    expect(validateEditorExtras({}).smartKeys.yamlExpandKeysOnPaste).toBe(true);
  });

  it("in a read-only file", async () => {
    const view = await make("a: 1\n|", { readOnly: true });
    dispatchPaste(view, "x.y");
    expect(view.state.doc.toString()).not.toContain("x:");
  });

  it("in other languages", async () => {
    expect(await pasted("a: 1\n|", "x.y", { language: "helm-template" })).toBe("a: 1\nx.y|");
  });
});
