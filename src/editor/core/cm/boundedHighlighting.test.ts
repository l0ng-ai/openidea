import { afterEach, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { highlightingFor } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { boundedSyntaxHighlighting } from "./boundedHighlighting";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

async function open(doc: string): Promise<EditorView> {
  const support = await loadSupport(findLanguageDescription("TypeScript", "a.ts")!);
  const view = new EditorView({ parent: document.body, doc, extensions: [support!, boundedSyntaxHighlighting()] });
  views.push(view);
  return view;
}

// Long lines need a layout: see e2e/longLineHighlight.spec.ts.
describe("boundedSyntaxHighlighting", () => {
  it("keeps the active highlight style available for backend highlights", async () => {
    const view = await open("const x = 1;");
    const keyword = highlightingFor(view.state, [t.keyword]);
    expect(keyword).toBeTruthy();
    expect(view.contentDOM.querySelector(`.${keyword}`)?.textContent).toBe("const");
  });

  it("colours lines of a usual length to their end, before a long one", async () => {
    const usual = `f("${"a".repeat(500)}", "end");`;
    const view = await open(`${usual}\n${usual}\nf("${"a".repeat(9000)}", "end");`);
    const string = highlightingFor(view.state, [t.string]);
    const lines = [...view.contentDOM.querySelectorAll(".cm-line")];
    const strings = lines.map((line) => [...line.querySelectorAll(`.${string}`)].map((e) => e.textContent!.length));
    expect(strings[0]).toEqual([502, 5]);
    expect(strings[1]).toEqual([502, 5]);
    expect(strings[2]!.length).toBe(1);
    expect(strings[2]![0]).toBeLessThan(1000);
  });
});
