import { afterEach, describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { LONG_LINE_EXPAND_STEP, LONG_LINE_LIMIT, LONG_LINE_PREVIEW, longLineGuard } from "./longLineGuard";
import { codeSoftWraps } from "./prefs";
import { detectIndent } from "./setup";

const views: EditorView[] = [];

function mount(doc: string, extra: Extension = []): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [longLineGuard, extra] }),
    parent,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length) {
    const v = views.pop()!;
    v.dom.parentElement?.remove();
    v.destroy();
  }
});

describe("longLineGuard", () => {
  it("leaves normal lines untouched", () => {
    const doc = `line 1\n${"a".repeat(LONG_LINE_LIMIT)}\nline 3`;
    const view = mount(doc);
    expect(view.dom.querySelectorAll(".cm-longLinePlaceholder").length).toBe(0);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("folds lines exceeding LONG_LINE_LIMIT in the DOM while keeping the full document intact", () => {
    const huge = "x".repeat(60_000);
    const doc = `<!doctype html>\n${huge}\n</html>`;
    const view = mount(doc, codeSoftWraps(true, true));

    const chips = view.dom.querySelectorAll<HTMLButtonElement>(".cm-longLinePlaceholder");
    expect(chips.length).toBe(1);
    const chip = chips[0]!;
    expect(chip.textContent).toContain((60_000 - LONG_LINE_PREVIEW).toLocaleString("en-US"));

    // The rendered DOM text stays bounded rather than materializing all 60,000 characters.
    const renderedLineText = view.contentDOM.textContent ?? "";
    expect(renderedLineText.length).toBeLessThan(LONG_LINE_PREVIEW + 200);
    // Underlying document remains intact.
    expect(view.state.doc.length).toBe(doc.length);
  });

  it("keeps the placeholder chip visible even when soft-wrap is off", () => {
    const doc = `a\n${"y".repeat(50_000)}\nb`;
    const view = mount(doc);
    const chips = view.dom.querySelectorAll<HTMLButtonElement>(".cm-longLinePlaceholder");
    expect(chips.length).toBe(1);
    expect(chips[0]!.textContent).toContain((50_000 - LONG_LINE_PREVIEW).toLocaleString("en-US"));
  });

  it("expands incrementally when clicking the placeholder button", () => {
    const len = LONG_LINE_PREVIEW + LONG_LINE_EXPAND_STEP + 5_000;
    const view = mount("a".repeat(len), codeSoftWraps(true, false));

    const first = view.dom.querySelector<HTMLButtonElement>(".cm-longLinePlaceholder")!;
    expect(first).toBeTruthy();
    first.click();

    const second = view.dom.querySelector<HTMLButtonElement>(".cm-longLinePlaceholder")!;
    expect(second).toBeTruthy();
    expect(second.textContent).toContain("5,000");

    second.click();
    expect(view.dom.querySelectorAll(".cm-longLinePlaceholder").length).toBe(0);
  });

  it("handles a 15 MB single line with soft-wrap enabled without materializing it in the DOM", () => {
    const huge = "A".repeat(15_000_000);
    const doc = `header\n${huge}\nfooter`;
    const t0 = performance.now();
    const view = mount(doc, codeSoftWraps(true, true));
    const elapsed = performance.now() - t0;

    expect(view.dom.querySelectorAll(".cm-longLinePlaceholder").length).toBe(1);
    expect((view.contentDOM.textContent ?? "").length).toBeLessThan(LONG_LINE_PREVIEW + 200);
    expect(view.state.doc.length).toBe(doc.length);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe("detectIndent on long lines", () => {
  it("detects indentation without copying multi-megabyte lines", () => {
    const huge = "  " + "z".repeat(5_000_000);
    const doc = `<html>\n  <body>\n    <div>ok</div>\n${huge}\n  </body>\n</html>`;
    const t0 = performance.now();
    const result = detectIndent(doc);
    const elapsed = performance.now() - t0;

    expect(result).toEqual({ insertSpaces: true, size: 2 });
    expect(elapsed).toBeLessThan(500);
  });
});
