import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EditorState } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { buildParserFile } from "@lezer/generator";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "../languages";
import { pasteReindentFilter } from "../prefs";
import { TreeFragment, type Tree } from "@lezer/common";
import { astro, astroLanguage, maskTagExpressions } from "./index";

const highlighter = tagHighlighter([
  { tag: t.processingInstruction, class: "fence" },
  { tag: t.definitionKeyword, class: "def-kw" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.typeName, class: "type" },
  { tag: t.function(t.variableName), class: "call" },
  { tag: t.variableName, class: "var" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.attributeValue, class: "value" },
  { tag: t.string, class: "str" },
  { tag: t.operator, class: "op" },
  { tag: t.brace, class: "brace" },
  { tag: t.tagName, class: "tag" },
  { tag: t.comment, class: "comment" },
  { tag: t.invalid, class: "invalid" },
]);

/** `text:class` of the styled tokens of `doc`. */
function tokens(doc: string): string[] {
  const out: string[] = [];
  highlightTree(astroLanguage.parser.parse(doc), highlighter, (from, to, cls) =>
    out.push(`${doc.slice(from, to)}:${cls}`),
  );
  return out;
}

/** The text of each HTML attribute in `tree` of `doc`, expressions' trees left out. */
function attributesOf(tree: Tree, doc: string): string[] {
  const out: string[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "Attribute") out.push(doc.slice(n.from, n.to));
      return n.name !== "Script";
    },
  });
  return out;
}

const attributes = (doc: string) => attributesOf(astroLanguage.parser.parse(doc), doc);

/** Whether HTML marked anything in `doc` as an error. */
function htmlErrors(doc: string): boolean {
  let found = false;
  astroLanguage.parser.parse(doc).iterate({
    enter: (n) => {
      if (n.type.isError) found = true;
      return n.name !== "Script";
    },
  });
  return found;
}

/** A layout with what made HTML mode misread Astro components. */
const LAYOUT = `---
import '@/styles/global.css'
import Header from '@/components/Header.astro'

interface Props {
  title: string
  visibility?: 'public' | 'private'
}

const { title, visibility = 'private' } = Astro.props
// The canonical URL drops the trailing slash, as <link rel="canonical"> expects.
const pageUrl = new URL(Astro.url.pathname.replace(/(.)\\/$/u, '$1'), Astro.url).href
const image = { path: '/og.png', width: 1200 }
---

<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    {visibility === 'private' && <meta name="robots" content="noindex" />}
    {visibility === 'public' && (
      <>
        <link rel="canonical" href={pageUrl} />
        <meta property="og:image" content={new URL(image.path, Astro.url).href} />
      </>
    )}
    <title>{title}</title>
  </head>
  <body class="page">
    <Header {title} {...Astro.props} />
    <slot />
  </body>
</html>

<style is:global>
  ::view-transition-old(root) {
    display: none;
  }
</style>

<script>
  document.addEventListener('astro:after-swap', () => {
    const style = document.head.querySelector('style[data-emotion]')
    if (!style) {
      return
    }
    style.remove()
  })
</script>
`;

describe("Astro components", () => {
  it("parses the frontmatter as TypeScript, markup in its comments included", () => {
    const doc = "---\ninterface P { title: string }\nconst a = 'x' // on <html>\n---\n<p>{a}</p>";
    const out = tokens(doc);
    expect(out).toEqual(
      expect.arrayContaining([
        "---:fence",
        "interface:def-kw",
        "string:type",
        "const:def-kw",
        "'x':str",
        "// on <html>:comment",
        "p:tag",
        "a:var",
      ]),
    );
    expect(out).not.toContain("html:tag");
  });

  it("parses expressions in text, fragments and markup inside them included", () => {
    const out = tokens(
      "<head>\n  {v === 'p' && <meta name=\"robots\" />}\n  {ok && (\n    <>\n      <b>{n}</b>\n    </>\n  )}\n</head>",
    );
    expect(out).toEqual(
      expect.arrayContaining(["v:var", "===:op", "'p':str", "&&:op", "meta:tag", "name:attr", "n:var"]),
    );
    expect(out.filter((s) => s.endsWith(":invalid"))).toEqual([]);
  });

  it("parses expressions in tags, with spaces, shorthands and spreads", () => {
    const out = tokens(
      '<meta content={new URL(img.path, Astro.url).href} title="{literal}" />\n<C {title} {...rest} />',
    );
    expect(out).toEqual(expect.arrayContaining(["content:attr", "new:keyword", "img:var", "title:var", "rest:var"]));
    expect(out).not.toContain("URL(img.path,:attr");
    expect(out).toContain('"{literal}":value');
  });

  // Each case: the component, its HTML attributes, and tokens it must have.
  const TAG_EXPRESSIONS: [string, string, string[], string[]][] = [
    [
      "the issue's multi-line class:list",
      '<div\n  class:list={[\n    "relative flex w-full flex-col",\n    card.textClass,\n  ]}\n>\n  <b>x</b>\n</div>',
      ['class:list={[\n    "relative flex w-full flex-col",\n    card.textClass,\n  ]}'],
      ['"relative flex w-full flex-col":str', "card:var", "textClass:prop", "b:tag"],
    ],
    [
      "class:list and set:html in one tag",
      '<h3 class:list={["font-bold", card.titleClass]} set:html={card.title} />\n<p>{card.lead}</p>',
      ['class:list={["font-bold", card.titleClass]}', "set:html={card.title}"],
      ['"font-bold":str', "titleClass:prop", "title:prop", "p:tag", "lead:prop"],
    ],
    [
      "a call with a quoted string",
      '<a href={f("x y")} title="t">z</a>',
      ['href={f("x y")}', 'title="t"'],
      ["f:call", '"x y":str', '"t":value'],
    ],
    [
      "a spread and a shorthand",
      "<C {...props} {name} client:load />",
      ["{...props}", "{name}", "client:load"],
      ["props:var", "name:var", "client:load:attr"],
    ],
    [
      "nested braces and brackets",
      '<C a={{ b: [1, { c: "d e" }] }} f="g" />',
      ['a={{ b: [1, { c: "d e" }] }}', 'f="g"'],
      ['"d e":str', '"g":value'],
    ],
    ["a brace in a string", '<C a={"} >"} b={x} />', ['a={"} >"}', "b={x}"], ['"} >":str', "x:var"]],
    [
      "a brace in a template literal",
      "<C a={`} ${b + '}'} >`} c={d} />",
      ["a={`} ${b + '}'} >`}", "c={d}"],
      ["b:var", "'}':str", "d:var"],
    ],
    ["an escaped quote", '<C a={"x \\" }"} b={y} />', ['a={"x \\" }"}', "b={y}"], ["y:var"]],
    [
      "a comment with a quote",
      "<C a={/* it's } */ x} b={y} />",
      ["a={/* it's } */ x}", "b={y}"],
      ["/* it's } */:comment", "x:var", "y:var"],
    ],
    [
      "an arrow function with markup",
      "<C render={(i) => <li class={i}>{i > 1}</li>} />\n<p>ok</p>",
      ["render={(i) => <li class={i}>{i > 1}</li>}"],
      ["li:tag", "class:attr", ">:op", "p:tag"],
    ],
    [
      "an expression among quoted attributes",
      '<img src="a b.png" alt={t("img alt")} loading=\'lazy\' />',
      ['src="a b.png"', 'alt={t("img alt")}', "loading='lazy'"],
      ['"a b.png":value', '"img alt":str', "'lazy':value"],
    ],
    [
      "a tag expression in a text expression",
      '{ok && <b class:list={["x y", c]}>{n}</b>}',
      ['class:list={["x y", c]}'],
      ["ok:var", '"x y":str', "c:var", "n:var"],
    ],
    ["braces in a comment", '<!-- <a b={"x y"}> -->\n<p>t</p>', [], ["p:tag"]],
  ];

  it.each(TAG_EXPRESSIONS)("parses tag expressions: %s", (_, doc, attrs, toks) => {
    expect(attributes(doc)).toEqual(attrs);
    expect(tokens(doc)).toEqual(expect.arrayContaining(toks));
    expect(htmlErrors(doc)).toBe(false);
  });

  it("leaves an unclosed tag expression to HTML, so the markup after it stays markup", () => {
    const doc = '<div a={\n<p class="x">{t}</p>\n<b c={"y z"}>w</b>';
    expect(attributes(doc)).toEqual(["a={", 'class="x"', 'c={"y z"}']);
    expect(tokens(doc)).toEqual(expect.arrayContaining(["p:tag", "t:var", '"y z":str', "b:tag"]));
  });

  it("leaves script, style and attribute text unmasked", () => {
    const doc = '<script>\n  const s = "<a b={c d}>"\n</script>\n<style>a{b:c}</style>\n<p title="{x y}">';
    expect(maskTagExpressions(doc)).toBe(doc);
    expect(maskTagExpressions('<a b={c "d"}>')).toBe("<a b={c__d_}>");
  });

  it("masks the tags after script, style and textarea text that lowercases longer", () => {
    // "İ".toLowerCase() is two code units, so a lowercased copy's offsets run ahead.
    const title = "<h1>İLETİŞİM · İÇİN · İZMİR · İSTANBUL · İNDİRİM · İADE</h1>\n";
    for (const raw of ["<script>x()</script>", "<style>p{}</style>", "<textarea>İ</textarea>"]) {
      const doc = `${title}${raw}\n<a b={c "d"}>e</a>`;
      expect(maskTagExpressions(doc)).toBe(doc.replace('{c "d"}', "{c__d_}"));
      expect(attributes(doc)).toEqual(['b={c "d"}']);
    }
  });

  it("leaves script text unmasked up to the closing tag HTML ends it at", () => {
    for (const doc of ['<SCRIPT>x()</SCRIPT>\n<a b={c "d"}>', '<script>x()</script >\n<a b={c "d"}>']) {
      expect(attributes(doc)).toEqual([]);
      expect(maskTagExpressions(doc)).toBe(doc);
    }
  });

  it("reparses an edited tag expression like a fresh parse", () => {
    const before = '<h3 class:list={["a", c]} />\n<p>{x}</p>\n<b>y</b>';
    const parse = (doc: string) => astroLanguage.parser.parse(doc);
    let tree = parse(before);
    let doc = before;
    // Type `{"m n"` then `}` after `<p `, then delete them again.
    for (const [from, to, insert] of [
      [before.indexOf("<p") + 2, before.indexOf("<p") + 2, ' a={"m n"'],
      [before.indexOf("<p") + 11, before.indexOf("<p") + 11, "}"],
      [before.indexOf("<p") + 2, before.indexOf("<p") + 12, ""],
    ] as const) {
      const next = doc.slice(0, from) + insert + doc.slice(to);
      const fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [
        { fromA: from, toA: to, fromB: from, toB: from + insert.length },
      ]);
      tree = astroLanguage.parser.parse(next, fragments);
      doc = next;
      expect(attributesOf(tree, doc)).toEqual(attributes(doc));
      expect(tree.toString()).toBe(parse(doc).toString());
    }
    expect(doc).toBe(before);
  });

  it("parses scripts as TypeScript and leaves styles to CSS", () => {
    const out = tokens("<script>\n  const n: number = 1\n</script>\n<style>\n  p { color: red; }\n</style>");
    expect(out).toEqual(expect.arrayContaining(["const:def-kw", "number:type", "script:tag", "style:tag"]));
  });

  it("keeps a well-indented component unchanged when it is pasted", () => {
    // CodeMirror parses for at most 20 ms per transaction and indents with the partial tree.
    // A frozen clock lets a slow CI runner parse the whole paste.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const state = EditorState.create({
        extensions: [astro(), indentUnit.of("  "), EditorState.tabSize.of(2), pasteReindentFilter("indentEachLine")],
      });
      const pasted = state.update({
        changes: { from: 0, insert: LAYOUT },
        userEvent: "input.paste",
      }).state;
      expect(pasted.doc.toString()).toBe(LAYOUT);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is generated from astro.grammar", () => {
    const dir = import.meta.dirname;
    const { parser, terms } = buildParserFile(readFileSync(resolve(dir, "astro.grammar"), "utf8"), {
      fileName: "src/editor/core/cm/astro/astro.grammar",
      moduleStyle: "es",
      typeScript: true,
    });
    // Generated files are checked in with LF; a Windows checkout may hold CRLF.
    const lf = (s: string) => s.replace(/\r\n/g, "\n");
    expect(lf(parser)).toBe(lf(readFileSync(resolve(dir, "parser.ts"), "utf8")));
    expect(lf(terms)).toBe(lf(readFileSync(resolve(dir, "parser.terms.ts"), "utf8")));
  });

  it("is the Astro mode", async () => {
    const desc = findLanguageDescription("Astro", "/site/src/pages/index.astro");
    expect((await loadSupport(desc!))?.language).toBe(astroLanguage);
  });
});
