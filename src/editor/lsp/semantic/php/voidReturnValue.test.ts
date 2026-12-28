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

  it("reads the closure or function the return belongs to", () => {
    expect(found("$f = function () use ($x): void { return $x; };")).toEqual([["$x", null]]);
    expect(found("function f(): void { $g = function (): int { return 1; }; $h = fn() => 2; return; }")).toEqual([]);
    expect(found("function f(): int { $g = function (): void { return 1; }; return 2; }")).toEqual([["1", "int"]]);
    expect(found("trait T { function f(): void { return $this; } }")).toEqual([["$this", null]]);
    expect(found("function f(): ?int { return 1; }")).toEqual([]);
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
