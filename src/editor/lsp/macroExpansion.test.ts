import { describe, expect, it } from "vitest";
import { macroExpansion } from "./macroExpansion";

const md = (value: string) => ({ kind: "markdown" as const, value });

describe("Show Macro Expansion", () => {
  it("takes the expansion clangd's hover shows after the definition", () => {
    const hover = md(
      [
        "### macro `SQUARE`",
        "",
        "---",
        "```cpp",
        "#define SQUARE(x) ((x) * (x))",
        "",
        "// Expands to",
        "((2) * (2))",
        "```",
      ].join("\n"),
    );
    expect(macroExpansion(hover)).toBe("((2) * (2))");
  });

  it("keeps a multi-line expansion", () => {
    const hover = md(
      '```cpp\n#define LOG(m) do { f(m); } while (0)\n\n// Expands to\ndo {\n  f("x");\n} while (0)\n```',
    );
    expect(macroExpansion(hover)).toBe('do {\n  f("x");\n} while (0)');
  });

  it("finds nothing for other symbols or a definition clangd did not expand", () => {
    expect(macroExpansion(md("### function `main`\n\n---\n```cpp\nint main()\n```"))).toBeNull();
    expect(macroExpansion(md("### macro `X`\n\n---\n```cpp\n#define X\n```"))).toBeNull();
    expect(macroExpansion(md("```cpp\n#define X\n\n// Expands to\n\n```"))).toBeNull();
    expect(macroExpansion(null)).toBeNull();
  });

  it("reads plain-text hovers too", () => {
    expect(macroExpansion({ kind: "plaintext", value: "#define ONE 1\n\n// Expands to\n1" })).toBe("1");
  });
});
