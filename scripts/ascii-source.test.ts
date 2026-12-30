import { parseAst } from "vite";
import { describe, expect, it } from "vitest";
import { asciiSource, taggedNonAscii } from "./ascii-source.ts";

// Long enough that escaping pays off.
const PAD = `/*${"x".repeat(200)}*/`;
const evaluate = (code: string) => new Function(`return ${code}`)() as unknown;

describe("asciiSource", () => {
  it.each([
    ["a string", '"Save As… ⇧⌘S"'],
    ["a surrogate pair", '"👍 ok"'],
    ["an escaped character", String.raw`"a\…b\\…c\n…"`],
    ["a template", "`${1}…${2}\\\\…`"],
    ["an object key", "({ é: 1, '…': 2 })"],
  ])("keeps the value of %s", (_, code) => {
    const out = asciiSource(code + PAD);
    expect(out).not.toMatch(/[\u0080-\uffff]/);
    expect(evaluate(out)).toEqual(evaluate(code));
  });

  it.each([/^[…⋯]+$/, new RegExp("[\\u4e00-龥]\\…"), /^[👍–]$/u, /[^\\…]/])("keeps what %s matches", (regex) => {
    const out = evaluate(asciiSource(String(regex) + PAD)) as RegExp;
    for (const text of ["…", "⋯…", "中…", "👍", "–", "\\", "u", "a"]) expect(out.test(text)).toBe(regex.test(text));
  });

  it("leaves a script that is mostly non-ASCII, which the escapes would make larger", () => {
    const code = '"设置 — Настройки"';
    expect(asciiSource(code)).toBe(code);
  });
});

it("finds tagged templates whose text a tag could read as written", () => {
  const code = "const a = `…`; const b = dedent`x…${1}y`; const c = String.raw`\\d`; f(`…`);";
  expect(taggedNonAscii(code, parseAst)).toEqual([{ tag: "dedent", text: "x…" }]);
});
