import "./index";
import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { semanticRanges } from "../index";

const doc = Text.of(['<form asp-action="Save"><Counter /></form> @model']);

describe("Razor semantic tokens", () => {
  it("colours tag helpers, components and directives, and leaves markup to the syntax", () => {
    const at = (text: string, from = 0) => doc.toString().indexOf(text, from);
    const ranges = semanticRanges(
      doc,
      {
        // Roslyn's legend with Razor's types after it.
        tokenTypes: [
          "class",
          "property",
          "markupElement",
          "razorTagHelperElement",
          "razorTagHelperAttribute",
          "razorComponentElement",
          "razorDirective",
        ],
        tokenModifiers: [],
        data: [
          ...[0, at("form"), 4, 3, 0],
          ...[0, at("asp-action"), 10, 4, 0],
          ...[0, at("Counter"), 7, 5, 0],
          ...[0, at("form", 10), 4, 2, 0],
          ...[0, at("model"), 5, 6, 0],
        ],
      },
      false,
      "razor",
    );
    const classes = ranges.map((r) => `${doc.sliceString(r.from, r.to)}:${r.className}`);
    expect(classes).toEqual([
      "form:cm-sem-type",
      "asp-action:cm-sem-property",
      "Counter:cm-sem-type",
      "model:cm-sem-keyword",
    ]);
  });
});
