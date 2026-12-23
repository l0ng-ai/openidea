import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownSupport } from "./markdown";
import { markdownStyleChange, toggleMarkdownStyle, type MarkdownStyle } from "./markdownStyle";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `‹…›` marks a selection, `|` a caret. */
function make(text: string, readOnly = false) {
  const ranges = [];
  let doc = "";
  let anchor = 0;
  for (const char of text) {
    if (char === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (char === "‹") anchor = doc.length;
    else if (char === "›") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += char;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        markdownSupport(() => null),
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
      ],
    }),
  });
  views.push(view);
  return view;
}

function show({ state }: EditorView) {
  let text = state.doc.toString();
  for (const range of [...state.selection.ranges].reverse())
    text = range.empty
      ? `${text.slice(0, range.from)}|${text.slice(range.from)}`
      : `${text.slice(0, range.from)}‹${text.slice(range.from, range.to)}›${text.slice(range.to)}`;
  return text;
}

function toggle(text: string, style: MarkdownStyle = "bold") {
  const view = make(text);
  toggleMarkdownStyle(view, style);
  return show(view);
}

describe("toggleMarkdownStyle", () => {
  it.each<[MarkdownStyle, string, string]>([
    ["bold", "a ‹word› b", "a **‹word›** b"],
    ["italic", "a ‹word› b", "a *‹word›* b"],
    ["strikethrough", "a ‹word› b", "a ~~‹word›~~ b"],
    ["code", "a ‹word› b", "a `‹word›` b"],
  ])("adds and removes %s", (style, before, after) => {
    const view = make(before);
    expect(toggleMarkdownStyle(view, style)).toBe(true);
    expect(show(view)).toBe(after);
    toggleMarkdownStyle(view, style);
    expect(show(view)).toBe(before);
  });

  it("keeps the spaces at the ends of the selection outside the markers", () => {
    expect(toggle("a‹ word ›b")).toBe("a‹ **word** ›b");
  });

  it("removes the style when the markers are selected too", () => {
    expect(toggle("a ‹**word**› b")).toBe("a ‹word› b");
    expect(toggle("a ‹__word__› b")).toBe("a ‹word› b");
    expect(toggle("a *‹*word*›* b")).toBe("a ‹word› b");
  });

  it("removes the style around a caret", () => {
    expect(toggle("a **wo|rd** b")).toBe("a wo|rd b");
    expect(toggle("a `wo|rd` b", "code")).toBe("a wo|rd b");
  });

  it("starts a style at the caret, and takes the empty pair away again", () => {
    for (const style of ["bold", "italic", "strikethrough", "code"] as const) {
      const view = make("a | b");
      toggleMarkdownStyle(view, style);
      expect(show(view)).toBe(
        { bold: "a **|** b", italic: "a *|* b", strikethrough: "a ~~|~~ b", code: "a `|` b" }[style],
      );
      toggleMarkdownStyle(view, style);
      expect(show(view)).toBe("a | b");
    }
    expect(toggle("|")).toBe("**|**");
    expect(toggle("**|**", "italic")).toBe("***|***");
    expect(toggle("***|***", "italic")).toBe("**|**");
  });

  it("restyles only the selected part", () => {
    expect(toggle("**one ‹two› three**")).toBe("**one** ‹two› **three**");
    expect(toggle("**one ‹two›**")).toBe("**one** ‹two›");
    expect(toggle("__one ‹two› three__")).toBe("**one** ‹two› **three**");
  });

  it("joins the selection with styled text it touches", () => {
    expect(toggle("‹one **two** three›")).toBe("**‹one two three›**");
    expect(toggle("**one t‹wo** three›")).toBe("**one t‹wo three›**");
    expect(toggle("**one**‹two›")).toBe("**one‹two›**");
  });

  it("combines different styles", () => {
    expect(toggle("**‹word›**", "italic")).toBe("***‹word›***");
    expect(toggle("***‹word›***", "italic")).toBe("**‹word›**");
    expect(toggle("***‹word›***")).toBe("*‹word›*");
    expect(toggle("‹***word***›")).toBe("‹*word*›");
    expect(toggle("**one**‹two›", "italic")).toBe("**one**_‹two›_");
  });

  it("does not cut links, code or other styles in half", () => {
    expect(toggle("‹see [the› docs](url) now")).toBe("**‹see [the› docs](url)** now");
    expect(toggle("[the ‹docs›](url)")).toBe("[the **‹docs›**](url)");
    expect(toggle("[docs](‹url›)")).toBe("**[docs](‹url›)**");
    expect(toggle("run `np‹m i›` now")).toBe("run **`np‹m i›`** now");
    expect(toggle("‹one *two› three*")).toBe("**‹one *two› three***");
    expect(toggle("**one [two ‹three›](u) four**")).toBe("**one** [two ‹three›](u) **four**");
  });

  it("formats each paragraph, list item, heading and table cell on its own", () => {
    expect(toggle("‹one\n\ntwo›")).toBe("**‹one**\n\n**two›**");
    expect(toggle("‹- one\n- [ ] two›")).toBe("‹- **one**\n- [ ] **two›**");
    expect(toggle("‹## one ##›")).toBe("‹## **one** ##›");
    expect(toggle("‹**one**\n\n**two**›")).toBe("‹one\n\ntwo›");
    expect(toggle("‹**one**\n\ntwo›")).toBe("‹**one**\n\n**two›**");
  });

  it("wraps the cells of a table row, not the row", () => {
    const view = make("|");
    const doc = "| a | b |\n| - | - |\n| c | d |";
    view.dispatch({ changes: { from: 0, insert: doc }, selection: { anchor: 0, head: doc.length } });
    toggleMarkdownStyle(view, "bold");
    expect(view.state.doc.toString()).toBe("| **a** | **b** |\n| - | - |\n| **c** | **d** |");
    toggleMarkdownStyle(view, "bold");
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("picks backticks the text does not contain", () => {
    expect(toggle("‹a`b›", "code")).toBe("``‹a`b›``");
    expect(toggle("``a`‹b›``", "code")).toBe("`` a` ``‹b›");
    expect(toggle("‹`a›", "code")).toBe("`` ‹`a› ``");
    expect(toggle("`` ‹`a› ``", "code")).toBe("‹`a›");
  });

  it("handles every caret, adding when some of them lack the style", () => {
    expect(toggle("‹one› ‹two›")).toBe("**‹one›** **‹two›**");
    expect(toggle("**‹one›** ‹two›")).toBe("**‹one›** **‹two›**");
    expect(toggle("**‹one›** **‹two›**")).toBe("‹one› ‹two›");
    expect(toggle("**o|n|e**")).toBe("o|n|e");
  });

  it("leaves code blocks, HTML blocks and read-only text alone", () => {
    for (const text of ["```\n‹code›\n```", "```\nco|de\n```", "<div>\n‹text›\n</div>", "    ‹code›", "`a|b`"]) {
      const view = make(text);
      expect(toggleMarkdownStyle(view, "bold")).toBe(false);
      expect(show(view)).toBe(text);
    }
    expect(toggleMarkdownStyle(make("‹word›", true), "bold")).toBe(false);
  });

  it("leaves punctuation out when the markers would not work around it", () => {
    for (const [before, after] of [
      ["‹Note:›text", "**‹Note**:›text"],
      ["这是‹“重点”›内容", "这是‹“**重点**”›内容"],
    ]) {
      const view = make(before!);
      toggleMarkdownStyle(view, "bold");
      expect(show(view)).toBe(after);
      toggleMarkdownStyle(view, "bold");
      expect(show(view)).toBe(before);
    }
    expect(toggle("‹Note:› text")).toBe("**‹Note:›** text");
    expect(toggle("**foo ‹bar›, baz**")).toBe("**foo** ‹bar›, **baz**");
    expect(toggle("pre‹[a](u)› b")).toBe("**pre‹[a](u)›** b");
    expect(toggle("**pre‹fix›[a](u) b**")).toBe("**pre**‹fix›[a](u) **b**");
  });

  it("keeps the markers behind the > of a quote", () => {
    expect(toggle("> a\n‹> b›")).toBe("> a\n‹> **b›**");
    expect(toggle("> **‹a›\n> b**")).toBe("> ‹a›\n> **b**");
    expect(toggle("> **a\n> ‹b›**")).toBe("> **a**\n> ‹b›");
    expect(toggle("> a\n‹> b›", "code")).toBe("> a\n‹> `b›`");
  });

  it("moves a caret beside styled text into it", () => {
    expect(toggle("**word**|")).toBe("**word|**");
    expect(toggle("|`word`", "code")).toBe("`|word`");
  });

  it("takes an empty pair away inside another style", () => {
    for (const [text, style] of [
      ["**bold |**", "italic"],
      ["*it |*", "bold"],
      ["*|it*", "bold"],
    ] as const) {
      const view = make(text);
      toggleMarkdownStyle(view, style);
      expect(show(view)).not.toBe(text);
      toggleMarkdownStyle(view, style);
      expect(show(view)).toBe(text);
    }
  });

  it("does not take asterisks in code for an empty pair", () => {
    for (const [text, style] of [
      ["```\nf(**|**)\n```", "bold"],
      ["```\n/*|*/\n```", "italic"],
      ["```\na~~|~~b\n```", "strikethrough"],
      ["<div>\n**|**\n</div>", "bold"],
    ] as const)
      expect(toggle(text, style)).toBe(text);
    const view = make("|");
    toggleMarkdownStyle(view, "strikethrough");
    toggleMarkdownStyle(view, "strikethrough");
    expect(show(view)).toBe("|");
  });

  it("does not apply at a caret on a link", () => {
    for (const text of ["[do|cs](url)", "[docs](#u|rl)", "<https://a|.b>", "![al|t](url)"])
      expect(toggleMarkdownStyle(make(text), "bold")).toBe(false);
    expect(toggle("[**do|cs**](url)")).toBe("[do|cs](url)");
  });

  it("handles a long paragraph with many styles quickly", () => {
    const text = "word *it* `c` text ".repeat(5000).trim();
    let { state } = make(`‹${text}›`);
    const start = performance.now();
    for (let i = 0; i < 2; i++) state = state.update(markdownStyleChange(state, "bold")!).state;
    expect(performance.now() - start).toBeLessThan(3000);
    expect(state.doc.toString() === text).toBe(true);
  });

  it.each<[MarkdownStyle, string, string]>([
    ["bold", "‹https://a.b›", "**‹https://a.b›**"],
    ["bold", "‹- one\n- https://a.b›", "‹- **one**\n- **https://a.b›**"],
    ["bold", "‹one\n\n![](u)\n\ntwo›", "**‹one**\n\n**![](u)**\n\n**two›**"],
    ["code", "‹a **b›** c", "`‹a **b›**` c"],
    ["code", "‹a [b›](u) c", "`‹a [b›](u)` c"],
    ["code", "press ` or ‹Esc› now", "press ` or ``‹Esc›`` now"],
    ["italic", "**Note**‹: re›ad", "**Note**‹: *re›*ad"],
  ])("takes %s off again: %s", (style, before, after) => {
    const view = make(before);
    toggleMarkdownStyle(view, style);
    expect(show(view)).toBe(after);
    toggleMarkdownStyle(view, style);
    expect(show(view)).toBe(before);
  });

  it("ignores blocks where only markers are selected", () => {
    expect(toggle("**one‹**\n\n**two**›")).toBe("**one‹**\n\ntwo›");
  });

  it("escapes characters that would break the markers", () => {
    expect(toggle("C:\\‹dir› x")).toBe("C:\\\\**‹dir›** x");
    expect(toggle("C:\\‹dir› x", "code")).toBe("C:\\\\`‹dir›` x");
    expect(toggle("‹C:\\dir\\› x")).toBe("**‹C:\\dir\\›\\** x");
    expect(toggle("‹Price* today›")).toBe("**‹Price\\* today›**");
    expect(toggle("‹Price\\* today›")).toBe("**‹Price\\* today›**");
  });

  it("does not make a fence of a single tilde", () => {
    expect(toggle("~‹d›~ x\n\nafter", "strikethrough")).toBe("~‹d›~ x\n\nafter");
    expect(toggle("‹~d~› x\n\nafter", "strikethrough")).toBe("~~\\‹~d\\~›~~ x\n\nafter");
  });

  it("puts a caret pair after the marks that start a line", () => {
    expect(toggle("|# Head")).toBe("# **|**Head");
    expect(toggle("|- [ ] task")).toBe("- [ ] **|**task");
    expect(toggle("> |- item")).toBe("> - **|**item");
  });

  it("does not break rules, fences, underlines and tables at a caret", () => {
    for (const text of ["|---", "|```\ncode\n```", "Head\n==|=", "Head\n|---", "#|"])
      expect(toggleMarkdownStyle(make(text), "bold")).toBe(false);
    const doc = "| a |\n| - |\n| c |";
    for (const at of [0, 5, 6, 9, 11, 12, 17]) {
      const state = make("|").state.update({ changes: { from: 0, insert: doc }, selection: { anchor: at } }).state;
      expect(markdownStyleChange(state, "bold")).toBeNull();
    }
  });

  it("leaves front matter alone", () => {
    expect(toggle("‹---\ntitle: x\n---\n\ntext›")).toBe("‹---\ntitle: x\n---\n\n**text›**");
    expect(toggleMarkdownStyle(make("---\ntit|le: x\n---\n"), "bold")).toBe(false);
  });
});
