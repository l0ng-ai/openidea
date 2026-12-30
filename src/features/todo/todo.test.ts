import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { languages } from "@codemirror/language-data";
import type { FileMatches } from "@/platform/ipc";
import {
  buildTodoQuery,
  DEFAULT_TODO_SETTINGS,
  itemsFromMatches,
  looksLikeComment,
  scanText,
  todoMatcher,
  type TodoItem,
  type TodoSettings,
} from "@/platform/todo";
import { changedPaths, todoSearchScope, countItems, groupTodos, mergeLive } from "./model";
import { todoDecorations } from "./highlight";

vi.mock("@/platform/todo", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/todo")>();
  return { ...original, todoMatcher: vi.fn(original.todoMatcher) };
});

const S = DEFAULT_TODO_SETTINGS;
const withKeywords = (...keywords: string[]): TodoSettings => ({
  ...S,
  patterns: keywords.map((keyword) => ({ id: keyword, keyword, color: "var(--info)", enabled: true })),
});

describe("comment markers", () => {
  const keep = [
    "// TODO",
    "/* TODO */",
    " * TODO", // Javadoc continuation
    "/** TODO: document this */", // doc comment led by the keyword
    "# TODO", // line-start Python/Shell
    "foo() # TODO", // trailing Python/Shell comment
    "SELECT 1 -- TODO", // trailing SQL comment
    "<!-- TODO -->",
    "  ; TODO", // line-start ini comment
    "  % TODO", // line-start LaTeX comment
    '""" TODO', // Python docstring
    "''' TODO",
    "x = 1; // TODO", // marker after whitespace, not just line start
    "x (* TODO *)", // OCaml trailing comment
    "x {- TODO -}", // Haskell trailing comment
    // Right after code, with no space between:
    "{/* TODO */}", // JSX
    "foo();//TODO",
    "foo()//TODO",
    "if (a) {// TODO",
    "}//TODO",
    "f(a,/*TODO*/ b)",
    "f(/*TODO*/)",
    "[/* TODO */]",
    "{{/* TODO */}}", // Go template
    "f(/* a */ b, /* TODO */ c)", // after a closed comment
    "</div><!-- TODO -->",
    // Template languages:
    "<p>{# TODO #}</p>", // Jinja, Twig, Django
    "{#- TODO -#}",
    "{# a #}{# TODO #}", // after a closed comment
    "<p>@* TODO *@</p>", // Razor
    "<%-- TODO --%>", // JSP
    "<p>%{-- TODO --}%</p>", // GSP
    "<#-- TODO -->", // FreeMarker
    "{{-- TODO --}}", // Blade
    "<%# TODO %>", // ERB
    "<%-# TODO -%>",
    // IDEA's default pattern matches anywhere inside a comment, so mentions count too:
    "/** 业务类别：WORK_NOTICE 工作通知，TODO 待办。 */", // documents an enum value
    "// fixed the TODO bug",
    "/* see the TODO list */",
  ];
  const drop = [
    "foo(); TODO", // statement separator
    "if (a % 2) TODO", // modulo
    "i--; TODO", // postfix decrement
    'let s = "a#b"; TODO', // # inside a string, no preceding space
    "x = a--b; TODO", // -- with no preceding space
    "see http://example.com TODO", // // inside a URL
    'get("https://example.com"); TODO',
    'glob("src/**/*.ts"); TODO', // /* inside a glob
    'glob("{src,test}/**/*.ts"); TODO',
    'out=("${lines[@]//TODO/DONE}")', // shell substitution
    "setState(/*status=*/Status.TODO)", // the comment is closed
    "{/* label */}<Tab>TODO</Tab>",
    "<p><!--label--><b>TODO</b></p>",
    "new URL(`${scheme}//${host}/TODO`)",
    "url(//cdn.example.com/TODO.png)",
    "grep -E '(//|#)TODO'",
    "/[/*#]+TODO/",
    "n = len(rows)//2 if kind == 'TODO' else 0", // Python floor division
    'html.startsWith("<!-- TODO")', // <!-- in a string
    "color(#fff); TODO", // # after a bracket
    '"//"; TODO', // // inside a string
    "f(*) TODO", // OCaml-style wildcard
    "a * b; TODO", // infix multiplication
    "{#if ready}TODO{/if}", // Svelte block
    "echo ${#TODO}", // shell string length
    "class A {#TODO = 1}", // private field
    "{{# TODO}}x{{/TODO}}", // Handlebars section
    "{{#TODO}}x{{/TODO}}",
    "{#- label -#}TODO",
    "<%-- label--%>TODO",
    "<p>%{-- label--}%TODO",
    "<#-- label-->TODO",
    "{{-- label--}}TODO",
    "@* label *@TODO",
    "<%# label %>TODO",
    'import x from "npm:pkg@*"; TODO',
  ];

  it.each(keep)("keeps %s", (line) => expect(looksLikeComment(`${line.slice(0, line.indexOf("TODO"))}`)).toBe(true));
  it.each(drop)("drops %s", (line) => expect(looksLikeComment(`${line.slice(0, line.indexOf("TODO"))}`)).toBe(false));

  it("falls back to the lenient rule on truncated lines", () => {
    // A 600-char shell line truncated by the backend: the window starts
    // mid-line, so the leading rule cannot apply — any marker counts.
    expect(looksLikeComment("very long code # remainder ", true)).toBe(true);
    expect(looksLikeComment("very long code % remainder ", true)).toBe(true);
    expect(looksLikeComment("i-- ", true)).toBe(true);
  });
});

describe("query", () => {
  it("builds the keyword regex from enabled patterns", () => {
    const q = buildTodoQuery({ ...S, caseSensitive: false }, { kind: "files", paths: ["/a"] })!;
    expect(q.pattern).toBe(
      "((?-u:\\b)FIXME(?-u:\\b)|(?-u:\\b)TODO(?-u:\\b)|(?-u:\\b)HACK(?-u:\\b)|(?-u:\\b)XXX(?-u:\\b))",
    );
    expect(q).toMatchObject({ isRegex: true, caseSensitive: false, scope: { kind: "files", paths: ["/a"] } });
    const none: TodoSettings = { ...S, patterns: S.patterns.map((p) => ({ ...p, enabled: false })) };
    expect(buildTodoQuery(none)).toBeNull();
    expect(todoMatcher(none)).toBeNull();
  });
});

describe("matches → items", () => {
  const fm: FileMatches = {
    path: "/p/src/a.ts",
    relPath: "src/a.ts",
    matches: [
      { line: 3, text: "  // TODO: fix this", ranges: [[5, 9]], textOffset: 0 },
      { line: 9, text: "const TODO_LIST = 1; /* FIXME later */", ranges: [[24, 29]], textOffset: 0 },
      { line: 12, text: 'const s = "TODO nope";', ranges: [[11, 15]], textOffset: 0 },
      { line: 20, text: "…x # HACK around", ranges: [[5, 9]], textOffset: 100 },
    ],
  };

  it("keeps comment matches with keyword, position and clean text", () => {
    const items = itemsFromMatches(fm, S);
    expect(items).toEqual([
      { path: "/p/src/a.ts", line: 3, col: 5, keyword: "TODO", text: "TODO: fix this" },
      { path: "/p/src/a.ts", line: 9, col: 24, keyword: "FIXME", text: "FIXME later" },
      { path: "/p/src/a.ts", line: 20, col: 105, keyword: "HACK", text: "HACK around" },
    ]);
  });

  it("drops the end of a block comment and the brackets after it from the text", () => {
    const text = "{/* TODO: a */}\n{{/* TODO: b */}}\nf(/* TODO: c */);\n// TODO: d(e)";
    expect(scanText("/p/a.tsx", text, S).map((i) => i.text)).toEqual(["TODO: a", "TODO: b", "TODO: c", "TODO: d(e)"]);
  });

  it("drops the end of a template comment from the text", () => {
    const text =
      "{# TODO: a #}\n{#- TODO: b -#}\n@* TODO: c *@\n<%-- TODO: d --%>\n<#-- TODO: e -->\n{{-- TODO: f --}}\n<%# TODO: g %>\n<%-# TODO: h -%>\n%{-- TODO: i --}%";
    const items = scanText("/p/a.html", text, S);
    expect(items.map((i) => i.text)).toEqual("abcdefghi".split("").map((name) => `TODO: ${name}`));
    // In any other comment those characters are its text.
    const other = "// TODO: drop <%= name %>\n// TODO: match foo*@\n# TODO: strip ${v%%#}\n// TODO: close {{-- a --}}";
    expect(scanText("/p/a.ts", other, S).map((i) => i.text)).toEqual(
      other.split("\n").map((line) => line.slice(line.indexOf("TODO"))),
    );
  });

  it("includes non-comment matches when configured", () => {
    expect(itemsFromMatches(fm, { ...S, commentsOnly: false })).toHaveLength(4);
  });
});

describe("local scan", () => {
  it("finds each pattern on a line, including one after a keyword outside a comment", () => {
    const text = 'const example = "TODO"; // FIXME now; TODO later';
    const matches = scanText("/p/a.ts", text, S);
    expect(matches.map(({ keyword, text }) => [keyword, text])).toEqual([
      ["FIXME", "FIXME now; TODO later"],
      ["TODO", "TODO later"],
    ]);
    const ranges: [number, number][] = todoMatcher(S)!(text).map((match) => [
      match.index,
      match.index + match[0].length,
    ]);
    expect(
      itemsFromMatches({ path: "/p/a.ts", relPath: "a.ts", matches: [{ line: 0, text, ranges, textOffset: 0 }] }, S),
    ).toEqual(matches);
  });

  it("finds items with 0-based lines and columns", () => {
    const text = "fn a() {}\n// todo lower\n    // TODO: one\n/* XXX two */\nlet TODO = 1;";
    expect(scanText("/f.rs", text, S)).toEqual([
      { path: "/f.rs", line: 2, col: 7, keyword: "TODO", text: "TODO: one" },
      { path: "/f.rs", line: 3, col: 3, keyword: "XXX", text: "XXX two" },
    ]);
    const ci = scanText("/f.rs", text, { ...S, caseSensitive: false });
    expect(ci.map((i) => [i.line, i.keyword])).toEqual([
      [1, "TODO"],
      [2, "TODO"],
      [3, "XXX"],
    ]);
  });
});

describe("keyword boundaries", () => {
  it("bounds ASCII keyword edges by ASCII word characters in both the local scan and the backend query", () => {
    expect(scanText("/a.ts", "// TODO修复\n// 修复TODO\n// TODOS", S).map(({ line, col }) => [line, col])).toEqual([
      [0, 3],
      [1, 5],
    ]);
    // A non-ASCII edge keeps the backend's Unicode `\b`.
    expect(buildTodoQuery(withKeywords("СДЕЛАТЬ", "TODO"))!.pattern).toBe("(\\bСДЕЛАТЬ\\b|(?-u:\\b)TODO(?-u:\\b))");
  });

  it("leaves a keyword unbounded where it starts or ends with punctuation", () => {
    const s = withKeywords("@todo", "TODO:", "!!", "🔥");
    expect(buildTodoQuery(s)!.pattern).toBe("(@todo(?-u:\\b)|(?-u:\\b)TODO:|!!|🔥)");
    const found = (text: string) => scanText("/a.ts", text, s).map(({ col, keyword }) => [col, keyword]);
    expect(found("// @todo fix")).toEqual([[3, "@todo"]]);
    expect(found(" * @todo")).toEqual([[3, "@todo"]]);
    expect(found("// TODO: fix")).toEqual([[3, "TODO:"]]);
    expect(found("// TODO:fix")).toEqual([[3, "TODO:"]]);
    expect(found("// !! fix 🔥 now")).toEqual([
      [3, "!!"],
      [10, "🔥"],
    ]);
    // The variation selector that ends `⚠️` is not a letter.
    expect(scanText("/a.ts", "// ⚠️fix", withKeywords("⚠️"))).toHaveLength(1);
    // The other edge is still bounded.
    expect(found("// @todos XTODO: TODO fix")).toEqual([]);
  });

  it("prefers the longer of two keywords that start together", () => {
    const keywords = scanText("/a.ts", "// TODO: one, TODO two", withKeywords("TODO", "TODO:")).map((i) => i.keyword);
    expect(keywords).toEqual(["TODO:", "TODO"]);
  });

  it("finds a shorter keyword inside a longer one that starts mid-word", () => {
    const found = scanText("/a.ts", "// 已修复TODO: x", withKeywords("修复TODO", "TODO"));
    expect(found.map(({ col, keyword }) => [col, keyword])).toEqual([[6, "TODO"]]);
    // An astral first letter: resuming inside its surrogate pair would find the same match forever.
    expect(scanText("/a.ts", "// 已𠀀待 𠀀待", withKeywords("𠀀待")).map(({ col }) => col)).toEqual([8]);
  });

  it("lists a keyword that brings its own comment marker", () => {
    const s = withKeywords("#TODO", "//FIXME");
    const text = '    #TODO a\nf() //FIXME b\nx = "#TODO c"\nhttp://FIXME';
    const found = scanText("/a.py", text, s);
    expect(found.map(({ line, col }) => [line, col])).toEqual([
      [0, 4],
      [1, 4],
    ]);
    const matches = text.split("\n").map((lineText, line) => ({
      line,
      text: lineText,
      ranges: todoMatcher(s)!(lineText).map((m): [number, number] => [m.index, m.index + m[0].length]),
      textOffset: 0,
    }));
    expect(itemsFromMatches({ path: "/a.py", relPath: "a.py", matches }, s)).toEqual(found);
  });

  it("lists a keyword that brings its marker and more punctuation right after code", () => {
    expect(scanText("/a.ts", "foo();//@todo x", withKeywords("//@todo"))).toHaveLength(1);
  });

  it("bounds a non-ASCII keyword by letters of any script", () => {
    const s = withKeywords("СДЕЛАТЬ", "待办");
    const cols = (text: string, settings = s) => scanText("/a.ts", text, settings).map(({ col }) => col);
    expect(cols("// СДЕЛАТЬ: x, СДЕЛАТЬ")).toEqual([3, 15]);
    expect(cols("// 待办 x")).toEqual([3]);
    expect(cols("//СДЕЛАТЬ")).toEqual([2]);
    expect(cols("// ПЕРЕСДЕЛАТЬ СДЕЛАТЬСЯ xСДЕЛАТЬ _СДЕЛАТЬ 𠀀待办")).toEqual([]);
    expect(cols("// сделать")).toEqual([]);
    expect(cols("// сделать", { ...s, caseSensitive: false })).toEqual([3]);
  });
});

describe("grouping and filters", () => {
  const item = (path: string, line: number, keyword: string): TodoItem => ({
    path,
    line,
    col: 0,
    keyword,
    text: keyword,
  });
  const map = new Map<string, TodoItem[]>([
    ["/p/b.ts", [item("/p/b.ts", 5, "TODO"), item("/p/b.ts", 1, "FIXME")]],
    ["/p/a.ts", [item("/p/a.ts", 2, "HACK")]],
    ["/p/c.ts", []],
  ]);

  it("groups by file sorted by path, items by line", () => {
    const groups = groupTodos(map, { keywords: null });
    expect(groups.map((g) => g.path)).toEqual(["/p/a.ts", "/p/b.ts"]);
    expect(groups[1]!.items.map((i) => i.line)).toEqual([1, 5]);
    expect(countItems(groups)).toBe(3);
  });

  it("filters by keyword and current file", () => {
    expect(countItems(groupTodos(map, { keywords: new Set(["TODO"]) }))).toBe(1);
    expect(groupTodos(map, { keywords: null, path: "/p/b.ts" }).map((g) => g.path)).toEqual(["/p/b.ts"]);
    expect(groupTodos(map, { keywords: null, path: null })).toEqual([]);
    expect(groupTodos(map, { keywords: new Set(["HACK"]), path: "/p/b.ts" })).toEqual([]);
  });

  it("layers live editor results over the scan", () => {
    const merged = mergeLive(map, new Map([["/p/a.ts", []]]));
    expect(countItems(groupTodos(merged, { keywords: null }))).toBe(2);
  });
});

describe("editor highlighting", () => {
  const matcher = vi.mocked(todoMatcher);
  // Block body: Vitest runs a hook's returned function as cleanup, and mockClear() returns the mock.
  beforeEach(() => {
    matcher.mockClear();
  });

  const jsView = async (doc: string) => {
    const desc = languages.find((l) => l.name === "JavaScript")!;
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [await desc.load()] }));
    return new EditorView({ state, parent: document.body });
  };

  const marksOf = (set: DecorationSet, doc: string) => {
    const out: Array<[number, number, string, string]> = [];
    set.between(0, doc.length, (from, to, d) => {
      out.push([from, to, String(d.spec.class), String(d.spec.attributes?.style ?? "")]);
    });
    return out.sort((a, b) => a[0] - b[0] || a[2].localeCompare(b[2]));
  };

  it("decorates TODO comments only", async () => {
    const desc = languages.find((l) => l.name === "JavaScript")!;
    const doc = 'const TODO = "TODO";\n// TODO: refactor\n/* FIXME now */';
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [await desc.load()] }));
    const view = new EditorView({ state, parent: document.body });
    const ranges: Array<[number, number, string]> = [];
    todoDecorations(view, S).between(0, doc.length, (from, to, d) => {
      ranges.push([from, to, String(d.spec.class)]);
    });
    const line2 = doc.indexOf("TODO: refactor");
    const fixme = doc.indexOf("FIXME");
    ranges.sort((a, b) => a[0] - b[0] || a[2].localeCompare(b[2]));
    expect(ranges).toEqual([
      [line2, line2 + "TODO: refactor".length, "cm-openidea-todo"],
      [line2, line2 + 4, "cm-openidea-todo-keyword"],
      [fixme, fixme + "FIXME now".length, "cm-openidea-todo"],
      [fixme, fixme + 5, "cm-openidea-todo-keyword"],
    ]);
    view.destroy();
  });

  it("colours keywords with a punctuation or non-ASCII edge", async () => {
    const desc = languages.find((l) => l.name === "JavaScript")!;
    const doc = "// @todo a\n// СДЕЛАТЬ b\n// ПЕРЕСДЕЛАТЬ c\n";
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [await desc.load()] }));
    const view = new EditorView({ state, parent: document.body });
    const coloured: string[] = [];
    todoDecorations(view, withKeywords("@todo", "СДЕЛАТЬ")).between(0, doc.length, (from, to, d) => {
      if (d.spec.class === "cm-openidea-todo-keyword") coloured.push(doc.slice(from, to));
    });
    expect(coloured).toEqual(["@todo", "СДЕЛАТЬ"]);
    view.destroy();
  });

  it("reuses the compiled matcher and colours for the same settings object", async () => {
    const doc = "// TODO: one\n// FIXME: two\n";
    const view = await jsView(doc);
    const settings: TodoSettings = {
      ...S,
      patterns: [
        { id: "todo", keyword: "TODO", color: "var(--info)", enabled: true },
        { id: "fixme", keyword: "FIXME", color: "var(--danger)", enabled: true },
      ],
    };
    const first = todoDecorations(view, settings);
    const second = todoDecorations(view, settings);
    expect(matcher).toHaveBeenCalledTimes(1);
    expect(matcher.mock.calls[0]![0]).toBe(settings);
    const todo = doc.indexOf("TODO");
    const fixme = doc.indexOf("FIXME");
    const expected: Array<[number, number, string, string]> = [
      [todo, doc.indexOf("\n"), "cm-openidea-todo", "--todo-color: var(--info)"],
      [todo, todo + 4, "cm-openidea-todo-keyword", ""],
      [fixme, doc.indexOf("\n", fixme), "cm-openidea-todo", "--todo-color: var(--danger)"],
      [fixme, fixme + 5, "cm-openidea-todo-keyword", ""],
    ];
    expect(marksOf(first, doc)).toEqual(expected);
    expect(marksOf(second, doc)).toEqual(expected);
    view.destroy();
  });

  it("rebuilds decorations when the settings object changes", async () => {
    const doc = "// TODO: one\n// FIXME: two\n// todo: lower\n";
    const view = await jsView(doc);
    const keywordsOf = (set: DecorationSet) => {
      const out: string[] = [];
      set.between(0, doc.length, (from, to, d) => {
        if (d.spec.class === "cm-openidea-todo-keyword") out.push(doc.slice(from, to));
      });
      return out;
    };
    const todoOnly = withKeywords("TODO");
    const fixmeOnly = withKeywords("FIXME");
    const insensitive: TodoSettings = { ...withKeywords("TODO"), caseSensitive: false };
    expect(keywordsOf(todoDecorations(view, todoOnly))).toEqual(["TODO"]);
    expect(keywordsOf(todoDecorations(view, fixmeOnly))).toEqual(["FIXME"]);
    expect(keywordsOf(todoDecorations(view, insensitive))).toEqual(["TODO", "todo"]);
    expect(matcher.mock.calls).toHaveLength(3);
    expect(matcher.mock.calls[0]![0]).toBe(todoOnly);
    expect(matcher.mock.calls[1]![0]).toBe(fixmeOnly);
    expect(matcher.mock.calls[2]![0]).toBe(insensitive);
    view.destroy();
  });

  it("caches a settings object with no active patterns", async () => {
    const doc = "// TODO: one\n";
    const view = await jsView(doc);
    const none: TodoSettings = { ...S, patterns: S.patterns.map((p) => ({ ...p, enabled: false })) };
    expect(todoDecorations(view, none)).toBe(Decoration.none);
    expect(todoDecorations(view, none)).toBe(Decoration.none);
    expect(matcher).toHaveBeenCalledTimes(1);
    expect(matcher.mock.calls[0]![0]).toBe(none);
    view.destroy();
  });
});

describe("scope based and changes tabs", () => {
  it("maps scopes to backend scopes", () => {
    const custom = [{ name: "Web", pattern: "file:web//*" }];
    expect(todoSearchScope("projectFiles", custom, [])).toEqual({ kind: "project" });
    expect(todoSearchScope("testFiles", custom, [])).toEqual({ kind: "fileSet", set: "test" });
    expect(todoSearchScope("openFiles", custom, [])).toBeNull();
    expect(todoSearchScope("openFiles", custom, ["/p/a.ts"])).toEqual({ kind: "files", paths: ["/p/a.ts"] });
    expect(todoSearchScope("custom:Web", custom, [])).toEqual({ kind: "pattern", pattern: "file:web//*" });
    expect(todoSearchScope("custom:Gone", custom, [])).toBeNull();
  });

  it("keeps only files of the chosen change list (the active one by default)", () => {
    const lists = [
      {
        id: "default",
        name: "Changes",
        active: true,
        files: [{ path: "/p/a.ts" }, { path: "/p/new.ts" }, { path: "/p/gone.ts", deleted: true }],
      },
      { id: "ui", name: "UI", active: false, files: [{ path: "/p/b.ts" }] },
    ];
    const changed = changedPaths(lists);
    expect([...changed]).toEqual(["/p/a.ts", "/p/new.ts"]);
    const item = (path: string) => ({ path, line: 0, col: 0, keyword: "TODO", text: "TODO" });
    const map = new Map(["/p/a.ts", "/p/b.ts"].map((p) => [p, [item(p)]]));
    expect(groupTodos(map, { keywords: null, paths: changed }).map((g) => g.path)).toEqual(["/p/a.ts"]);
    expect([...changedPaths(lists, "ui")]).toEqual(["/p/b.ts"]);
    expect([...changedPaths(lists, "gone")]).toEqual(["/p/a.ts", "/p/new.ts"]);
    expect(changedPaths([]).size).toBe(0);
  });
});
