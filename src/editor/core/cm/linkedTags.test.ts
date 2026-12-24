import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { history, isolateHistory, redo, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import { linkedTags } from "./linkedTags";
import { prefsExtension } from "./prefs";
import { angular } from "./angular";
import { astro } from "./astro";
import { django } from "./django";
import { freemarker } from "./freemarker";
import { jinjaHtml } from "./jinja";
import { gsp } from "./gsp";
import { jsp } from "./jsp";
import { razor } from "./razor";
import { svelte } from "./svelte";
import { twig } from "./twig";
import { vueLanguage } from "./vue";
import { validateEditorExtras } from "@/platform/editorSettings";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const extensions: Extension = [html(), linkedTags];

/** `|` marks carets, `[`/`]` a selection. */
function make(text: string, extra: Extension = []) {
  return makeWith([EditorState.allowMultipleSelections.of(true), extensions, extra], text);
}

/** Like `make`, with the full extension list spelled out. */
function makeWith(extensions: Extension, text: string) {
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = -1;
  for (const ch of text) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "[") anchor = doc.length;
    else if (ch === "]") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges.length ? ranges : [EditorSelection.cursor(0)]),
      extensions,
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function show(view: EditorView): string {
  const { doc, selection } = view.state;
  let out = doc.toString();
  for (const r of [...selection.ranges].sort((a, b) => b.from - a.from))
    out = r.empty
      ? out.slice(0, r.head) + "|" + out.slice(r.head)
      : out.slice(0, r.from) + "[" + out.slice(r.from, r.to) + "]" + out.slice(r.to);
  return out;
}

/** Types `text` at every caret / over every selection, as typing does. */
function type(view: EditorView, text: string) {
  const { state } = view;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.from, to: r.to, insert: text },
      range: EditorSelection.cursor(r.from + text.length),
    })),
    { userEvent: "input.type" },
  );
}

/** One Backspace at every caret, or over every selection. */
function backspace(view: EditorView) {
  const { state } = view;
  view.dispatch(
    state.changeByRange((r) => {
      const from = r.empty ? Math.max(0, r.head - 1) : r.from;
      return { changes: { from, to: r.to }, range: EditorSelection.cursor(from) };
    }),
    { userEvent: "delete.backward" },
  );
}

/** One Delete after every caret. */
function deleteForward(view: EditorView) {
  const { state } = view;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.head, to: Math.min(state.doc.length, r.head + 1) },
      range: EditorSelection.cursor(r.head),
    })),
    { userEvent: "delete.forward" },
  );
}

describe("linked html tags", () => {
  it("renames the closing tag while the opening one is typed", () => {
    const v = make('<div| class="container">\n  Content\n</div>');
    type(v, "ision");
    expect(v.state.doc.toString()).toBe('<division class="container">\n  Content\n</division>');
    // The caret stays where the user typed, not in the mirrored tag.
    expect(show(v)).toBe('<division| class="container">\n  Content\n</division>');
  });

  it("renames the opening tag while the closing one is typed", () => {
    const v = make('<div class="container">\n  Content\n</div|>');
    type(v, "ision");
    expect(v.state.doc.toString()).toBe('<division class="container">\n  Content\n</division>');
  });

  it("renames a name typed at its start", () => {
    const v = make("<|div></div>");
    type(v, "s");
    expect(v.state.doc.toString()).toBe("<sdiv></sdiv>");
  });

  it("follows deletions", () => {
    const v = make("<div|></div>");
    backspace(v);
    expect(v.state.doc.toString()).toBe("<di></di>");
    backspace(v);
    expect(v.state.doc.toString()).toBe("<d></d>");
  });

  it("follows a selection replaced with a new name", () => {
    const v = make("<[div]>x</div>");
    type(v, "article");
    expect(v.state.doc.toString()).toBe("<article>x</article>");
    expect(show(v)).toBe("<article|>x</article>");
  });

  it("pairs the outer tags of nested same-name elements", () => {
    const v = make("<div>\n  <div>inner</div>\n</div|>");
    type(v, "s");
    expect(v.state.doc.toString()).toBe("<divs>\n  <div>inner</div>\n</divs>");
  });

  it("pairs the inner tags of nested same-name elements", () => {
    const v = make("<div>\n  <div|>inner</div>\n</div>");
    type(v, "s");
    expect(v.state.doc.toString()).toBe("<div>\n  <divs>inner</divs>\n</div>");
  });

  it("renames two elements with one caret each", () => {
    const v = make("<p|>one</p>\n<h2|>two</h2>");
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<px>one</px>\n<h2x>two</h2x>");
  });

  it("leaves both tags alone when the caret edits both at once", () => {
    const v = make("<div|></div|>");
    type(v, "s");
    expect(v.state.doc.toString()).toBe("<divs></divs>");
  });

  it("mirrors only the caret inside a tag name", () => {
    const v = make("<p|>one\nplain| text\n</p>");
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<px>one\nplainx text\n</px>");
  });

  it("skips rather than guesses with two carets in one name", () => {
    const v = make("<di|v|></div>");
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<dixvx></div>");
  });

  it("does not touch other tags or attributes", () => {
    const v = make('<div class="container" |>\n  <span>keep</span>\n</div>');
    type(v, "x");
    expect(v.state.doc.toString()).toBe('<div class="container" x>\n  <span>keep</span>\n</div>');
  });

  it("skips void and self-closing tags", () => {
    const v = make("<p>before</p>\n<img|>\n<br>");
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<p>before</p>\n<imgx>\n<br>");
    const selfClosing = make("<p>before</p>\n<div|/>");
    type(selfClosing, "x");
    expect(selfClosing.state.doc.toString()).toBe("<p>before</p>\n<divx/>");
  });

  it("skips unclosed elements and stray close tags", () => {
    const v = make("<div|>unclosed");
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<divx>unclosed");
    const stray = make("<p>before</p>\n</div|>");
    type(stray, "x");
    expect(stray.state.doc.toString()).toBe("<p>before</p>\n</divx>");
  });

  it("keeps a partially typed tag unmirrored", () => {
    const v = make("<di|v");
    type(v, "s");
    expect(v.state.doc.toString()).toBe("<disv");
  });

  it("does not follow structural characters typed at the name's edge", () => {
    // `/` would make the open tag self-closing; `>` would end it; `?`/`!` start PI/comment/CDATA.
    const v = make("<div|></div>");
    type(v, "/");
    expect(v.state.doc.toString()).toBe("<div/></div>");
    const closing = make("<div>content</di|v>");
    type(closing, ">");
    expect(closing.state.doc.toString()).toBe("<div>content</di>v>");
    for (const ch of ["?", "!", "[", ",", "#", "@", "$", "%", "*"]) {
      const w = make("<|div>content</div>");
      type(w, ch);
      expect(w.state.doc.toString()).toBe(`<${ch}div>content</div>`);
      backspace(w);
      expect(w.state.doc.toString()).toBe("<div>content</div>");
    }
    for (const ch of ["1", "-", "."]) {
      const w = make("<|div>content</div>");
      type(w, ch);
      expect(w.state.doc.toString()).toBe(`<${ch}div>content</div>`);
      backspace(w);
      expect(w.state.doc.toString()).toBe("<div>content</div>");
    }
    for (const ch of [",", "#", "@", "$", "%", "*"]) {
      const w = make("<div|>content</div>");
      type(w, ch);
      expect(w.state.doc.toString()).toBe(`<div${ch}>content</div>`);
      backspace(w);
      expect(w.state.doc.toString()).toBe("<div>content</div>");
    }
  });

  it("preserves Unicode combining marks in HTML tag names", () => {
    const v = make("<cafe|>x</cafe>");
    type(v, "\u0301");
    expect(v.state.doc.toString()).toBe("<cafe\u0301>x</cafe\u0301>");
  });

  it("does not extend the outer document when editing an unclosed tag inside a closed nested script mount", () => {
    const tail = "<section><p>some text content here for testing</p></section>\n".repeat(8000);
    for (const mime of ["text/html", "text/typescript-jsx"]) {
      const inner = mime === "text/html" ? "<unclosed|>hi" : "const a = <unclosed|>hi;";
      const doc = `<script type="${mime}">${inner}</script>\n${tail}`;
      const v = make(doc);
      const before = syntaxTree(v.state).length;
      type(v, "x");
      expect(syntaxTree(v.state).length, mime).toBeLessThan(before + 4096);
    }
  });

  it("restores an emptied HTML tag pair on the next edit and undoes as one step", () => {
    const v = make('<div| class="a">x</div>', history());
    for (let i = 0; i < 3; i++) backspace(v);
    expect(show(v)).toBe('<| class="a">x</>');
    v.dispatch({ annotations: isolateHistory.of("after") });
    for (const ch of "span") type(v, ch);
    expect(show(v)).toBe('<span| class="a">x</span>');
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe('<| class="a">x</>');
    expect(redo(v)).toBe(true);
    expect(show(v)).toBe('<span| class="a">x</span>');
    // Pre-existing malformed `<>x</>` is never treated as a JSX fragment in HTML.
    const stray = make("<|>x</>");
    type(stray, "p");
    expect(stray.state.doc.toString()).toBe("<p>x</>");
  });

  // #5314: removing a tag piece by piece is a deletion, not a rename. Once its `>` (or `</`)
  // is gone the tag is incomplete, and the name edits after that must not follow.
  describe("deleting a whole tag", () => {
    it("leaves the opening tag alone while the closing tag is backspaced away", () => {
      const v = make("<div>x</div>|");
      for (let i = 0; i < "</div>".length; i++) backspace(v);
      expect(show(v)).toBe("<div>x|");
    });

    it("leaves the closing tag alone while the opening tag is backspaced away", () => {
      const v = make("<div>|x</div>");
      for (let i = 0; i < "<div>".length; i++) backspace(v);
      expect(show(v)).toBe("|x</div>");
    });

    it("leaves the opening tag alone when the closing tag is deleted forwards", () => {
      const v = make("<div>x|</div>\n<p>y</p>");
      for (let i = 0; i < "</div>".length; i++) deleteForward(v);
      expect(v.state.doc.toString()).toBe("<div>x\n<p>y</p>");
    });

    it("leaves the closing tag alone while an opening tag followed by children is backspaced away", () => {
      const v = make("<div>|\n  <span>y</span>\n</div>");
      for (let i = 0; i < "<div>".length; i++) backspace(v);
      expect(show(v)).toBe("|\n  <span>y</span>\n</div>");
      const inline = make("<div>|<span>y</span></div>");
      for (let i = 0; i < "<div>".length; i++) backspace(inline);
      expect(show(inline)).toBe("|<span>y</span></div>");
    });

    it("leaves the other tag alone when a selection covering a tag is deleted", () => {
      const v = make("<div>x[</div>]");
      backspace(v);
      expect(show(v)).toBe("<div>x|");
      const open = make("[<div>]x</div>");
      backspace(open);
      expect(show(open)).toBe("|x</div>");
    });

    it("leaves the other tag alone when a cut runs from inside the name past the tag", () => {
      const v = make("<div>x</d[iv>\n]<p>y</p>");
      backspace(v);
      expect(v.state.doc.toString()).toBe("<div>x</d<p>y</p>");
    });

    it("does not rename into or out of a tag that lost its `>`", () => {
      const v = make("<div|>x</div");
      type(v, "s");
      expect(v.state.doc.toString()).toBe("<divs>x</div");
      const open = make("<div\n  x</di|v>");
      backspace(open);
      expect(open.state.doc.toString()).toBe("<div\n  x</dv>");
    });

    it("deletes the closing tags at every caret, leaving the opening tags alone", () => {
      const v = make("<p>a</p>|\n<b>c</b>|");
      for (let i = 0; i < "</p>".length; i++) backspace(v);
      expect(show(v)).toBe("<p>a|\n<b>c|");
    });

    it("undo brings back the deleted closing tag and keeps the opening one", () => {
      const v = make("<div>x[</div>]", history());
      backspace(v);
      expect(v.state.doc.toString()).toBe("<div>x");
      expect(undo(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("<div>x</div>");
    });

    it("still renames after the `>` is typed back", () => {
      const v = make("<div>x</div|");
      type(v, ">");
      expect(v.state.doc.toString()).toBe("<div>x</div>");
      v.dispatch({ selection: { anchor: "<div".length } });
      type(v, "s");
      expect(v.state.doc.toString()).toBe("<divs>x</divs>");
    });
  });

  it("undoes the pair as one step and redoes it", () => {
    const v = make("<div|></div>", history());
    type(v, "x");
    expect(v.state.doc.toString()).toBe("<divx></divx>");
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("<div></div>");
    expect(redo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("<divx></divx>");
  });

  // Every mode backed by `@lezer/html`: renaming an opening tag follows into
  // the closing one (prefs.ts enables the filter for these language ids).
  describe("in the html-based modes", () => {
    const modes: [string, () => Extension][] = [
      ["Vue", () => vueLanguage()],
      ["Svelte", () => svelte()],
      ["Angular Template", () => angular()],
      ["JSP", () => jsp()],
      ["GSP", () => gsp()],
      ["Django Template", () => django()],
      ["Twig", () => twig()],
      ["FreeMarker", () => freemarker()],
      ["Razor", () => razor()],
      ["Astro", () => astro()],
    ];

    for (const [name, language] of modes) {
      it(`renames the closing tag while the opening one is typed in ${name}`, () => {
        const v = makeWith([language(), linkedTags], '<div| class="a">x</div>');
        type(v, "s");
        expect(v.state.doc.toString()).toBe('<divs class="a">x</divs>');
      });

      it(`leaves the opening tag alone while the closing tag is backspaced away in ${name}`, () => {
        const v = makeWith([language(), linkedTags], '<div class="a">x</div>|');
        for (let i = 0; i < "</div>".length; i++) backspace(v);
        expect(v.state.doc.toString()).toBe('<div class="a">x');
      });
    }

    it("renames Svelte special and member tags while leaving scripts alone", () => {
      const special = makeWith([svelte(), linkedTags], "<svelte:head|>x</svelte:head>");
      type(special, "s");
      expect(special.state.doc.toString()).toBe("<svelte:heads>x</svelte:heads>");
      const comp = makeWith([svelte(), linkedTags], "<Widget.Sub|>x</Widget.Sub>");
      type(comp, "s");
      expect(comp.state.doc.toString()).toBe("<Widget.Subs>x</Widget.Subs>");
      const script = makeWith([svelte(), linkedTags], '<script lang="ts">const ok = a < b|;</script>');
      type(script, "1");
      expect(script.state.doc.toString()).toBe('<script lang="ts">const ok = a < b1;</script>');
    });

    it("leaves FreeMarker directives and macros alone while renaming HTML inside them", () => {
      const dir = makeWith([freemarker(), linkedTags], "<#if| x><div>a</div></#if>");
      type(dir, "s");
      expect(dir.state.doc.toString()).toBe("<#ifs x><div>a</div></#if>");
      const macro = makeWith([freemarker(), linkedTags], "<@card|><span>a</span></@card>");
      type(macro, "s");
      expect(macro.state.doc.toString()).toBe("<@cards><span>a</span></@card>");
      const inner = makeWith([freemarker(), linkedTags], "<#if x><div|>a</div></#if>");
      type(inner, "s");
      expect(inner.state.doc.toString()).toBe("<#if x><divs>a</divs></#if>");
      // Typing `#` or `@` at a tag start does not corrupt the closing tag and backspaces cleanly.
      for (const ch of ["#", "@"]) {
        const w = makeWith([freemarker(), linkedTags], "<|div>a</div>");
        type(w, ch);
        expect(w.state.doc.toString()).toBe(`<${ch}div>a</div>`);
        backspace(w);
        expect(w.state.doc.toString()).toBe("<div>a</div>");
      }
    });

    it("renames and restores root tags past the initial parse frontier across all overlay HTML modes", async () => {
      const php = await languages.find((l) => l.name === "PHP")!.load();
      const overlayCases: [string, Extension, string][] = [
        ["PHP", php, `<main|>\n${"<section><?php echo $item->name; ?></section>\n".repeat(250)}</main>`],
        ["Twig", twig(), `<main|>\n${"<section>{% if ok %}{{ item.name }}{% endif %}</section>\n".repeat(500)}</main>`],
        [
          "Jinja HTML",
          jinjaHtml(),
          `<main|>\n${"<section>{% if ok %}{{ item.name }}{% endif %}</section>\n".repeat(500)}</main>`,
        ],
        [
          "Django",
          django(),
          `<main|>\n${"<section>{% if ok %}{{ item.name }}{% endif %}</section>\n".repeat(500)}</main>`,
        ],
        [
          "FreeMarker",
          freemarker(),
          `<main|>\n${"<section><#if ok>${item.name}</#if></section>\n".repeat(500)}</main>`,
        ],
        ["JSP", jsp(), `<main|>\n${"<section><% out.print(x); %></section>\n".repeat(500)}</main>`],
        ["GSP", gsp(), `<main|>\n${"<section>${item.name}</section>\n".repeat(700)}</main>`],
        ["Razor", razor(), `<main|>\n${"<section>@if (ok) { <span>x</span> }</section>\n".repeat(500)}</main>`],
        ["Astro", astro(), `<main|>\n${"<section>{item.name}</section>\n".repeat(700)}</main>`],
      ];
      for (const [label, ext, doc] of overlayCases) {
        const v = makeWith([ext, linkedTags], doc);
        type(v, "s");
        expect(v.state.doc.toString().endsWith("</mains>"), `${label} rename`).toBe(true);

        const emptyDoc = doc.replace("<main|>", "<[main]>");
        const w = makeWith([ext, linkedTags], emptyDoc);
        backspace(w);
        expect(w.state.doc.toString().endsWith("</>"), `${label} empty`).toBe(true);
        type(w, "article");
        expect(w.state.doc.toString().endsWith("</article>"), `${label} restore`).toBe(true);
      }

      // Consecutive character-by-character typing stays in sync even on ~115 KB overlay files
      // where `LanguageState.apply` can interrupt `parseMixed` within its 20 ms budget.
      const largeOverlays: [string, Extension, string][] = [
        [
          "Twig 119KB",
          twig(),
          `<main|>\n${"<section>{% if ok %}{{ item.name }}{% endif %}</section>\n".repeat(2100)}</main>`,
        ],
        ["Razor 117KB", razor(), `<main|>\n${"<section>@if (ok) { <span>x</span> }</section>\n".repeat(2500)}</main>`],
      ];
      for (const [label, ext, doc] of largeOverlays) {
        const v = makeWith([ext, linkedTags], doc);
        for (const ch of "abc") type(v, ch);
        expect(v.state.doc.toString().endsWith("</mainabc>"), label).toBe(true);
      }
    });

    it("restores the pair when the initial parse stopped before the opening tag", async () => {
      const php = await languages.find((l) => l.name === "PHP")!.load();
      const doc = `<[main]>\n${"<section><?php echo $item->name; ?></section>\n".repeat(250)}</main>`;
      const realNow = Date.now;
      let clock = 0;
      let w;
      try {
        // Advance the clock past the 20 ms init parse budget so the initial tree is nearly empty.
        Date.now = () => realNow() + ++clock * 100;
        w = makeWith([php, linkedTags], doc);
      } finally {
        Date.now = realNow;
      }
      backspace(w);
      expect(w.state.doc.toString().endsWith("</>"), "PHP empty").toBe(true);
      type(w, "article");
      expect(w.state.doc.toString().endsWith("</article>"), "PHP restore").toBe(true);
    });

    it("renames HTML inside PHP templates while leaving PHP code and strings alone", async () => {
      const php = await languages.find((l) => l.name === "PHP")!.load();
      const tpl = makeWith([php, linkedTags], '<div| class="<?= $cls ?>"><?php echo $x; ?></div>');
      type(tpl, "s");
      expect(tpl.state.doc.toString()).toBe('<divs class="<?= $cls ?>"><?php echo $x; ?></divs>');
      const str = makeWith([php, linkedTags], '<?php echo "<div|>a</div>"; ?>');
      type(str, "s");
      expect(str.state.doc.toString()).toBe('<?php echo "<divs>a</div>"; ?>');
      const docblock = makeWith([php, linkedTags], "<?php /** @var array<int|, string> */ $a = $x < $y; ?>");
      type(docblock, "s");
      expect(docblock.state.doc.toString()).toBe("<?php /** @var array<ints, string> */ $a = $x < $y; ?>");
    });
  });

  describe("in XML", () => {
    const loadXml = () => languages.find((l) => l.name === "XML")!.load();

    it("renames matching opening and closing tags in both directions", async () => {
      const xml = await loadXml();
      const open = makeWith(
        [xml, linkedTags, history()],
        "<dependency>\n  <groupId|>com.example</groupId>\n</dependency>",
      );
      type(open, "s");
      expect(show(open)).toBe("<dependency>\n  <groupIds|>com.example</groupIds>\n</dependency>");
      expect(undo(open)).toBe(true);
      expect(open.state.doc.toString()).toBe("<dependency>\n  <groupId>com.example</groupId>\n</dependency>");

      const close = makeWith([xml, linkedTags], "<dependency>\n  <groupId>com.example</group|Id>\n</dependency>");
      type(close, "X");
      expect(show(close)).toBe("<dependency>\n  <groupXId>com.example</groupX|Id>\n</dependency>");
    });

    it("renames namespaced, dotted, and hyphenated XML tag names", async () => {
      const xml = await loadXml();
      const ns = makeWith([xml, linkedTags], '<ns:foo| attr="1"><ns:bar/></ns:foo>');
      type(ns, "2");
      expect(ns.state.doc.toString()).toBe('<ns:foo2 attr="1"><ns:bar/></ns:foo2>');

      const prefix = makeWith([xml, linkedTags], "<xs|:element>x</xs:element>");
      type(prefix, "d");
      expect(prefix.state.doc.toString()).toBe("<xsd:element>x</xsd:element>");

      const dotted = makeWith([xml, linkedTags], "<android.widget.Button|>ok</android.widget.Button>");
      type(dotted, "2");
      expect(dotted.state.doc.toString()).toBe("<android.widget.Button2>ok</android.widget.Button2>");

      const combining = makeWith([xml, linkedTags], "<\u0915|>x</\u0915>");
      type(combining, "\u093E");
      expect(combining.state.doc.toString()).toBe("<\u0915\u093E>x</\u0915\u093E>");

      // Full-name paste replacement rejects multi-separator names, matching emptyPairs validation.
      const invalidPaste = makeWith([xml, linkedTags], "<[foo]>x</foo>");
      type(invalidPaste, "a:b:c");
      expect(invalidPaste.state.doc.toString()).toBe("<a:b:c>x</foo>");

      const invalidJsxPaste = makeWith([javascript({ jsx: true, typescript: true }), linkedTags], "<[Foo]>x</Foo>");
      type(invalidJsxPaste, "a:b.c");
      expect(invalidJsxPaste.state.doc.toString()).toBe("<a:b.c>x</Foo>");
    });

    it("restores an emptied XML tag pair from either side, with or without attributes, and undoes as one step", async () => {
      const xml = await loadXml();
      const fromOpen = makeWith(
        [xml, linkedTags, history()],
        '<[dependency] scope="test"><groupId>a</groupId></dependency>',
      );
      backspace(fromOpen);
      expect(show(fromOpen)).toBe('<| scope="test"><groupId>a</groupId></>');
      fromOpen.dispatch({ annotations: isolateHistory.of("after") });
      type(fromOpen, "plugin");
      expect(show(fromOpen)).toBe('<plugin| scope="test"><groupId>a</groupId></plugin>');
      expect(undo(fromOpen)).toBe(true);
      expect(show(fromOpen)).toBe('<| scope="test"><groupId>a</groupId></>');
      expect(redo(fromOpen)).toBe(true);
      expect(show(fromOpen)).toBe('<plugin| scope="test"><groupId>a</groupId></plugin>');

      const fromClose = makeWith([xml, linkedTags], "<groupId>a</[groupId]>");
      backspace(fromClose);
      expect(show(fromClose)).toBe("<>a</|>");
      type(fromClose, "ns:artifact-id");
      expect(show(fromClose)).toBe("<ns:artifact-id>a</ns:artifact-id|>");

      // Invalid start characters (digit, `?`, `!`) do not mirror into an emptied pair.
      const invalid = makeWith([xml, linkedTags], "<[foo]>x</foo>");
      backspace(invalid);
      type(invalid, "1");
      expect(invalid.state.doc.toString()).toBe("<1>x</>");
    });

    it("skips self-closing tags, mismatches, incomplete tags, CDATA, comments, PI, and structural chars", async () => {
      const xml = await loadXml();
      for (const [doc, insert, expected] of [
        ["<item|/>", "s", "<items/>"],
        ["<foo|>x</bar>", "s", "<foos>x</bar>"],
        ["<Foo|>x</foo>", "s", "<Foos>x</foo>"],
        ["<foo|>x</foo", "s", "<foos>x</foo"],
        ["<root><!-- <a|>x</a> --></root>", "b", "<root><!-- <ab>x</a> --></root>"],
        ['<?xml| version="1.0"?><root/>', "s", '<?xmls version="1.0"?><root/>'],
        ["<|foo>x</foo>", "?", "<?foo>x</foo>"],
        ["<|foo>x</foo>", "!", "<!foo>x</foo>"],
        ["<|>x</>", "p", "<p>x</>"],
      ] as const) {
        const v = makeWith([xml, linkedTags], doc);
        type(v, insert);
        expect(v.state.doc.toString(), `${doc} + ${insert}`).toBe(expected);
      }

      // CDATA contains `[` and `]`, so construct its state directly without `makeWith`'s selection markers.
      const cdataDoc = "<root><![CDATA[<a>x</a>]]></root>";
      const cdataAt = cdataDoc.indexOf("<a>") + 2;
      const cdataView = new EditorView({
        state: EditorState.create({
          doc: cdataDoc,
          selection: EditorSelection.cursor(cdataAt),
          extensions: [xml, linkedTags],
        }),
        parent: document.body,
      });
      views.push(cdataView);
      type(cdataView, "b");
      expect(cdataView.state.doc.toString()).toBe("<root><![CDATA[<ab>x</a>]]></root>");

      const del = makeWith([xml, linkedTags], "<groupId>a</groupId>|");
      for (let i = 0; i < "</groupId>".length; i++) backspace(del);
      expect(del.state.doc.toString()).toBe("<groupId>a");
    });

    it("renames and restores a root tag across a large XML document beyond the initial parse frontier", async () => {
      const xml = await loadXml();
      const body = "  <dependency><groupId>com.example</groupId></dependency>\n".repeat(1000);
      const v = makeWith([xml, linkedTags], `<project|>\n${body}</project>`);
      type(v, "s");
      expect(v.state.doc.toString().endsWith("</projects>")).toBe(true);

      const emptied = makeWith([xml, linkedTags], `<[project]>\n${body}</project>`);
      backspace(emptied);
      expect(emptied.state.doc.toString().endsWith("</>")).toBe(true);
      type(emptied, "model");
      expect(emptied.state.doc.toString().endsWith("</model>")).toBe(true);
    });

    it("keeps extra parsing bounded when typing repeatedly inside an unclosed tag in a huge document", async () => {
      const xml = await loadXml();
      const huge = `<unclosed|>\n${"  <dependency><groupId>com.example</groupId></dependency>\n".repeat(9000)}`;
      const v = makeWith([xml, linkedTags], huge);
      for (let i = 0; i < 6; i++) type(v, "x");
      // The quantized 128 KiB horizon must never cumulatively march across a 500 KB+ file.
      expect(syntaxTree(v.state).length).toBeLessThan(200 * 1024);

      // Adding a closing tag outside the opening tag invalidates the unclosed cache immediately.
      const line1End = v.state.doc.line(1).to;
      v.dispatch({ changes: { from: line1End, to: line1End, insert: "</unclosedxxxxxx>" } });
      v.dispatch({ selection: { anchor: v.state.doc.line(1).text.indexOf(">") } });
      type(v, "y");
      expect(v.state.doc.line(1).text).toBe("<unclosedxxxxxxy></unclosedxxxxxxy>");
    });
  });

  describe("in JSX / TSX", () => {
    const tsx = (text: string) => makeWith([javascript({ jsx: true, typescript: true }), linkedTags, history()], text);

    it("renames the closing tag while the opening one is typed, and back", () => {
      const v = tsx('const a = <div| className="x">hi</div>;');
      type(v, "s");
      expect(show(v)).toBe('const a = <divs| className="x">hi</divs>;');
      const w = tsx("const a = <Foo>hi</Fo|o>;");
      type(w, "x");
      expect(show(w)).toBe("const a = <Foxo>hi</Fox|o>;");
    });

    it("renames member and namespaced names as a whole", () => {
      const v = tsx("const a = <Foo.Bar|>x</Foo.Bar>;");
      type(v, "z");
      expect(v.state.doc.toString()).toBe("const a = <Foo.Barz>x</Foo.Barz>;");
      const w = tsx("const a = <|Foo.Bar>x</Foo.Bar>;");
      type(w, "My");
      expect(w.state.doc.toString()).toBe("const a = <MyFoo.Bar>x</MyFoo.Bar>;");
    });

    it("follows the element's own closing tag through nested same-name elements", () => {
      const v = tsx("const a = <div|><div></div></div>;");
      type(v, "x");
      expect(v.state.doc.toString()).toBe("const a = <divx><div></div></divx>;");
    });

    it("leaves self-closing tags and attributes alone", () => {
      const v = tsx("const a = <Foo| />;");
      type(v, "x");
      expect(v.state.doc.toString()).toBe("const a = <Foox />;");
      const w = tsx("const a = <div |>x</div>;");
      type(w, "a");
      expect(w.state.doc.toString()).toBe("const a = <div a>x</div>;");
    });

    it("leaves the other tag alone while a tag is backspaced away", () => {
      const v = tsx("const a = <div>x</div>|;");
      for (let i = 0; i < "</div>".length; i++) backspace(v);
      expect(v.state.doc.toString()).toBe("const a = <div>x;");
      const m = tsx("const a = (\n  <div>|\n    <span>y</span>\n  </div>\n);");
      for (let i = 0; i < "<div>".length; i++) backspace(m);
      expect(m.state.doc.toString()).toBe("const a = (\n  \n    <span>y</span>\n  </div>\n);");
      const w = tsx("const a = <Foo>|x</Foo>;");
      for (let i = 0; i < "<Foo>".length; i++) backspace(w);
      expect(w.state.doc.toString()).toBe("const a = x</Foo>;");
    });

    it("undoes both tags in one step", () => {
      const v = tsx("const a = <div|></div>;");
      type(v, "x");
      expect(undo(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("const a = <div></div>;");
    });
  });

  describe("the smart key gates the filter", () => {
    /** The real wiring: prefsExtension attaches the filter for the document's language. */
    const prefs = (language: string | undefined, smartKeys: Record<string, unknown> = {}) =>
      makeWith(
        [
          EditorState.allowMultipleSelections.of(true),
          // A parseable tree: the real editors attach the mode's parser beside prefsExtension.
          html(),
          prefsExtension({
            prefs: validateEditorExtras({ smartKeys }),
            path: "",
            showWhitespace: false,
            hardWrapAt: 120,
            readOnly: false,
            language,
          }),
        ],
        "<div|></div>",
      );

    it("links tags for plain html", () => {
      const v = prefs("html");
      type(v, "s");
      expect(v.state.doc.toString()).toBe("<divs></divs>");
    });

    it("links tags for the html-based language ids", () => {
      for (const language of [
        "vue",
        "svelte",
        "jsp",
        "gsp",
        "django-html",
        "jinja-html",
        "gohtml",
        "twig",
        "freemarker",
        "php",
        "astro",
        "razor",
      ]) {
        const v = prefs(language);
        type(v, "s");
        expect(v.state.doc.toString()).toBe("<divs></divs>");
      }
    });

    it("links tags for XML, Avalonia XAML, and UXML and honors simultaneousTagEditing", async () => {
      const xml = await languages.find((l) => l.name === "XML")!.load();
      for (const language of ["xml", "axaml", "uxml"]) {
        const v = makeWith(
          [
            xml,
            prefsExtension({
              prefs: validateEditorExtras({ smartKeys: {} }),
              path: "",
              showWhitespace: false,
              hardWrapAt: 120,
              readOnly: false,
              language,
            }),
          ],
          "<item|>x</item>",
        );
        type(v, "s");
        expect(v.state.doc.toString(), language).toBe("<items>x</items>");
      }
      const off = makeWith(
        [
          xml,
          prefsExtension({
            prefs: validateEditorExtras({ smartKeys: { simultaneousTagEditing: false } }),
            path: "",
            showWhitespace: false,
            hardWrapAt: 120,
            readOnly: false,
            language: "xml",
          }),
        ],
        "<item|>x</item>",
      );
      type(off, "s");
      expect(off.state.doc.toString()).toBe("<items>x</item>");
    });

    it("links tags for JSX / TSX", () => {
      for (const language of ["typescriptreact", "javascriptreact"]) {
        const v = makeWith(
          [
            javascript({ jsx: true, typescript: language === "typescriptreact" }),
            prefsExtension({
              prefs: validateEditorExtras({ smartKeys: {} }),
              path: "",
              showWhitespace: false,
              hardWrapAt: 120,
              readOnly: false,
              language,
            }),
          ],
          "const a = <div|></div>;",
        );
        type(v, "s");
        expect(v.state.doc.toString()).toBe("const a = <divs></divs>;");
      }
    });

    it("stays off when the option is off", () => {
      const v = prefs("html", { simultaneousTagEditing: false });
      type(v, "s");
      expect(v.state.doc.toString()).toBe("<divs></div>");
    });

    it("stays off for the token-based erb mode", () => {
      const v = prefs("erb");
      type(v, "s");
      expect(v.state.doc.toString()).toBe("<divs></div>");
    });
  });
});

describe("JSX fragment to element", () => {
  const run = (doc: string, text: string | string[]) => {
    let state = EditorState.create({
      doc: doc.replace("|", ""),
      selection: { anchor: doc.indexOf("|") },
      extensions: [javascript({ jsx: true, typescript: true }), linkedTags],
    });
    for (const ch of text) state = state.update(state.replaceSelection(ch), { userEvent: "input.type" }).state;
    return state.doc.toString();
  };

  it.each(["<div><|></></div>", "<div><></|></div>"])("names a direct child fragment from either side in %s", (doc) => {
    expect(run(doc, "X")).toBe("<div><X></X></div>");
  });

  it("links a dot inserted before a hyphenated member suffix", () => {
    expect(run("<Fo|omy-comp></Foomy-comp>", ".")).toBe("<Fo.omy-comp></Fo.omy-comp>");
  });

  it.each(["<|></>", "<></|>"])("names %s on the first edit in a large TSX document", (fragment) => {
    const children = "<span>text</span>\n".repeat(5000);
    expect(run(`<main>${fragment}\n${children}</main>`, "X")).toBe(`<main><X></X>\n${children}</main>`);
  });

  it.each([
    ['<main className="page">', "</main>", "<X></X>"],
    ["<main>\n  ", "</main>", "<X></X>"],
    ["<main>", "</section>", "<X></>"],
  ])("checks the distant closing tag of %s on the first edit", (start, end, pair) => {
    const rest = "\n" + "<span>text</span>\n".repeat(5000) + end;
    expect(run(start + "<|></>" + rest, "X")).toBe(start + pair + rest);
  });

  it.each(["<|></>", "<></|>"])("links a hyphenated member name typed or pasted in %s", (doc) => {
    expect(run(doc, ["Foo.my-comp"])).toBe("<Foo.my-comp></Foo.my-comp>");
    expect(run(doc, "Foo.my-comp")).toBe("<Foo.my-comp></Foo.my-comp>");
    expect(run(doc, ["my-comp.Sub"])).toBe("<my-comp.Sub></my-comp.Sub>");
  });

  it.each(["{a}, {b}", "({a})", "{name}: {role}", "{a}, <b/>", "({a}, {b})", "<b/>, {a}", "<b/>, <i/>"])(
    "links both ends around JSX expressions in %s",
    (body) => {
      for (const doc of [`<|>${body}</>`, `<>${body}</|>`]) {
        expect(run(doc, "span")).toBe(`<span>${body}</span>`);
      }
    },
  );

  it.each([
    ["<UI|></UI>", ".Button", "<UI.Button></UI.Button>"],
    ["<svg|></svg>", ":path", "<svg:path></svg:path>"],
  ])("links a qualified name typed character by character in %s", (doc, suffix, expected) => {
    expect(run(doc, suffix)).toBe(expected);
  });

  it("names the closing tag while the opening one is typed", () => {
    expect(run("const a = <|></>;", "Text")).toBe("const a = <Text></Text>;");
    expect(run("const a = <|>x</>;", "p")).toBe("const a = <p>x</p>;");
    expect(run("const a = (\n  <|>\n    x\n  </>\n);", "View style={s.a}")).toBe(
      "const a = (\n  <View style={s.a}>\n    x\n  </View>\n);",
    );
  });

  it.each([" style={s.a}", "\n  style={s.a}", " {...props}", "{...props}", ' className="x"'])(
    "remembers the pair when its names are deleted with props %s",
    (props) => {
      for (const closing of [false, true]) {
        const doc = `const a = <Foo${props}>x</Foo>;`;
        let state = EditorState.create({ doc, extensions: [javascript({ jsx: true, typescript: true }), linkedTags] });
        const from = closing ? doc.lastIndexOf("Foo") : doc.indexOf("Foo");
        state = state.update({ changes: { from, to: from + 3 } }).state;
        expect(state.doc.toString()).toBe(doc.replaceAll("Foo", ""));
        const at = closing ? state.doc.toString().indexOf("</") + 2 : doc.indexOf("<") + 1;
        state = state.update({ selection: { anchor: at } }).state;
        state = state.update(state.replaceSelection("Bar")).state;
        expect(state.doc.toString()).toBe(doc.replaceAll("Foo", "Bar"));
      }
    },
  );

  it("keeps edits local in an already unnamed tag with props", () => {
    expect(run("const a = <| style={s.a}>x</>;", "Pre")).toBe("const a = <Pre style={s.a}>x</>;");
    expect(run("const a = <{...props}>x</|>;", "Bar")).toBe("const a = <{...props}>x</Bar>;");
  });

  it.each([
    "<Card header={<|>Title</>} />",
    "const result = x === <|></>;",
    "<div>{/* header */}<main><|></></main></div>",
    "<|>{/* note */}<p /></>",
  ])("links an intact pair in %s", (doc) => {
    expect(run(doc, "p")).toBe(doc.replace("<|>", "<p>").replace("</>", "</p>"));
  });

  it("keeps the saved opening range attached to its delimiter after a prefix insertion", () => {
    const initial = EditorState.create({ doc: "<Foo x>x</Foo>", extensions: [javascript({ jsx: true }), linkedTags] });
    const prefix = "const a = ";
    const deleted = initial.update({
      changes: [
        { from: 0, insert: prefix },
        { from: 1, to: 4 },
        { from: 10, to: 13 },
      ],
    }).state;
    const at = deleted.doc.toString().lastIndexOf(">");
    const restored = deleted.update({
      changes: [
        { from: 1, insert: "!" },
        { from: at, insert: "Bar" },
      ],
    });
    expect(restored.newDoc.toString()).toBe("c!onst a = <Bar x>x</Bar>");
  });

  it("restores a deleted pair while typing and across undo and redo", () => {
    const v = makeWith([javascript({ jsx: true }), linkedTags, history()], "<Foo| x></Foo>");
    for (let i = 0; i < 3; i++) backspace(v);
    expect(show(v)).toBe("<| x></>");
    v.dispatch({ annotations: isolateHistory.of("after") });
    for (const ch of "Bar") type(v, ch);
    expect(show(v)).toBe("<Bar| x></Bar>");
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe("<| x></>");
    expect(redo(v)).toBe(true);
    expect(show(v)).toBe("<Bar| x></Bar>");
  });

  it("clears remembered positions on an intervening document edit", () => {
    const v = makeWith([javascript({ jsx: true }), linkedTags], "<A| x></A>");
    backspace(v);
    v.dispatch({ changes: { from: v.state.doc.length, insert: ";" } });
    type(v, "B");
    expect(show(v)).toBe("<B| x></>;");
  });

  it.each([
    ["<|></>", "<p|></p>"],
    ["<></|>", "<p></p|>"],
    ["<|></|>", "<p|></p|>"],
  ])("preserves caret positions and history for %s", (doc, expected) => {
    const v = makeWith(
      [javascript({ jsx: true }), linkedTags, history(), EditorState.allowMultipleSelections.of(true)],
      doc,
    );
    type(v, "p");
    expect(show(v)).toBe(expected);
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe(doc);
    expect(redo(v)).toBe(true);
    expect(show(v)).toBe(expected);
  });

  it("replays a one-sided deletion without mirroring history", () => {
    const v = makeWith([javascript({ jsx: true }), linkedTags, history()], "<[div]></>");
    backspace(v);
    expect(undo(v)).toBe(true);
    expect(show(v)).toBe("<[div]></>");
    expect(redo(v)).toBe(true);
    expect(show(v)).toBe("<|></>");
  });

  it("restores both nested pairs after multicursor deletion", () => {
    const v = makeWith(
      [javascript({ jsx: true }), linkedTags, EditorState.allowMultipleSelections.of(true)],
      "<div><A| x><B| y></B></A></div>",
    );
    backspace(v);
    type(v, "C");
    expect(show(v)).toBe("<div><C| x><C| y></C></C></div>");
  });

  it("keeps naming local when another edit removes the opening delimiter", () => {
    let state = EditorState.create({ doc: "<Foo x></Foo>", extensions: [javascript({ jsx: true }), linkedTags] });
    state = state.update({ changes: { from: 1, to: 4 } }).state;
    expect(state.doc.toString()).toBe("< x></>");
    expect(
      state
        .update({
          changes: [
            { from: 1, insert: "Bar" },
            { from: 3, to: 4 },
          ],
        })
        .newDoc.toString(),
    ).toBe("<Bar x</>");
  });

  it("keeps undo step lengths after an unmirrored paste and two deletions", () => {
    const v = makeWith([javascript({ jsx: true }), linkedTags, history()], "<|></>");
    type(v, "a ");
    for (let i = 0; i < 2; i++) {
      v.dispatch({ annotations: isolateHistory.of("after") });
      backspace(v);
    }
    for (const expected of ["<a|></>", "<a |></>", "<|></>"]) {
      expect(undo(v)).toBe(true);
      expect(show(v)).toBe(expected);
    }
  });

  it("names a fragment from its closing tag", () => {
    expect(run("const a = <></|>;", "div")).toBe("const a = <div></div>;");
  });

  it("keeps the enclosing fragment intact while typing a child", () => {
    expect(run("const a = <>\n  |\n</>;", "<div>")).toBe("const a = <>\n  <div>\n</>;");
    expect(run("const a = <>\n  <| />\n</>;", "Bar")).toBe("const a = <>\n  <Bar />\n</>;");
  });

  it.each(["É", "svg:path", "UI.Button"])("mirrors the inserted JSX name %s", (name) => {
    expect(run("const a = <|></>;", [name])).toBe(`const a = <${name}></${name}>;`);
  });

  it.each(["a:b.c", "a.b:c", "a:b:c"])("leaves the close alone for an invalid pasted name %s", (name) => {
    expect(run("const a = <|></>;", [name])).toBe(`const a = <${name}></>;`);
  });

  it("leaves recovered JSX without an opening delimiter alone", () => {
    expect(run("const a = <div/>\n<>|\n</>", "hello")).toBe("const a = <div/>\n<>hello\n</>");
    expect(run("const a = <div/>\n<>\n</|>", "div")).toBe("const a = <div/>\n<>\n</div>");
  });

  it("preserves explicit edits to the closing fragment in the same transaction", () => {
    const state = EditorState.create({ doc: "<></>", extensions: [javascript({ jsx: true }), linkedTags] });
    const opening = { from: 1, insert: "A" };
    expect(state.update({ changes: [opening, { from: 2, to: 3 }] }).newDoc.toString()).toBe("<A>/>");
    expect(state.update({ changes: [opening, { from: 5, insert: ";" }] }).newDoc.toString()).toBe("<A></A>;");
    expect(state.update({ changes: [opening, { from: 4, insert: "B" }] }).newDoc.toString()).toBe("<A></B>");
    expect(state.update({ changes: [opening, { from: 2, to: 5 }] }).newDoc.toString()).toBe("<A>");
  });

  it.each([
    "const a = cond ? <|><B/> : </>;",
    "const a = `x${<|><B/>}`; const b = </>;",
    "<div/>< a={x < y}><|></>",
    '< a="x" b="<"><|></>',
    '<div/>< disabled className="x"><|></>',
    "<div>< /* c */ a><|></></ /* c */ b></div>",
    "const a = (\n< onClick={() => {}}>\nhello\n{x}\n<|></>\n);",
    "<section><><|></></div></section>",
    "< onClick={() => {}}>{x}<|></>",
    "f(<|>); g(</>);",
    "const a = (cond && <|>); const b = (</>);",
    "const a = cond ? <|> : </>;",
    "f(<|>, </>);",
    "const a = `x${<|>}`; const b = </>;",
    "<section><><|></>< style={s.a}>x</></section>",
    "<div/>< b={2}><|></>",
    'const a = (\n  < className="x">\n    <|></>\n);',
    '< className="x" id="y"><|></>',
    "< onClick={() => {}}><|></>",
    "<section><><|></></section>",
    "<div {...fn(<|>)}>x</>",
    "const a = (cond && <|>); const b = </>;",
    "const a = [cond && <|>]; const b = </>;",
    "const a = { k: <|> }; const b = </>;",
    "<>< style={s.a}>x</|></>",
    "<|>< style={s.a}>x</></>",
    "<section>< style={s.a}><|></></section>",
    '< className="x"><|></>',
    "<Foo>{a && <|>}</></Foo>",
    "<Foo>{a && <>}</|>",
    "<div>{items.map(() => <|>)}</>",
    "<>{cond && <|>}</>",
    "<>{items.map(() => <|>)}</>",
    "< style={s.a}><|></>",
    "<>{cond && <>}</|>",
  ])("keeps ambiguous nested edits local in %s", (doc) => {
    expect(run(doc, "div")).toBe(doc.replace("|", "div"));
  });

  it.each(["function App() { return <|></>;", "const list = [<|></>,", "const a = (<|></>"])(
    "links a complete pair in unfinished code %s",
    (doc) => expect(run(doc, "p")).toBe(doc.replace("<|></>", "<p></p>")),
  );

  it.each([": label", ", x", "? x", ") text", ": {value}"])("keeps separator-led text local in %s", (content) => {
    expect(run(`const el = <|>${content}</>;`, "p")).toBe(`const el = <p>${content}</>;`);
  });

  it.each([
    "type P<\n T = string,\n> = { x: T };\nconst App = () => <|></>;",
    "// < a = 1\nconst App = () => <|></>;",
    'const s = "< a = 1";\nconst App = () => <|></>;',
  ])("links an arrow return independently of earlier text in %s", (doc) => {
    expect(run(doc, "p")).toBe(doc.replace("<|></>", "<p></p>"));
  });

  it.each(["Hello", "<B/>"])("links a fragment containing %s in an unfinished function", (content) => {
    expect(run(`function App() { return <|>${content}</>;`, "p")).toBe(`function App() { return <p>${content}</p>;`);
  });

  it("links a complete nested pair inside an expression", () => {
    expect(run("< div><|></></div>", "p")).toBe("< div><p></p></div>");
    expect(run("<>{cond && <|></>}</>", "div")).toBe("<>{cond && <div></div>}</>");
  });

  it("links a nested fragment only when its enclosing fragment also has a close", () => {
    expect(run("const a = <>\n  <|>\n</>;", "div")).toBe("const a = <>\n  <div>\n</>;");
    expect(run("const a = <><|></></>;", "div")).toBe("const a = <><div></div></>;");
  });

  it("leaves a child's position alone", () => {
    expect(run("const a = <>|</>;", "x")).toBe("const a = <>x</>;");
  });
});

describe("when parsing runs out of time", () => {
  // Every time-limited parse finds its budget already spent after one step, as on a busy machine.
  const slowClock = () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (now += 100));
  };
  afterEach(() => void vi.restoreAllMocks());

  const jsx = javascript({ jsx: true, typescript: true });
  const vue = vueLanguage();

  it.each([
    ["an HTML opening tag", html(), '<div| class="a">x</div>', '<divs| class="a">x</divs>'],
    ["an HTML closing tag", html(), '<div class="a">x</div|>', '<divs class="a">x</divs|>'],
    ["a nested HTML tag", html(), "<b><b|><b></b></b></b>", "<b><bs|><b></b></bs></b>"],
    ["a Vue template tag", vue, "<template><p|>x</p></template>", "<template><ps|>x</ps></template>"],
    ["a JSX opening tag", jsx, "const a = <Foo| x={1}>x</Foo>;", "const a = <Foos| x={1}>x</Foos>;"],
    [
      "a JSX opening tag with long props",
      jsx,
      `const a = <Foo| x={f(${"1, ".repeat(1000)})}>x</Foo>;`,
      `const a = <Foos| x={f(${"1, ".repeat(1000)})}>x</Foos>;`,
    ],
    ["a JSX closing tag", jsx, "const a = <Foo x={1}>x</Foo|>;", "const a = <Foos x={1}>x</Foos|>;"],
    ["a JSX member name", jsx, "const a = <A.B|>x</A.B>;", "const a = <A.Bs|>x</A.Bs>;"],
    ["a fragment's opening tag", jsx, "const a = <|>x</>;", "const a = <s|>x</s>;"],
    ["a fragment's closing tag", jsx, "const a = <>x</|>;", "const a = <s>x</s|>;"],
  ])("still renames both tags from %s", (_name, language, before, after) => {
    slowClock();
    const v = makeWith([language, linkedTags], before);
    type(v, "s");
    expect(show(v)).toBe(after);
  });

  it.each([
    ["an opening tag without its `>`", html(), "<div| <b>x</b></div>", "<divs| <b>x</b></div>"],
    ["an element without a closing tag", html(), "<div|>x", "<divs|>x"],
    ["tags that already differ", html(), "<div|>x</p>", "<divs|>x</p>"],
    ["a self-closing tag", jsx, "const a = <Foo| />;", "const a = <Foos| />;"],
    ["a string", jsx, 'const a = "<b|></b>";', 'const a = "<bs|></b>";'],
    ["an empty tag in a string", jsx, 'const a = "<|></>";', 'const a = "<s|></>";'],
    ["a type argument", jsx, "const a = new Map<Foo|>();", "const a = new Map<Foos|>();"],
  ])("still leaves the text alone in %s", (_name, language, before, after) => {
    slowClock();
    const v = makeWith([language, linkedTags], before);
    type(v, "s");
    expect(show(v)).toBe(after);
  });

  it("does not parse up to a distant second caret for a fragment without a pair", () => {
    const rows = "const b = <p>some text</p>;\n".repeat(20_000);
    const v = makeWith(
      [EditorState.allowMultipleSelections.of(true), jsx, linkedTags],
      `const a = <main><|></></section>;\n${rows}|`,
    );
    type(v, "s");
    expect(v.state.doc.line(1).text).toBe("const a = <main><s></></section>;");
    expect(syntaxTree(v.state).length).toBeLessThan(200 * 1024);
  });

  it("restores a pair emptied and named again", () => {
    slowClock();
    for (const language of [html(), jsx]) {
      const v = makeWith([language, linkedTags], "<div|><i>x</i></div>");
      for (let i = 0; i < 3; i++) backspace(v);
      expect(show(v)).toBe("<|><i>x</i></>");
      for (const ch of "main") type(v, ch);
      expect(show(v)).toBe("<main|><i>x</i></main>");
    }
  });
});
