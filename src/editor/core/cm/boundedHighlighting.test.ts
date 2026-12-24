import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, highlightingFor } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { boundedHighlightPlugin, boundedSyntaxHighlighting, buildDecorations, windowFor } from "./boundedHighlighting";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));

function hasHighlight(deco: ReturnType<typeof buildDecorations>, from: number, to: number): boolean {
  let found = false;
  deco.between(from, to, (start, end) => {
    if (start < to && end > from) found = true;
  });
  return found;
}

describe("boundedSyntaxHighlighting", () => {
  it("keeps the active highlight style available for backend highlights", async () => {
    const support = await loadSupport(findLanguageDescription("TypeScript", "a.ts")!);
    const view = new EditorView({
      parent: document.body,
      doc: "const x = 1;",
      extensions: [support!, boundedSyntaxHighlighting()],
    });
    views.push(view);
    expect(highlightingFor(view.state, [t.keyword])).toBeTruthy();
    expect(view.contentDOM.querySelector(`.${highlightingFor(view.state, [t.keyword])}`)?.textContent).toBe("const");
  });

  it("highlights the visible columns after scrolling to the middle of a long line", async () => {
    const support = await loadSupport(findLanguageDescription("TypeScript", "a.ts")!);
    const doc = "const x = " + "1 + ".repeat(2500) + "42;";
    const view = new EditorView({ parent: document.body, doc, extensions: [support!, boundedSyntaxHighlighting()] });
    views.push(view);
    // jsdom has no layout: give the scroller a width and let the test cover the whole line.
    Object.defineProperty(view.scrollDOM, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(view, "visibleRanges", {
      configurable: true,
      get: () => [{ from: 0, to: doc.length }],
    });
    const charWidth = view.defaultCharacterWidth || 8;
    view.scrollDOM.scrollLeft = 5000 * charWidth;
    const win = windowFor(view);
    expect(win.left).toBeGreaterThan(4000);
    const tree = ensureSyntaxTree(view.state, doc.length, 10_000)!;
    const deco = buildDecorations(view, tree, win);
    expect(hasHighlight(deco, 4800, 5200)).toBe(true);
    expect(hasHighlight(deco, 0, 1000)).toBe(false);

    // Scrolling out of the margin schedules a rebuild of the plugin's decorations.
    const dispatch = vi.spyOn(view, "dispatch");
    view.scrollDOM.scrollLeft = 0;
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatch).toHaveBeenCalled();
    expect(view.plugin(boundedHighlightPlugin)?.decorations).toBeTruthy();
  });

  it("decorates the visible rows of wrapped lines without a horizontal window", async () => {
    const support = await loadSupport(findLanguageDescription("TypeScript", "a.ts")!);
    const doc = "const x = " + "1 + ".repeat(2500) + "42;";
    const view = new EditorView({
      parent: document.body,
      doc,
      extensions: [support!, EditorView.lineWrapping, boundedSyntaxHighlighting()],
    });
    views.push(view);
    Object.defineProperty(view.scrollDOM, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(view, "visibleRanges", {
      configurable: true,
      get: () => [{ from: 0, to: doc.length }],
    });
    expect(view.lineWrapping).toBe(true);
    const tree = ensureSyntaxTree(view.state, doc.length, 10_000)!;
    const deco = buildDecorations(view, tree, windowFor(view));
    expect(hasHighlight(deco, 0, 100)).toBe(true);
    expect(hasHighlight(deco, 4800, 5200)).toBe(true);
  });
});
