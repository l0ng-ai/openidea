import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { highlightingFor, syntaxHighlighting } from "@codemirror/language";
import { findLanguageDescription, loadSupport } from "./languages";
import { openideaHighlightStyle, yamlValue } from "./highlight";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

function textsOfClass(view: EditorView, cls: string | null): string[] {
  if (!cls) return [];
  return [...view.contentDOM.querySelectorAll("span")]
    .filter((span) => span.classList.contains(cls))
    .map((span) => span.textContent ?? "");
}

describe("YAML scalar value colours", () => {
  it("marks plain values with --syn-yaml-value, leaving keys and quoted values alone", async () => {
    const support = await loadSupport(findLanguageDescription("YAML", "a.yaml")!);
    const view = new EditorView({
      state: EditorState.create({
        doc: 'name: hello\nport: 8080\nenabled: true\nempty: null\nversion: 1.2.3\nquoted: "hello"\n',
        extensions: [support!, syntaxHighlighting(openideaHighlightStyle)],
      }),
      parent: document.body,
    });
    views.push(view);
    const yamlClass = highlightingFor(view.state, [yamlValue]);
    expect(yamlClass).toBeTruthy();
    expect(textsOfClass(view, yamlClass)).toEqual(["hello", "8080", "true", "null", "1.2.3"]);
    expect(textsOfClass(view, yamlClass)).not.toContain("name");
    expect(textsOfClass(view, yamlClass)).not.toContain("port");
  });

  it("keeps the default editor text colour in every built-in theme", () => {
    const css = readFileSync("src/styles/tokens.css", "utf8");
    const defaults = css.match(/--syn-yaml-value:\s*var\(--fg-editor\);/g) ?? [];
    // Islands Dark and Light, High Contrast and the palette themes.
    expect(css.match(/--syn-yaml-value:/g)).toHaveLength(defaults.length);
    expect(defaults).toHaveLength(4);
  });
});
