import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { intentionProviders, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { htmlMissingClosingTagExtension, missingClosingTags } from "./htmlMissingClosingTag";

const find = (source: string) => missingClosingTags(EditorState.create({ doc: source }).doc);

/** `source` with every missing tag written, inner elements first. */
const complete = (source: string) =>
  find(source)
    .sort((a, b) => b.end - a.end || a.from - b.from)
    .reduce((text, { name, end }) => `${text.slice(0, end)}</${name}>${text.slice(end)}`, source);

describe("missing closing tags", () => {
  it.each([
    ["list items", "<ul>\n  <li>a\n  <li>b\n</ul>", "<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>"],
    ["a nested list", "<ul><li>a<ul><li>b</ul><li>c</ul>", "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>"],
    ["a paragraph before a block", "<div><p>a <div>b</div></div>", "<div><p>a</p> <div>b</div></div>"],
    ["a paragraph at the end of its parent", "<div>\n  <p>a\n</div>", "<div>\n  <p>a</p>\n</div>"],
    [
      "a paragraph in a list item or a cell",
      "<ul><li><p>a<li><p>b</ul><table><tr><td><p>a<td>b</table>",
      "<ul><li><p>a</p></li><li><p>b</p></li></ul><table><tr><td><p>a</p></td><td>b</td></tr></table>",
    ],
    ["terms", "<dl><dt>a<dd>b<dt>c<dd>d</dl>", "<dl><dt>a</dt><dd>b</dd><dt>c</dt><dd>d</dd></dl>"],
    [
      "a table",
      "<table><caption>t<colgroup><col><col><thead><tr><th>h<tbody><tr><td>a<td>b<tr><td>c<tfoot><tr><td>d</table>",
      "<table><caption>t</caption><colgroup><col><col></colgroup><thead><tr><th>h</th></tr></thead>" +
        "<tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></tbody><tfoot><tr><td>d</td></tr></tfoot></table>",
    ],
    [
      "options",
      "<select><option>a<option>b<optgroup><option>c<optgroup><option>d</select>",
      "<select><option>a</option><option>b</option><optgroup><option>c</option></optgroup>" +
        "<optgroup><option>d</option></optgroup></select>",
    ],
    ["ruby text", "<ruby>漢<rp>(<rt>kan<rp>)</ruby>", "<ruby>漢<rp>(</rp><rt>kan</rt><rp>)</rp></ruby>"],
    [
      "the page itself",
      "<!doctype html>\n<html>\n<head>\n<title>t</title>\n<body>\n<p>a\n",
      "<!doctype html>\n<html>\n<head>\n<title>t</title></head>\n<body>\n<p>a</p></body></html>\n",
    ],
    ["a comment in the element", "<ul><li>a <!-- c -->\n<li>b</li></ul>", "<ul><li>a <!-- c --></li>\n<li>b</li></ul>"],
    [
      "a cell with a no-break space",
      "<table><tr><td>\u00a0 <td>b\u3000</table>",
      "<table><tr><td>\u00a0</td> <td>b\u3000</td></tr></table>",
    ],
    [
      "options before a separator",
      "<p><select><optgroup><option>a<hr><option>b</select></p>",
      "<p><select><optgroup><option>a</option></optgroup><hr><option>b</option></select></p>",
    ],
    [
      "a head that text ends",
      "<html><head><title>t</title>\n a <p>b</p></html>",
      "<html><head><title>t</title></head>\n a <p>b</p></html>",
    ],
    [
      "an item after one with a stray closing tag",
      "<ul><li>a<ul><li>b</li></li></ul><li>c</ul>",
      "<ul><li>a<ul><li>b</li></li></ul><li>c</li></ul>",
    ],
    ["an empty element", "<table><tr><td> <td>b</table>", "<table><tr><td></td> <td>b</td></tr></table>"],
    ["the case of the name", "<UL><LI CLASS=x>a<Li>b</UL>", "<UL><LI CLASS=x>a</LI><Li>b</Li></UL>"],
    [
      "an inner table",
      "<table><tr><td><table><tr><td>a</table></table>",
      "<table><tr><td><table><tr><td>a</td></tr></table></td></tr></table>",
    ],
  ])("adds the tags of %s", (_name, source, expected) => {
    expect(complete(source)).toBe(expected);
    expect(find(complete(source))).toEqual([]);
  });

  it.each([
    ["closed elements", "<ul><li>a</li></ul><p>b</p>"],
    ["void elements", "<div><br><img src=a><input><hr></div>"],
    ["elements that need their closing tag", "<div><span>a"],
    ["scripts, comments and text areas", "<script>'<li>'</script><!-- <li> --><textarea><li></textarea>"],
    ["a list in a closed item", "<ul><li><ul><li>a</li></ul></li></ul>"],
    ["a cell of an outer table", "<table><tr><td><table><tr><td>a</td></tr></table></td></tr></table>"],
    ["a paragraph around a button with a block", "<p><button><div>a</div></button></p>"],
    ["a closing tag that comes too late", "<p><div>a</div></p><p>b</p>"],
    ["an element with an unclosed inline element", "<ul><li><b>a<li>b</li></ul>"],
    ["a paragraph that </span> can't end", "<div><span><p>a</span> b</div>"],
    ["a self-closing tag", "<div><p/>a</div>"],
    ["a tag being typed", "<ul><li"],
    ["elements before a tag that isn't complete", '<ul><li>a<li>b <a href="x\n</ul>'],
    ["elements before a comment that isn't complete", "<p>a <!-- b"],
    ["a closing tag with an attribute", "<p>a</p x=1><p>b</p>"],
    ["SVG", '<svg><path d="M0 0"/><title>a</title></svg>'],
    ["branches of a template", "{% if a %}<li>{% else %}<li class=b>{% endif %}x</li>"],
    ["PHP", "<ul><?php foreach ($a as $b) { ?><li>a<?php } ?></ul>"],
  ])("leaves %s alone", (_name, source) => {
    expect(find(source)).toEqual([]);
  });
});

describe("in the editor", () => {
  const path = "/project/page.html";
  const ctx = { path, language: "html", virtual: false, readOnly: false, doc: 1 } as EditorDocContext;
  let view: EditorView | undefined;
  const open = (doc: string, over: Partial<EditorDocContext> = {}) =>
    (view = new EditorView({
      state: EditorState.create({ doc, extensions: htmlMissingClosingTagExtension({ ...ctx, ...over }) }),
    }));
  const actions = (editor: EditorView, pos: number) => {
    editor.dispatch({ selection: { anchor: pos } });
    return editor.state.facet(intentionProviders).flatMap((provider) => provider(editor));
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    view?.destroy();
    view = undefined;
    vi.useRealTimers();
  });

  it("offers the tag on the name of the element, without highlighting it", () => {
    const editor = open("<ul>\n  <li>a\n  <li>b</li>\n</ul>");
    expect(diagnosticsFor(path).map(({ message, severity }) => [message, severity])).toEqual([
      ["Element <li> is missing an end tag", "hint"],
    ]);
    expect(actions(editor, 11)).toEqual([]);
    const [action, ...rest] = actions(editor, 9);
    expect(rest).toEqual([]);
    expect(action!.label).toBe("Add </li>");
    action!.run();
    expect(editor.state.doc.toString()).toBe("<ul>\n  <li>a</li>\n  <li>b</li>\n</ul>");
    vi.advanceTimersByTime(300);
    expect(diagnosticsFor(path)).toEqual([]);
    expect(actions(editor, 9)).toEqual([]);
  });

  it("doesn't change a document that was edited while the popup was open", () => {
    const editor = open("<ul><li>a</ul>");
    const [action] = actions(editor, 6);
    editor.dispatch({ changes: { from: 0, insert: "<p>x</p>" } });
    action!.run();
    expect(editor.state.doc.toString()).toBe("<p>x</p><ul><li>a</ul>");
  });

  it("reads a document once for its marks and its actions", () => {
    const editor = open("<ul><li>a</ul>");
    const parse = vi.spyOn(Object.getPrototypeOf(editor.state.doc), "toString");
    expect(actions(editor, 6)).toHaveLength(1);
    expect(actions(editor, 0)).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it.each([
    ["another language", { language: "vue" }],
    ["a read-only file", { readOnly: true }],
  ])("ignores %s", (_name, over) => {
    open("<ul><li>a</ul>", over);
    expect(diagnosticsFor(path)).toEqual([]);
  });
});
