import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { addPhpDocChanges, phpDocIntentions, updatePhpDocChanges } from "./phpDoc";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);

/** The state of `code` after `<?php\n`, with the caret at the `¦`. */
function stateOf(code: string) {
  const source = `<?php\n${code}`;
  const caret = source.indexOf("¦");
  return completedSyntaxState(
    EditorState.create({
      doc: source.slice(0, caret) + source.slice(caret + 1),
      selection: { anchor: caret },
      extensions: [support!],
    }),
  );
}

/** `code` after `changes`, with `¦` at the caret it leaves, or null when not offered. */
function apply(code: string, changes: typeof addPhpDocChanges): string | null {
  const state = stateOf(code);
  const head = state.selection.main.head;
  const edit = changes(state, head);
  if (!edit) return null;
  const tr = state.update({ changes: edit.changes });
  const caret = edit.caret ?? tr.changes.mapPos(head, 1);
  const text = tr.state.doc.toString();
  return (text.slice(0, caret) + "¦" + text.slice(caret)).slice("<?php\n".length);
}

const add = (code: string) => apply(code, addPhpDocChanges);
const update = (code: string) => apply(code, updatePhpDocChanges);

describe("PHP Add PHPDoc", () => {
  it("documents a method's parameters and return type, the caret on the summary", () => {
    expect(
      add("class A {\n    #[Pure]\n    public function ¦sum(int $a, ?string &$b, int ...$rest): int { return 1; }\n}"),
    ).toBe(
      "class A {\n    /**\n     * ¦\n     * @param int $a\n     * @param ?string $b\n     * @param int ...$rest\n     * @return int\n     */\n    #[Pure]\n    public function sum(int $a, ?string &$b, int ...$rest): int { return 1; }\n}",
    );
  });

  it("documents a function and an abstract method", () => {
    expect(add("function ¦f($x): void {}")).toBe("/**\n * ¦\n * @param $x\n */\nfunction f($x): void {}");
    expect(add("abstract class A {\n    abstract protected function f¦();\n}")).toBe(
      "abstract class A {\n    /**\n     * ¦\n     */\n    abstract protected function f();\n}",
    );
  });

  it("is offered on the header only, and not when a doc comment exists", () => {
    expect(add("function f() { ¦return 1; }")).toBeNull();
    expect(add("/** Doc. */\nfunction ¦f() {}")).toBeNull();
    expect(add("$a = 1; function ¦f() {}")).toBeNull();
  });
});

describe("PHP Update PHPDoc", () => {
  it("adds, reorders and drops @param lines, keeping their text", () => {
    expect(
      update(
        "/**\n * Sums.\n *\n * @param int $b The second,\n *               on two lines.\n * @param int $gone\n * @throws E\n */\nfunction ¦f(int $a, int $b, string $c) {}",
      ),
    ).toBe(
      "/**\n * Sums.\n *\n * @param int $a\n * @param int $b The second,\n *               on two lines.\n * @param string $c\n * @throws E\n */\nfunction ¦f(int $a, int $b, string $c) {}",
    );
  });

  it("adds a missing @return after the parameters, from the doc comment too", () => {
    expect(update("    /**\n     * @param int $a\n¦     */\n    function f(int $a): ?int {}")).toBe(
      "    /**\n     * @param int $a\n     * @return ?int\n¦     */\n    function f(int $a): ?int {}",
    );
    expect(update("/**\n * Summary.\n */\nfunction ¦f(): string {}")).toBe(
      "/**\n * Summary.\n * @return string\n */\nfunction ¦f(): string {}",
    );
  });

  it("puts new parameters before @return and keeps the other tags", () => {
    expect(update("/**\n * @deprecated\n * @return int\n */\nfunction ¦f($a): int {}")).toBe(
      "/**\n * @deprecated\n * @param $a\n * @return int\n */\nfunction ¦f($a): int {}",
    );
  });

  it("matches documented references and variadics by name", () => {
    expect(update("/**\n * @param array &$a\n * @param mixed ...$b\n */\nfunction ¦f(array &$a, ...$b) {}")).toBeNull();
  });

  it("is not offered when the doc comment matches, is on one line, or the caret is in the body", () => {
    expect(update("/**\n * @param int $a\n * @return int\n */\nfunction ¦f(int $a): int {}")).toBeNull();
    expect(update("/** Doc. */\nfunction ¦f(int $a) {}")).toBeNull();
    expect(update("/**\n */\nfunction f(int $a) { ¦}")).toBeNull();
  });
});

describe("PHP PHPDoc intentions", () => {
  it("lists Add PHPDoc or Update PHPDoc and runs it", () => {
    const view = new EditorView({ state: stateOf("function ¦f(int $a) {}") });
    const intentions = phpDocIntentions(view);
    expect(intentions.map((i) => i.id)).toEqual(["php.addPhpDoc"]);
    intentions[0]!.run();
    expect(view.state.doc.toString()).toBe("<?php\n/**\n * \n * @param int $a\n */\nfunction f(int $a) {}");
    view.destroy();
  });
});
