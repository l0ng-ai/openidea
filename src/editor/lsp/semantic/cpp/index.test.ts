import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";
import { useProject } from "@/platform/project";

const doc = Text.of(["std"]);
const token = (type: string, modifiers: string[], language = "cpp") =>
  semanticRanges(
    doc,
    { tokenTypes: [type], tokenModifiers: modifiers, data: [0, 0, 3, 0, (1 << modifiers.length) - 1] },
    false,
    language,
  )[0]?.className.split(" ");

describe("C++ namespace semantic tokens", () => {
  it.each(["cpp", "CPP"])("keeps standard-library namespaces in the namespace colour (%s)", (language) => {
    expect(token("namespace", ["defaultLibrary", "globalScope"], language)).toEqual(["cm-sem-namespace"]);
    expect(token("namespace", ["defaultLibrary"], language)).toEqual(token("namespace", [], language));
  });

  it("preserves namespace declaration and deprecation styles", () => {
    expect(token("namespace", ["defaultLibrary", "declaration", "deprecated"])).toEqual([
      "cm-sem-namespace",
      "cm-sem-declaration",
      "cm-sem-deprecated",
    ]);
  });

  it.each(["class", "function", "variable"])("preserves builtin colouring for %s tokens", (type) => {
    expect(token(type, ["defaultLibrary"])).toContain("cm-sem-builtin");
  });

  it.each(["cpp", "c", "objective-c", "objective-cpp"])("greys out clangd's inactive code (%s)", (language) => {
    expect(token("comment", [], language)).toEqual(["cm-sem-inactive"]);
  });

  it("leaves inactive code uncoloured when Dim inactive preprocessor code is off", () => {
    useProject.setState({ settings: { editor: { dimInactiveCode: false } } } as never);
    try {
      expect(token("comment", [], "c")).toBeUndefined();
    } finally {
      useProject.setState({ settings: undefined } as never);
    }
  });

  it("leaves comment tokens of other languages alone", () => {
    expect(token("comment", [], "rust")).toBeUndefined();
  });

  it("leaves other languages' namespace colouring unchanged", () => {
    expect(token("namespace", ["defaultLibrary"], "lua")).toEqual(["cm-sem-namespace", "cm-sem-builtin"]);
  });
});
