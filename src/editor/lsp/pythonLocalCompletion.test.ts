import { CompletionContext } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { pythonLocalCompletion } from "./pythonLocalCompletion";

const python = await languages.find((language) => language.name === "Python")!.load();

function labels(text: string) {
  const pos = text.indexOf("|");
  const state = EditorState.create({ doc: text.replace("|", ""), extensions: [python] });
  const ctx = new CompletionContext(state, pos, false);
  const from = ctx.matchBefore(/[\p{L}_]+$/u)!.from;
  const result = pythonLocalCompletion(ctx, from);
  if (result) expect(result.from).toBe(from);
  return result?.options.map((o) => o.label) ?? [];
}

it("collects visible bindings once and skips sibling scopes and shadowed parameters", () => {
  const options = labels(`import os.path
from pkg import thing as alias
class C:
    hidden = 1
def sibling():
    private = 1
def outer(value):
    local = value
    def inner(value):
        for item in value:
            x|`);
  expect(options).toEqual(expect.arrayContaining(["os", "alias", "C", "sibling", "local", "value", "item"]));
  expect(options.filter((name) => name === "value")).toHaveLength(1);
  for (const hidden of ["thing", "path", "hidden", "private"]) expect(options).not.toContain(hidden);
});

it.each([
  ["def f():\n    re|", "return"],
  ["async def f():\n    aw|", "await"],
  ["while True:\n    br|", "break"],
  ["if ok:\n    pass\nel|", "elif"],
  ["try:\n    pass\nex|", "except"],
  ["match obj:\n    ca|", "case"],
  ["def outer():\n    x = 1\n    def inner():\n        nonl|", "nonlocal"],
  ["def f():\n    if ok: ret|", "return"],
  ["def f():\n    yield fr|", "from"],
  ["from os im|", "import"],
  ["import os a|", "as"],
  ['with open("f") a|', "as"],
  ["for x in xs:\n    pass\nel|", "else"],
  ["try: pass\nexcept ValueError: pass\nel|", "else"],
  ["def f(数量):\n    数|", "数量"],
])("offers context-sensitive completions in %s", (text, label) => {
  expect(labels(text)).toContain(label);
});

it.each(["# re|", "'re|'", "obj.re|", "def re|", "class Re|", "import re|", "def f(re|): pass"])(
  "suppresses local suggestions in %s",
  (text) => expect(labels(text)).toEqual([]),
);

it("keeps statement and control-flow keywords in their scopes", () => {
  expect(labels("x = de|")).not.toContain("def");
  expect(labels("while True:\n    def f():\n        br|")).not.toContain("break");
  expect(labels("re|")).not.toContain("return");
  expect(labels("def f():\n    name: re|")).not.toContain("return");
  expect(labels("def f():\n    nonl|")).not.toContain("nonlocal");
  expect(labels("async def f():\n    yield fr|")).not.toContain("from");
  expect(labels("for i in xs: pass\nelse: pass\nel|")).not.toContain("else");
  expect(labels("try: pass\nfinally: pass\nel|")).not.toContain("else");
  expect(labels("def f():\n    aw|")).not.toContain("await");
});

it("offers local names and keywords beyond the initial parse of a large file", () => {
  const prefix = "value = 1\n".repeat(15000);
  const options = labels(prefix + "\ndef compute(result):\n    recent = 1\n    re|");
  expect(options).toEqual(expect.arrayContaining(["result", "recent", "return"]));
  expect(labels(prefix + "def f():\n    # re|")).toEqual([]);
  expect(labels(prefix + "def f():\n    obj.re|")).toEqual([]);
});
