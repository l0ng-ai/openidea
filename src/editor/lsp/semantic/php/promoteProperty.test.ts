import "./index";
import { describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpPromotePropertyIntentions, promotePropertyChanges } from "./promoteProperty";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const OPEN = "<?php\n";

/** `code` with the caret at `|`; a `|` of PHP itself is written `¦`. */
function stateOf(code: string, readOnly = false) {
  const caret = OPEN.length + code.indexOf("|");
  const state = EditorState.create({
    doc: OPEN + code.replace("|", "").replaceAll("¦", "|"),
    selection: { anchor: caret },
    extensions: [support!, indentUnit.of("    "), EditorState.readOnly.of(readOnly)],
  });
  completedSyntaxTree(state);
  return state;
}

function promoted(code: string): string | null {
  const state = stateOf(code);
  const changes = promotePropertyChanges(state, state.selection.main.head);
  return changes && state.update({ changes }).state.doc.toString().slice(OPEN.length);
}

/** Promotes `$x` of a class with the given declaration, parameter and constructor body; returns the parameter list. */
function parameter(property: string, param: string, body = "$this->x = $x;"): string | null {
  const text = promoted(`class A { ${property.replace("$x", "$x|")} function __construct(${param}) { ${body} } }`);
  return text && /__construct\((.*?)\) \{/s.exec(text)![1]!;
}

const user = `class User
{
    private int $id;

    protected readonly ?string $name;

    public function __construct(int $id, ?string $name = null)
    {
        $this->id = $id;
        $this->name = $name;
    }
}
`;

describe("PHP property promotion", () => {
  it("moves the declaration into the constructor and drops the assignment", () => {
    const one = promoted(user.replace("$id;", "$i|d;"));
    expect(one).toBe(`class User
{
    protected readonly ?string $name;

    public function __construct(private int $id, ?string $name = null)
    {
        $this->name = $name;
    }
}
`);
    expect(promoted(one!.replace("?string $name = null", "?string $na|me = null"))).toBe(`class User
{
    public function __construct(private int $id, protected readonly ?string $name = null) {}
}
`);
  });

  it("works from the declaration and the parameter, not from elsewhere", () => {
    for (const at of ["|private int $id;", "private int $id|;", "(|int $id", "(int $id|"])
      expect(promoted(user.replace(at.replace("|", ""), at)), at).toContain("(private int $id,");
    for (const at of ["|class", "function| __construct", "$this->id| =", "|protected function"])
      expect(promoted(user.replace(at.replace("|", ""), at)), at).toBeNull();
  });

  it("works in traits and anonymous classes, on the innermost class", () => {
    expect(promoted("trait T { |var $x; function __construct($x) { $this->x = $x; } }")).toBe(
      "trait T { function __construct(public $x) {} }",
    );
    const nested =
      "class A { private $x; function __construct($x) { $this->x = $x; } function f() { return new class(1) { |private $x; function __construct($x) { $this->x = $x; f(); } }; } }";
    expect(promoted(nested)).toBe(
      "class A { private $x; function __construct($x) { $this->x = $x; } function f() { return new class(1) { function __construct(private $x) { f(); } }; } }",
    );
  });

  it("takes the doc comment and the attributes along, one parameter per line", () => {
    const code = `class A
{
    /**
     * @var int[]
     */
    #[Id]
    private array $x|;

    private int $y;

    public function __construct(array $x, int $y)
    {
        $this->x = $x;
        $this->y = $y;
    }
}`;
    const text = promoted(code);
    expect(text).toBe(`class A
{
    private int $y;

    public function __construct(
        /**
         * @var int[]
         */
        #[Id]
        private array $x,
        int $y,
    ) {
        $this->y = $y;
    }
}`);
    expect(
      promoted(`class A
{
    /** @var int[] */
    private array $x|;

    public function __construct(
        #[Tag] array $x,
        int $y,
    ) {
        f();
        $this->x = $x;
    }
}`),
    ).toBe(`class A
{
    public function __construct(
        /** @var int[] */
        #[Tag] private array $x,
        int $y,
    ) {
        f();
    }
}`);
  });

  it("moves the doc comment of the property only", () => {
    expect(
      promoted(`class A {
    /** Y. */
    private $y;

    /** X. */
    private $x|;

    /** New. */
    function __construct($x, $y) {
        $this->x = $x;
        $this->y = $y;
    }
}`),
    ).toBe(`class A {
    /** Y. */
    private $y;

    /** New. */
    function __construct(
        /** X. */
        private $x,
        $y,
    ) {
        $this->y = $y;
    }
}`);
    expect(parameter("/** X. */ private $x; /** Y. */", "$x")).toBeNull();
  });

  it("leaves the comments and strings around in place", () => {
    const param = (list: string) =>
      `class A {\n    /** Id. */\n    private $x|;\n    function __construct(${list}) { $this->x = $x; }\n}`;
    expect(promoted(param("\n        $x, // the id\n        $y // the name\n    "))).toBe(
      "class A {\n    function __construct(\n        /** Id. */\n        private $x, // the id\n        $y // the name\n    ) {}\n}",
    );
    // A new line would part the comment from its parameter, or put a second comma after it.
    for (const list of ["$x, /* c */", "/* c */ $x"]) expect(promoted(param(list)), list).toBeNull();
    expect(
      promoted("class A {\n    #[D('a\n    b')]\n    private $x|;\n    function __construct($x) { $this->x = $x; }\n}"),
    ).toBe("class A {\n    function __construct(\n        #[D('a\n    b')]\n        private $x,\n    ) {}\n}");
    expect(promoted("class A { private $x|; function __construct($x) /* c */ { $this->x = $x; } }")).toBeNull();
    expect(
      promoted(
        "class A {\n    private $y; /* seconds */\n    private $x|;\n    function __construct($x) { $this->x = $x; }\n}",
      ),
    ).toBeNull();
  });

  it("keeps the parameter's own attributes and default", () => {
    expect(parameter("private int $x;", "#[Tag] int $x = 1 + 2, ...$r")).toBe("#[Tag] private int $x = 1 + 2, ...$r");
  });

  it("keeps private(set)", () => {
    expect(parameter("public private(set) int $x;", "int $x")).toBe("public private(set) int $x");
    expect(parameter("Protected(Set) readonly int $x;", "int $x")).toBe("Protected(Set) readonly int $x");
  });

  it("requires the same type, however it is spelled", () => {
    expect(parameter("private ?Foo $x;", "null¦foo $x")).toBe("private null|foo $x");
    expect(parameter("private A¦B $x;", "B ¦ A $x")).toBe("private B | A $x");
    for (const [property, param] of [
      ["private $x;", "int $x"],
      ["private int $x;", "$x"],
      ["private ?int $x;", "int $x"],
      ["private int $x;", "int $x = null"],
    ])
      expect(parameter(property!, param!), `${property} ${param}`).toBeNull();
  });

  it("spells out the null a default of null implies", () => {
    expect(parameter("private ?int $x;", "int $x = null")).toBe("private ?int $x = null");
    expect(parameter("private int¦null $x;", "int $x = NULL")).toBe("private int|null $x = NULL");
    expect(parameter("private ?int $x;", "int $x = /* none */ \\null")).toBe("private ?int $x = /* none */ \\null");
    expect(parameter("private mixed $x;", "mixed $x = null")).toBe("private mixed $x = null");
  });

  it("is not offered on a property that can't be a parameter as it stands", () => {
    for (const property of [
      "private $x = 1;",
      "private $x, $y;",
      "private static $x;",
      "final protected $x;",
      "public $x { get => 1; }",
      "private $x; // seconds\n",
      "// seconds\nprivate $x;",
      "private /* c */ $x;",
    ])
      expect(parameter(property, "$x"), property).toBeNull();
    for (const param of ["&$x", "...$x", "private $x", "$y"]) expect(parameter("private $x;", param), param).toBeNull();
  });

  it("is not offered without a plain assignment in the constructor's own body", () => {
    for (const body of [
      "",
      "$this->x = $y;",
      "$this->x = &$x;",
      "$this->x ??= $x;",
      "$this->x = trim($x);",
      "$this->x[] = $x;",
      "$that->x = $x;",
      "$this->$x = $x;",
      "if ($y) { $this->x = $x; }",
      "$this->y = $this->x = $x;",
      "$this->x = $x; // why\n",
      "// why\n$this->x = $x;",
    ])
      expect(parameter("private $x;", "$x, $y", body), body).toBeNull();
    expect(promoted("abstract class A { |private $x; abstract function __construct($x); }")).toBeNull();
    expect(promoted("class A { |private $x; function f($x) { $this->x = $x; } }")).toBeNull();
  });

  it("is offered after code that leaves the parameter and the property alone", () => {
    for (const before of [
      "$this->y = $x;",
      "$this->y = new Foo($x->a());",
      'if ($x < 0 || !$x) { throw new E("Bad $x"); }',
      "$f = function () { return 1; };",
      "strlen($y);",
    ])
      expect(parameter("private $x;", "$x, $y", `${before} $this->x = $x;`), before).toBe("private $x, $y");
  });

  it("is not offered after code that could change the parameter or see the property", () => {
    for (const before of [
      "$x = trim($x);",
      "$x ??= 1;",
      "$x++;",
      "--$x;",
      "$x[] = 1;",
      "[$x] = $y;",
      "$z = &$x;",
      "sort($x);",
      "unset($x);",
      "foreach ($y as $x) {}",
      "$f = function () use (&$x) {};",
      "extract($y);",
      "$$y = 1;",
      "require 'boot.php';",
      "if (isset($this->x)) { f(); }",
      "$this->init();",
      "self::boot();",
      "Base::__construct();",
      "parent::__construct();",
      "$this->y = new Foo($x);",
      "register($this);",
      "$n = $this->{$y};",
      "if ($y) { return; }",
    ])
      expect(parameter("private $x;", "$x, $y", `${before} $this->x = $x;`), before).toBeNull();
  });

  it("is not offered while the code is incomplete", () => {
    expect(promoted("class A { |private $x function __construct($x) { $this->x = $x; } }")).toBeNull();
    expect(promoted("class A { |private $x; function __construct($x, ) { $this->x = $x; $y = ; } }")).toBeNull();
    expect(promoted("class A { |private $x; }")).toBeNull();
    expect(promoted("?><script>class A { |x; constructor(x) { this.x = x; } }</script>")).toBeNull();
  });

  it("is a PHP intention that works on the text at the time it runs", () => {
    const view = new EditorView({
      state: stateOf("class A { private $x|; function __construct($x) { $this->x = $x; } }"),
    });
    const intentions = languageSemantics("php")!.intentions!(view);
    expect(intentions[0]!.label).toBe("Convert to promoted property");
    view.dispatch({ changes: { from: OPEN.length, insert: "final " } });
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe(`${OPEN}final class A { function __construct(private $x) {} }`);
    void intentions[0]!.run();
    expect(view.state.doc.toString()).toBe(`${OPEN}final class A { function __construct(private $x) {} }`);
    view.destroy();
  });

  it("is not offered below PHP 8.0, in a read-only editor or on a selection", () => {
    const code = "class A { private $x|; function __construct($x) { $this->x = $x; } }";
    const offered = (level: string, readOnly = false, head?: number) => {
      const before = useProject.getState().settings;
      useProject.setState({ settings: { languages: { php: { languageLevel: level } } } as typeof before });
      const view = new EditorView({ state: stateOf(code, readOnly) });
      if (head !== undefined) view.dispatch({ selection: { anchor: view.state.selection.main.anchor, head } });
      try {
        return phpPromotePropertyIntentions(view).length > 0;
      } finally {
        view.destroy();
        useProject.setState({ settings: before });
      }
    };
    expect(offered("")).toBe(true);
    expect(offered("8.0")).toBe(true);
    expect(offered("7.4")).toBe(false);
    expect(offered("", true)).toBe(false);
    expect(offered("", false, 0)).toBe(false);
  });
});
