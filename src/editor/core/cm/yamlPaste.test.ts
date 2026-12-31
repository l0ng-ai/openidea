import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { parse } from "yaml";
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
    ["server: &defaults\n  port: 1\n|", "server: &defaults\n  port: 1\n  ssl:\n    enabled:|\n"],
    ["server: !!map\n  port: 1\n|", "server: !!map\n  port: 1\n  ssl:\n    enabled:|\n"],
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

  it("inserts a sibling after whitespace-only content in a block scalar", async () => {
    const doc = "server:\n  message: >-\n    hello\n    \u00a0\n";
    expect(await pasted(doc + "~", "server.port")).toBe(doc + "  port:~\n");
  });

  it("moves to the last key when every key exists", async () => {
    const doc = "server:\n  ssl:\n    enabled: true\nb: 2\n";
    expect(await pasted(`${doc}|`, "server.ssl.enabled")).toBe("server:\n  ssl:\n    enabled:| true\nb: 2\n");
  });

  it("finds existing keys through both an anchor and a tag", async () => {
    const doc = "server: &defaults !!map\n  port: 80\ncopy: *defaults\n";
    expect(await pasted(doc + "|", "server.port")).toBe(doc.replace("port:", "port:|"));
  });

  it.each(["&key server", "!!str server", '&key !!str "server"', "!<tag:yaml.org,2002:str> server"])(
    "reuses the key in %s without duplicating it",
    async (key) => {
      const doc = `${key}:\n  port: 8080\n`;
      expect(await pasted(doc + "|", "server.ssl.enabled")).toBe(doc + "  ssl:\n    enabled:|\n");
    },
  );

  it("moves to a tagged dotted key without changing its anchor or alias", async () => {
    const doc = "!!str &key 'server.port': 8080\nname: *key\n";
    expect(await pasted(doc + "|", "server.port")).toBe(doc.replace("':", "':|"));
  });

  it("reuses an escaped mapping key without changing its spelling", async () => {
    const doc = '"s\\u0065rver":\n  port: 8080\n';
    expect(await pasted(doc + "|", "server.ssl.enabled")).toBe(doc + "  ssl:\n    enabled:|\n");
  });

  it("matches an escaped dot in the longest key before adding nested keys", async () => {
    const doc = 'server:\n  host: local\n!!str "server\\x2essl":\n  enabled: true\n';
    expect(await pasted(doc + "|", "server.ssl.enabled")).toBe(doc.replace("enabled:", "enabled:|"));
  });

  it("keeps literal backslashes distinct from YAML escapes", async () => {
    const doc = "'s\\u0065rver': 1\n" + '"s\\\\u0065rver": 2\n';
    expect(await pasted(doc + "|", "server.port")).toBe(doc + "server:\n  port:|");
  });

  it("distinguishes a string key from a boolean key with the same spelling", async () => {
    const doc = "!!bool true:\n  port: 80\n!!str true:\n  port: 81\n";
    expect(await pasted(doc + "|", "true.port")).toBe(doc.replace("port: 81", "port:| 81"));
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
    ["an anchored scalar", "x: &n 1\n|", "x.y", "x: &n 1\nx.y|"],
    ["an alias", "a: &base\n  b: 1\nx: *base\n|", "x.y", "a: &base\n  b: 1\nx: *base\nx.y|"],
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

describe("pasting lines into a YAML list", () => {
  it.each([
    ["plain lines after a marker", "- x\n- |", "a\nb\n", "- x\n- a\n- b|"],
    ["copied items after a marker", "- x\n- |", "- a\n- b\n", "- x\n- a\n- b|"],
    ["one copied item after a marker", "- x\n- |\n- y", "- a", "- x\n- a|\n- y"],
    ["lines with and without a marker", "- |", "- a\nb\n- c", "- a\n- b\n- c|"],
    ["items copied from the middle of a line", "k:\n  - |\nz: 1", "- a\n      - b", "k:\n  - a\n  - b|\nz: 1"],
    ["lines copied with their indentation", "k:\n  - |", "      a\n      b", "k:\n  - a\n  - b|"],
    ["blank lines and comments", "- |", "\na\n\n# c\nb", "- a\n\n# c\n- b|"],
    [
      "values that look like more than text",
      "- |",
      '"a: b"\n{c: 1}\nhttp://d:1 # e',
      '- "a: b"\n- {c: 1}\n- http://d:1 # e|',
    ],
    ["a wide marker", "-   |", "a\nb", "-   a\n-   b|"],
    ["a list in a list", "- - x\n  - |", "a\nb", "- - x\n  - a\n  - b|"],
    ["the first item of a list in a list", "- - |", "a\nb", "- - a\n  - b|"],
    ["a blank line below the list", "k:\n  - x\n  |\nz: 1", "a\nb\n", "k:\n  - x\n  - a\n  - b\n  |\nz: 1"],
    ["a blank line above the list", "k:\n  |\n  - x", "a\nb", "k:\n  - a\n  - b|\n  - x"],
    ["an unindented line between two items", "k:\n  - x\n|\n  - y", "a\nb", "k:\n  - x\n  - a\n  - b|\n  - y"],
    ["a place in front of an item", "k:\n  - x\n  |- y", "a\nb\n", "k:\n  - x\n  - a\n  - b\n  |- y"],
    ["a line below a list in a list", "- - x\n|", "a\nb", "- - x\n- a\n- b|"],
    ["an indented line below a script", "k:\n  - >\n    a\n  |", "a\nb", "k:\n  - >\n    a\n  - a\n  - b|"],
  ])("%s", async (_, before, text, after) => {
    expect(await pasted(before, text)).toBe(after);
  });

  it.each([
    ["items with keys", "k:\n  - |\nz: 1", "- a: 1\n  b: 2\n- a: 3\n", "k:\n  - a: 1\n    b: 2\n  - a: 3|\nz: 1"],
    ["items copied from the middle of a line", "- |", "- a: 1\n    b: 2\n  - a: 3", "- a: 1\n  b: 2\n- a: 3|"],
    ["items copied with their indentation", "- |", "    - a: 1\n      b: 2", "- a: 1\n  b: 2|"],
    ["an item that opens with a nested block", "- |", "- a:\n      - 1\n  - b", "- a:\n    - 1\n- b|"],
    ["the first item of a list in a list", "- - |", "- a: 1\n  b: 2", "- - a: 1\n    b: 2|"],
    ["a deep block before the next key", "- |", "- a:\n      c: 1\n  b: 2", "- a:\n      c: 1\n  b: 2|"],
    ["a list in an item", "k:\n  - |", "- - a\n  - b", "k:\n  - - a\n    - b|"],
    ["text on two lines", "k:\n  - |", "- a\n  b", "k:\n  - a\n    b|"],
    ["a flow list on two lines", "- |", "- [a,\n   b]", "- [a,\n   b]|"],
    ["a value below its key", "- |", "- a: foo\n    bar", "- a: foo\n    bar|"],
    ["an empty item with a comment", "- |", "- a\n- # c\n- b", "- a\n- # c\n- b|"],
  ])("does not repeat the marker: %s", async (_, before, text, after) => {
    expect(await pasted(before, text)).toBe(after);
  });

  it.each([
    ["\u00a0left\nright\u3000", ["\u00a0left", "right\u3000"]],
    ["- \u00a0\n- end\u00a0\n", ["\u00a0", "end\u00a0"]],
    ["-\u00a0value\nnext", ["-\u00a0value", "next"]],
    ["\u00a0\n\u3000", ["\u00a0", "\u3000"]],
    ["---\u00a0key\nnext", ["---\u00a0key", "next"]],
    ["- key: value\u3000\n", [{ key: "value\u3000" }]],
  ] as const)("keeps Unicode spaces in the plain scalars of %j", async (text, expected) => {
    const result = await pasted("- |", text);
    expect(parse(result.replace("|", ""))).toEqual(expected);
  });

  it("does not repeat the marker of a script", async () => {
    expect(await pasted("- ~", "- run: |\n    a\n    b\n- c")).toBe("- run: |\n    a\n    b\n- c~");
    expect(await pasted("- ~", "- run: |+\n    a\n- c\n")).toBe("- run: |+\n    a\n- c~");
  });

  it.each([
    "- |+\n  text  \n\n",
    "- |+\n\n",
    "- run: |-\n    command  ",
    "- >+\n  folded\n  line\n\n",
    "  - |+\n    indented\n\n",
  ])("preserves the final block scalar when pasting %j", async (text) => {
    const steps = parse(text);
    const atEnd = await pasted("steps:\n  - ~", text);
    const beforeKey = await pasted("steps:\n  - ~\nnext: true", text);
    expect(parse(atEnd.replace("~", ""))).toEqual({ steps });
    expect(parse(beforeKey.replace("~", ""))).toEqual({ steps, next: true });
  });

  it.each([
    ["a mapping", "- |", "a: 1\nb: 2"],
    ["a value on several lines", "- |", "'a\nb'"],
    ["a list item on two lines", "- |", "- a\n  b"],
    ["text on two lines", "- |", "a\n  b"],
    ["inside an open flow list", "- [a,\n|", "b,\nc]"],
    ["inside an open flow mapping", "k:\n  - {a: 1,\n  |", "b,\nc}"],
    ["inside an open string", '- "a\n|', 'b\nc"'],
    ["lines of different depth", "- |", "a\nb\n  c"],
    ["documents", "- |", "---\na"],
    ["one line without a marker", "- x\n|", "a"],
    ["below a finished list", "k:\n  - x\nz: 1\n|", "a\nb"],
    ["under a key without a value", "k:\n  |", "a\nb"],
    ["inside an item", "- a: 1\n|\n  b: 2", "a\nb"],
    ["inside a value on several lines", "- a\n|\n  b", "a\nb"],
    ["inside a flow list", "- [a,\n|\n  b]", "a\nb"],
    ["after an item's text", "- x|", "a\nb"],
  ])("adds no markers: %s", async (_, before, text) => {
    const dashes = (s: string) => s.replace("|", "").match(/^\s*-(?=\s|$)/gm)?.length ?? 0;
    const own = text.startsWith("- ") ? 0 : dashes(text);
    expect(dashes(await pasted(before, text))).toBe(dashes(before) + own);
  });

  it("leaves a script and the line below it alone", async () => {
    expect(await pasted("- ~\n  a\n^".replace("~", "|").replace("^", "~"), "a\nb")).not.toMatch(/- [ab]/);
    expect(await pasted("k: |\n  - x\n  ~\n  - y", "a\nb")).not.toMatch(/- [ab]/);
  });

  it("right after the dash pastes the text as it is", async () => {
    expect(await pasted("- x\n-|", "a\nb")).toBe("- x\n-a\nb|");
  });

  it("goes on below lines pasted whole", async () => {
    const view = await make("k:\n  - x\n  |");
    dispatchPaste(view, "- a\n");
    dispatchPaste(view, "b\nc\n");
    expect(shown(view)).toBe("k:\n  - x\n  - a\n  - b\n  - c\n  |");
  });

  it("keeps an empty item with a comment among the pasted ones", async () => {
    expect(await pasted("- x\n|", "- a\n- # c\n- b")).toBe("- x\n- a\n- # c\n- b|");
  });

  it("keeps the nesting of an item pasted on an empty line", async () => {
    expect(await pasted("|", "- a:\n      c: 1\n  b: 2")).toMatch(/^- a:\n {3,}c: 1\n {2}b: 2\|$/);
    expect(await pasted("|", "- k:\n      - 1\n  - b")).toMatch(/^- k:\n {2,}- 1\n- b\|$/);
  });

  it("is undone in one step", async () => {
    const view = await make("- x\n- |");
    dispatchPaste(view, "a\nb");
    undo(view);
    expect(shown(view)).toBe("- x\n- |");
  });

  it("not with Paste as Plain Text, in other languages, or in a read-only file", async () => {
    const view = await make("- |");
    dispatchPaste(view, "- a", "input.pastePlain");
    expect(shown(view)).toBe("- - a|");
    expect(await pasted("- |", "- a", { language: "helm-template" })).toBe("- - a|");
    expect(await pasted("- |", "- a", { readOnly: true })).not.toBe("- a|");
  });
});
