import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { highlightingFor, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { openideaHighlightStyle } from "./highlight";
import { yamlScalarKind } from "./yamlValueColors";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

function textsOfClass(view: EditorView, cls: string | null): string[] {
  if (!cls) return [];
  return [...view.contentDOM.querySelectorAll("span")]
    .filter((span) => span.classList.contains(cls))
    .map((span) => span.textContent ?? "");
}

describe("YAML scalar value colours", () => {
  it("classifies plain scalars as literal, number or string", () => {
    expect(yamlScalarKind("true")).toBe("literal");
    expect(yamlScalarKind("False")).toBe("literal");
    expect(yamlScalarKind("null")).toBe("literal");
    expect(yamlScalarKind("~")).toBe("literal");
    expect(yamlScalarKind("42")).toBe("number");
    expect(yamlScalarKind("-3.5e2")).toBe("number");
    expect(yamlScalarKind("0x1F")).toBe("number");
    expect(yamlScalarKind("hello")).toBe("string");
    expect(yamlScalarKind("1.2.3")).toBe("string");
  });

  it("marks plain values with the number, literal and string token colours, leaving keys and quoted values alone", async () => {
    const support = await loadSupport(findLanguageDescription("YAML", "a.yaml")!);
    const view = new EditorView({
      state: EditorState.create({
        doc: 'name: hello\nport: 8080\nenabled: true\nempty: null\nversion: 1.2.3\nquoted: "hello"\n',
        extensions: [support!, syntaxHighlighting(openideaHighlightStyle)],
      }),
      parent: document.body,
    });
    views.push(view);
    const stringClass = highlightingFor(view.state, [t.string]);
    const numberClass = highlightingFor(view.state, [t.number]);
    const literalClass = highlightingFor(view.state, [t.bool]);

    expect(textsOfClass(view, stringClass)).toEqual(expect.arrayContaining(["hello", "1.2.3"]));
    expect(textsOfClass(view, numberClass)).toEqual(expect.arrayContaining(["8080"]));
    expect(textsOfClass(view, literalClass)).toEqual(expect.arrayContaining(["true", "null"]));
    // Keys are not plain values; `name` and `port` are not marked with a value class.
    const valueTexts = [
      ...textsOfClass(view, stringClass),
      ...textsOfClass(view, numberClass),
      ...textsOfClass(view, literalClass),
    ];
    expect(valueTexts).not.toContain("name");
    expect(valueTexts).not.toContain("port");
  });
});
