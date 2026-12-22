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
  return new EditorView({ state, parent: document.body });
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
    expect(cls.properties).toEqual([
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
    expect(props).toEqual([{ name: "x", type: "int", readonly: false, promoted: true }]);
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
    expect(phpClassAt(view)!.properties).toEqual([
      { name: "name", type: "?string", readonly: false, promoted: false },
      { name: "id", type: "int", readonly: true, promoted: true },
    ]);
  });

  it.each(["readonly class", "final readonly class", "readonly final class"])("writes no setters in a %s", (head) => {
    const view = open(`<?php\n${head} A\n{|\n    private int $x;\n}\n`);
    expect(phpClassAt(view)!.properties).toEqual([{ name: "x", type: "int", readonly: true, promoted: false }]);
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
});
