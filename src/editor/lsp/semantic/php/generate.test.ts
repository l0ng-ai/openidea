import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LanguageSupport } from "@codemirror/language";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";

const chosen = vi.hoisted(() => ({ pick: undefined as undefined | ((members: { id: string }[]) => string[] | null) }));
vi.mock("../../memberChooser", () => ({
  chooseMembers: vi.fn(async (_view: unknown, req: { members: { id: string }[] }) =>
    chosen.pick ? chosen.pick(req.members) : req.members.map((m) => m.id),
  ),
}));
const showHint = vi.hoisted(() => vi.fn());
vi.mock("../../hint", () => ({ showHint }));

const {
  phpClassAt,
  generatePhpConstructor,
  generatePhpGetters,
  generatePhpSetters,
  generatePhpGettersAndSetters,
  implementPhpMagicMethods,
  phpGenerateEntries,
} = await import("./generate");

let php: LanguageSupport;
beforeAll(async () => {
  php = (await loadSupport(findLanguageDescription("PHP", "/p/a.php")!))!;
});
beforeEach(() => {
  chosen.pick = undefined;
  showHint.mockClear();
});

/** The view for `doc`, with the caret at `|`. */
function open(doc: string): EditorView {
  const pos = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    selection: { anchor: pos },
    extensions: [php, indentUnit.of("    ")],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // The update puts the finished tree into the state, whose own first parse stops after 20 ms.
  return new EditorView({ state: state.update({}).state, parent: document.body });
}

const CLASS = `<?php
namespace App;

class User
{|
    private ?string $name = null;
    public readonly int $age;
    protected bool $active;
    public static int $count = 0;

    public function run(): void
    {
    }
}
`;

describe("PHP Generate", () => {
  it("reads the instance properties with their types", () => {
    const cls = phpClassAt(open(CLASS))!;
    expect(cls.properties).toMatchObject([
      { name: "name", type: "?string", readonly: false, promoted: false },
      { name: "age", type: "int", readonly: true, promoted: false },
      { name: "active", type: "bool", readonly: false, promoted: false },
    ]);
    expect([...cls.methods]).toEqual(["run"]);
  });

  it("is offered in a class and a trait, not elsewhere", () => {
    expect(phpGenerateEntries(open(CLASS)).map((e) => e.label)).toEqual([
      "Constructor…",
      "Getters…",
      "Setters…",
      "Getters and Setters…",
      "Implement Methods…",
    ]);
    expect(phpGenerateEntries(open("<?php\ntrait T { |public $x; }\n"))).toHaveLength(5);
    expect(phpGenerateEntries(open("<?php\n$a = 1;|\n"))).toEqual([]);
    expect(phpGenerateEntries(open("<?php\ninterface I { |public function f(); }\n"))).toEqual([]);
  });

  it("writes a constructor with the chosen properties before the first method", async () => {
    const view = open(CLASS);
    await generatePhpConstructor(view);
    expect(view.state.doc.toString()).toContain(
      `    public static int $count = 0;

    public function __construct(?string $name, int $age, bool $active)
    {
        $this->name = $name;
        $this->age = $age;
        $this->active = $active;
    }

    public function run(): void`,
    );
  });

  it("writes getters, with is for a bool, and setters, void and not for readonly", async () => {
    const view = open(CLASS);
    await generatePhpGetters(view);
    const getters = view.state.doc.toString();
    expect(getters).toContain("public function getName(): ?string\n    {\n        return $this->name;\n    }");
    expect(getters).toContain("public function getAge(): int");
    expect(getters).toContain("public function isActive(): bool");

    const setters = open(CLASS);
    await generatePhpSetters(setters);
    const text = setters.state.doc.toString();
    expect(text).toContain("public function setName(?string $name): void\n    {\n        $this->name = $name;\n    }");
    expect(text).toContain("public function setActive(bool $active): void");
    expect(text).not.toContain("setAge");
  });

  it("writes getters and setters together and skips those that exist", async () => {
    const doc = CLASS.replace("{|", "{|\n    public function getName(): ?string { return $this->name; }");
    const view = open(doc);
    await generatePhpGettersAndSetters(view);
    const text = view.state.doc.toString();
    expect(text.match(/function getName/g)).toHaveLength(1);
    expect(text).toContain("function setName(");
    expect(text).toContain("function getAge(");
    expect(text).toContain("function isActive(");
  });

  it("names the accessors of a snake_case property", () => {
    const view = open("<?php\nclass A { private string $first_name; private bool $isReady; |}\n");
    return generatePhpGettersAndSetters(view).then(() => {
      const text = view.state.doc.toString();
      expect(text).toContain("function getFirstName(): string");
      expect(text).toContain("function setFirstName(string $first_name): void");
      expect(text).toContain("function isReady(): bool");
      expect(text).toContain("function setReady(bool $isReady): void");
    });
  });

  it("hints when there is nothing to generate or a constructor exists", async () => {
    const view = open("<?php\nclass A { public function __construct(private int $x) {} |}\n");
    await generatePhpConstructor(view);
    expect(showHint).toHaveBeenLastCalledWith(view, "The class already defines __construct");
    const props = phpClassAt(view)!.properties;
    expect(props).toMatchObject([{ name: "x", type: "int", readonly: false, promoted: true }]);
    const empty = open("<?php\nclass B { |}\n");
    await generatePhpGetters(empty);
    expect(showHint).toHaveBeenLastCalledWith(empty, "No properties to generate getters for");
  });

  it("puts members into an empty class on one line, and keeps the closing brace", async () => {
    const view = open("<?php\nclass A {|}\n");
    chosen.pick = (members) => [members[0]!.id];
    await implementPhpMagicMethods(view);
    expect(view.state.doc.toString()).toBe("<?php\nclass A {\n    public function __construct()\n    {\n    }\n}\n");
  });

  it("lists the magic methods the class lacks and writes the chosen ones", async () => {
    const view = open(
      "<?php\nclass A\n{\n    private $d;\n    public function __toString(): string { return ''; }\n    |\n}\n",
    );
    let offered: string[] = [];
    chosen.pick = (members) => {
      offered = members.map((m) => (m as unknown as { label: string }).label);
      return members
        .filter((m) => ["__get", "__clone"].includes((m as unknown as { label: string }).label))
        .map((m) => m.id);
    };
    await implementPhpMagicMethods(view);
    expect(offered).not.toContain("__toString");
    expect(offered).toContain("__invoke");
    expect(offered).toHaveLength(16);
    const text = view.state.doc.toString();
    expect(text).toContain("public function __get(string $name): mixed\n    {\n        return null;\n    }");
    expect(text).toContain("public function __clone(): void\n    {\n    }");
  });

  it("groups the properties by where they are declared", async () => {
    const view = open(
      "<?php\nclass AuthController\n{|\n    private $authObj;\n    public function __construct(private string $translator, $plain) {}\n}\n",
    );
    type Member = { label: string; group?: string; groupIcon?: string };
    let seen: Member[] = [];
    chosen.pick = (members) => {
      seen = members as unknown as Member[];
      return [];
    };
    await generatePhpGetters(view);
    expect(seen.map((m) => [m.label, m.group, m.groupIcon])).toEqual([
      ["$authObj", "AuthController", "class"],
      ["$translator", "__construct", "method"],
    ]);
  });

  it("reads a property's type behind its attributes", () => {
    const view = open(
      "<?php\nclass A\n{|\n    #[ORM\\Column(length: 5)]\n    private ?string $name;\n    public function __construct(#[Id] private readonly int $id) {}\n}\n",
    );
    expect(phpClassAt(view)!.properties).toMatchObject([
      { name: "name", type: "?string", readonly: false, promoted: false },
      { name: "id", type: "int", readonly: true, promoted: true },
    ]);
  });

  it.each(["readonly class", "final readonly class", "readonly final class"])("writes no setters in a %s", (head) => {
    const view = open(`<?php\n${head} A\n{|\n    private int $x;\n}\n`);
    expect(phpClassAt(view)!.properties).toMatchObject([{ name: "x", type: "int", readonly: true, promoted: false }]);
  });

  it("does not offer the outer class in an anonymous one", () => {
    const doc = "<?php\nclass A { private int $a; function f() { return new class { |private int $b; }; } }\n";
    expect(phpGenerateEntries(open(doc))).toEqual([]);
  });

  it("keeps the first method's comment with it when a constructor goes before", async () => {
    const view = open(
      "<?php\nclass A\n{|\n    private int $x; // count\n\n    /** Runs. */\n    #[Test]\n    public function run() {}\n}\n",
    );
    await generatePhpConstructor(view);
    expect(view.state.doc.toString()).toBe(
      "<?php\nclass A\n{\n    private int $x; // count\n\n    public function __construct(int $x)\n    {\n        $this->x = $x;\n    }\n\n    /** Runs. */\n    #[Test]\n    public function run() {}\n}\n",
    );
    const only = open("<?php\nclass A\n{|\n    /** Runs. */\n    public function run() {}\n}\n");
    await generatePhpConstructor(only);
    expect(only.state.doc.toString()).toBe(
      "<?php\nclass A\n{\n    public function __construct()\n    {\n    }\n\n    /** Runs. */\n    public function run() {}\n}\n",
    );
  });

  it("declares no return type for a constructor or destructor, which PHP rejects", async () => {
    const view = open("<?php\nclass A\n{|\n}\n");
    await implementPhpMagicMethods(view);
    expect(view.state.doc.toString()).toMatch(/function __construct\(\)\n[^]*function __destruct\(\)\n/);
  });

  const NEW = "    public function __construct()\n    {\n    }\n";
  const NEW_X = "    public function __construct($x)\n    {\n        $this->x = $x;\n    }\n";
  it.each([
    ["the only method", "{ public function run() {} }", `{\n${NEW}\n    public function run() {} }`],
    [
      "a method behind a property",
      "{ private $x; public function run() {} }",
      `{ private $x;\n\n${NEW_X}\n    public function run() {} }`,
    ],
    ["the closing brace", "{ private $x; }", `{ private $x;\n\n${NEW_X}}`],
    ["a comment in an empty body", "{ /* todo */ }", `{ /* todo */\n\n${NEW}}`],
    [
      "a method's comment with the method",
      "{ private $x; /** Runs. */ function run() {} }",
      `{ private $x;\n\n${NEW_X}\n    /** Runs. */ function run() {} }`,
    ],
    [
      "a docblock that ends the line above its method",
      "{ private $x; /** Runs. */\n    function run() {}\n}",
      `{ private $x;\n\n${NEW_X}\n    /** Runs. */\n    function run() {}\n}`,
    ],
    [
      "a property's comment with the property",
      "{\n    private $x; /* count */\n    // Runs.\n    function run() {}\n}",
      `{\n    private $x; /* count */\n\n${NEW_X}    // Runs.\n    function run() {}\n}`,
    ],
    [
      "a docblock behind a property with the property, above a blank line",
      "{\n    private $x; /** count */\n\n    function run() {}\n}",
      `{\n    private $x; /** count */\n\n${NEW_X}\n    function run() {}\n}`,
    ],
    [
      "a docblock behind a property with the property, above another docblock",
      "{\n    private $x; /** count */\n    /** Runs. */\n    function run() {}\n}",
      `{\n    private $x; /** count */\n\n${NEW_X}    /** Runs. */\n    function run() {}\n}`,
    ],
    [
      "the docblock of a member that is only a token so far",
      "{\n    private $x;\n    /** @var int */\n    $\n}",
      `{\n    private $x;\n\n${NEW_X}    /** @var int */\n    $\n}`,
    ],
    ["the indent below a comment behind the brace", "{ // note\n}", `{ // note\n\n${NEW}}`],
    [
      "a member the grammar cannot read",
      "{\n    private $x;\n    private(get) int $y;\n}",
      `{\n    private $x;\n\n${NEW_X}    private(get) int $y;\n}`,
    ],
    [
      "the comment of a member the grammar cannot read",
      "{\n    private $x; // count\n    /** @var int */\n    private(get) int $y;\n}",
      `{\n    private $x; // count\n\n${NEW_X}    /** @var int */\n    private(get) int $y;\n}`,
    ],
    [
      "the comment of a method being typed",
      "{\n    private $x;\n    /** Runs. */\n    public function run()\n}",
      `{\n    private $x;\n\n${NEW_X}    /** Runs. */\n    public function run()\n}`,
    ],
  ])("keeps %s when a constructor goes in", async (_, body, expected) => {
    const view = open(`<?php\nclass A ${body.replace("{", "{|")}\n`);
    await generatePhpConstructor(view);
    expect(view.state.doc.toString()).toBe(`<?php\nclass A ${expected}\n`);
  });

  it("puts accessors behind the last member of a class on one line, inside its indented braces", async () => {
    const view = open("<?php\nif (true) {\n    class A {| private $x; function run() {} }\n}\n");
    await generatePhpGetters(view);
    expect(view.state.doc.toString()).toBe(
      "<?php\nif (true) {\n    class A { private $x; function run() {}\n\n        public function getX()\n        {\n            return $this->x;\n        }\n    }\n}\n",
    );
  });

  it("keeps a stray semicolon with the method before it", async () => {
    const view = open("<?php\nclass A\n{|\n    private $x;\n    function run() {};\n}\n");
    await generatePhpGetters(view);
    expect(view.state.doc.toString()).toContain("function run() {};\n\n    public function getX()");
  });

  it("writes an accessor once for properties that share its name", async () => {
    const view = open(
      "<?php\nclass A\n{|\n    private $first_name;\n    private $firstName;\n    private bool $active;\n    private string $isActive;\n}\n",
    );
    await generatePhpGettersAndSetters(view);
    const names = [...view.state.doc.toString().matchAll(/function (\w+)/g)].map((m) => m[1]);
    expect(names).toEqual(["getFirstName", "setFirstName", "isActive", "setActive", "getIsActive"]);
  });

  it("writes no setter to go with the getter of another property", async () => {
    const view = open("<?php\nclass A\n{|\n    private readonly int $first_name;\n    private int $firstName;\n}\n");
    await generatePhpGettersAndSetters(view);
    const text = view.state.doc.toString();
    expect(text).toContain("return $this->first_name;");
    expect(text).not.toContain("setFirstName");
    const setters = open(view.state.doc.toString().replace("{", "{|"));
    await generatePhpSetters(setters);
    expect(setters.state.doc.toString()).not.toContain("$this->first_name =");
  });

  it("adds the constructor below properties with private(set)", async () => {
    const view = open("<?php\nclass A {|\n    public private(set) string $a;\n    protected(set) int $b;\n}\n");
    await generatePhpConstructor(view);
    expect(view.state.doc.toString()).toBe(`<?php
class A {
    public private(set) string $a;
    protected(set) int $b;

    public function __construct(string $a, int $b)
    {
        $this->a = $a;
        $this->b = $b;
    }
}
`);
  });
});
