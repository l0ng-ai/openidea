import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { detectRunTargets, targetConfig, type RunTarget } from "./targets";

const rel = "src/test/groovy/com/acme/CalcSpec.groovy";
const pick = (targets: RunTarget[]) => targets.map((t) => [t.line, t.kind, t.path.join("/")]);
const detect = (src: string) => pick(detectRunTargets(src, rel));
const spec = (...body: string[]) => ["class CalcSpec extends Specification {", ...body, "}"].join("\n");

const cfg = (over: Partial<RunConfig>): RunConfig => ({
  id: "x",
  name: "x",
  kind: "gradle",
  command: "./gradlew",
  args: ["test"],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
  ...over,
});
const gradle = cfg({ id: "gradle:test" });
const maven = cfg({ id: "maven:test", kind: "maven", command: "mvn" });

describe("spock run targets", () => {
  it("finds specifications and their features, not helpers and fixture methods", () => {
    const src = [
      "package com.acme", // 0
      "",
      "import spock.lang.*", // 2
      "",
      "@Stepwise",
      "class CalcSpec extends Specification implements Fixtures<Calc> {", // 5
      '  @Shared def calc = new Calc("x")',
      "  def setup() { calc.reset() }",
      "",
      '  def "adds two numbers"() {', // 9
      "    expect:",
      "    calc.add(1, 1) == 2",
      "  }",
      "",
      '  @Unroll("#a")',
      "  @Requires({ os.linux })",
      "  void 'max of #a and #b'(int a,", // 16
      "      int b) throws IOException {",
      "    expect: Math.max(a, b) == b",
      "    where:",
      "    a | b",
      "    1 | 2",
      "  }",
      "",
      "  def plainName() { given: def x = 1; when: x++; then: x == 2 }", // 24
      "",
      "  private int helper() { call(expect: 1, when: 2) }",
      "}",
    ].join("\n");
    const targets = detectRunTargets(src, rel);
    expect(pick(targets)).toEqual([
      [5, "suite", "com.acme.CalcSpec"],
      [9, "test", "com.acme.CalcSpec/adds two numbers"],
      [16, "test", "com.acme.CalcSpec/max of #a and #b"],
      [24, "test", "com.acme.CalcSpec/plainName"],
    ]);
    expect(targets.map((t) => t.name)).toEqual([
      "CalcSpec",
      "CalcSpec.adds two numbers",
      "CalcSpec.max of #a and #b",
      "CalcSpec.plainName",
    ]);
  });

  it("knows a specification by its features, whatever its base class", () => {
    expect(detect('class LoginSpec extends BaseSpec {\n  def "logs in"() {\n    when:\n    go()\n  }\n}')).toEqual([
      [0, "suite", "LoginSpec"],
      [1, "test", "LoginSpec/logs in"],
    ]);
    expect(detect('class Plain {\n  def "a"() {\n    expect: true\n  }\n}')).toEqual([]);
    expect(detect("class Job extends Base {\n  def run() { step(when: 1) }\n}")).toEqual([]);
  });

  it("leaves out abstract specifications", () => {
    const src = [
      'abstract class Base extends Specification {\n  def "a"() { expect: true }\n}',
      'class CalcSpec extends Base {\n  def "b"() { expect: true }\n}',
    ].join("\n");
    expect(detect(src)).toEqual([
      [3, "suite", "CalcSpec"],
      [4, "test", "CalcSpec/b"],
    ]);
  });

  it("leaves out fixture methods with blocks, traits and classes without a superclass", () => {
    expect(detect(spec('  def setup() { given: "a clean db" }', "  def cleanupSpec() { expect: true }"))).toEqual([]);
    expect(detect('trait T extends Base {\n  def "a"() { expect: true }\n}')).toEqual([]);
    expect(detect('class T<X extends List<Y>> {\n  def "a"() { expect: true }\n}')).toEqual([]);
    expect(detect('class T<X extends Y> extends Base<X> {\n  def "a"() { expect: true }\n}')).toHaveLength(2);
  });

  it("reads non-ASCII packages and names", () => {
    const src = 'package com.größe\nclass ÄSpec extends Specification {\n  def "é"() { expect: true }\n}';
    expect(detect(src)).toEqual([
      [1, "suite", "com.größe.ÄSpec"],
      [2, "test", "com.größe.ÄSpec/é"],
    ]);
  });

  it("names nested specifications as the JVM does", () => {
    const src =
      'class Outer {\n  static class InnerSpec extends Specification {\n    def "a"() { expect: true }\n  }\n}';
    expect(detect(src)).toEqual([
      [1, "suite", "Outer$InnerSpec"],
      [2, "test", "Outer$InnerSpec/a"],
    ]);
  });

  it("isn't confused by braces, quotes and blocks inside strings and comments", () => {
    const src = spec(
      '  def "a"() {', // 1
      "    expect:",
      "    text ==~ /it's \\{ {2/",
      '    "${list.collect { "}" }} {" != \'\'\'',
      "  }}} \"''' && 6 / 2 == 3 // }",
      "  }",
      "  /* def 'commented out'() { expect: true } */",
      '  def helper() { """',
      "    expect: x",
      '  """ }',
      '  def "b"() { expect: true }', // 11
    );
    expect(detect(src)).toEqual([
      [0, "suite", "CalcSpec"],
      [1, "test", "CalcSpec/a"],
      [11, "test", "CalcSpec/b"],
    ]);
  });

  it.each([
    ["a slashy string over lines", "x ==~ /(?x) {\n it's /"],
    ["a dollar slashy string", "x == $/{ it's a $/ \" /$"],
    ["a slashy string opening a table row", '"x" || 1\n/{/ || 2'],
    ["a slashy string ending in backslashes", "x == /{\\\\\\/ '/"],
    ["an interpolation over lines", '"${list.collect {\n  "{" }}"'],
    ["divisions", "x / 2 == y / (3) // '{"],
    ["a string being typed", 'x == "${y'],
  ])("reads features after %s", (_, code) => {
    const src = spec('  def "a"() {', "    expect:", code, "  }", '  def "b"() { expect: true }');
    expect(detect(src).map(([, , path]) => path)).toEqual(["CalcSpec", "CalcSpec/a", "CalcSpec/b"]);
  });

  it("stays fast on unclosed interpolations", () => {
    const start = performance.now();
    detect(spec('  def "a"() {', ...Array.from({ length: 60 }, (_, i) => `    echo "\${v${i}"\n    x = "\${`)));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("counts blocks of the method itself only", () => {
    expect(detect(spec('  def "a"() {', "    run {", "      expect: 1", "    }", "  }"))).toEqual([]);
    expect(detect(spec("  def job = {", "    expect: 1", "  }"))).toEqual([]);
  });

  it("reads escaped quotes in names", () => {
    const src = spec(
      String.raw`  def "says \"hi\" for \$5"() { expect: true }`,
      String.raw`  def 'it\'s \\ ok'() { expect: true }`,
      String.raw`  def "tab\t"() { expect: true }`,
    );
    expect(detect(src)).toEqual([
      [0, "suite", "CalcSpec"],
      [1, "test", 'CalcSpec/says "hi" for $5'],
      [2, "test", "CalcSpec/it's \\ ok"],
    ]);
  });

  it("keeps CRLF and unfinished sources readable", () => {
    expect(detect(spec('  def "a"() {', "    expect:", "    true", "  }").replaceAll("\n", "\r\n"))).toEqual([
      [0, "suite", "CalcSpec"],
      [1, "test", "CalcSpec/a"],
    ]);
    expect(detect('class CalcSpec extends Specification {\n  def "a"() {\n    expect: "${x.map { "')).toEqual([
      [0, "suite", "CalcSpec"],
      [1, "test", "CalcSpec/a"],
    ]);
    expect(detect('class CalcSpec extends Specification {\n  def "a"(')).toEqual([]);
  });

  it("keeps JUnit tests of Groovy classes", () => {
    const src = [
      "class CalcTest {",
      "  @Test",
      "  void adds() { assert 1 + 1 == 2 }",
      "}",
      'class CalcSpec extends Specification {\n  def "a"() { expect: true }\n}',
    ].join("\n");
    expect(pick(detectRunTargets(src, "src/test/groovy/CalcTest.groovy"))).toEqual([
      [0, "suite", "CalcTest"],
      [2, "test", "CalcTest/adds"],
      [4, "suite", "CalcSpec"],
      [5, "test", "CalcSpec/a"],
    ]);
  });
});

describe("spock run configurations", () => {
  const configOf = (name: string, base: RunConfig, imports = "") => {
    const src = `package com.acme\n${imports}\n${spec(`  def '${name}'() { expect: true }`)}`;
    const [suite, test] = detectRunTargets(src, rel);
    return [suite!, test!].map((t) => targetConfig(t, rel, [base], src)!);
  };

  it("selects a specification or a feature with Gradle", () => {
    const [suite, test] = configOf("adds two numbers", gradle);
    expect(suite).toMatchObject({ name: "CalcSpec", args: ["test", "--tests", "com.acme.CalcSpec"] });
    expect(test).toMatchObject({
      name: "CalcSpec.adds two numbers",
      args: ["test", "--tests", "com.acme.CalcSpec.adds two numbers"],
    });
  });

  it("stands wildcards in for what the filters split at", () => {
    const [, inGradle] = configOf("parse (a+b, c), v1.5", gradle);
    expect(inGradle!.args.at(-1)).toBe("com.acme.CalcSpec.parse (a+b, c), v1*5");
    expect(inGradle!.name).toBe("CalcSpec.parse (a+b, c), v1.5");
    const [, inMaven] = configOf("parse (a+b, c), v1.5 [x]", maven);
    expect(inMaven!.args).toContain("-Dtest=com.acme.CalcSpec#parse (a?b? c)? v1.5 ?x?");
  });

  it("runs through Surefire even when the specification imports JUnit classes", () => {
    const [suite, test] = configOf("a", maven, "import org.junit.Rule");
    expect(suite!.kind).toBe("maven");
    expect(test).toMatchObject({ kind: "maven", name: "CalcSpec.a" });
    expect(test!.args).toContain("-Dtest=com.acme.CalcSpec#a");
  });
});
