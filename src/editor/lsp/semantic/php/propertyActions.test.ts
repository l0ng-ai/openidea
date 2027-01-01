import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LanguageSupport } from "@codemirror/language";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { useProject } from "@/platform/project";
import { validateSettings } from "@/features/settings/model/schema";
import { phpPropertyIntentions } from "./propertyActions";

let php: LanguageSupport;
const saved = useProject.getState();
beforeAll(async () => {
  php = (await loadSupport(findLanguageDescription("PHP", "/p/a.php")!))!;
});
afterEach(() => useProject.setState(saved, true));

const level = (languageLevel: string) =>
  useProject.setState({ settings: validateSettings({ languages: { php: { languageLevel } } }) });

/** The view for a class `A` with `body`, with the caret at `|`. */
function open(body: string, extensions = [php, indentUnit.of("    ")]): EditorView {
  const doc = `<?php\nclass A\n{\n${body}\n}\n`;
  const pos = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.replace("|", ""), selection: { anchor: pos }, extensions });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state });
  view.dispatch({});
  return view;
}
const labels = (view: EditorView) => phpPropertyIntentions(view).map((i) => i.label);
function apply(view: EditorView, label: string) {
  phpPropertyIntentions(view)
    .find((i) => i.label === label)!
    .run();
  return view.state.doc.toString().split("\n").slice(3, -2).join("\n");
}

describe("context actions on a PHP property", () => {
  it("offers accessors, the other visibilities and the type of the default value", () => {
    expect(labels(open("    protected $na|me = '';"))).toEqual([
      "Add 'string' as the property's type",
      "Add getter",
      "Add setter",
      "Add getter and setter",
      "Add fluent setter",
      "Make 'private'",
      "Make 'public'",
    ]);
  });

  it("offers only what fits: existing accessors, readonly, promoted and other places", () => {
    const getter =
      "    private ?int $id|;\n\n    public function getId(): ?int\n    {\n        return $this->id;\n    }";
    expect(labels(open(getter))).toEqual(["Add setter", "Add fluent setter", "Make 'protected'", "Make 'public'"]);
    expect(labels(open("    public readonly int $i|d;"))).toEqual(["Add getter", "Make 'private'", "Make 'protected'"]);
    expect(labels(open("    public function __construct(private int $i|d) {}"))).toEqual([
      "Add getter",
      "Add setter",
      "Add getter and setter",
      "Add fluent setter",
      "Make 'protected'",
      "Make 'public'",
    ]);
    expect(labels(open("    private int $id;\n\n    public function f() { return $this->i|d; }"))).toEqual([]);
    expect(labels(open("    private static int $co|unt = 0;"))).toEqual([]);
    expect(labels(open("    private int $i|d;", [php, EditorState.readOnly.of(true)]))).toEqual([]);
  });

  it("adds the accessors at the end of the class", () => {
    expect(apply(open("    private bool $active|;"), "Add getter")).toBe(
      "    private bool $active;\n\n    public function isActive(): bool\n    {\n        return $this->active;\n    }",
    );
    expect(apply(open("    private string $na|me;"), "Add fluent setter")).toBe(
      "    private string $name;\n\n    public function setName(string $name): self\n    {\n" +
        "        $this->name = $name;\n\n        return $this;\n    }",
    );
    expect(apply(open("    private $a, $b|;"), "Add getter and setter")).toBe(
      "    private $a, $b;\n\n    public function getB()\n    {\n        return $this->b;\n    }\n\n" +
        "    public function setB($b): void\n    {\n        $this->b = $b;\n    }",
    );
  });

  it("changes the visibility, however it is written", () => {
    expect(apply(open("    var $a|;"), "Make 'private'")).toBe("    private $a;");
    expect(apply(open("    #[Id]\n    readonly int $a|;"), "Make 'protected'")).toBe(
      "    #[Id]\n    protected readonly int $a;",
    );
    expect(apply(open("    public function __construct(private int $i|d) {}"), "Make 'public'")).toBe(
      "    public function __construct(public int $id) {}",
    );
  });

  it("declares the type of a default value from PHP 7.4 on", () => {
    expect(apply(open("    public $items| = [];"), "Add 'array' as the property's type")).toBe(
      "    public array $items = [];",
    );
    for (const value of ["null", "self::A", "1 + 2"])
      expect(labels(open(`    public $a| = ${value};`))[0]).toBe("Add getter");
    level("7.3");
    expect(labels(open("    public $items| = [];"))[0]).toBe("Add getter");
  });

  it("restricts writing with private(set) from PHP 8.4 on", () => {
    expect(labels(open("    public string $a|;"))).not.toContain("Make 'private(set)'");
    level("8.4");
    expect(labels(open("    public $a|;"))).not.toContain("Make 'private(set)'");
    const view = open("    public string $a|;");
    expect(apply(view, "Make 'private(set)'")).toBe("    public private(set) string $a;");
    expect(labels(open("    public private(set) string $a|;"))).toEqual([
      "Add getter",
      "Add setter",
      "Add getter and setter",
      "Add fluent setter",
    ]);
  });
});
