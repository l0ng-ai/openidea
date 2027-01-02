import { describe, expect, it } from "vitest";
import { markdown } from "@codemirror/lang-markdown";
import { TreeFragment, type Tree } from "@lezer/common";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "../languages";
import { svelteLanguage } from "./index";

const highlighter = tagHighlighter([
  { tag: t.keyword, class: "keyword" },
  { tag: t.self, class: "self" },
  { tag: t.typeName, class: "type" },
  { tag: t.definition(t.variableName), class: "def" },
  { tag: t.function(t.variableName), class: "call" },
  { tag: t.function(t.definition(t.variableName)), class: "function" },
  { tag: t.variableName, class: "var" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.attributeValue, class: "value" },
  { tag: t.string, class: "str" },
  { tag: t.regexp, class: "regexp" },
  { tag: t.number, class: "num" },
  { tag: t.tagName, class: "tag" },
  { tag: t.comment, class: "comment" },
]);

const parse = (doc: string) => svelteLanguage.parser.parse(doc);

/** `text:class` of the styled tokens of `doc`. */
function tokens(doc: string, tree: Tree = parse(doc)): string[] {
  const out: string[] = [];
  highlightTree(tree, highlighter, (from, to, cls) => out.push(`${doc.slice(from, to)}:${cls}`));
  return out;
}

describe("Svelte components", () => {
  const CASES: [string, string, string[]][] = [
    [
      "{#if}",
      "{#if a < b}x{:else if c}y{:else}z{/if}",
      ["#if:keyword", "a:var", "b:var", ":else:keyword", "if:keyword", "c:var", ":else:keyword", "/if:keyword"],
    ],
    [
      "{#each} with a type assertion, a pattern, an index and a key",
      "{#each items as T[] as { id, n = 1 }, i (id)}{i}{/each}",
      [
        "#each:keyword",
        "items:var",
        "as:keyword",
        "T:type",
        "as:keyword",
        "id:def",
        "n:def",
        "1:num",
        "i:def",
        "id:var",
        "i:var",
        "/each:keyword",
      ],
    ],
    [
      "{#each} with a comma in the item's type",
      "{#each xs as x: Map<A, (b: B) => C>, i (k)}{/each}",
      [
        "#each:keyword",
        "xs:var",
        "as:keyword",
        "x:def",
        "Map:type",
        "A:type",
        "b:def",
        "B:type",
        "C:type",
        "i:def",
        "k:var",
        "/each:keyword",
      ],
    ],
    [
      "{#each} with parentheses in the item's type",
      "{#each xs as x: (A | B)[], i (k)}{/each}{#each xs as f: () => (A) (k)}{/each}",
      [
        "#each:keyword",
        "xs:var",
        "as:keyword",
        "x:def",
        "A:type",
        "B:type",
        "i:def",
        "k:var",
        "/each:keyword",
        "#each:keyword",
        "xs:var",
        "as:keyword",
        "f:def",
        "A:type",
        "k:var",
        "/each:keyword",
      ],
    ],
    ["{#each} without an item", "{#each list, i}{/each}", ["#each:keyword", "list:var", "i:def", "/each:keyword"]],
    [
      "{#await} with then",
      "{#await p then v}{v}{/await}",
      ["#await:keyword", "p:var", "then:keyword", "v:def", "v:var", "/await:keyword"],
    ],
    [
      "{:then} and {:catch}",
      "{#await p}{:then v}{:catch e}{/await}",
      ["#await:keyword", "p:var", ":then:keyword", "v:def", ":catch:keyword", "e:def", "/await:keyword"],
    ],
    [
      "{#snippet} with generic parameter types",
      "{#snippet row(a: Map<string, number>)}{/snippet}",
      ["#snippet:keyword", "row:function", "a:def", "Map:type", "string:type", "number:type", "/snippet:keyword"],
    ],
    ["{#key}", "{#key k}{/key}", ["#key:keyword", "k:var", "/key:keyword"]],
    ["{@const}", "{@const n = 1}", ["@const:keyword", "n:def", "1:num"]],
    ["{@render}", "{@render row(1)}", ["@render:keyword", "row:call", "1:num"]],
    ["{@html} with markup in a string", '{@html "<b>"}', ["@html:keyword", '"<b>":str']],
    ["{@attach}", "<b {@attach f} />", ["b:tag", "@attach:keyword", "f:var"]],
    ["a spread and a shorthand", "<b {...a} {c} />", ["b:tag", "a:var", "c:var"]],
    [
      "an arrow function in an attribute",
      '<button onclick={() => go(1)} class="a">x</button>',
      ["button:tag", "onclick:attr", "go:call", "1:num", "class:attr", '"a":value', "button:tag"],
    ],
    [
      "expressions in a quoted attribute",
      `<p class="a {b ? "x" : 'y'} c">x</p>`,
      ["p:tag", "class:attr", '"a :value', "b:var", '"x":str', "'y':str", ' c":value', "p:tag"],
    ],
    ["an object and a template literal", "{{ a: 1 }}{`}${b}`}", ["1:num", "b:var"]],
    ["a regular expression with a brace", `{s.replace(/["}]/g, x)}`, ["s:var", '/["}]/g:regexp', "x:var"]],
    ["divisions", "{a / b / c}", ["a:var", "b:var", "c:var"]],
    ["a comment with a brace", "{/* } */ a}", ["/* } */:comment", "a:var"]],
    ["a textarea", "<textarea>{v}</textarea>", ["textarea:tag", "v:var", "textarea:tag"]],
    [
      "a call of then in {#await}",
      "{#await p.then(f)}{:then d}{/await}",
      ["#await:keyword", "p:var", "f:var", ":then:keyword", "d:def", "/await:keyword"],
    ],
    ["a division after ++ and !", "{i++ / 2} of {n! / 2} / {m}", ["i:var", "2:num", "n:var", "2:num", "m:var"]],
    ["a division after a deep indent", `{a\n${" ".repeat(60)}/ b} and {c / d}`, ["a:var", "b:var", "c:var", "d:var"]],
    ["{let}", "{let n: T = $state(1)}", ["let:keyword", "n:def", "T:type", "$state:call", "1:num"]],
    ["{const}", "{const { a } = b, c = /}/}", ["const:keyword", "a:def", "b:var", "c:def", "/}/:regexp"]],
    ["names that start like a declaration", "{letter}{constant}", ["letter:var", "constant:var"]],
    [
      "blocks with a space after the brace",
      "{ #if a }x{ :else if b }y{ /if }<b/>{ @html c }",
      [
        "#if:keyword",
        "a:var",
        ":else:keyword",
        "if:keyword",
        "b:var",
        "/if:keyword",
        "b:tag",
        "@html:keyword",
        "c:var",
      ],
    ],
    [
      "comments between attributes",
      "<p\n  // it's {a} > b\n  c={d} /* <i \" */ e\n>{f}</p>",
      ["p:tag", "// it's {a} > b:comment", "c:attr", "d:var", '/* <i " */:comment', "e:attr", "f:var", "p:tag"],
    ],
    [
      "directives",
      "<p in:receive={{ a: 1 }}\n  out:send use:tip on:click|once={f} xlink:href='a' title= in:x data-in:y>z</p>",
      [
        "p:tag",
        "in::keyword",
        "receive:attr",
        "1:num",
        "out::keyword",
        "send:attr",
        "use::keyword",
        "tip:attr",
        "on::keyword",
        "click|once:attr",
        "f:var",
        "xlink:href:attr",
        "'a':value",
        "title:attr",
        "in:x:value",
        "data-in:y:attr",
        "p:tag",
      ],
    ],
    [
      "slashes in unquoted values",
      "<a href=https://x.y//z>{b}</a><a href=/p/{c}/d>e</a>",
      [
        "a:tag",
        "href:attr",
        "https://x.y//z:value",
        "b:var",
        "a:tag",
        "a:tag",
        "href:attr",
        "/p/:value",
        "c:var",
        "/d:value",
        "a:tag",
      ],
    ],
    [
      "an expression in the quoted attribute of a script",
      '<svelte:head><script src="{a}"></script></svelte:head>',
      ["svelte:head:tag", "script:tag", "src:attr", '":value', "a:var", '":value', "script:tag", "svelte:head:tag"],
    ],
    [
      "a script with a closing tag's start in a string",
      `<script>'</scripts a="';</script>{c<d}`,
      ["script:tag", `'</scripts a="':str`, "script:tag", "c:var", "d:var"],
    ],
  ];

  it.each(CASES)("highlights %s", (_, doc, expected) => {
    // Property names and template literals' own text differ with the grammar, not with this mode.
    expect(tokens(doc).filter((s) => !/:prop$|^[`}]/.test(s))).toEqual(expected);
  });

  it("parses the generics of a script as type parameters", () => {
    expect(tokens('<script lang="ts" generics="K extends Key, T = Record<string, K>">let a: K;</script>')).toEqual([
      "script:tag",
      "lang:attr",
      '"ts":value',
      "generics:attr",
      '":value',
      "K:type",
      "extends:keyword",
      "Key:type",
      "T:type",
      "Record:type",
      "string:type",
      "K:type",
      '":value',
      "let:keyword",
      "a:def",
      "K:type",
      "script:tag",
    ]);
  });

  it.each(["<b a={x}/>", "<b {x}/>", "<b {...x}/>", "<script src={x}/>"])("ends the element of %s", (tag) => {
    const tree = parse(`${tag}<i>y</i>`);
    expect(tree.topNode.getChildren("Element").map((e) => e.firstChild!.name)).toEqual(["SelfClosingTag", "OpenTag"]);
    expect(tokens(tag)).toContain("x:var");
  });

  it("parses a script without lang like the expressions", () => {
    const names = (doc: string) => tokens(doc).filter((t) => t.startsWith("this"));
    expect(names("<script>this.a</script>{this.a}")).toEqual(["this:keyword", "this:keyword"]);
  });

  it.each(["scss", "less"])("parses %s styles", (lang) => {
    expect(tokens(`<style lang="${lang}">a { // note\n}</style>`)).toContain("// note:comment");
  });

  it.each(["postcss", "PostCSS"])("parses %s style blocks as CSS", (lang) => {
    const tree = parse(`<style lang="${lang}">.example { display: flex; color: red; }</style>`).toString();
    expect(tree).toContain("StyleSheet");
    expect(tree).toContain("Declaration");
  });

  it.each(["Link", "Input", "Col", "Textarea", "Script", "Style", "Li", "P", "my.stuff"])(
    "reads <%s> as a component, not as the HTML element",
    (name) => {
      const tree = parse(`<${name}><div>{a}</div><${name} /></${name}><i>{b}</i>`);
      expect(tree.toString()).not.toMatch(/⚠|Mismatched|Missing|RawText|TextareaText/);
      expect(tree.topNode.getChildren("Element")).toHaveLength(2);
    },
  );

  it.each([
    "{#await p then}a{/await}{#await p catch}b{/await}{#await p}{:then}c{:catch}d{/await}",
    "{#await import('./A.svelte') then { default: A }}<A />{/await}",
    "{#each { length: 8 }, rank}{rank}{/each}{#each xs as [id, ...rest], i (id)}{i}{:else}{id}{/each}",
    "{#each xs as { a, b }: T, i (a)}{a}{/each}{#each await f() as x: string}{x}{/each}",
    "{#snippet s<T extends { a: string }>(x: T, { y = 1 }: P = {}, ...z: any[])}{x}{/snippet}{@render s?.()}",
    "{@render (cool ? a : b)()}{@debug a, b}{@debug}{@const x: T = 1}{await f()}",
    "{const a = 1;}{let b}{(a as T).b}{a satisfies T}{a!}{f<string>(b)}{$store.x}",
    "{// note\na}{/* b */ c}{(/^[A-Z{]+$/).test(v) ? x : y}&lbrace;",
    "<input bind:value bind:files={() => v, (x) => (v = x)} bind:clientWidth={null, redraw} />",
    '<p style:--a={b} style:color|important="red" class:a class={[a && "b", { c }]} transition:fade|global={{ d: 1 }}>x</p>',
    "<button on:click|once|capture={f} on:click let:item={i} use:tip={{ a }} animate:flip in:fly out:fade>x</button>",
    "<svelte:element this={t} {@attach (n) => { f(n) }} {@attach a && b}>x</svelte:element>",
    "<svelte:window bind:scrollY={y} /><svelte:options customElement={{ tag: 'a-b', shadow: 'none' }} />",
    "<svelte:boundary onerror={(e) => report(e)}>{#snippet failed(e, reset)}{e}{/snippet}</svelte:boundary>",
    "<script module>export const a = 1;</script><script>let { b, ...c } = $props(); $: d = b;</script>",
    "<style>:global(body) { margin: 0 } p:global(.a.b) > i { margin: 0 } .c { color: red }</style>",
    "<style>:global { a { color: red } } .a :global { .b { color: red } } .c :global .d { margin: 0 }</style>",
    "<style>@keyframes -global-x { from { top: 0 } } .e { .f { top: 0 } }</style>",
  ])("parses %s without errors", (doc) => {
    expect(parse(doc).toString()).not.toMatch(/⚠|Mismatched|Missing|Incomplete/);
  });

  it("leaves scripts, styles and comments alone", () => {
    const out = tokens("<script>if (a) { b }</script><style>p { color: red }</style><!-- {#if a} --><i>{c}</i>");
    expect(out).not.toContain("#if:keyword");
    expect(out).toEqual(expect.arrayContaining(["if:keyword", "<!-- {#if a} -->:comment", "i:tag", "c:var"]));
  });

  it.each(["<script>let a</script >", "<script>let a</script\n>", "<style>a {}</style\t>"])(
    "keeps the markup after %j",
    (raw) => {
      expect(tokens(`${raw}\n<p class={c}>{b}</p>{#if x}y{/if}`).slice(-8)).toEqual([
        "p:tag",
        "class:attr",
        "c:var",
        "b:var",
        "p:tag",
        "#if:keyword",
        "x:var",
        "/if:keyword",
      ]);
    },
  );

  it.each([
    "{#if",
    "{#if a",
    "{#if 'a",
    "{#each a as",
    "{#snippet row(",
    "{let a",
    "{const a = {",
    "{ /if",
    "{/if",
    "{a(",
    "{`",
    "{/* ",
    "<b a={",
    '<b a="{',
  ])("keeps the markup after an unfinished %s", (start) => {
    const rest = '\n<p class="x">{t}</p>\n{#if c}<i>z</i>{/if}';
    const out = tokens(`<div>${start}${start.startsWith("<b a=") ? " />" : ""}${rest}</div>`);
    expect(out.slice(-6)).toEqual(["#if:keyword", "c:var", "i:tag", "i:tag", "/if:keyword", "div:tag"]);
  });

  it("parses one expression on its own, so a broken one doesn't change the next", () => {
    expect(tokens("<p>{a(} {b}</p>{/if}{c}")).toEqual(["p:tag", "a:call", "b:var", "p:tag", "/if:keyword", "c:var"]);
  });

  it("stays fast with many unclosed braces", () => {
    const started = performance.now();
    parse(`<p>${"{ a: [1, { b: 2 }], ".repeat(20000)}`);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  describe("in a Markdown fence", () => {
    const { parser } = markdown({ codeLanguages: () => svelteLanguage }).language;
    const code = ["<p a={b > 1} c='d'>{#if x}", "{y}{/if}</p>"];

    it.each(["", "Use `<script>` here:\n\n", "An <!-- unclosed\n\n", 'a <b title="\n\n', "{\n\n"])(
      "reads the code alone after %j",
      (before) => {
        for (const quote of ["", "> "]) {
          const doc = `${before}${quote}\`\`\`svelte\n${code.map((line) => `${quote}${line}\n`).join("")}${quote}\`\`\`\n`;
          const found = tokens(doc, parser.parse(doc)).filter((t) => !t.startsWith(">"));
          expect(found, doc).toEqual(tokens(code.join("\n")));
        }
      },
    );

    it("reparses edits like a fresh parse", () => {
      const lines = Array.from({ length: 150 }, (_, i) => `<li title="{t}">{i${i}} & text {#if a > ${i}}x{/if}</li>`);
      let doc = `Some {text}\n\n\`\`\`svelte\n${lines.join("\n")}\n\`\`\`\n`,
        tree = parser.parse(doc);
      for (const [at, insert] of [
        [2, "words "],
        [doc.indexOf("{i70}"), "{"],
        [doc.indexOf("{i20}") + 1, "a}{"],
        [0, "<!-- "],
        [doc.indexOf("{i90}"), "<b c={d}/>"],
      ] as const) {
        doc = doc.slice(0, at) + insert + doc.slice(at);
        const fragments = TreeFragment.applyChanges(
          TreeFragment.addTree(tree),
          [{ fromA: at, toA: at, fromB: at, toB: at + insert.length }],
          1,
        );
        tree = parser.parse(doc, fragments);
        expect(tokens(doc, tree), insert).toEqual(tokens(doc, parser.parse(doc)));
      }
    });
  });

  it("reparses every edit like a fresh parse", () => {
    // Long enough for the parser to reuse nodes: it reads short stretches again anyway.
    const base = [
      '<script lang="ts" generics="K extends Key">',
      "  let a = 1;",
      "</script>",
      '<div class="a {b} c">{#if a}<p>{b}</p>{/if}</div>',
      "{#each items as item (item.id)}<b onclick={() => f(item)}>{item.name}</b>{/each}",
      ...Array.from({ length: 120 }, (_, i) => `<li title="{t}">{i${i}} & text</li>`),
      "<Link a={b}\n  // it's {c}\n  in:d={e}>{let d = 1}</Link>",
      "<style>b { color: red; }</style>",
    ].join("\n");
    const inserts = [
      "{",
      "}",
      '"',
      "'",
      "`",
      "<",
      ">",
      "/",
      "{#if x}",
      "{/if}",
      "</",
      "<!--",
      "-->",
      "/*",
      "//",
      "\n",
      "L",
      "in:",
      " ",
    ];
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let doc = base,
      tree = parse(doc);
    for (let step = 0; step < 300; step++) {
      if (step % 6 === 0) tree = parse((doc = base));
      const from = random(doc.length),
        to = Math.min(doc.length, from + (random(3) ? 0 : random(6))),
        insert = inserts[random(inserts.length)]!;
      doc = doc.slice(0, from) + insert + doc.slice(to);
      const fragments = TreeFragment.applyChanges(
        TreeFragment.addTree(tree),
        [{ fromA: from, toA: to, fromB: from, toB: from + insert.length }],
        1,
      );
      tree = svelteLanguage.parser.parse(doc, fragments);
      expect(tokens(doc, tree), `step ${step}: ${JSON.stringify(doc)}`).toEqual(tokens(doc));
    }
  });

  it("reparses edits around </script > like a fresh parse", () => {
    const lines = Array.from({ length: 150 }, (_, i) => `<li title="{t}">{i${i}} & text</li>`);
    let doc = `<script>\n  let a = 1;\n</script>\n${lines.join("\n")}\n<style>b {}</style>\n`,
      tree = parse(doc);
    const end = (name: string) => doc.indexOf(`</${name}`) + 2 + name.length;
    const edits: (() => [number, number, string])[] = [
      () => [end("script"), end("script"), " "],
      () => [end("script") + 1, end("script") + 1, "\n "],
      () => [end("script"), end("script") + 2, ""],
      () => [end("script"), end("script") + 1, "x"],
      () => [end("script"), end("script") + 1, ""],
      () => [doc.indexOf("{i3}"), doc.indexOf("{i3}"), "</script >"],
      () => [doc.indexOf("</script >"), doc.indexOf("{i3}"), ""],
      () => [doc.indexOf("{i70}"), doc.indexOf("{i70}"), "<script>"],
      () => [doc.indexOf("{i90}"), doc.indexOf("{i90}"), "</script\t>"],
      () => [end("style"), end("style"), " "],
    ];
    for (const edit of edits) {
      const [from, to, insert] = edit();
      doc = doc.slice(0, from) + insert + doc.slice(to);
      const fragments = TreeFragment.applyChanges(
        TreeFragment.addTree(tree),
        [{ fromA: from, toA: to, fromB: from, toB: from + insert.length }],
        1,
      );
      tree = svelteLanguage.parser.parse(doc, fragments);
      expect(tokens(doc, tree), JSON.stringify(doc.slice(from - 10, from + insert.length + 10))).toEqual(tokens(doc));
    }
  });

  it("is the Svelte mode", async () => {
    const desc = findLanguageDescription("Svelte", "/app/src/App.svelte");
    expect((await loadSupport(desc!))?.language).toBe(svelteLanguage);
  });
});
