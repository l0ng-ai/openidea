import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { javascriptLanguage, typescriptLanguage } from "@codemirror/lang-javascript";
import { Tree, TreeFragment } from "@lezer/common";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { semanticRanges } from "../index";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { decoratorRanges } from "./index";

// tsserver's legend (vtsls and typescript-language-server send the same one).
const tokenTypes = ["class", "variable", "function", "member", "property"];
const tokenModifiers = ["declaration", "static", "async", "readonly", "defaultLibrary", "local"];

function classes(language: string, lines: string[], tokens: Array<[number, string, string, string[]]>) {
  const doc = Text.of(lines);
  const data = tokens.flatMap(([line, word, type, mods]) => [
    line,
    lines[line]!.indexOf(word),
    word.length,
    tokenTypes.indexOf(type),
    mods.reduce((m, n) => m | (1 << tokenModifiers.indexOf(n)), 0),
  ]);
  const parser =
    language === "vue"
      ? vueLanguage().language.parser
      : language.startsWith("type")
        ? typescriptLanguage.parser
        : javascriptLanguage.parser;
  const ranges = semanticRanges(
    doc,
    { data, tokenTypes, tokenModifiers },
    false,
    language,
    parser.parse(doc.toString()),
  );
  return (line: number, word: string) =>
    ranges.find((r) => r.from === doc.line(line + 1).from + lines[line]!.indexOf(word))?.className;
}

describe("JavaScript and TypeScript semantic tokens (#4059)", () => {
  it.each(["typescript", "javascript", "typescriptreact", "javascriptreact"])(
    "colours a decorator's whole name as a decorator in %s",
    (language) => {
      const lines = [
        "@Component({ selector: 'a' })",
        "class A {",
        "  @core.Input() name = 1;",
        "  @Output",
        "  x = 2;",
        "}",
      ];
      const at = classes(language, lines, [
        [0, "Component", "class", []],
        [2, "core", "variable", ["readonly"]],
        [2, "Input", "function", []],
        [3, "Output", "variable", ["readonly"]],
      ]);
      expect(at(0, "Component")).toBe("cm-sem-annotation");
      expect(at(2, "core")).toBe("cm-sem-annotation");
      expect(at(2, "Input")).toBe("cm-sem-annotation");
      expect(at(3, "Output")).toBe("cm-sem-annotation");
      // The arguments are not part of the name.
      expect(at(0, "selector")).toBeUndefined();
    },
  );

  it("colours the decorator name before the server answers", () => {
    const at = classes("typescript", ["@Injectable()", "class S {}"], []);
    expect(at(0, "Injectable")).toBe("cm-sem-annotation");
  });

  it("marks module-level variables and functions as globals, locals and library symbols not", () => {
    const lines = [
      "const total = inject(Store) + QUESTION_TYPES.length;",
      "function run() { const n = helper(); return Math.max(n, parseInt('1')); }",
    ];
    const at = classes("typescript", lines, [
      [0, "total", "variable", ["declaration", "readonly"]],
      [0, "inject", "function", []],
      [0, "QUESTION_TYPES", "variable", ["readonly"]],
      [1, "run", "function", ["declaration"]],
      [1, "n", "variable", ["declaration", "readonly", "local"]],
      [1, "helper", "function", ["local"]],
      [1, "Math", "variable", ["defaultLibrary"]],
      [1, "parseInt", "function", ["defaultLibrary"]],
    ]);
    expect(at(0, "total")).toBe("cm-sem-declaration cm-sem-global");
    expect(at(0, "inject")).toBe("cm-sem-function cm-sem-global-function");
    expect(at(0, "QUESTION_TYPES")).toBe("cm-sem-global");
    expect(at(1, "run")).toBe("cm-sem-function cm-sem-declaration cm-sem-global-function");
    expect(at(1, "n")).toBe("cm-sem-declaration");
    expect(at(1, "helper")).toBe("cm-sem-function");
    expect(at(1, "Math")).toBe("cm-sem-builtin");
    expect(at(1, "parseInt")).toBe("cm-sem-function cm-sem-builtin");
  });

  it.each(["typescript", "javascript"])(
    "styles imported and exported module variables as exported, others as ordinary, and non-local functions in %s",
    (language) => {
      const lines = [
        "import { ITEM_LIMIT, makeItem } from './helpers.js';",
        "const extra = 1;",
        "export const item = makeItem(ITEM_LIMIT + extra);",
        "export function currentItem() { return item; }",
      ];
      const at = classes(language, lines, [
        [0, "ITEM_LIMIT", "variable", ["readonly"]],
        [1, "extra", "variable", ["declaration", "readonly"]],
        [2, "item", "variable", ["declaration", "readonly"]],
        [2, "makeItem", "function", []],
        [2, "ITEM_LIMIT", "variable", ["readonly"]],
        [3, "currentItem", "function", ["declaration"]],
      ]);
      expect(at(0, "ITEM_LIMIT")).toBe("cm-sem-js-exported-variable");
      expect(at(1, "extra")).toBe("cm-sem-declaration");
      expect(at(2, "item")).toBe("cm-sem-declaration cm-sem-js-exported-variable");
      expect(at(2, "ITEM_LIMIT")).toBe("cm-sem-js-exported-variable");
      expect(at(2, "makeItem")).toBe("cm-sem-function cm-sem-global-function");
      expect(at(3, "currentItem")).toBe("cm-sem-function cm-sem-declaration cm-sem-global-function");
    },
  );

  it.each(["typescript", "javascript"])(
    "finds every variable a module imports or exports in %s (#9237)",
    (language) => {
      const lines = [
        "import * as ns from './ns';",
        "const shared = 2, kept = 3;",
        "export const { first, b: [third] } = ns.o, f = (param) => param;",
        "export { shared as renamed };",
        "export { other } from './other';",
        "const other = 3;",
        "function g() { const shared = 1; return shared + kept; }",
      ];
      const at = classes(language, lines, [
        [1, "shared", "variable", ["declaration", "readonly"]],
        [1, "kept", "variable", ["declaration", "readonly"]],
        [2, "first", "variable", ["declaration", "readonly"]],
        [2, "third", "variable", ["declaration", "readonly"]],
        [5, "other", "variable", ["declaration", "readonly"]],
        [6, "shared", "variable", ["declaration", "readonly", "local"]],
      ]);
      const exported = "cm-sem-declaration cm-sem-js-exported-variable";
      expect(at(1, "shared")).toBe(exported);
      expect(at(1, "kept")).toBe("cm-sem-declaration");
      expect(at(2, "first")).toBe(exported);
      expect(at(2, "third")).toBe(exported);
      // `other` is re-exported from another module, not this one's; a local shadow is a local.
      expect(at(5, "other")).toBe("cm-sem-declaration");
      expect(at(6, "shared")).not.toContain("exported");
    },
  );

  it("keeps Global variable for a script's variables", () => {
    const at = classes("javascript", ["const limit = 3;"], [[0, "limit", "variable", ["declaration", "readonly"]]]);
    expect(at(0, "limit")).toBe("cm-sem-declaration cm-sem-global");
  });
});

describe("decorator names after an edit", () => {
  const parser = typescriptLanguage.parser;
  const decorated = "@Component({ selector: 'a' })\nexport class Home {\n  @Input() title = ''\n}\n\n";
  const plain = (count: number) =>
    Array.from(
      { length: count },
      (_, i) =>
        `/** Service ${i}, documented. */\nexport class Service${i} {\n  load(id: number) {\n    return id\n  }\n}\n\n`,
    ).join("");

  /** The decorator names by walking the whole tree: what each edit used to cost. */
  function everyDecorator(tree: Tree): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    tree.iterate({
      enter(ref) {
        if (ref.name !== "Decorator") return;
        let head = ref.node.firstChild?.nextSibling ?? null;
        while (head) {
          if (head.name === "CallExpression") head = head.firstChild;
          else if (head.name === "MemberExpression") {
            if (head.lastChild?.name === "PropertyName") out.push([head.lastChild.from, head.lastChild.to]);
            head = head.firstChild;
          } else {
            if (head.name === "VariableName") out.push([head.from, head.to]);
            head = null;
          }
        }
      },
    });
    return out;
  }

  /** Scans the tree of a file that is `count` services after its decorated classes, then the tree of the same file after one typed letter. */
  function scanAfterTyping(count: number) {
    const doc = decorated + plain(count) + decorated;
    const tree = parser.parse(doc);
    decoratorRanges(tree);
    const at = doc.indexOf("return", doc.length >> 1);
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(tree), [
      { fromA: at, toA: at, fromB: at, toB: at + 1 },
    ]);
    const edited = parser.parse(doc.slice(0, at) + "a" + doc.slice(at), fragments);
    const probe = { visited: 0 };
    const ranges = decoratorRanges(edited, probe);
    return { edited, ranges, visited: probe.visited };
  }

  it("finds the decorators of the whole file", () => {
    const { edited, ranges } = scanAfterTyping(50);
    expect(ranges.map((r) => [r.from, r.to])).toEqual(everyDecorator(edited));
    expect(ranges).toHaveLength(4);
  });

  it("looks at as many tree nodes in a long file as in a short one", () => {
    // The nodes an edit leaves alone were already known to hold no decorator.
    const short = scanAfterTyping(100).visited;
    const long = scanAfterTyping(1600).visited;
    expect(long).toBeLessThan(short * 2);
  });
});

describe("JavaScript and TypeScript methods", () => {
  it("marks instance and static methods, declarations and calls, but not library methods", () => {
    const doc = Text.of(["run of get log"]);
    const tokens = {
      tokenTypes: ["method", "member", "function"],
      tokenModifiers: ["declaration", "static", "defaultLibrary", "local"],
      // run: instance method declaration; of: static member call; get: library method; log: local function.
      data: [0, 0, 3, 0, 0b0001, 0, 4, 2, 1, 0b0010, 0, 7, 3, 0, 0b0100, 0, 11, 3, 2, 0b1000],
    };
    expect(semanticRanges(doc, tokens, false, "typescript").map((r) => r.className)).toEqual([
      "cm-sem-function cm-sem-declaration cm-sem-js-instance-method",
      "cm-sem-function cm-sem-static cm-sem-js-static-method",
      "cm-sem-function cm-sem-builtin",
      "cm-sem-function",
    ]);
  });
});

describe("TypeScript kinds of type (#5619)", () => {
  it("marks interfaces, type aliases and type parameters, but not library types", () => {
    const doc = Text.of(["Named Pair T Promise Quiz"]);
    const tokens = {
      tokenTypes: ["interface", "type", "typeParameter", "class"],
      tokenModifiers: ["declaration", "defaultLibrary"],
      data: [0, 0, 5, 0, 0b01, 0, 6, 4, 1, 0, 0, 11, 1, 2, 0b01, 0, 13, 7, 0, 0b10, 0, 21, 4, 3, 0],
    };
    const classes = Object.fromEntries(
      semanticRanges(doc, tokens, false, "typescript").map((r) => [doc.sliceString(r.from, r.to), r.className]),
    );
    expect(classes).toEqual({
      Named: "cm-sem-type cm-sem-declaration cm-sem-js-interface",
      Pair: "cm-sem-type cm-sem-js-type-alias",
      T: "cm-sem-typeParameter cm-sem-declaration cm-sem-js-type-parameter",
      Promise: "cm-sem-type cm-sem-builtin",
      Quiz: "cm-sem-type",
    });
  });
});

describe("A script without a tree yet", () => {
  it("is not taken for a module", () => {
    const doc = Text.of(["const total = 1;"]);
    const data = [0, 6, 5, tokenTypes.indexOf("variable"), 1 << tokenModifiers.indexOf("declaration")];
    const classes = (tree?: Tree) =>
      semanticRanges(doc, { data, tokenTypes, tokenModifiers }, false, "javascript", tree).map((r) => r.className);
    expect(classes(Tree.empty)).toEqual(classes(javascriptLanguage.parser.parse(doc.toString())));
  });
});

describe("Svelte components", () => {
  it("marks what a Svelte component's scripts import or export, in its template too", () => {
    const lines = [
      '<script module lang="ts">export const size = 1;</script>',
      "<script lang=\"ts\">import { page } from '$app/state'; const own = 1;</script>",
      "{#if page.url}<b onclick={() => goto(size, own, history)}>x</b>{/if}",
    ];
    const doc = Text.of(lines);
    const tokens: Array<[string, number, number]> = [
      ["page", 1, 0b1000],
      ["goto", 2, 0],
      ["size", 1, 0b1000],
      ["own", 1, 0b101000],
      ["history", 1, 0b10000],
    ];
    const data = tokens.flatMap(([word, type, mods]) => [2, lines[2]!.indexOf(word), word.length, type, mods]);
    const tree = svelteLanguage.parser.parse(doc.toString());
    const found = semanticRanges(doc, { data, tokenTypes, tokenModifiers }, false, "svelte", tree);
    expect(found.map((r) => `${doc.sliceString(r.from, r.to)}:${r.className}`)).toEqual([
      "page:cm-sem-js-exported-variable",
      "goto:cm-sem-function cm-sem-global-function",
      "size:cm-sem-js-exported-variable",
      "history:cm-sem-builtin",
    ]);
  });
});

describe("TypeScript parameter properties (#9220)", () => {
  it("styles a parameter property's declaration as the field it declares, a plain parameter as a parameter", () => {
    const lines = [
      "class Example {",
      "  constructor(private readonly service: string, plain: number) {}",
      "  read() { return this.service; }",
      "}",
    ];
    const doc = Text.of(lines);
    const types = ["parameter", "property"];
    const mods = ["declaration", "readonly", "local"];
    const at = (line: number, word: string, nth = 0) => {
      let col = -1;
      for (let i = 0; i <= nth; i++) col = lines[line]!.indexOf(word, col + 1);
      return col;
    };
    const data = [
      [1, at(1, "service"), 7, 0, 0b11],
      [1, at(1, "plain"), 5, 0, 0b1],
      [2, at(2, "service"), 7, 1, 0b10],
    ].flat();
    const ranges = semanticRanges(
      doc,
      { data, tokenTypes: types, tokenModifiers: mods },
      true,
      "typescript",
      typescriptLanguage.parser.parse(doc.toString()),
    );
    const classOf = (line: number, word: string) =>
      ranges.find((r) => r.from === doc.line(line + 1).from + at(line, word))?.className ?? "";
    expect(classOf(1, "service")).toContain("cm-sem-property");
    expect(classOf(1, "service")).not.toMatch(/cm-sem-parameter|cm-sem-rainbow/);
    expect(classOf(2, "service")).toContain("cm-sem-property");
    expect(classOf(1, "plain")).toContain("cm-sem-parameter");
    expect(classOf(1, "plain")).toMatch(/cm-sem-rainbow-\d/);
  });
});

describe("Svelte component tag names (#11392)", () => {
  const types = ["member", "property"];
  const mods = ["declaration"];

  it("leaves a tag name's member to the custom tag colour, not a server token", () => {
    const lines = ['<Table.Root class="w-full">', "</Table.Root>"];
    const doc = Text.of(lines);
    // The server omits the head's token and sends the member after `.`.
    const data = [0, lines[0]!.indexOf("Root"), 4, 1, 0, 1, lines[1]!.indexOf("Root"), 4, 1, 0];
    const ranges = semanticRanges(
      doc,
      { data, tokenTypes: types, tokenModifiers: mods },
      false,
      "svelte",
      svelteLanguage.parser.parse(doc.toString()),
    );
    expect(ranges).toEqual([]);
  });

  it("keeps the server tokens of the same member in a template expression", () => {
    const lines = ["<Table.Row><td>{Table.Root.name}</td></Table.Row>"];
    const doc = Text.of(lines);
    const data = [0, lines[0]!.indexOf("Root"), 4, 1, 0];
    const ranges = semanticRanges(
      doc,
      { data, tokenTypes: types, tokenModifiers: mods },
      false,
      "svelte",
      svelteLanguage.parser.parse(doc.toString()),
    );
    const at = ranges.find((r) => doc.sliceString(r.from, r.to) === "Root");
    expect(at?.className).toBe("cm-sem-property");
  });
});

describe("the <script> of a Vue component (#14757)", () => {
  it("styles methods, module functions and exports as in a JavaScript file", () => {
    const lines = [
      "<script>",
      "import { helper } from './helper';",
      "function topLevel(v) { return v; }",
      "export default {",
      "  methods: {",
      "    getPanelStyle(system) { return topLevel(helper(system)); },",
      "    async open() { this.getPanelStyle('a'); },",
      "  },",
      "};",
      "</script>",
    ];
    const at = classes("vue", lines, [
      [2, "topLevel", "function", ["declaration"]],
      [4, "methods", "property", ["declaration"]],
      [5, "getPanelStyle", "member", ["declaration"]],
      [5, "topLevel", "function", []],
      [6, "getPanelStyle", "member", []],
    ]);
    expect(at(2, "topLevel")).toBe("cm-sem-function cm-sem-declaration cm-sem-global-function");
    expect(at(4, "methods")).toBe("cm-sem-property cm-sem-declaration");
    expect(at(5, "getPanelStyle")).toBe("cm-sem-function cm-sem-declaration cm-sem-js-instance-method");
    expect(at(5, "topLevel")).toBe("cm-sem-function cm-sem-global-function");
    expect(at(6, "getPanelStyle")).toBe("cm-sem-function cm-sem-js-instance-method");
  });

  it("colours methods and their calls where the server sent no token", () => {
    const lines = [
      '<script lang="ts">',
      "export default {",
      "  data() { return { total: 0 }; },",
      "  computed: { double: function () { return 1; }, get half() { return 2; }, size: { get() { return 3; } } },",
      "  methods: {",
      "    async open(system) { this.load(system); this.total += 1; },",
      "    load: (system) => api.run<string>(system),",
      "  },",
      "};",
      "class Store { static create() {} #reset() {} }",
      "</script>",
    ];
    const declaration = "cm-sem-function cm-sem-declaration cm-sem-js-instance-method";
    const at = classes("vue", lines, []);
    for (const [line, word] of [
      [2, "data"],
      [3, "double"],
      [3, "get() { return 3"],
      [5, "open"],
      [6, "load"],
      [9, "#reset"],
    ] as const)
      expect(at(line, word), word).toBe(declaration);
    expect(at(9, "create")).toBe("cm-sem-function cm-sem-static cm-sem-declaration cm-sem-js-static-method");
    expect(at(5, "load")).toBe("cm-sem-function cm-sem-js-instance-method");
    expect(at(6, "run")).toBe("cm-sem-function cm-sem-js-instance-method");
    // Values and accessors stay properties.
    for (const [line, word] of [
      [2, "total"],
      [3, "computed"],
      [3, "half"],
      [4, "methods"],
      [5, "total"],
    ] as const)
      expect(at(line, word), word).toBeUndefined();

    // The server's token wins.
    const typed = classes("vue", lines, [[5, "load", "property", []]]);
    expect(typed(5, "load")).toBe("cm-sem-property");
  });

  it("treats <script setup> as a module and colours decorators in a class component", () => {
    const lines = [
      '<script lang="ts">',
      "@Component",
      "export default class A extends Vue { @Prop() readonly name!: string }",
      "</script>",
      '<script setup lang="ts">',
      "const total = 1;",
      "</script>",
    ];
    const at = classes("vue", lines, [
      [1, "Component", "function", []],
      [2, "Prop", "function", []],
      [5, "total", "variable", ["declaration", "readonly"]],
    ]);
    expect(at(1, "Component")).toBe("cm-sem-annotation");
    expect(at(2, "Prop")).toBe("cm-sem-annotation");
    expect(at(5, "total")).toBe("cm-sem-declaration");
  });

  it("takes JavaScript's colours only, not its intentions", async () => {
    await ensureLanguageSemantics("vue");
    expect(languageSemantics("vue")?.tokenClasses).toBeDefined();
    expect(languageSemantics("vue")?.intentions).toBeUndefined();
  });
});
