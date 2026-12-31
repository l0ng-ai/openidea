import { afterEach, describe, expect, it } from "vitest";
import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { history, standardKeymap, undo } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { validateEditorExtras, type EditorExtras } from "@/platform/editorSettings";
import { applySnippet } from "./linkedSnippet";
import { prefsExtension } from "./prefs";

const json = await languages.find((l) => l.name === "JSON")!.load();

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

interface Options {
  language?: string;
  readOnly?: boolean;
  smartKeys?: Partial<EditorExtras["smartKeys"]>;
}

function show(v: EditorView): string {
  let out = v.state.doc.toString();
  for (const r of [...v.state.selection.ranges].reverse()) out = out.slice(0, r.head) + "|" + out.slice(r.head);
  return out;
}

/** An editor with the default settings, `|` marking the carets. */
function editor(text: string, { language = "json", readOnly = false, smartKeys = {} }: Options = {}): EditorView {
  const parts = text.split("|");
  const carets = parts.slice(0, -1).map((_, i) => EditorSelection.cursor(parts.slice(0, i + 1).join("").length));
  const v = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
        json,
        history(),
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({ smartKeys }),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
        keymap.of(standardKeymap),
      ],
    }),
  });
  views.push(v);
  return v;
}

function pressEnter(v: EditorView): EditorView {
  runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }), "editor");
  return v;
}

function type(v: EditorView, chars: string): EditorView {
  for (const ch of chars) {
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert)))
      v.dispatch(insertBracket(v.state, ch) ?? insert());
  }
  return v;
}

const enter = (text: string, options?: Options) => show(pressEnter(editor(text, options)));
const colon = (text: string, options?: Options) => show(type(editor(text, options), ":"));

describe("Enter after a JSON property", () => {
  it("adds the comma missing before the next property", () => {
    expect(enter('{\n  "a": 1|\n  "b": 2\n}')).toBe('{\n  "a": 1,\n  |\n  "b": 2\n}');
    expect(enter('{"a": 1| "b": 2}')).toBe('{"a": 1,\n  |"b": 2}');
  });

  it.each(["1", "-1.5e3", "true", "null", '"x"', '"a \\" b"', "[1, 2]", "{}", '{ "c": 1 }'])(
    "adds it after the value %s of the last property",
    (value) => {
      expect(enter(`{\n  "a": ${value}|\n}`)).toBe(`{\n  "a": ${value},\n  |\n}`);
    },
  );

  it("adds it after an object that ends on its own line, for the property it belongs to", () => {
    expect(enter('{\n  "a": {\n    "b": 1\n  }|\n}')).toBe('{\n  "a": {\n    "b": 1\n  },\n  |\n}');
  });

  it("puts the comma right after the value when spaces follow it", () => {
    expect(enter('{\n  "a": 1  |\n}')).toBe('{\n  "a": 1,\n  |\n}');
  });

  it("starts the new line after a comma that is there", () => {
    expect(enter('{\n  "a": 1|,\n  "b": 2\n}')).toBe('{\n  "a": 1,\n  |\n  "b": 2\n}');
    expect(enter('{\n  "a": 1,|\n  "b": 2\n}')).toBe('{\n  "a": 1,\n  |\n  "b": 2\n}');
  });

  it("adds none where no property can follow", () => {
    expect(enter('{"a": 1|}')).toBe('{"a": 1\n|}');
    expect(enter('{\n  "a": 1\n}|')).toBe('{\n  "a": 1\n}\n|');
    expect(enter('{\n  "a": 1|')).not.toContain(",");
    expect(enter('{\n  "a": 1|\n  , "b": 2\n}').match(/,/g)).toHaveLength(1);
  });

  it("adds none after a name, a colon, an opening brace or an array element", () => {
    expect(enter('{\n  "a"|\n}')).not.toContain(",");
    expect(enter('{\n  "a":|\n}')).not.toContain(",");
    expect(enter('{|\n  "a": 1\n}')).not.toContain(",");
    expect(enter('{\n  "a": [\n    1|\n  ]\n}')).not.toContain(",");
  });

  it("adds none inside a value", () => {
    expect(enter('{\n  "a": "x|y"\n}')).not.toContain(",");
    expect(enter('{\n  "a": 1|2\n}')).not.toContain(",");
  });

  it("looks past comments for the next property, and leaves commented-out ones alone", () => {
    const language = "jsonc";
    expect(enter('{\n  "a": 1| // one\n  /* two */ "b": 2\n}', { language })).toBe(
      '{\n  "a": 1,\n  |// one\n  /* two */ "b": 2\n}',
    );
    expect(enter('{\n  // "a": 1|\n  "b": 2\n}', { language })).not.toContain(",");
    expect(enter('{\n  /*\n  "a": 1|\n  */\n  "b": 2\n}', { language })).not.toContain(",");
    expect(enter('{\n  "g": "src/**/*"|\n  "b": 2\n}', { language })).toContain('"src/**/*",\n');
  });

  it("works at several carets and undoes in one step", () => {
    const v = pressEnter(editor('[\n  {\n    "a": 1|\n  },\n  {\n    "b": 2|\n  }\n]'));
    expect(show(v)).toBe('[\n  {\n    "a": 1,\n    |\n  },\n  {\n    "b": 2,\n    |\n  }\n]');
    undo(v);
    expect(v.state.doc.toString()).toBe('[\n  {\n    "a": 1\n  },\n  {\n    "b": 2\n  }\n]');
  });

  it("adds one comma for two carets after the same value", () => {
    expect(enter('{\n  "a": 1| |\n}').match(/,/g)?.length ?? 0).toBeLessThan(2);
  });

  it("works in a live template that repeats the value", () => {
    const v = editor("{|\n}");
    applySnippet(v, [{ from: 1, to: 1, snippet: '\n"a": {\n"id": ${1:v}\n},\n"b": [${1:v}]' }]);
    expect(show(pressEnter(type(v, "7")))).toMatch(/"id": 7,\n *\|\n/);
  });

  it("keeps the line's indentation with Smart indent off", () => {
    expect(enter('{\n      "a": 1|\n}', { smartKeys: { smartIndent: false } })).toBe('{\n      "a": 1,\n      |\n}');
  });

  it("does nothing when turned off, in another language or in a read-only file", () => {
    const text = '{\n  "a": 1|\n  "b": 2\n}';
    expect(enter(text, { smartKeys: { jsonCommaOnEnter: false } })).not.toContain(",");
    expect(enter(text, { language: "javascript" })).not.toContain(",");
    expect(enter(text, { readOnly: true })).toBe(text);
  });
});

describe("typing : after a JSON property name", () => {
  it("puts the name in quotes", () => {
    expect(colon("{foo|}")).toBe('{"foo":|}');
    expect(colon("{\n  foo|\n}")).toBe('{\n  "foo":|\n}');
    expect(colon('{"a": 1, $my-name_2|}')).toBe('{"a": 1, "$my-name_2":|}');
    expect(colon("{имя|}")).toBe('{"имя":|}');
    expect(colon("{foo |}")).toBe('{"foo" :|}');
    expect(colon('{"a": [{foo|}]}')).toBe('{"a": [{"foo":|}]}');
    expect(colon("{foo|")).toBe('{"foo":|');
  });

  it("tells the names at several carets apart", () => {
    expect(colon('{\n  foo|,\n  "a": bar|,\n  // baz|\n  qux|\n}', { language: "jsonc" })).toBe(
      '{\n  "foo":|,\n  "a": bar:|,\n  // baz:|\n  "qux":|\n}',
    );
  });

  it("does so on a new line whose previous property lacks its comma", () => {
    expect(colon('{\n  "a": true\n  foo|\n}')).toBe('{\n  "a": true\n  "foo":|\n}');
  });

  it("leaves everything that is not such a name", () => {
    expect(colon('{"foo"|}')).toBe('{"foo":|}');
    expect(colon('{"foo|"}')).toBe('{"foo:|"}');
    expect(colon('{"foo bar|')).toBe('{"foo bar:|');
    expect(colon('{"a": foo|}')).toBe('{"a": foo:|}');
    expect(colon('{"a":\n  foo|}')).toBe('{"a":\n  foo:|}');
    expect(colon("[foo|]")).toBe("[foo:|]");
    expect(colon("foo|")).toBe("foo:|");
    expect(colon("{foo bar|}")).toBe("{foo bar:|}");
    expect(colon("{1|}")).toBe("{1:|}");
  });

  it("leaves comments alone, and is not confused by what they or strings hold", () => {
    const language = "jsonc";
    expect(colon("{\n  // foo|\n}", { language })).toBe("{\n  // foo:|\n}");
    expect(colon("{\n  // a, foo|\n}", { language })).toBe("{\n  // a, foo:|\n}");
    expect(colon("{\n  /* a,\n  foo|\n  */\n}", { language })).toBe("{\n  /* a,\n  foo:|\n  */\n}");
    expect(colon('{\n  // [ "\n  "g": "**/*[",\n  foo|\n}', { language })).toBe(
      '{\n  // [ "\n  "g": "**/*[",\n  "foo":|\n}',
    );
  });

  it("works at several carets and undoes in one step", () => {
    const v = type(editor('[{foo|}, {"bar"|}]'), ":");
    expect(show(v)).toBe('[{"foo":|}, {"bar":|}]');
    undo(v);
    expect(v.state.doc.toString()).toBe('[{foo}, {"bar"}]');
  });

  it("does nothing when turned off, in another language or in a read-only file", () => {
    expect(colon("{foo|}", { smartKeys: { jsonQuoteNames: false } })).toBe("{foo:|}");
    expect(colon("{foo|}", { language: "javascript" })).toBe("{foo:|}");
    const v = editor("{foo|}", { readOnly: true });
    expect(v.state.facet(EditorView.inputHandler).some((h) => h(v, 4, 4, ":", () => v.state.update({})))).toBe(false);
  });
});
