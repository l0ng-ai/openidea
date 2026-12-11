import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { mapToWorkingCopy } from "./DiffEditor";

const doc = (s: string) => Text.of(s.split("\n"));
const at = (s: string, needle: string, shift = 1) => s.indexOf(needle) + shift;

describe("mapToWorkingCopy", () => {
  const pane = "a\nfoo(bar)\nbaz";

  it("is the identity for a pane equal to the working copy", () => {
    expect(mapToWorkingCopy(doc(pane), pane, at(pane, "bar"))).toEqual({ line: 1, col: 5 });
  });

  it("shifts the line when lines were inserted above", () => {
    expect(mapToWorkingCopy(doc(pane), `x\ny\n${pane}`, at(pane, "bar"))).toEqual({ line: 3, col: 5 });
  });

  it("shifts the line when lines were removed above", () => {
    expect(mapToWorkingCopy(doc("x\ny\n" + pane), pane, at("x\ny\n" + pane, "bar"))).toEqual({ line: 1, col: 5 });
  });

  it("finds the identifier on a changed line", () => {
    expect(mapToWorkingCopy(doc(pane), "a\nint r = foo(bar, 1)\nbaz", at(pane, "foo"))).toEqual({ line: 1, col: 8 });
  });

  it("finds the identifier nearby when its line moved", () => {
    const working = "a\nq\nw\nnew(1)\nfoo(2)\nbaz";
    expect(mapToWorkingCopy(doc(pane), working, at(pane, "foo"))).toEqual({ line: 4, col: 0 });
  });

  it("ignores a longer word that contains the identifier", () => {
    expect(mapToWorkingCopy(doc(pane), "a\nfoobar(bar2)\nbaz", at(pane, "bar"))).toBeNull();
  });

  it("is null when the identifier is gone", () => {
    expect(mapToWorkingCopy(doc(pane), "a\nqux(1)\nbaz", at(pane, "bar"))).toBeNull();
  });

  it("matches a Kotlin template variable with its braced form", () => {
    expect(mapToWorkingCopy(doc('a\nx = "$name!"\nb'), 'a\nx = "${name}!!"\nb', 8)).toEqual({ line: 1, col: 7 });
  });
});
