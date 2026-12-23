import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { completedSyntaxState } from "@/test/syntax";
import { expandEmmetAtCaret, updateTag } from "../emmet/editor";
import { enclosingTag, expandAt, loadEmmet, syntaxAt, updateTagEdits, type TextEdit } from "../emmet/model";

beforeAll(() => loadEmmet());

const apply = (text: string, edits: TextEdit[]) =>
  [...edits].sort((a, b) => b.from - a.from).reduce((t, e) => t.slice(0, e.from) + e.insert + t.slice(e.to), text);

describe("emmet context", () => {
  it("expands markup in HTML text, not inside tags, comments or scripts", () => {
    expect(syntaxAt("html", "<body>\n  ul>li")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("html", "<div cla")).toBeNull();
    expect(syntaxAt("html", "<!-- div")).toBeNull();
    expect(syntaxAt("html", "<script>\n  foo")).toBeNull();
    expect(syntaxAt("html", "<script></script>\ndiv")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("typescript", "div")).toBeNull();
  });

  it("expands markup in Django templates, not inside template tags, variables or comments", () => {
    expect(syntaxAt("django-html", "{% block content %}\n  ul>li")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("django-html", "{% if user")).toBeNull();
    expect(syntaxAt("django-html", "{{ value|date")).toBeNull();
    expect(syntaxAt("django-html", "{# note")).toBeNull();
    expect(syntaxAt("jinja-html", "{% block content %}\n  ul>li")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("jinja-html", "{{ value|upper")).toBeNull();
    // Not in a config file or source: `listen` + Tab in an nginx.conf.j2 stays text.
    expect(syntaxAt("jinja", "server {\n    listen")).toBeNull();
    expect(syntaxAt("django-html", '<a href="{% url "home" %}">x</a>\nnav')).toEqual({
      type: "markup",
      syntax: "html",
    });
  });

  it("expands markup in Razor views, not in their C# or Razor comments", () => {
    expect(syntaxAt("razor", "@model HomeModel\n<div>\n  ul>li")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("razor", "@foreach (var x in xs) {\n    <li>\n      span.name")).toEqual({
      type: "markup",
      syntax: "html",
    });
    expect(syntaxAt("razor", "@section Scripts {\n  script:src")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("razor", "@{\n    var items = list")).toBeNull();
    expect(syntaxAt("razor", "@{\n    <p></p>\n    foo")).toBeNull();
    expect(syntaxAt("razor", "<p>@Model.Na")).toBeNull();
    expect(syntaxAt("razor", "@* todo: nav")).toBeNull();
  });

  it("uses stylesheet syntax inside rules and <style>", () => {
    expect(syntaxAt("css", ".a {\n  m10")).toEqual({ type: "stylesheet", syntax: "css" });
    expect(syntaxAt("css", "m10")).toBeNull();
    expect(syntaxAt("css", ".a { /* m10")).toBeNull();
    expect(syntaxAt("html", '<style lang="scss">\n.a { p5')).toEqual({ type: "stylesheet", syntax: "scss" });
    expect(syntaxAt("html", "<style>\n.a")).toBeNull();
  });
});

describe("emmet expansion", () => {
  const html = { type: "markup", syntax: "html" } as const;

  it("expands abbreviations into snippets with fields", () => {
    const line = "  ul>li.item*2";
    const r = expandAt(line, line.length, html)!;
    expect(r.from).toBe(2);
    expect(r.to).toBe(line.length);
    expect(r.snippet).toBe('<ul>\n\t<li class="item">${1}</li>\n\t<li class="item">${2}</li>\n</ul>');
  });

  it("fills attribute placeholders and escapes snippet syntax", () => {
    expect(expandAt("a", 1, html)!.snippet).toBe('<a href="${1}">${2}</a>');
    expect(expandAt("p{x#{y}}", 8, html)!.snippet).toBe("<p>x#\\{y}</p>");
  });

  it("expands CSS properties and ignores unknown words", () => {
    const css = { type: "stylesheet", syntax: "css" } as const;
    expect(expandAt("  m10", 5, css)!.snippet).toBe("margin: 10px;");
    expect(expandAt("  123", 5, css)).toBeNull();
  });
});

describe("update tag with emmet", () => {
  const doc = '<div class="a" id="x">\n  <p>hi</p>\n</div>';

  it("finds the innermost element around the caret", () => {
    expect(enclosingTag(doc, doc.indexOf("hi"), "html")?.name).toBe("p");
    expect(enclosingTag(doc, doc.indexOf("  <p>"), "html")?.name).toBe("div");
    expect(enclosingTag("<ul><li>a<li>b</ul>", 10, "html")?.name).toBe("li");
    expect(enclosingTag("<br><span>x</span>", 2, "html")?.name).toBe("br");
  });

  it("renames, adds classes and sets attributes", () => {
    const tag = enclosingTag(doc, 3, "html")!;
    expect(apply(doc, updateTagEdits(tag, "section.b#y[data-k=v]")!)).toBe(
      '<section class="a b" id="y" data-k="v">\n  <p>hi</p>\n</section>',
    );
    expect(apply(doc, updateTagEdits(tag, ".c")!)).toBe('<div class="a c" id="x">\n  <p>hi</p>\n</div>');
    expect(updateTagEdits(tag, "ul>li")).toBeNull();
  });
});

describe("update tag keeps the rest of the start tag", () => {
  /** The document after applying `abbreviation` to the tag at `at`. */
  function update(doc: string, abbreviation: string, language = "svelte", at = 1): string {
    const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: at } }) });
    try {
      expect(updateTag(view, language, abbreviation)).toBe(true);
      return view.state.doc.toString();
    } finally {
      view.destroy();
    }
  }

  it("reads `>`, quotes and braces in a Svelte expression as code", () => {
    expect(update('<button on:click={() => go()} title="t">go</button>', ".b")).toBe(
      '<button on:click={() => go()} title="t" class="b">go</button>',
    );
    expect(update('<a href={x > 1 ? "}" : `${y}>`} {...rest}>x</a>', "b#i")).toBe(
      '<b href={x > 1 ? "}" : `${y}>`} {...rest} id="i">x</b>',
    );
    expect(update('<p title="{a > b ? "x" : "y"} z">x</p>', ".c")).toBe(
      '<p title="{a > b ? "x" : "y"} z" class="c">x</p>',
    );
    expect(update("<Foo a={b}/>", "[c=d]")).toBe('<Foo a={b} c="d"/>');
  });

  it("finds the tag around the caret past expressions in the text", () => {
    const doc = '<ul>{#if a <b}<li title={"<p>"}>{x}</li>{/if}</ul>';
    expect(update(doc, ".c", "svelte", doc.indexOf("{x}"))).toBe(
      '<ul>{#if a <b}<li title={"<p>"} class="c">{x}</li>{/if}</ul>',
    );
  });

  it("adds a class to a Svelte class expression", () => {
    expect(update("<p class={cls}>x</p>", ".b")).toBe('<p class="{cls} b">x</p>');
    expect(update('<p class="a {on ? "b" : ""}">x</p>', ".b")).toBe('<p class="a {on ? "b" : ""} b">x</p>');
    expect(update("<p class={on ? 'b' : 'c'}>x</p>", ".b")).toBe(`<p class="{on ? 'b' : 'c'} b">x</p>`);
    expect(update("<p class={a}{b}>x</p>", "[class={c}]")).toBe('<p class="{a}{b} {c}">x</p>');
  });

  it("keeps line breaks, comments and quotes", () => {
    expect(update("<p\n  id='a'\n  // it's > here\n  title=t\n>x</p>", "#b.c")).toBe(
      '<p\n  id="b"\n  // it\'s > here\n  title=t class="c"\n>x</p>',
    );
    expect(update("<p class='a' id=x>y</p>", ".a.b", "html")).toBe("<p class='a b' id=x>y</p>");
    expect(update('<p class="a" hidden>y</p>', ".a", "html")).toBe('<p class="a" hidden>y</p>');
  });

  it("switches the quotes of a class list for an apostrophe", () => {
    expect(update("<p class='a'>x</p>", `[class="before:content-['x']"]`, "html")).toBe(
      `<p class="a before:content-['x']">x</p>`,
    );
  });

  it("completes an attribute without its value", () => {
    expect(update("<p id=>x</p>", ".z", "html")).toBe('<p id="" class="z">x</p>');
    expect(update("<p id=>x</p>", "#q.z", "html")).toBe('<p id="q" class="z">x</p>');
    expect(update("<a href=/x?q=>x</a>", ".z", "html")).toBe('<a href=/x?q= class="z">x</a>');
  });

  it("sets an attribute named twice in the abbreviation once", () => {
    expect(update('<p id="1">x</p>', "[ID=2 id=3]", "html")).toBe('<p id="3">x</p>');
    expect(update("<p>x</p>", "[ID=2 id=3]", "html")).toBe('<p id="3">x</p>');
  });

  it("replaces several attributes in any order", () => {
    expect(update('<p a="1" b c="3">x</p>', "div[c=4 d=5 b=2 a=1 a=6]", "html")).toBe(
      '<div a="6" b="2" c="4" d="5">x</div>',
    );
  });

  it("does not read braces as code outside Svelte or without their `}`", () => {
    expect(update("<p a={x>y}</p>", ".b", "html")).toBe('<p a={x class="b">y}</p>');
    expect(update("<p a={x>y</p>", ".b")).toBe('<p a={x class="b">y</p>');
  });
});

describe("emmet in JSX", () => {
  const views: EditorView[] = [];
  afterEach(() => views.splice(0).forEach((v) => v.destroy()));

  /** Presses Tab at `|` in a TSX document; returns the text, or null when Tab did not expand. */
  function tab(text: string): string | null {
    const at = text.indexOf("|");
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc: text.replace("|", ""),
          selection: { anchor: at },
          extensions: javascript({ jsx: true, typescript: true }),
        }),
      ),
      parent: document.body,
    });
    views.push(view);
    return expandEmmetAtCaret(view, "typescriptreact") ? view.state.doc.toString() : null;
  }

  it("expands among an element's children with className and self-closing void elements", () => {
    expect(tab("const a = <div>\n  .card|\n</div>;")).toBe('const a = <div>\n  <div className="card"></div>\n</div>;');
    expect(tab("const a = <div>img|</div>;")).toBe('const a = <div><img src="" alt="" /></div>;');
    expect(tab("const a = <div>ul>li*2|</div>;")).toBe("const a = <div><ul>\n  <li></li>\n  <li></li>\n</ul></div>;");
  });

  it("expands markup returned from a function or arrow", () => {
    expect(tab("function A() {\n  return (\n    div|\n  );\n}")).toBe(
      "function A() {\n  return (\n    <div></div>\n  );\n}",
    );
    expect(tab("const A = () => .row|;")).toBe('const A = () => <div className="row"></div>;');
    expect(tab("const A = () => Foo|;")).toBe("const A = () => <Foo></Foo>;");
  });

  it("leaves code, strings, attributes and plain identifiers alone", () => {
    expect(tab("const div = 1;\nfoo|")).toBeNull();
    expect(tab("function f() {\n  return value|;\n}")).toBeNull();
    expect(tab('const s = "div|";')).toBeNull();
    expect(tab("const a = <div cla|></div>;")).toBeNull();
    expect(tab("const a = <div>{items|}</div>;")).toBeNull();
  });
});
