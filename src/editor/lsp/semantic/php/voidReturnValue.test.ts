import "./index";
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { phpVoidReturnValueFixes, phpVoidReturnValueIntentions, voidReturnValues } from "./voidReturnValue";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);

/** The state of `code` after `<?php\n`, with the caret at the `¦` (or at the start). */
function stateOf(code: string) {
  const source = `<?php\n${code}`;
  const caret = Math.max(source.indexOf("¦"), 0);
  return completedSyntaxState(
    EditorState.create({
      doc: source.replace("¦", ""),
      selection: { anchor: caret },
      extensions: [support!],
    }),
  );
}

/** The returned values reported in `code`, with their types. */
function found(code: string) {
  const state = stateOf(code);
  return voidReturnValues(state).map((f) => [state.sliceDoc(f.from, f.to), f.type]);
}

const SETTER = `final class DictPageParamModel
{
    public function setPlaceholer(?string $placeholer): void
    {
        $this->placeholer = $placeholer;
        return ¦$this;
    }
}`;

describe("PHP value returned from a void function", () => {
  it("reports the value with the type the syntax tells", () => {
    expect(found(SETTER)).toEqual([["$this", "DictPageParamModel"]]);
    expect(
      found(
        "function f(): VOID { if ($a) return new \\App\\Foo(1); return 'x'; return 1; return 1.5; return [1]; return (integer) $a; return $a . 'b'; return $a === 1; return !$a; return null; return $x; }",
      ),
    ).toEqual([
      ["new \\App\\Foo(1)", "\\App\\Foo"],
      ["'x'", "string"],
      ["1", "int"],
      ["1.5", "float"],
      ["[1]", "array"],
      ["(integer) $a", "int"],
      ["$a . 'b'", "string"],
      ["$a === 1", "bool"],
      ["!$a", "bool"],
      ["null", null],
      ["$x", null],
    ]);
  });

  it("tells `<=>` and `??` from the operators that give a bool", () => {
    expect(
      found(
        "function f(): void { return $a <=> $b; return $a ?? 'x'; return $a && $b ?? $c; return $a ?? $b && $c; return $a && $b; return $a xor $b; return $a <> $b; return $a instanceof B; return !$a <=> $b; }",
      ),
    ).toEqual([
      ["$a <=> $b", "int"],
      ["$a ?? 'x'", null],
      ["$a && $b ?? $c", null],
      ["$a ?? $b && $c", null],
      ["$a && $b", "bool"],
      ["$a xor $b", "bool"],
      ["$a <> $b", "bool"],
      ["$a instanceof B", "bool"],
      ["!$a <=> $b", "int"],
    ]);
  });

  it("does not take `$this` of an anonymous class for the class around it", () => {
    const anonymous = "return new class($this) extends Base { function f(): void { return $this; } };";
    expect(found(anonymous)).toEqual([["$this", null]]);
    expect(found(`class C { function m() { ${anonymous} } }`)).toEqual([["$this", null]]);
    // A closure keeps the `$this` of its class, also as a constructor argument.
    const closure = "function (): void { return $this; }";
    expect(found(`class C { function m() { return ${closure}; } }`)).toEqual([["$this", "C"]]);
    expect(found(`class C { function m() { return new Task(${closure}); } }`)).toEqual([["$this", "C"]]);
    expect(found(`class C { function m() { return new class(${closure}) {}; } }`)).toEqual([["$this", "C"]]);
  });

  it("reads the closure or function the return belongs to", () => {
    expect(found("$f = function () use ($x): void { return $x; };")).toEqual([["$x", null]]);
    expect(found("function f(): void { $g = function (): int { return 1; }; $h = fn() => 2; return; }")).toEqual([]);
    expect(found("function f(): int { $g = function (): void { return 1; }; return 2; }")).toEqual([["1", "int"]]);
    expect(found("trait T { function f(): void { return $this; } }")).toEqual([["$this", null]]);
    expect(found("function f(): ?int { return 1; }")).toEqual([]);
  });

  it("does not take `$this` of a function inside a method for the method's class", () => {
    expect(found("class C { function m() { function g(): void { return $this; } } }")).toEqual([["$this", null]]);
    expect(found("class C { function m() { function &g(): void { return $this; } } }")).toEqual([["$this", null]]);
    // The parser reads the body of a class with an attribute as a block of functions.
    expect(
      found("class C { function m() { return new #[A] class { function f(): void { return $this; } }; } }"),
    ).toEqual([["$this", null]]);
  });

  it("keeps the `$this` of a closure with an attribute, which the parser reads as a function", () => {
    for (const type of ["", ": callable"]) {
      const closure = `#[A] function ()${type} { return function (): void { return $this; }; }`;
      expect(found(`class C { function m() { $f = ${closure}; } }`)).toEqual([["$this", "C"]]);
    }
  });

  it("leaves the value of a property hook inside a void method alone", () => {
    const hook = "new class { public int $y { get { return 1; } } }";
    expect(found(`class C { function m(): void { $x = ${hook}; } }`)).toEqual([]);
    expect(found(`class C { function m(): void { return ${hook}; } }`)).toEqual([[hook, null]]);
  });

  it("fixes the innermost return at the caret", () => {
    const view = new EditorView({
      state: stateOf("function f(): void { return function (): void { return ¦1; }; }"),
    });
    const fixes = phpVoidReturnValueIntentions(view);
    expect(fixes.map((f) => f.label)).toEqual(["Change return type from 'void' to 'int'", "Delete return argument"]);
    fixes[1]!.run();
    expect(view.state.sliceDoc(6)).toBe("function f(): void { return function (): void { return; }; }");
    // The fixes of the diagnostic on the inner value, as hover and Alt+Shift+Enter ask for them.
    view.setState(stateOf("function f(): void { return function (): void { return ¦1; }; }"));
    const { head } = view.state.selection.main;
    const ofInner = phpVoidReturnValueFixes(view, head, head + 1);
    expect(ofInner.map((f) => f.label)).toEqual(["Change return type from 'void' to 'int'", "Delete return argument"]);
    ofInner[1]!.run();
    expect(view.state.sliceDoc(6)).toBe("function f(): void { return function (): void { return; }; }");
    // Outside the closure's own return, the fix is for the outer one.
    view.setState(stateOf("function f(): void { return ¦function (): void { return 1; }; }"));
    phpVoidReturnValueIntentions(view)[0]!.run();
    expect(view.state.sliceDoc(6)).toBe("function f(): void { return; }");
    view.destroy();
  });

  it("changes the return type, or deletes the return argument", () => {
    const view = new EditorView({ state: stateOf(SETTER) });
    const fixes = phpVoidReturnValueIntentions(view);
    expect(fixes.map((f) => f.label)).toEqual([
      "Change return type from 'void' to 'DictPageParamModel'",
      "Delete return argument",
    ]);
    fixes[0]!.run();
    expect(view.state.doc.toString()).toContain("setPlaceholer(?string $placeholer): DictPageParamModel");
    expect(voidReturnValues(view.state)).toEqual([]);
    view.setState(stateOf(SETTER));
    phpVoidReturnValueIntentions(view)[1]!.run();
    expect(view.state.doc.toString()).toContain("        return;\n    }");
    view.destroy();
  });

  it("offers only Delete return argument when the type is unknown", () => {
    const view = new EditorView({ state: stateOf("function f(): void { return ¦$x; }") });
    expect(phpVoidReturnValueIntentions(view).map((f) => f.label)).toEqual(["Delete return argument"]);
    view.destroy();
  });

  it("offers the fixes on a server's diagnostic of the whole statement, with the inspection off", () => {
    const view = new EditorView({ state: stateOf(SETTER) });
    const text = view.state.doc.toString();
    const from = text.indexOf("return $this;");
    expect(phpVoidReturnValueFixes(view, from, from + "return $this;".length).map((f) => f.id)).toEqual([
      "php.changeVoidReturnType",
      "php.deleteReturnArgument",
    ]);
    expect(phpVoidReturnValueFixes(view, 0, 5)).toEqual([]);
    view.destroy();
  });
});
