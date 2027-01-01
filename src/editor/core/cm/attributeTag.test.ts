import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { prefsExtension } from "./prefs";

const TO_TAG = "Replace attribute with tag";
const TO_ATTRIBUTE = "Replace tag with attribute";
const xml = await languages.find((l) => l.name === "XML")!.load();

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** The editor as the IDE sets it up for `language`, the caret at `|`. */
function editor(
  text: string,
  { language = "xml", path = "", readOnly = false, extra = [] as Extension } = {},
): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [
        xml,
        history(),
        indentUnit.of("  "),
        extra,
        prefsExtension({
          prefs: validateEditorExtras({}),
          path,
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

const intention = (view: EditorView, label: string) => contributedIntentions(view).find((i) => i.label === label);

/** The text after running the intention, the caret marked again. */
function run(view: EditorView, label: string): string {
  void intention(view, label)!.run();
  const text = view.state.sliceDoc();
  const { head } = view.state.selection.main;
  return `${text.slice(0, head)}|${text.slice(head)}`;
}

const toTag = (text: string) => run(editor(text), TO_TAG);
const toAttribute = (text: string) => run(editor(text), TO_ATTRIBUTE);

describe("Replace attribute with tag", () => {
  it("opens a self-closing tag", () => {
    expect(toTag('<user i|d="1"/>')).toBe("<user>\n  <|id>1</id>\n</user>");
    expect(toTag('<r>\n  <user id="1|" name="A" />\n</r>')).toBe(
      '<r>\n  <user name="A">\n    <|id>1</id>\n  </user>\n</r>',
    );
    expect(toTag('<r>\n  <user name="A" id="|1" />\n</r>')).toBe(
      '<r>\n  <user name="A">\n    <|id>1</id>\n  </user>\n</r>',
    );
  });

  it("fills an element without content", () => {
    expect(toTag('<user |id="1"></user>')).toBe("<user>\n  <|id>1</id>\n</user>");
    expect(toTag('<user |id="1">\n</user>')).toBe("<user>\n  <|id>1</id>\n</user>");
  });

  it("puts the tag before the others, indented as they are", () => {
    expect(toTag('<user |id="1">\n\n      <name>A</name>\n</user>')).toBe(
      "<user>\n      <|id>1</id>\n\n      <name>A</name>\n</user>",
    );
  });

  it("adds no whitespace to an element on one line with others or with text", () => {
    expect(toTag('<user |id="1">text</user>')).toBe("<user><|id>1</id>text</user>");
    expect(toTag('<user |id="1"><b/></user>')).toBe("<user><|id>1</id><b/></user>");
    expect(toTag('<p>see <user |id="1"/> there</p>')).toBe("<p>see <user><|id>1</id></user> there</p>");
  });

  it("removes the line of an attribute", () => {
    expect(toTag('<user\n    |id="1"\n    name="A"\n/>')).toBe('<user\n    name="A">\n  <|id>1</id>\n</user>');
    expect(toTag('<user\n    name="A"\n    |id="1">\n  <b/>\n</user>')).toBe(
      '<user\n    name="A">\n  <|id>1</id>\n  <b/>\n</user>',
    );
  });

  it("keeps the value's data", () => {
    expect(toTag('<a |b="x &lt; &quot;y&quot; &amp; &#10;"/>')).toContain("<|b>x &lt; &quot;y&quot; &amp; &#10;</b>");
    expect(toTag(`<a |b='say "hi"'/>`)).toContain('<|b>say "hi"</b>');
    expect(toTag('<a |b="one\n\ttwo"/>')).toContain("<|b>one  two</b>");
    expect(toTag('<a |b="x]]>y"/>')).toContain("<|b>x]]&gt;y</b>");
    expect(toTag('<a |b=""/>')).toContain("<|b/>");
  });

  it("adds no whitespace where xml:space preserves it", () => {
    expect(toTag('<a xml:space="preserve" |b="1"/>')).toBe('<a xml:space="preserve"><|b>1</b></a>');
    expect(toTag('<r xml:space="preserve">\n  <a |b="1">\n    <c/>\n  </a>\n</r>')).toBe(
      '<r xml:space="preserve">\n  <a><|b>1</b>\n    <c/>\n  </a>\n</r>',
    );
    expect(toTag('<r xml:space="preserve"><a xml:space="default">\n  <c |b="1"/>\n</a></r>')).toContain(
      "<c>\n    <|b>1</b>\n  </c>",
    );
  });

  it("keeps a namespace prefix", () => {
    expect(toTag('<a xmlns:n="u" |n:b="1"/>')).toBe('<a xmlns:n="u">\n  <|n:b>1</n:b>\n</a>');
  });

  it.each([
    ["a namespace declaration", '<a |xmlns="u"/>'],
    ["a prefixed namespace declaration", '<a |xmlns:n="u"/>'],
    ["xml:space", '<a |xml:space="preserve"/>'],
    ["xsi:type", '<a |xsi:type="b"/>'],
    ["a bare ampersand", '<a |b="x & y"/>'],
    ["a less-than sign", '<a |b="x<y"/>'],
    ["an unquoted value", "<a |b=1/>"],
    ["an attribute without a value", "<a |b/>"],
    ["an element that is not closed", '<a><b |c="1"></a>'],
    ["an unfinished tag", '<a |b="1"'],
    ["the tag's name", '<|a b="1"/>'],
    ["the XML declaration", '<?xml |version="1.0"?>\n<a/>'],
  ])("is not offered on %s", (_, text) => {
    expect(intention(editor(text), TO_TAG)).toBeUndefined();
  });

  it("takes an attribute whose name only starts with xml", () => {
    expect(toTag('<a |xmlPath="b"/>')).toContain("<|xmlPath>b</xmlPath>");
  });
});

describe("Replace tag with attribute", () => {
  it("removes the tag's line and closes a parent left empty", () => {
    expect(toAttribute("<user>\n  <i|d>1</id>\n</user>")).toBe('<user |id="1"/>');
    expect(toAttribute("<user><id>1</|id></user>")).toBe('<user |id="1"/>');
    expect(toAttribute("<user>\n  <id>1</i|d></user>")).toBe('<user |id="1"/>');
  });

  it("keeps the parent's other content", () => {
    expect(toAttribute("<user>\n  <a/>\n  <|id>1</id>\n  <!-- c -->\n</user>")).toBe(
      '<user |id="1">\n  <a/>\n  <!-- c -->\n</user>',
    );
    expect(toAttribute("<user><a/><|id>1</id></user>")).toBe('<user |id="1"><a/></user>');
    expect(toAttribute("<user> <|id>1</id> </user>")).toBe('<user |id="1">  </user>');
  });

  it("keeps the whitespace that xml:space preserves", () => {
    expect(toAttribute('<a xml:space="preserve">\n  <|b>1</b>\n</a>')).toBe(
      '<a xml:space="preserve" |b="1">\n  \n</a>',
    );
    expect(toAttribute('<a xml:space="preserve"><|b>1</b></a>')).toBe('<a xml:space="preserve" |b="1"/>');
  });

  it("puts the attribute after the others, on its own line if the last one is", () => {
    expect(toAttribute('<user a="1" >\n  <|id>2</id>\n</user>')).toBe('<user a="1" |id="2"/>');
    expect(toAttribute('<user a="1"\n      b="2">\n  <|id>3</id>\n  <c/>\n</user>')).toBe(
      '<user a="1"\n      b="2"\n      |id="3">\n  <c/>\n</user>',
    );
  });

  it("keeps the text's data", () => {
    expect(toAttribute(`<a><|b>say "hi" &amp; 'bye' > &#10;</b></a>`)).toBe(
      `<a |b="say &quot;hi&quot; &amp; 'bye' > &#10;"/>`,
    );
    expect(toAttribute("<a><|b/></a>")).toBe('<a |b=""/>');
    expect(toAttribute("<a><|b></b></a>")).toBe('<a |b=""/>');
  });

  it.each([
    ["the root", "<|a>1</a>"],
    ["a tag with attributes", '<a><|b c="1">2</b></a>'],
    ["a tag with tags", "<a><|b><c/></b></a>"],
    ["a tag with a comment", "<a><|b>1<!-- c --></b></a>"],
    ["a tag with a CDATA section", "<a><|b><![CDATA[1]]></b></a>"],
    ["a tag whose text has a line break", "<a><|b>1\n2</b></a>"],
    ["a tag with a bare ampersand", "<a><|b>1 & 2</b></a>"],
    ["one of several tags of a name", "<a><|b>1</b><b>2</b></a>"],
    ["a tag the parent has as an attribute", '<a b="1"><|b>2</b></a>'],
    ["a tag in the middle of text", "<a>some <|b>bold</b> text</a>"],
    ["a tag's text", "<a><b>te|xt</b></a>"],
    ["a tag that is not closed", "<a><|b>1</a>"],
    ["a tag in a parent that is not closed", "<a><|b>1</b>"],
    ["a tag with an entity of the DTD", "<a><|b>&ext;</b></a>"],
    ["a tag beside a no-break space", "<a>\u00a0\n  <|b>1</b>\n</a>"],
  ])("is not offered on %s", (_, text) => {
    expect(intention(editor(text), TO_ATTRIBUTE)).toBeUndefined();
  });
});

it("goes back and forth, and undoes in one step", () => {
  const text = '<r>\n  <user name="A" i|d="1"/>\n</r>';
  const view = editor(text);
  run(view, TO_TAG);
  expect(run(view, TO_ATTRIBUTE)).toBe('<r>\n  <user name="A" |id="1"/>\n</r>');
  undo(view);
  undo(view);
  expect(view.state.sliceDoc()).toBe(text.replace("|", ""));
});

it("keeps CRLF line breaks", () => {
  const view = editor('<a\r\n  c="2"\r\n  |b="1"/>', { extra: EditorState.lineSeparator.of("\r\n") });
  const caret = () => view.state.sliceDoc(view.state.selection.main.head).slice(0, 2);
  run(view, TO_TAG);
  expect(view.state.sliceDoc()).toBe('<a\r\n  c="2">\r\n  <b>1</b>\r\n</a>');
  expect(caret()).toBe("b>");
  run(view, TO_ATTRIBUTE);
  expect(view.state.sliceDoc()).toBe('<a\r\n  c="2"\r\n  b="1"/>');
  expect(caret()).toBe("b=");
});

it("is offered only for a single caret in an editable XML file", () => {
  for (const options of [{ readOnly: true }, { language: "axaml" }, { path: "/a/Main.xaml" }, { language: "html" }])
    expect(intention(editor('<a |b="1"/>', options), TO_TAG)).toBeUndefined();
  const view = editor('<a |b="1"/>');
  view.dispatch({ selection: { anchor: 3, head: 4 } });
  expect(intention(view, TO_TAG)).toBeUndefined();
});
