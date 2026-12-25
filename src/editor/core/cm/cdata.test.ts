import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { parsedState } from "@/test/parsedState";
import { cdata } from "./cdata";
import { prefsExtension } from "./prefs";

const TO_CDATA = "Convert text to CDATA";
const TO_TEXT = "Convert CDATA to text";
const xml = await languages.find((l) => l.name === "XML")!.load();

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An XML editor on `text`, the caret at `|`. */
function editor(text: string, extensions: Extension = cdata): EditorView {
  const view = new EditorView({
    state: parsedState({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [xml, history(), extensions],
    }),
  });
  views.push(view);
  return view;
}

const labels = (view: EditorView) => contributedIntentions(view).map((i) => i.label);

/** The text after running the intention, the caret marked again. */
function apply(view: EditorView, label: string): string {
  void contributedIntentions(view)
    .find((i) => i.label === label)!
    .run();
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

/** What an XML parser reads as the root element's text. */
const textOf = (view: EditorView) =>
  new DOMParser().parseFromString(view.state.doc.toString(), "application/xml").documentElement.textContent;

describe("Convert text to CDATA", () => {
  it.each([
    ["plain text", "<a>so|me</a>", "<a><![CDATA[so|me]]></a>"],
    ["references", "<a>x &lt; y &|amp;&amp; z</a>", "<a><![CDATA[x < y |&& z]]></a>"],
    ["text that is only references", "<a>&lt;b|&gt;</a>", "<a><![CDATA[<b|>]]></a>"],
    ["quotes", "<a>|&quot;&apos;</a>", "<a>|<![CDATA[\"']]></a>"],
    ["character references", "<a>|&#65;&#x1F600;&#10;.</a>", "<a>|<![CDATA[A\u{1F600}\n.]]></a>"],
    ["a reference that looks escaped twice", "<a>|&amp;lt;</a>", "<a>|<![CDATA[&lt;]]></a>"],
    ["a bare ampersand", "<a>x | & y</a>", "<a><![CDATA[x | & y]]></a>"],
    ["bare ampersands before the caret", "<a>x && y|</a>", "<a><![CDATA[x && y|]]></a>"],
    ["bare ampersands after the caret", "<a>|x &&& y</a>", "<a>|<![CDATA[x &&& y]]></a>"],
    ["several lines", "<a>\n  x|\n  y\n</a>", "<a><![CDATA[\n  x|\n  y\n]]></a>"],
    ["the caret at the end of the text", "<a>x|</a>", "<a><![CDATA[x|]]></a>"],
    ["only the text up to the next markup", "<a>x|<b/>y</a>", "<a><![CDATA[x|]]><b/>y</a>"],
    ["]]&gt;", "<a>|x]]&gt;y</a>", "<a>|<![CDATA[x]]]]><![CDATA[>y]]></a>"],
    ["]]&gt; twice", "<a>|]]&gt;]]&gt;</a>", "<a>|<![CDATA[]]]]><![CDATA[>]]]]><![CDATA[>]]></a>"],
    ["]]&gt; in references", "<a>|&#93;]&#62;</a>", "<a>|<![CDATA[]]]]><![CDATA[>]]></a>"],
    ["a literal ]]>", "<a>|x]]>y</a>", "<a>|<![CDATA[x]]]]><![CDATA[>y]]></a>"],
  ])("takes %s", (_, text, expected) => {
    const view = editor(text);
    expect(labels(view)).toEqual([TO_CDATA]);
    expect(apply(view, TO_CDATA)).toBe(expected);
  });

  it.each([
    ["on whitespace between elements", "<a>\n | <b/></a>"],
    ["in a tag name", "<a|b>x</ab>"],
    ["in an attribute value", '<a b="x|y">z</a>'],
    ["in a comment", "<a><!-- x|y --></a>"],
    ["in a processing instruction", "<a><?p x|y?></a>"],
    ["outside the root element", "x|y<a/>"],
    ["with an entity from the DTD", "<a>x|y &company;</a>"],
    ["with a carriage return", "<a>x|y&#13;</a>"],
    ["with a number that is no character", "<a>x|y&#0;</a>"],
    ["with a surrogate", "<a>x|y&#xD800;</a>"],
    ["with a number out of range", "<a>x|y&#x110000;</a>"],
    ["in an element that is not closed", "<a>x|y"],
  ])("is not offered %s", (_, text) => {
    expect(labels(editor(text))).toEqual([]);
  });
});

describe("Convert CDATA to text", () => {
  it.each([
    ["markup characters", "<a><![CDATA[x < y |&& z > 0]]></a>", "<a>x &lt; y |&amp;&amp; z &gt; 0</a>"],
    ["what looks like a reference", "<a><![CDATA[|&lt;]]></a>", "<a>|&amp;lt;</a>"],
    ["adjacent sections", "<a><![CDATA[x]]]]><![CDATA[>|y]]></a>", "<a>x]]&gt;|y</a>"],
    ["]] before a > in the text", "<a><![CDATA[|x[y[0]]]]>> 5</a>", "<a>|x[y[0]]&gt; 5</a>"],
    ["] before a ]> in the text", "<a><![CDATA[|x]]]>]> 5</a>", "<a>|x]]&gt; 5</a>"],
    ["] between a ] and a > in the text", "<a>x]<![CDATA[|]]]>></a>", "<a>x]|]&gt;</a>"],
    ["]] at the end of the text", "<a><![CDATA[|x]]]]></a>", "<a>|x]]</a>"],
    ["an empty section", "<a><![CDATA[|]]></a>", "<a>|</a>"],
    ["the caret in the opening", "<a><![CD|ATA[x]]></a>", "<a>|x</a>"],
    ["only the section, not the text around it", "<a>x<![CDATA[<|b>]]><c/></a>", "<a>x&lt;|b&gt;<c/></a>"],
  ])("takes %s", (_, text, expected) => {
    const view = editor(text);
    expect(labels(view)).toEqual([TO_TEXT]);
    expect(apply(view, TO_TEXT)).toBe(expected);
  });

  it("is not offered in a section that is not closed", () => {
    expect(labels(editor("<a><![CDATA[x|y</a>"))).toEqual([]);
  });
});

it("offers both where text meets a section", () => {
  expect(labels(editor("<a>x|<![CDATA[y]]></a>"))).toEqual([TO_CDATA, TO_TEXT]);
});

it.each(["<a>|x &lt; ]]&gt; &#93;&#93;&#62; &amp;amp; &quot;&#x1F600;</a>", "<a>\n|  a]]]&gt;&gt; b\n</a>"])(
  "keeps the element's text in %s",
  (text) => {
    const view = editor(text);
    const before = textOf(view);
    apply(view, TO_CDATA);
    expect(view.state.doc.toString()).toContain("<![CDATA[");
    expect(textOf(view)).toBe(before);
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("CDATA") } });
    apply(view, TO_TEXT);
    expect(view.state.doc.toString()).not.toContain("CDATA");
    expect(textOf(view)).toBe(before);
  },
);

it("undoes in one step", () => {
  const view = editor("<a>|x &lt; y</a>");
  apply(view, TO_CDATA);
  undo(view);
  expect(view.state.doc.toString()).toBe("<a>x &lt; y</a>");
});

it("leaves the document alone when the text is gone by the time it runs", () => {
  const view = editor("<a>x|y</a>");
  const [intention] = contributedIntentions(view);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "<b/>" } });
  void intention!.run();
  expect(view.state.doc.toString()).toBe("<b/>");
});

it("is not offered on a selection or in a read-only editor", () => {
  const view = editor("<a>x|y</a>");
  view.dispatch({ selection: EditorSelection.range(3, 5) });
  expect(labels(view)).toEqual([]);
  expect(labels(editor("<a>x|y</a>", [cdata, EditorState.readOnly.of(true)]))).toEqual([]);
});

it.each([
  ["xml", false, [TO_CDATA]],
  ["axaml", false, [TO_CDATA]],
  ["uxml", false, [TO_CDATA]],
  ["xml", true, []],
  ["html", false, []],
])("is part of the editor for %s (read-only: %s)", (language, readOnly, expected) => {
  const prefs = { prefs: validateEditorExtras({}), path: "", showWhitespace: false, hardWrapAt: 120 };
  const offered = labels(editor("<a>x|y</a>", prefsExtension({ ...prefs, readOnly, language })));
  // Other intentions of the editor, such as Split current tag, are not this module's.
  expect(offered.filter((label) => label.includes("CDATA"))).toEqual(expected);
});
