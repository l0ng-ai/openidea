import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildParserFile } from "@lezer/generator";
import type { SyntaxNode } from "@lezer/common";
import { expect, it } from "vitest";
import { parser } from "./parser";

const parse = (code: string) => parser.parse(code);
const errors = (code: string) => {
  const out: string[] = [];
  parse(code).iterate({ enter: (n) => void (n.type.isError && out.push(code.slice(n.from, n.to))) });
  return out;
};
const inFunc = (body: string) => `package p\n\nfunc f() {\n${body}\n}\n`;

it("pairs the braces of a range without variables", () => {
  const code = inFunc(
    "\tfor range ticks.C {\n\t\tselect {\n\t\tcase <-done:\n\t\t\treturn\n\t\t}\n\t}\n\tlog.Print(1)",
  );
  expect(errors(code)).toEqual([]);
  let loop: SyntaxNode | null = null;
  parse(code).iterate({ enter: (n) => void (n.name === "ForStatement" && (loop = n.node)) });
  expect(code.slice(loop!.from, loop!.to)).toMatch(/^for range ticks\.C \{[^]*\t\}$/);
});

it("binds a selector tighter than an operator", () => {
  const code = inFunc("\tx = a || b.c");
  const names: string[] = [];
  parse(code).iterate({
    enter: (n) => void (/BinaryExp|SelectorExpr/.test(n.name) && names.push(`${n.name} ${code.slice(n.from, n.to)}`)),
  });
  expect(names).toEqual(["BinaryExp a || b.c", "SelectorExpr b.c"]);
});

it("reads generic values, alias parameters and lines that end in true", () => {
  expect(errors("package p\n\ntype Set[T comparable] = map[T]struct{}\n")).toEqual([]);
  expect(errors(inFunc("\tg := f[K, V]\n\tok := true\n\tgo run()\n\tp := *T(x)"))).toEqual([]);
});

it("is generated from go.grammar", () => {
  const dir = import.meta.dirname;
  const { parser: built, terms } = buildParserFile(readFileSync(resolve(dir, "go.grammar"), "utf8"), {
    fileName: "src/editor/core/cm/go/go.grammar",
    moduleStyle: "es",
    typeScript: true,
    includeNames: true,
  });
  // Generated files are checked in with LF; a Windows checkout may hold CRLF.
  const lf = (s: string) => s.replace(/\r\n/g, "\n");
  expect(lf(built)).toBe(lf(readFileSync(resolve(dir, "parser.ts"), "utf8")));
  expect(lf(terms)).toBe(lf(readFileSync(resolve(dir, "parser.terms.ts"), "utf8")));
});
