import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PythonHighlight } from "./pythonHighlight";

const renderedText = (container: HTMLElement) =>
  [...container.querySelectorAll("span")].map((span) => span.textContent ?? "").join("");

describe("Python Console input highlighting", () => {
  it("uses the editor's Python language and theme to highlight keywords, names and strings", async () => {
    const code = 'def f(x): return "s"';
    const { container } = render(<PythonHighlight text={code} />);
    await waitFor(() => expect(container.querySelectorAll("span[class]").length).toBeGreaterThanOrEqual(3));
    expect(renderedText(container)).toBe(code);
  });

  it("keeps every character of multi-line input, including spaces and a trailing newline", async () => {
    const code = 'def f(x):\n    return "s"\n';
    const { container } = render(<PythonHighlight text={code} />);
    await waitFor(() => expect(container.querySelectorAll("span[class]").length).toBeGreaterThanOrEqual(3));
    expect(renderedText(container)).toBe(code);
  });
});
