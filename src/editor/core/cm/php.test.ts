import { describe, expect, it } from "vitest";
import { type LRLanguage } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { TreeFragment, type Tree } from "@lezer/common";
import { completedSyntaxTree } from "@/test/syntax";
import type { DocBackend } from "../backend";
import { _resetLanguages, findLanguageDescription, loadLanguageInfos, loadSupport } from "./languages";

const support = (await loadSupport(findLanguageDescription("PHP", "/p/a.php")!))!;
const { parser } = support.language as LRLanguage;

function shape(tree: Tree): string[] {
  const nodes: string[] = [];
  tree.iterate({ enter: (n) => void nodes.push(`${n.name} ${n.from}-${n.to}`) });
  return nodes;
}

const parse = (code: string) => shape(parser.parse(code));
/** The tree of `code` where `(set)` is blank. */
const blank = (code: string) => parse(code.replace(/\(set\)/gi, "     "));

describe("PHP mode", () => {
  it("is not chosen by the file name when the file type has no mode", async () => {
    await loadLanguageInfos({ languages: async () => [] } as unknown as DocBackend);
    expect(findLanguageDescription(null, "/p/a.php")).toBeNull();
    _resetLanguages();
  });

  it.each([
    "public private(set) string $a;",
    "private(set) public string $a;",
    "PROTECTED(SET) int $a = 1;",
    "final public protected(set) ?int $a, $b;",
    "public private(set) readonly int|string $a;",
    "public(set) static int $a;",
    "#[Id] private(set) string $a { get => 1; }",
    "function __construct(public private(set) string $a, protected(set) int $b = 1) {}",
  ])("reads on in the class after %s", (member) => {
    const code = `<?php\nclass A {\n    ${member}\n    public function f() {}\n}\nfunction g() {}\n`;
    const tree = parser.parse(code);
    const names = shape(tree);
    expect(names.filter((n) => n.startsWith("⚠"))).toEqual([]);
    expect(names).toEqual(blank(code));
    const methods = tree.topNode
      .getChild("ClassDeclaration")!
      .getChild("DeclarationList")!
      .getChildren("MethodDeclaration");
    expect(code.slice(methods.at(-1)!.from, methods.at(-1)!.to)).toBe("public function f() {}");
  });

  it.each([
    "$a->private(set)\n  ->b();",
    "$a?->private(set) or f();",
    "$a-> private(set) or f();",
    "A::private(set) or f();",
    "\\A\\private(set) or f();",
    "$private(set) or f();",
    "private(set);",
  ])("leaves the call %s alone", (code) => expect(parse(`<?php ${code}`)).not.toEqual(blank(`<?php ${code}`)));

  it("leaves a call in a script around the PHP alone", () => {
    const code = "<script>public(set); f();</script><?php f(); ?>";
    expect(parser.parse(code).resolveInner(code.indexOf("public"), 1).parent?.name).toBe("CallExpression");
  });

  it("finds it anywhere in a long text", () => {
    const head = "<?php\nclass A {\n";
    const tail = "    private(set) string $a;\n    function f() {}\n}\n";
    for (let at = 4096 - 40; at <= 4096 + 10; at++) {
      const code = `${head}${" ".repeat(at - head.length)}${tail}`;
      expect(parse(code), `${at}`).toEqual(blank(code));
    }
  });

  it("reads it with a different top node, as the fields of the debugger do", () => {
    const program = (support.language as LRLanguage).configure({ top: "Program" }).parser;
    const names = shape(program.parse("class A { private(set) int $a; function f() {} }"));
    expect(names[0]).toMatch(/^Program/);
    expect(names.join()).not.toContain("⚠");
  });

  it("gives the same tree while the text is being edited", () => {
    const members = [
      "public private(set) string $a;",
      "protected(set) int $b = 1;",
      "function f() { return $this->a; }",
      "/** Doc. */",
    ];
    const base = `<?php\nclass A {\n${Array.from({ length: 60 }, (_, i) => `    ${members[i % members.length]}`).join("\n")}\n}\n`;
    const pieces = ["(set)", "(", "set", ")", "private", "private(set)", " ", "->", "\n", ";", " or "];
    // A fixed seed, so a failure can be repeated.
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let text = base;
    let tree = parser.parse(text);
    let fragments = TreeFragment.addTree(tree);
    for (let step = 0; step < 300; step++) {
      if (step % 25 === 0) {
        text = base;
        fragments = TreeFragment.addTree(parser.parse(text));
      }
      const hits = [...text.matchAll(/\(set\)|private|protected/g)];
      const near = hits.length ? hits[random(hits.length)]!.index : 0;
      const from = Math.min(text.length, near + random(12));
      const to = Math.min(text.length, from + random(7));
      const insert = random(3) ? pieces[random(pieces.length)]! : "";
      text = text.slice(0, from) + insert + text.slice(to);
      fragments = TreeFragment.applyChanges(fragments, [
        { fromA: from, toA: to, fromB: from, toB: from + insert.length },
      ]) as TreeFragment[];
      tree = parser.parse(text, fragments);
      expect(shape(tree), `step ${step}`).toEqual(parse(text));
      fragments = TreeFragment.addTree(tree, fragments);
    }
  });

  it("completes the class once `)` is typed in the editor", () => {
    const code = "<?php\nclass A {\n    public private(set string $a;\n    public function f() {}\n}\n";
    let state = EditorState.create({ doc: code, extensions: [support] });
    expect(shape(completedSyntaxTree(state)).join()).toContain("⚠");
    state = state.update({ changes: { from: code.indexOf("(set") + 4, insert: ")" } }).state;
    expect(shape(completedSyntaxTree(state)).join()).not.toContain("⚠");
  });
});
