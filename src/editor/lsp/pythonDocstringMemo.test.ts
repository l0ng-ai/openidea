import { describe, expect, it, vi } from "vitest";
import { tx, useI18n } from "@/platform/i18n";
import { preprocessPythonDocstring } from "./pythonDocstring";

async function freshPreprocess() {
  vi.resetModules();
  return (await import("./pythonDocstring")).preprocessPythonDocstring;
}

const samples: [string, string][] = [
  ["reStructuredText", "Load a file.\n\n:param path: file to read\n:type path: str\n:returns: file bytes"],
  ["Google", "Load a file.\n\nArgs:\n    path (str): file to read\n\nReturns:\n    bytes: file contents"],
  [
    "NumPy",
    [
      "Load a file.",
      "",
      "Parameters",
      "----------",
      "path : str",
      "    File to read.",
      "",
      "Returns",
      "-------",
      "bytes",
      "    File contents.",
    ].join("\n"),
  ],
];

describe("preprocessPythonDocstring memo", () => {
  it.each(samples)("repeats the transformed %s docstring identically", async (_format, input) => {
    const first = preprocessPythonDocstring(input);
    expect(first).not.toBe(input);
    expect(preprocessPythonDocstring(input)).toBe(first);
    expect(preprocessPythonDocstring(input)).toBe(first);
    expect(first).toBe((await freshPreprocess())(input));
  });

  it("passes plain text through unchanged", () => {
    const plain = "**Bold** with `code`, $x^2$, and a [link](https://example.com).";
    expect(preprocessPythonDocstring(plain)).toBe(plain);
    expect(preprocessPythonDocstring(plain)).toBe(plain);
  });

  it("keeps producing correct output after the memo fills and clears", async () => {
    const inputs = Array.from({ length: 80 }, (_, i) => `Summary ${i}.\n\n:param x: value ${i}`);
    const outputs = inputs.map((input) => preprocessPythonDocstring(input));
    const fresh = await freshPreprocess();
    for (let i = 0; i < inputs.length; i++) {
      const output = outputs[i]!;
      expect(output).toContain(`#### ${tx("Parameters")}`);
      expect(output).toContain(`value ${i}`);
      expect(preprocessPythonDocstring(inputs[i]!)).toBe(output);
      expect(fresh(inputs[i]!)).toBe(output);
    }
  });

  it("recomputes headings after a locale change", () => {
    const input = ":param x: value";
    const before = useI18n.getState();
    expect(preprocessPythonDocstring(input)).toContain(`#### ${tx("Parameters")}`);
    useI18n.setState({ locale: "zh", texts: { Parameters: "参数" } });
    try {
      expect(preprocessPythonDocstring(input)).toContain("#### 参数");
    } finally {
      useI18n.setState({ locale: before.locale, texts: before.texts, messages: before.messages });
    }
  });
});
