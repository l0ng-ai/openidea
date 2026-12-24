import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { SemanticTokens } from "@/platform/ipc";
import { languageSemantics, semanticRanges } from "../index";

const php = await languages.find((l) => l.name === "PHP")!.load();
const empty: SemanticTokens = { data: [], tokenTypes: [], tokenModifiers: [] };

function colours(code: string, tokens = empty, rainbow = false) {
  const state = EditorState.create({ doc: code, extensions: [php] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
  const ranges = semanticRanges(state.doc, tokens, rainbow, "php", tree);
  return (role: string) =>
    ranges.filter((r) => r.className.split(" ").includes(`cm-sem-${role}`)).map((r) => state.sliceDoc(r.from, r.to));
}

describe("PHP colour scheme roles", () => {
  it.each(["\n", "\r\n"])("keeps attributes, promoted properties and parameters separate with %j", (eol) => {
    const at = colours(
      [
        "<p>notify(subject: false)</p><?php /* 𝄞 */ #[Route(path: '/')]",
        "class Page {",
        "  function __construct(private readonly int $id, string $title) {}",
        "  function show() { $this->render(title: $this->title); }",
        "}",
      ].join(eol),
    );
    expect(at("php-attribute-bracket")).toEqual(["#[", "]"]);
    expect(at("annotation")).toEqual(["Route"]);
    expect(at("php-named-argument")).toEqual(["path", ":", "title", ":"]);
    expect(at("php-promoted-property")).toEqual(["$id"]);
    expect(at("parameter")).toEqual(["$title"]);
    expect(at("php-this")).toEqual(["$this", "$this"]);
    expect(at("property")).toContain("title");
    expect(at("builtin")).toEqual(["int", "string"]);
    expect(at("keyword")).toContain("readonly");
  });

  it("leaves comments, strings, labels and ternaries alone during an unfinished call", () => {
    const at = colours(`<?php label: echo 'f(fake: 1)'; // run(other: true)
      f($x ? left : right); notify(first /* note */ : 1, subject:`);
    expect(at("php-named-argument")).toEqual(["first", ":", "subject", ":"]);
  });

  it("distinguishes imports, calls, casts, constants and enum declarations", () => {
    const at = colours(String.raw`<?php use function App\format as show;
      enum Mode { case On; }
      class A { const KEY = Mode::On; }
      $x = (int) \count($items); if (isset($x) && $x instanceof A) show(A::class);`);
    expect(at("function")).toEqual(["format", "show", "count", "show"]);
    expect(at("php-cast")).toEqual(["int"]);
    expect(at("php-class-constant")).toEqual(["KEY"]);
    expect(at("php-enum-case")).toEqual(["On"]);
    expect(at("constant")).toEqual(["On"]);
    expect(at("keyword")).toEqual(expect.arrayContaining(["isset", "instanceof", "class"]));
  });

  it("marks class names after new and before ::, but not self, parent or static", () => {
    const at = colours(String.raw`<?php $a = new DbTableSource(); $b = new \App\Where();
      $c = ServiceMapper::IS_SYSTEM_TABLE; \App\Util::run(); new static; self::run(); parent::run();`);
    expect(at("php-class-reference")).toEqual(["DbTableSource", "Where", "ServiceMapper", "Util"]);
    expect(at("keyword")).toEqual(expect.arrayContaining(["static", "self", "parent"]));
  });

  it("colours the receiver of an access as a variable, not as a property", () => {
    const at = colours("<?php $source = new Table(); $source->setTableName($a->b->c); echo $this->name;");
    expect(at("variable")).toEqual(["$source", "$a"]);
    expect(at("property")).toEqual(["b", "c", "name"]);
    expect(at("function")).toEqual(["setTableName"]);
    expect(at("php-this")).toEqual(["$this"]);
  });

  it("refines ambiguous accesses from server tokens without losing modifiers or rainbow locals", () => {
    const code = "<?php f(key: A::KEY, mode: B::ON, value: $x);";
    const at = colours(
      code,
      {
        tokenTypes: ["constant", "enumMember", "parameter", "variable"],
        tokenModifiers: ["deprecated", "static"],
        data: [
          0,
          code.indexOf("key"),
          3,
          2,
          0,
          0,
          code.indexOf("KEY"),
          3,
          0,
          2,
          0,
          code.indexOf("ON"),
          2,
          1,
          1,
          0,
          code.indexOf("$x"),
          2,
          3,
          0,
        ],
      },
      true,
    );
    expect(at("php-class-constant")).toEqual(["KEY"]);
    expect(at("php-enum-case")).toEqual(["ON"]);
    expect(at("deprecated")).toEqual(["ON"]);
    expect(at("static")).toEqual(["KEY"]);
    expect(at("php-named-argument")).toEqual(["key", ":", "mode", ":", "value", ":"]);
    expect([1, 2, 3, 4, 5].flatMap((i) => at(`rainbow-${i}`))).toEqual(["$x"]);
  });

  it("keeps rainbow and named arguments on viewport-only refreshes", () => {
    const state = EditorState.create({ doc: "<?php\nf(other: $outside);\nf(name: $inside);", extensions: [php] });
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
    const { fallback } = languageSemantics("php")!.rangesIn!(tree, state.doc, [state.doc.line(3)], () => "rainbow");
    expect(
      fallback
        .filter((r) => r.className === "rainbow" || r.className === "cm-sem-php-named-argument")
        .map((r) => state.sliceDoc(r.from, r.to)),
    ).toEqual(["name", ":", "$inside"]);
  });
});
