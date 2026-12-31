import { describe, expect, it } from "vitest";
import {
  getPlainTextSelection,
  hasTextDecorationToken,
  inspectRichLabelSelection,
  sanitizeMermaidInlineHtml,
  serializeRichLabelDom,
  setPlainTextSelection,
  stripRichLabelTag,
  toggleRichLabelRuns,
  toggleTextDecorationValue,
} from "./mermaidRichLabel";

describe("mermaidRichLabel", () => {
  it("sanitizes Mermaid labels into strict WYSIWYG HTML while escaping arbitrary tags and XSS", () => {
    expect(sanitizeMermaidInlineHtml("<b>Native Core Engine</b><br/>Async runtime · x < y & z")).toBe(
      "<b>Native Core Engine</b><br>Async runtime · x &lt; y &amp; z",
    );
    expect(sanitizeMermaidInlineHtml("<img src=x onerror=alert(1)><i>OK</i><script>bad()</script>")).toBe(
      "&lt;img src=x onerror=alert(1)&gt;<i>OK</i>&lt;script&gt;bad()&lt;/script&gt;",
    );
    expect(sanitizeMermaidInlineHtml("<strong>A</strong> <em>B</em> <del>C</del>")).toBe("<b>A</b> <i>B</i> <s>C</s>");
  });

  it("toggles inline tags cleanly on partial substrings, multi-line ranges, and nested overlaps", () => {
    const bolded = toggleRichLabelRuns("Hello World", 6, 11, "b");
    expect(bolded).toEqual({ label: "Hello <b>World</b>", applied: true });

    const italicAlso = toggleRichLabelRuns(bolded.label, 6, 11, "i");
    expect(italicAlso).toEqual({ label: "Hello <b><i>World</i></b>", applied: true });

    // Unwrapping only bold preserves italic
    const unbolded = toggleRichLabelRuns(italicAlso.label, 6, 11, "b");
    expect(unbolded).toEqual({ label: "Hello <i>World</i>", applied: false });

    // Multi-line selection splits cleanly across line breaks without crossing <br/>
    const multi = toggleRichLabelRuns("Line 1\nLine 2", 5, 11, "u");
    expect(multi).toEqual({ label: "Line <u>1</u>\n<u>Line</u> 2", applied: true });

    // Inspecting active flags at selection and caret
    expect(inspectRichLabelSelection("Hello <b><i>World</i></b>", 6, 11)).toEqual({
      b: true,
      i: true,
      u: false,
      s: false,
    });
    expect(inspectRichLabelSelection("Hello <b><i>World</i></b>", 0, 11)).toEqual({
      b: false,
      i: false,
      u: false,
      s: false,
    });
    expect(stripRichLabelTag("Hello <b><i>World</i></b>", "b")).toBe("Hello <i>World</i>");
  });

  it("combines and toggles CSS underline and line-through tokens independently", () => {
    expect(toggleTextDecorationValue(undefined, "underline")).toBe("underline");
    expect(toggleTextDecorationValue("underline", "line-through")).toBe("underline line-through");
    expect(hasTextDecorationToken("underline line-through", "underline")).toBe(true);
    expect(hasTextDecorationToken("underline line-through", "line-through")).toBe(true);
    expect(toggleTextDecorationValue("underline line-through", "underline")).toBe("line-through");
    expect(toggleTextDecorationValue("line-through", "line-through")).toBeUndefined();
  });

  it("round-trips contentEditable DOM blocks, <br>, and inline formatting with exact plain-text selection offsets", () => {
    const el = document.createElement("div");
    el.contentEditable = "true";
    document.body.appendChild(el);
    try {
      // Chrome-style block Enter output + WebKit span styling
      el.innerHTML = '<b>Native Core</b><div><span style="font-style: italic">Async</span> · I/O<br></div>';
      expect(serializeRichLabelDom(el)).toBe("<b>Native Core</b>\n<i>Async</i> · I/O");

      // Selection round-trip across formatted text + <br>
      el.innerHTML = sanitizeMermaidInlineHtml("<b>Native Core</b><br/>Async runtime");
      setPlainTextSelection(el, 7, 17);
      expect(getPlainTextSelection(el)).toEqual({ start: 7, end: 17, total: 25 });
    } finally {
      el.remove();
    }
  });
});
