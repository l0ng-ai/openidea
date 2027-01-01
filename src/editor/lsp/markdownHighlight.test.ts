import { afterEach, describe, expect, it, vi } from "vitest";
import { codeHighlighter, highlightInto, highlightIntoCurrent, highlightTokens } from "./markdown";

afterEach(() => vi.restoreAllMocks());

describe("cancellable code highlighting", () => {
  it("preserves text and token colours across sliced construction, including surrogate pairs", async () => {
    const source = 'const message = "' + "🎉".repeat(9000) + '";\n' + "let value = 1;\n".repeat(50);
    const tokens = await highlightTokens(source, "javascript");
    const code = document.createElement("code");
    code.textContent = source;
    expect(await highlightIntoCurrent(code, source, "javascript", () => true)).toBe(true);
    expect(code.textContent).toBe(source);

    const expected: [string, string][] = [];
    const actual: [string, string][] = [];
    const add = (runs: [string, string][], cls: string, text: string) => {
      if (!text) return;
      const last = runs.at(-1);
      if (last?.[0] === cls) last[1] += text;
      else runs.push([cls, text]);
    };
    let from = 0;
    for (const token of tokens) {
      add(expected, "", source.slice(from, token.from));
      add(expected, token.cls, source.slice(token.from, token.to));
      from = token.to;
    }
    add(expected, "", source.slice(from));
    for (const node of code.childNodes) {
      add(actual, node instanceof HTMLElement ? node.className : "", node.textContent ?? "");
      const text = node.textContent ?? "";
      if (text) {
        expect(text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff).toBe(false);
        const last = text.charCodeAt(text.length - 1);
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      }
    }
    expect(actual).toEqual(expected);
  });

  it("does not write a result whose request has been superseded", async () => {
    const code = document.createElement("code");
    code.textContent = "unchanged";
    const previous = highlightIntoCurrent(code, "const oldValue = 1;", "javascript", () => true);
    const next = highlightIntoCurrent(code, "const newValue = 2;", "javascript", () => true);
    expect(await previous).toBe(false);
    expect(await next).toBe(true);
    expect(code.textContent).toBe("const newValue = 2;");
  });

  it("discards an already partially built fragment when the caller cancels", async () => {
    await codeHighlighter("const value = 1;", "javascript");
    const code = document.createElement("code");
    code.textContent = "current content";
    const createElement = document.createElement.bind(document);
    let spans = 0;
    vi.spyOn(document, "createElement").mockImplementation((name, options) => {
      if (name === "span") spans++;
      return createElement(name, options);
    });
    const source = "const value = 123;\n".repeat(2000);
    expect(await highlightIntoCurrent(code, source, "javascript", () => spans < 5)).toBe(false);
    expect(spans).toBeGreaterThanOrEqual(5);
    expect(code.textContent).toBe("current content");
    expect(code.children).toHaveLength(0);
  });

  it("leaves a cancelled or unsupported request readable", async () => {
    const code = document.createElement("code");
    code.textContent = "plain content";
    expect(await highlightIntoCurrent(code, "const value = 1;", "javascript", () => false)).toBe(false);
    expect(await highlightIntoCurrent(code, "new source", "not-a-real-language", () => true)).toBe(false);
    expect(code.textContent).toBe("plain content");
  });

  it("retains the existing highlighter API for other callers", async () => {
    const code = document.createElement("code");
    code.textContent = '{"value":true}';
    await highlightInto(code, code.textContent, "json");
    expect(code.textContent).toBe('{"value":true}');
    expect(code.querySelector(".tok-bool")).not.toBeNull();
  });
});
