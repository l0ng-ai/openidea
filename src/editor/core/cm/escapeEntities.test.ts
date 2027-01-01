import { beforeAll, describe, expect, it } from "vitest";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { escapeEntities, escapeEntitiesSpec } from "./escapeEntities";

let xml: LanguageSupport;
beforeAll(async () => {
  xml = await languages.find((l) => l.name === "XML")!.load();
});

/** `doc` with each `⟦…⟧` selected (the whole text without one); the result keeps the markers. */
function run(doc: string, lang: Extension = html()): string | null {
  const ranges: Array<{ from: number; to: number }> = [];
  let text = "";
  let from = 0;
  for (const part of doc.split(/(⟦|⟧)/)) {
    if (part === "⟦") from = text.length;
    else if (part === "⟧") ranges.push({ from, to: text.length });
    else text += part;
  }
  if (!ranges.length) ranges.push({ from: 0, to: text.length });
  const state = EditorState.create({
    doc: text,
    selection: EditorSelection.create(ranges.map((r) => EditorSelection.range(r.from, r.to))),
    extensions: [EditorState.allowMultipleSelections.of(true), lang],
  });
  const spec = escapeEntitiesSpec(state);
  if (!spec) return null;
  const next = state.update(spec).state;
  let out = next.doc.toString();
  for (const r of [...next.selection.ranges].reverse())
    out = out.slice(0, r.from) + "⟦" + out.slice(r.from, r.to) + "⟧" + out.slice(r.to);
  return out;
}

describe("Encode XML/HTML Special Characters", () => {
  it("escapes markup characters in HTML and XML text", () => {
    expect(run("<<<")).toBe("⟦&lt;&lt;&lt;⟧");
    expect(run(">>>", xml)).toBe("⟦&gt;&gt;&gt;⟧");
    expect(run("<<<", xml)).toBe("⟦&lt;&lt;&lt;⟧");
    expect(run(`<p>a & b > c "q" 'a'</p>`)).toBe(`⟦<p>a &amp; b &gt; c &quot;q&quot; &apos;a&apos;</p>⟧`);
  });

  it("escapes a stray < or & between tags and leaves the tags alone", () => {
    expect(run("<a><</a>")).toBe("⟦<a>&lt;</a>⟧");
    expect(run("<p>if a < b</p>")).toBe("⟦<p>if a &lt; b</p>⟧");
    expect(run("<c>\n  amp  &    U+0026\n</c>", xml)).toBe("⟦<c>\n  amp  &amp;    U+0026\n</c>⟧");
    expect(run("<c>\n  lt   <    U+003C\n</c>", xml)).toBe("⟦<c>\n  lt   &lt;    U+003C\n</c>⟧");
  });

  it("escapes HTML 4 named characters in HTML only", () => {
    expect(run("<p>– © … € → ≠ é</p>")).toBe("⟦<p>&ndash; &copy; &hellip; &euro; &rarr; &ne; &eacute;</p>⟧");
    // XML has no named entities beyond the five predefined ones.
    expect(run("<p>– © &</p>", xml)).toBe("⟦<p>– © &amp;</p>⟧");
    // No HTML 4 name: CJK, astral characters, and U+2329 (HTML5 moved &lang; to U+27E8).
    expect(run("<p>漢 😀 〈 x</p>")).toBeNull();
  });

  it("escapes attribute values inside their quotes", () => {
    expect(run(`<a alt='–' b="x&y" c=d<e>t</a>`)).toBe(`⟦<a alt='&ndash;' b="x&amp;y" c=d&lt;e>t</a>⟧`);
    expect(run(`<a b='x<y' c="'">t</a>`, xml)).toBe(`⟦<a b='x&lt;y' c="&apos;">t</a>⟧`);
  });

  it("keeps malformed tags and unterminated attribute values as markup", () => {
    expect(run(`<a b=x"y>t</a>`)).toBeNull();
    expect(run(`<p =x>a & b</p>`)).toBe(`⟦<p =x>a &amp; b</p>⟧`);
    expect(run(`<a b='x' 'y'>t</a>`)).toBeNull();
    expect(run(`<a x=1>&</a>`, xml)).toBe(`⟦<a x=1>&amp;</a>⟧`);
    expect(run(`<a b=">t</a>`)).toBeNull();
    expect(run(`<a x="1>t</a>`, xml)).toBeNull();
    expect(run(`<a b=x&amp;y&#38;z&q>t</a>`)).toBe(`⟦<a b=x&amp;y&#38;z&amp;q>t</a>⟧`);
    expect(run("<p>a </ b</p>")).toBe("⟦<p>a &lt;/ b</p>⟧");
  });

  it("leaves references, comments, CDATA, scripts and styles alone", () => {
    expect(run("<p>x &amp; &#169; &copy;</p>")).toBeNull();
    expect(run("<!-- <c> & --><script>if (a<b && c>d) x('<')</script><style>a>b{}</style>")).toBeNull();
    expect(run("<!-- <c> --><![CDATA[<x> &]]><?pi a<b?><a>&amp;</a>", xml)).toBeNull();
  });

  it("keeps existing references when encoding textarea contents", () => {
    const encoded = "<textarea>&amp; &copy; &#65; &#x42; &amp; more</textarea>";
    expect(run("<textarea>&amp; &copy; &#65; &#x42; & more</textarea>")).toBe("⟦" + encoded + "⟧");
    expect(run(encoded)).toBeNull();
  });

  it("escapes only the selected text, in every selection", () => {
    expect(run("<a>⟦<⟧</a>\n<a>⟦<⟧</a>\n<a>⟦<⟧</a>\n")).toBe("<a>⟦&lt;⟧</a>\n<a>⟦&lt;⟧</a>\n<a>⟦&lt;⟧</a>\n");
    expect(run("<p>⟦a & b⟧ & c</p>")).toBe("<p>⟦a &amp; b⟧ & c</p>");
    expect(run("<p>a & b</p>⟦⟧")).toBeNull();
  });

  it("is a no-op the second time and in other languages", () => {
    const once = run("<p>a & – <</p>")!;
    expect(run(once)).toBeNull();
    expect(run("a < b && c", javascript())).toBeNull();
    expect(run("a < b & c", [])).toBeNull();
  });

  it("keeps a backward selection backward and does not edit a read-only file", () => {
    const state = EditorState.create({
      doc: "<p>&</p>",
      selection: EditorSelection.single(7, 0),
      extensions: [html()],
    });
    const next = state.update(escapeEntitiesSpec(state)!).state;
    expect(next.doc.toString()).toBe("<p>&amp;</p>");
    expect([next.selection.main.anchor, next.selection.main.head]).toEqual([11, 0]);
    let dispatched = 0;
    const readOnly = EditorState.create({ doc: "<p>&</p>", extensions: [html(), EditorState.readOnly.of(true)] });
    expect(escapeEntities({ state: readOnly, dispatch: () => dispatched++ })).toBe(false);
    expect(escapeEntities({ state, dispatch: () => dispatched++ })).toBe(true);
    expect(dispatched).toBe(1);
  });
});
