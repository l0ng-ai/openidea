import { describe, expect, it } from "vitest";
import { innermostTarget } from "./producers";
import { detectRunTargets, jsNamePattern } from "./targets";

const detect = (src: string) => detectRunTargets(src, "src/math.test.ts");
const pick = (src: string) => detect(src).map((t) => [t.line, t.kind, t.path.join("/")]);

describe("JS/TS gutter targets", () => {
  it("parameterized calls with their cases on several lines", () => {
    const src = [
      "describe('math', () => {", // 0
      "  it.each([",
      "    [1, 2, 3],",
      "    { a: ')', b: `]${'}'}` }, // it's (",
      "    /[/(]\\/(/,",
      '  ])("adds %i", () => {});',
      "  test.each`", // 6
      "    a    | b",
      "    ${1} | ${{ b: '`' }}",
      "  `('has $a.b.c', () => {});",
      "  test.for<[number, () => string]>([", // 10
      "    [1, () => 'x'],",
      "  ])('for %s', () => {});",
      "});",
      "describe.each([", // 14
      "  1,",
      "])('v%i', () => {",
      "  it('inner', () => {});", // 17
      "});",
      "it('last', () => {});",
    ].join("\n");
    expect(pick(src)).toEqual([
      [0, "suite", "math"],
      [1, "test", "math/adds %i"],
      [6, "test", "math/has $a.b.c"],
      [10, "test", "math/for %s"],
      [14, "suite", "v%i"],
      [17, "test", "v%i/inner"],
      [19, "test", "last"],
    ]);
    expect(pick(src.replace(/\n/g, "\r\n"))).toEqual(pick(src));
    expect(detect(src).map((t) => t.parameterized)).toEqual([false, true, true, true, true, false, false]);
  });

  it.each([
    ["it.skipIf(isWindows())('t', () => {})", "test"],
    ["test.runIf(a && (b || c))('t', () => {})", "test"],
    ["describe.skipIf(ci).each([1])('t', () => {})", "suite"],
    ["test.if(ok)('t', () => {})", "test"],
    ["test.fails('t', () => {})", "test"],
    ["it.each<number>([1])('t', () => {})", "test"],
    ["it.concurrent.each(cases())('t', () => {})", "test"],
    ["test(\n  't',\n  () => {},\n)", "test"],
    ["test(\n  // why\n  't', () => {})", "test"],
    ["it.each([() => { return /[(]/; }, a + /\\(/.source])('t', () => {})", "test"],
    ["it.each([<p>http://x</p>])('t', () => {})", "test"],
  ])("%s", (src, kind) => {
    expect(pick(src)).toEqual([[0, kind, "t"]]);
  });

  it.each([
    "test.skip(isWindows, 'reason')",
    "test.beforeEach('t', () => {})",
    "it.each([1, 2])(title, () => {})",
    "it.each([1, 2]\n",
    "it.each([1, 2)('t', () => {})",
    "it.each`a ${1}\n",
    "test.skipIf('t', () => {})",
    "test.each('t')",
    "test(name, 't')",
    "testing('t')",
    "items.test('t')",
  ])("not a test: %s", (src) => {
    expect(detect(src)).toEqual([]);
  });

  it("goes on after a call that is not closed yet", () => {
    expect(pick("it.each([1, 2\nit('next', () => {});")).toEqual([[1, "test", "next"]]);
  });

  it("matches the names a table's columns are printed in", () => {
    const pattern = (name: string) => new RegExp(jsNamePattern(detect(`test.each(t)('${name}', f)`)[0]!));
    expect(pattern("adds $a and $user.name.").test("adds 1 and Ann.")).toBe(true);
    expect(pattern("adds $a").test("adds")).toBe(false);
    expect(pattern("$a.").test("1x")).toBe(false);
  });

  it("joins the parts of a title", () => {
    expect(pick("it(\n  'a long ' +\n    \"title\",\n  () => {},\n);")).toEqual([[0, "test", "a long title"]]);
    expect(pick("it('of ' + name, () => {});")).toEqual([[0, "test", "of "]]);
  });

  it.each([
    "it.each([\n  { a: 1 },\n  { a: 2 },\n])('t', ({ a }) => {\n  run(a);\n});",
    "it.each([{\n  a: 1,\n}, {\n  a: 2,\n}])('t', ({ a }) => {\n  run(a);\n  more();\n});",
    "test(\n  't',\n  { tag: '@slow' },\n  async ({ page }) => {\n    await page.goto('/');\n  },\n);",
  ])("finds the test at a caret anywhere in its call: %j", (call) => {
    const src = `${call}\nother();`;
    const at = (_: string, line: number) => innermostTarget(src, detect(src), line)?.name;
    expect(src.split("\n").map(at)).toEqual([...call.split("\n").map(() => "t"), undefined]);
  });

  it("finds a test whose call is not closed yet", () => {
    expect(detect("test(\n  't',\n  () => {\n").map((t) => [t.name, t.endLine])).toEqual([["t", undefined]]);
  });
});
