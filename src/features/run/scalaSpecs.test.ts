import { expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { fileTargets, produceContext, type ContextInput, type ToolEnv } from "./producers";
import { detectRunTargets, targetConfig, type RunTarget } from "./targets";
import { scalaParser } from "./testing/scala";
import { matchesTarget } from "./testing/states";

const REL = "src/test/scala/StackSpec.scala";

const source = (style: string, body: string[], heading = `class StackSpec extends ${style} {`) =>
  ["package com.acme", `import org.scalatest.${style.toLowerCase()}.${style}`, heading, ...body, "}"].join("\n");

const targets = (style: string, ...body: string[]) => detectRunTargets(source(style, body), REL);

/** `line kind path`, lines counted from the first one of the class body. */
const pick = (found: RunTarget[]) => found.slice(1).map((t) => [t.line - 3, t.kind, t.path.slice(1).join(" | ")]);

const sbt = {
  id: "sbt:test",
  name: "test",
  kind: "sbt",
  command: "sbt",
  args: ["test"],
  env: {},
  isTest: true,
} as unknown as RunConfig;

const args = (target: RunTarget) => targetConfig(target, REL, [sbt])?.args;

// The names below are the ones ScalaTest 3.2.19 gives these specs (`Suite.testNames`).

it("finds FlatSpec tests, `it` standing for the last subject", () => {
  const found = targets(
    "AnyFlatSpec",
    '"A Stack" should "pop" in {', // 0
    "  val s = new Stack", // 1
    '  s should be ("empty")', // 2
    "}", // 3
    'it must "peek" taggedAs (Slow, Db) in {}', // 4
    'they can "fly" taggedAs Slow in { x => }', // 5
    'ignore should "be ignored" in {}', // 6
    'it should "be ignored too" ignore {}', // 7
    'it should "be pending" is (pending)', // 8
    'it should "wrap a name that is too long for the line" in', // 9
    "  withStack { s => }", // 10
    "it should", // 11
    '  "wrap before the name" in {}', // 12
    'behavior of "An empty Set"', // 13
    'it should "have size 0" in {}', // 14
    '"Other" should "x" ignore {}', // 15
    'it should "follow an ignored test" in {}', // 16
  );
  expect(found[0]).toMatchObject({ kind: "suite", className: "com.acme.StackSpec", line: 2 });
  expect(pick(found)).toEqual([
    [0, "test", "A Stack | should pop"],
    [4, "test", "A Stack | must peek"],
    [5, "test", "A Stack | can fly"],
    [9, "test", "A Stack | should wrap a name that is too long for the line"],
    [11, "test", "A Stack | should wrap before the name"],
    [13, "suite", "An empty Set"],
    [14, "test", "An empty Set | should have size 0"],
    [16, "test", "Other | should follow an ignored test"],
  ]);
  expect(args(found[1]!)).toEqual(['testOnly com.acme.StackSpec -- -t "A Stack should pop"']);
  expect(args(found[6]!)).toEqual(['testOnly com.acme.StackSpec -- -t "An empty Set should have size 0"']);
});

it("finds nested WordSpec scopes and tests", () => {
  const found = targets(
    "AnyWordSpec",
    '"A Set" when {', // 0
    '  "empty" should {', // 1
    '    "have size 0" in {}', // 2
    '    "throw" when { "head is called" in {} }', // 3
    '    "be ignored" ignore {}', // 4
    "  }", // 5
    '  "full" which {', // 6
    '    "is big" must {', // 7
    '      "be tagged" taggedAs Slow in {}', // 8
    "    }", // 9
    "  }", // 10
    "}", // 11
    "it should {", // 12
    '  "repeat the subject" in {}', // 13
    "}", // 14
    '"top" in {}', // 15
  );
  expect(pick(found)).toEqual([
    [0, "suite", "A Set"],
    [1, "suite", "A Set | when empty"],
    [2, "test", "A Set | when empty | should have size 0"],
    [3, "suite", "A Set | when empty | should throw"],
    [6, "suite", "A Set | when full which"],
    [7, "suite", "A Set | when full which | is big"],
    [8, "test", "A Set | when full which | is big | must be tagged"],
    [12, "suite", "A Set"],
    [13, "test", "A Set | should repeat the subject"],
    [15, "test", "top"],
  ]);
  expect(args(found[2]!)).toEqual([
    'testOnly com.acme.StackSpec -- -t "A Set when empty should have size 0" ' +
      '-t "A Set when empty should throw when head is called"',
  ]);
  expect(targetConfig(found[2]!, REL, [sbt])!.name).toBe("StackSpec.A Set when empty");
});

it("finds nested FunSpec and FreeSpec scopes and tests", () => {
  const fun = targets(
    "AnyFunSpec",
    'describe("A Set") {', // 0
    '  describe("empty") {', // 1
    '    it("has size 0") { assert(f("it") === 0) }', // 2
    '    they("are tagged", Slow, Db) {}', // 3
    '    ignore("is ignored") {}', // 4
    "  }", // 5
    '  it("""has "quotes" and \\ """) {}', // 6
    "}", // 7
    'it("top") {}', // 8
  );
  expect(pick(fun)).toEqual([
    [0, "suite", "A Set"],
    [1, "suite", "A Set | empty"],
    [2, "test", "A Set | empty | has size 0"],
    [3, "test", "A Set | empty | are tagged"],
    [6, "test", 'A Set | has "quotes" and \\'],
    [8, "test", "top"],
  ]);
  expect(args(fun[5]!)).toEqual(['testOnly com.acme.StackSpec -- -t "A Set has \\"quotes\\" and \\\\"']);
  expect(pick(targets("AnyFreeSpec", '"A Set" - {', '  "empty" - {', '    "has size 0" in {}', "  }", "}"))).toEqual([
    [0, "suite", "A Set"],
    [1, "suite", "A Set | empty"],
    [2, "test", "A Set | empty | has size 0"],
  ]);
});

it("reads Scala 3's indented bodies", () => {
  const src = [
    "import org.scalatest.funspec.AnyFunSpec", // 0
    "class FunTest extends AnyFunSpec:", // 1
    '  describe("A"):', // 2
    '    it("b"):', // 3
    "      assert(true)", // 4
    '    describe("c"):', // 5
    '      it("d") {}', // 6
    '  it("top") {}', // 7
    "", // 8
    "class WordTest extends org.scalatest.wordspec.AnyWordSpec:", // 9
    '  "A" should:', // 10
    '    "b" in:', // 11
    "      assert(true)", // 12
  ].join("\n");
  expect(detectRunTargets(src, REL).map((t) => [t.line, t.kind, t.path.join(" | ")])).toEqual([
    [1, "suite", "FunTest"],
    [2, "suite", "FunTest | A"],
    [3, "test", "FunTest | A | b"],
    [5, "suite", "FunTest | A | c"],
    [6, "test", "FunTest | A | c | d"],
    [7, "test", "FunTest | top"],
    [9, "suite", "WordTest"],
    [10, "suite", "WordTest | A"],
    [11, "test", "WordTest | A | should b"],
  ]);
});

it("finds the specs of a class whose heading spans lines, and of a project's own base class", () => {
  const wrapped = [
    "class StackSpec(using Db)",
    "    extends UnitSpec",
    "    with Matchers",
    "    with BeforeAndAfterEach {",
    '  "A Stack" should "pop" in {}',
    "}",
    "class Marker",
    "class Other extends UnitSpec {",
    '  "Other" should "run" in {}',
    "}",
  ];
  const found = detectRunTargets(["import org.scalatest.matchers._", ...wrapped].join("\n"), REL);
  expect(found.map((t) => [t.line, t.path.join(" | ")])).toEqual([
    [1, "StackSpec"],
    [5, "StackSpec | A Stack | should pop"],
    [8, "Other"],
    [9, "Other | Other | should run"],
  ]);
  // The same words in another framework (Specs2) aren't ScalaTest's.
  expect(detectRunTargets(["import org.specs2.mutable._", ...wrapped].join("\n"), REL)).toEqual([]);
});

it("offers no test whose name is computed, and no scope holding one", () => {
  const found = targets(
    "AnyWordSpec",
    '"A" when {', // 0
    '  "plain" should { "run" in {} }', // 1
    '  "looped" should {', // 2
    '    "run" in {}', // 3
    '    for (n <- 1 to 3) { s"run $n" in {} }', // 4
    "  }", // 5
    '  s"computed $x" should { "run" in {} }', // 6
    "}", // 7
    '"shared" should { "run" in {}', // 8
    "  behave like stack(1)", // 9
    "}", // 10
  );
  expect(pick(found)).toEqual([
    [1, "suite", "A | when plain"],
    [3, "test", "A | when looped | should run"],
    [8, "test", "shared | should run"],
  ]);
  const flat = targets(
    "AnyFlatSpec",
    '"A" should "a" in {}', // 0
    's"B $x" should "b" in {}', // 1
    'it should "not be A\'s" in {}', // 2
    '"C" should behave like stack(1)', // 3
    'it should "be C\'s" in {}', // 4
    "behavior of name", // 5
    'it should "not be C\'s" in {}', // 6
    'behavior of "D"', // 7
    'it should "d" in {}', // 8
    'it should s"d $x" in {}', // 9
  );
  expect(pick(flat)).toEqual([
    [0, "test", "A | should a"],
    [4, "test", "C | should be C's"],
    [8, "test", "D | should d"],
  ]);
});

it("ignores comments, strings and calls inside other blocks", () => {
  const found = targets(
    "AnyFunSpec",
    '// it("commented") {}', // 0
    '/* describe("commented") { it("x") {} } */', // 1
    'val note = """', // 2
    'it("in a string") {}', // 3
    '"""', // 4
    'def helper(): Unit = { it("in a method") {} }', // 5
    'it("real") {', // 6
    '  "a" should be ("a")', // 7
    "}", // 8
  );
  expect(pick(found)).toEqual([[6, "test", "real"]]);
});

it("keeps lines and brackets right past symbols and quotes at the end of a raw string", () => {
  const found = targets(
    "AnyFlatSpec",
    "val key = 'name", // 0
    'val raw = Seq("""say "hi"""")', // 1
    "val open = Map('id -> {", // 2
    "  1", // 3
    "})", // 4
    '"A Stack" should "pop" in {}', // 5
  );
  expect(pick(found)).toEqual([[5, "test", "A Stack | should pop"]]);
});

it("keeps the subject past declarations and wrapped statements", () => {
  const found = targets(
    "AnyFlatSpec",
    '"A" should "a" in', // 0
    "  program.asserting(_ should be (1))", // 1
    "import should.Matchers._", // 2
    "val can = 1", // 3
    "def check(s: Stack) =", // 4
    '  "abc" should be ("abc")', // 5
    'it should "b" taggedAs Tag("slow") in {}', // 6
    'it should "c" taggedAs (Tag("slow"), Db) in {}', // 7
    "{ x should be (1) }", // 8
    'it should "d" in {}; it should "same line" in {}', // 9
  );
  expect(pick(found)).toEqual([
    [0, "test", "A | should a"],
    [6, "test", "A | should b"],
    [7, "test", "A | should c"],
    [9, "test", "A | should d"],
  ]);
});

it("reads `behavior.of(…)`", () => {
  expect(pick(targets("AnyFlatSpec", 'behavior.of("A")', 'it should "a" in {}'))).toEqual([
    [0, "suite", "A"],
    [1, "test", "A | should a"],
  ]);
});

it("offers a scope with ignored tests, not one whose tests a helper may add to", () => {
  const scopes = (style: string, ...body: string[]) =>
    targets(style, ...body)
      .filter((t) => t.kind === "suite" && t.scalaTests)
      .map((t) => t.scalaTests);
  expect(
    scopes("AnyFlatSpec", 'behavior of "A"', 'it should "a" in {}', 'ignore should "b" in {}', 'it should "c" in {}'),
  ).toEqual([["A should a", "A should c"]]);
  const fun = (call: string) =>
    scopes("AnyFunSpec", 'describe("A") {', "  val s = new Stack()", `  ${call}`, '  it("a") {}', "}");
  expect(fun('info("note")')).toEqual([["A a"]]);
  for (const call of [
    "commonTests(1)",
    "commonTests",
    "Shared.commonTests()",
    "stacks.foreach(commonTests)",
    "for (s <- stacks) commonTests(s)",
    "if (linux) { commonTests() }",
  ])
    expect(fun(call)).toEqual([]);
});

it("gives scopes with the same subject, and a scope that changed, their own configurations", () => {
  const [, when, , should] = targets(
    "AnyWordSpec",
    '"A" when {',
    '  "x" in {}',
    "}",
    '"A" should {',
    '  "x" in {}',
    "}",
  );
  const ids = [when!, should!].map((t) => targetConfig(t, REL, [sbt])!.id);
  expect(ids[0]).not.toBe(ids[1]);
});

it("gives no icon to part of a name, or to a test in a method", () => {
  const word = targets(
    "AnyWordSpec",
    '"A" should {', // 0
    '  "a long " +', // 1
    '  "name" in {}', // 2
    '  "k" in {}', // 3
    "}", // 4
  );
  expect(pick(word)).toEqual([[3, "test", "A | should k"]]);
  const flat = targets("AnyFlatSpec", '"A" should "x " +', '  "y" in {}', 'it should "z" in {}');
  expect(pick(flat)).toEqual([[2, "test", "A | should z"]]);
  const fun = targets(
    "AnyFunSpec",
    "def shared(s: Stack) =", // 0
    '    it("in a method") {}', // 1
    '    it("in a method too") {}', // 2
    'it("real") {}', // 3
  );
  expect(pick(fun)).toEqual([[3, "test", "real"]]);
});

it("reads past wrapped interpolations and names in backticks", () => {
  const found = targets(
    "AnyFunSpec",
    'describe("A") {', // 0
    '  it("a") { f(MediaRanges.`application/*`) }', // 1
    '  it("b") { s"set: ${request.attrs', // 2
    '    .get("}")} \\" $$" }', // 3
    '  it("c") { s"""${ Map("k" -> 1).map { x => x } }"""" }', // 4
    '  it("d") {}', // 5
    "}", // 6
  );
  expect(pick(found).map(([, , path]) => path)).toEqual(["A", "A | a", "A | b", "A | c", "A | d"]);
  expect(found[1]!.scalaTests).toEqual(["A a", "A b", "A c", "A d"]);
});

it("keeps `which` and `that` in the subject `it` repeats", () => {
  const found = targets("AnyWordSpec", '"B" which {', '  "p" in {}', "}", "it must {", '  "q" in {}', "}");
  expect(found.at(-1)!.scalaTests).toEqual(["B which must q"]);
});

it("matches the results ScalaTest reports for nested tests", () => {
  const found = targets("AnyWordSpec", '"A" when {', '  "x" should {', '    "pop" in {}', "  }", "}");
  const parser = scalaParser();
  const results = ["StackSpec:", "A", "  when x", "  - should pop"]
    .flatMap((line) => parser.feed(`[info] ${line}`))
    .flatMap((event) => (event.type === "result" ? [event.path] : []));
  expect(results).toHaveLength(1);
  expect(matchesTarget(results[0]!, { path: found.at(-1)!.path, jvm: true })).toBe(true);
});

it("offers no scope with more names than a command line can hold", () => {
  const long = (count: number) =>
    targets(
      "AnyFunSpec",
      'describe("A") {',
      ...Array.from({ length: count }, (_, i) => `  it("${"x".repeat(80)}${i}") {}`),
      "}",
    );
  expect(long(50)).toHaveLength(52);
  expect(long(100)).toHaveLength(101);
});

it("reads a file with a long string without stalling", () => {
  const started = performance.now();
  const long = `"""${"x ".repeat(20_000)}"""`;
  const found = targets("AnyFlatSpec", "val json =", long, "val other =", `  ${long}`, '"A" should "a" in {}');
  expect(pick(found)).toEqual([[4, "test", "A | should a"]]);
  expect(performance.now() - started).toBeLessThan(1000);
});

it("runs a scope only through sbt, from the gutter and at the caret", () => {
  const content = source("AnyFlatSpec", ['behavior of "A Stack"', 'it should "pop" in {', "  pop()", "}"]);
  const gradle = { ...sbt, id: "gradle:test", kind: "gradle", command: "./gradlew" } as RunConfig;
  const at = (line: number, config: RunConfig) => {
    const input: ContextInput = { root: "/p", path: `/p/${REL}`, configs: [config], content, line };
    return produceContext(input, {} as ToolEnv)?.config?.args ?? null;
  };
  const one = ['testOnly com.acme.StackSpec -- -t "A Stack should pop"'];
  expect(at(3, sbt)).toEqual(one);
  expect(at(5, sbt)).toEqual(one);
  // Gradle selects methods: there the class is the only target, also at the caret in a test.
  const suite = ["test", "--tests", "com.acme.StackSpec"];
  expect([2, 3, 5].map((line) => at(line, gradle))).toEqual([suite, suite, suite]);
  const lines = (config: RunConfig) =>
    fileTargets({ root: "/p", path: `/p/${REL}`, configs: [config] }, content).map((t) => t.line);
  expect(lines(gradle)).toEqual([2]);
  expect(lines(sbt)).toEqual([2, 3, 4]);
});

it("leaves FunSuite files as they were and stays fast on a large spec", () => {
  expect(pick(targets("AnyFunSuite", 'test("adds") {}'))).toEqual([[0, "test", "adds"]]);
  const block = ['describe("s") {', '  it("t") { assert(x.in(y) === "z") }', "}"];
  const started = performance.now();
  const found = targets("AnyFunSpec", ...Array.from({ length: 5000 }, () => block).flat());
  expect(found).toHaveLength(10_001);
  expect(performance.now() - started).toBeLessThan(2000);
});
