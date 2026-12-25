import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { completedSyntaxState } from "@/test/syntax";
import { expandEmmetAtCaret, surroundSyntax, updateTag } from "../emmet/editor";
import {
  enclosingTag,
  expandAt,
  loadEmmet,
  syntaxAt,
  updateTagEdits,
  wrapWithAbbreviation,
  type TextEdit,
} from "../emmet/model";
import {
  EMMET_KEY,
  reloadEmmetSettings,
  updateEmmetSettings,
  useEmmetSettings,
  watchEmmetSettings,
} from "../emmet/store";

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
    expect(syntaxAt("gohtml", "{{ range .Items }}\n  ul>li")).toEqual({ type: "markup", syntax: "html" });
    expect(syntaxAt("gohtml", "{{ .Name | prin")).toBeNull();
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

describe("emmet settings", () => {
  const reset = () => updateEmmetSettings({ enabled: true, expandKey: "Tab", expandUnknown: true });
  afterEach(() => reset());

  it("expands unknown CSS properties as written when enabled", () => {
    const css = { type: "stylesheet", syntax: "css" } as const;
    expect(expandAt("foo-bar", 7, css)!.snippet).toBe("foo: bar;");
    expect(expandAt("x", 1, css)!.snippet).toBe("x: ${0};");
    expect(expandAt("xyz", 3, css)!.snippet).toBe("xyz: ${0};");
  });

  it("ignores unknown CSS properties but keeps known ones when disabled", () => {
    updateEmmetSettings({ expandUnknown: false });
    const css = { type: "stylesheet", syntax: "css" } as const;
    expect(expandAt("foo-bar", 7, css)).toBeNull();
    expect(expandAt("x", 1, css)).toBeNull();
    expect(expandAt("xyz", 3, css)).toBeNull();
    expect(expandAt("margin", 6, css)!.snippet).toBe("margin: ${0};");
    expect(expandAt("color", 5, css)!.snippet).toBe("color: ${0};");
    expect(expandAt("display", 7, css)!.snippet).toBe("display: ${0};");
    expect(expandAt("background-color", 16, css)).not.toBeNull();
    expect(expandAt("m10", 3, css)!.snippet).toBe("margin: 10px;");
    expect(expandAt("p10", 3, css)!.snippet).toBe("padding: 10px;");
  });

  it("turns expansion and update tag off when disabled", () => {
    updateEmmetSettings({ enabled: false });
    const expansion = new EditorView({ state: EditorState.create({ doc: "div", selection: { anchor: 3 } }) });
    const tag = new EditorView({ state: EditorState.create({ doc: "<p>x</p>", selection: { anchor: 1 } }) });
    try {
      expect(expandEmmetAtCaret(expansion, "html")).toBe(false);
      expect(updateTag(tag, "html", ".b")).toBe(false);
    } finally {
      expansion.destroy();
      tag.destroy();
    }
  });

  it("persists settings and reloads changes from another window", () => {
    updateEmmetSettings({ enabled: false, expandKey: "Enter", expandUnknown: false });
    expect(JSON.parse(localStorage.getItem(EMMET_KEY)!)).toEqual({
      enabled: false,
      expandKey: "Enter",
      expandUnknown: false,
    });
    useEmmetSettings.setState({ enabled: true, expandKey: "Tab", expandUnknown: true });
    reloadEmmetSettings();
    expect(useEmmetSettings.getState()).toEqual({ enabled: false, expandKey: "Enter", expandUnknown: false });
  });

  it("loads the engine when Emmet is turned on, including from another window", () => {
    updateEmmetSettings({ enabled: false });
    const load = vi.fn(async () => ({}));
    const stop = watchEmmetSettings(load);
    try {
      updateEmmetSettings({ enabled: true });
      expect(load).toHaveBeenCalledTimes(1);
      updateEmmetSettings({ expandKey: "Enter" });
      expect(load).toHaveBeenCalledTimes(1);
      updateEmmetSettings({ enabled: false });
      localStorage.setItem(EMMET_KEY, JSON.stringify({ enabled: true }));
      reloadEmmetSettings();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
});

describe("surround with emmet", () => {
  const html = { type: "markup", syntax: "html" } as const;
  const wrap = (abbreviation: string, text: string) => wrapWithAbbreviation(abbreviation, text, html);

  it("puts the text into the innermost element", () => {
    expect(wrap("section>div.card", "<p>\n  hi\n</p>")).toBe(
      '<section>\n\t<div class="card">\n\t\t<p>\n\t\t  hi\n\t\t</p>\n\t</div>\n</section>',
    );
    expect(wrap("b", "x")).toBe("<b>x</b>");
  });

  it("repeats an element with * per line, without indentation and blank lines", () => {
    expect(wrap("ul>li.i$*", "one\n\n    two")).toBe(
      '<ul>\n\t<li class="i1">one</li>\n\t<li class="i2">two</li>\n</ul>',
    );
    expect(wrap("ul>li[title=$#]*", "one\ntwo")).toBe(
      '<ul>\n\t<li title="one">${1}</li>\n\t<li title="two">${2}</li>\n</ul>',
    );
  });

  it("doesn't take a counted or literal * for the repeat per line", () => {
    expect(wrap("ul>li*2", "one\ntwo")).toBe("<ul>\n\t<li>${1}</li>\n\t<li>\n\t\tone\n\t\ttwo\n\t</li>\n</ul>");
    for (const literal of ["p{a*b}", "p[title=a*b]", "p{\\*}"])
      expect(wrap(literal, "one\n  two")).toContain("one\n\t  two");
  });

  it("keeps a tab stop for the href unless the text is a link", () => {
    expect(wrap("a", "x")).toBe('<a href="${1}">x</a>');
    expect(wrap("a", "https://example.com/a")).toBe('<a href="https://example.com/a">https://example.com/a</a>');
    expect(wrap("a", "me@example.com")).toBe('<a href="mailto:me@example.com">me@example.com</a>');
  });

  it("escapes snippet syntax in the text", () => {
    expect(wrap("p", "${1:x} #{y} \\{z")).toBe("<p>$\\{1:x\\} #\\{y\\} \\\\{z</p>");
  });

  it("escapes quotes in an attribute only", () => {
    expect(wrap("li[title=$#]>{$#}", 'say "hi"')).toBe('<li title="say &quot;hi&quot;">say "hi"</li>');
    expect(wrap("b", '<i a="b">x</i>')).toContain('<i a="b">x</i>');
  });

  it("refuses what is not an abbreviation or has no place for the text", () => {
    for (const bad of [
      "",
      "  ",
      "div)",
      "hello world",
      "123",
      "<b>",
      "lorem",
      "!",
      "html:5",
      "doc",
      "c",
      "cc:ie",
      "{x}",
    ])
      expect(wrap(bad, "x"), bad).toBeNull();
    for (const empty of ["br", "div>img", "ul>li*>input", "p+hr"]) expect(wrap(empty, "x"), empty).toBeNull();
    expect(wrap("img[alt=$#]", "x")).toBe('<img src="${1}" alt="x">');
  });

  it("limits the counts, not the lines", () => {
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");
    expect(wrap("p*999999999", "x")).toBeNull();
    expect(wrap("ul*9999>li*9999", "x")).toBeNull();
    expect(wrap("ul*>li*", lines(2000))).toBeNull();
    expect(wrap("ul>li*", lines(12_000))!.match(/<li>line \d+<\/li>/g)).toHaveLength(12_000);
    expect(wrap("table>tr*>td*3", lines(400))!.match(/line \d+/g)).toHaveLength(400);
  });

  it("applies to markup only", () => {
    /** The syntax offered for the text between the bars; one bar is a caret, on its whole line. */
    const at = (language: string, marked: string) => {
      const [before, inside, after] = marked.split("|");
      const doc = marked.replaceAll("|", "");
      const extensions = language === "typescriptreact" ? [javascript({ jsx: true, typescript: true })] : [];
      const anchor = before!.length;
      const selected = after !== undefined;
      const state = completedSyntaxState(
        EditorState.create({
          doc,
          extensions,
          selection: { anchor, head: selected ? anchor + inside!.length : anchor },
        }),
      );
      const to = selected ? anchor + inside!.length : state.doc.lineAt(anchor).to;
      return surroundSyntax(state, language, anchor, to)?.syntax ?? null;
    };
    for (const [language, doc] of [
      ["html", "<body>|<p>x</p>|</body>"],
      ["html", "<p>a > |b|</p>"],
      ["html", "<ul>\n|<li>a\n<li>b|\n</ul>"],
      ["html", "<div>\n|<p>x<br></p>\n</div>"],
      ["vue", "<template>\n  |text\n</template>"],
      ["vue", "<p>{{ a }} |b|</p>"],
      ["vue", "<p>|{{ a }}|</p>"],
      ["svelte", "<p>|{a}| b</p>"],
      ["svelte", "{#if a > b}|<b>x</b>|{/if}"],
      ["svelte", "{#if a < b}\n  |<p>x</p>\n{/if}"],
      ["svelte", "|{#if a}x{/if}|"],
      ["svelte", '|<Link href="/">Home</Link>'],
      ["vue", "<p>{{ a < c }} |b|</p>"],
      ["django-html", "{% if a %}\n|<p>{{ a }}</p>\n{% endif %}"],
    ] as const)
      expect(at(language, doc), doc).toBe("html");
    for (const [language, doc] of [
      ["html", '<p class="|x|"></p>'],
      ["html", '<p title="a > |b|"></p>'],
      ["html", "<style>\n.a { |color: red| }</style>"],
      ["html", '|<div class="a">\n  <p>x</p>\n</div>'],
      ["html", "<div>\n|</div>"],
      ["html", '|<div\n  class="a"\n></div>'],
      ["html", "|<b>x</b><p cl|ass='a'></p>"],
      ["html", "|<!-- a\nb -->"],
      ["vue", "<p>\n  |{{ f(\n  a) }}\n</p>"],
      ["svelte", "|{#if ok}\n  x\n{/if}"],
      ["django-html", "|{% if ok %}\n  x\n{% endif %}"],
      ["vue", '<button @click="() => |go()|">x</button>'],
      ["vue", "<p>{{ |user| }}</p>"],
      ["svelte", "{#if |ok|}x{/if}"],
      ["svelte", "<button on:click={() => |go()|}>x</button>"],
      ["css", ".a { |color: red| }"],
      ["typescript", "|f();|"],
    ] as const)
      expect(at(language, doc), doc).toBeNull();
    for (const jsx of [
      "const a = |<p>x</p>|;",
      "const a = |<><p/></>|;",
      "const a = <div>|<p/>|</div>;",
      "const a = <div>|<p/> and {x}|</div>;",
      "const a = <div>some |te|xt</div>;",
      "const a = <div>|{x}|</div>;",
      "const a = <div>\n  |text\n</div>;",
    ])
      expect(at("typescriptreact", jsx), jsx).toBe("jsx");
    for (const code of [
      "|const a = <p>x</p>;|",
      "const a = |<p>x</p>;|",
      "const a = [\n  |<Item />,\n];",
      "const a = <div>|<p>x|</p></div>;",
      "const a = <div>|text</div>|;",
      "const a = (\n  |<div>\n    x\n  </div>\n);",
      "const a = <p |id='x'|/>;",
      "const a = <p id=|{x}|/>;",
      "f(|x|)",
    ])
      expect(at("typescriptreact", code), code).toBeNull();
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
