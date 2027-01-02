import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { detectRunTargets, goFuzzConfig, jsNamePattern, targetConfig, type RunTarget } from "./targets";
import { testConfigFor } from "./context";

const cfg = (over: Partial<RunConfig> & { id: string; kind: string }): RunConfig => ({
  name: over.id,
  command: over.kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: true,
  debugAdapter: null,
  ...over,
});

const pick = (ts: ReturnType<typeof detectRunTargets>) => ts.map((t) => [t.line, t.kind, t.path.join("/")]);

describe("detectRunTargets", () => {
  it("rust: main, #[test] fns with module path, test modules", () => {
    const src = [
      "fn main() {}", // 0
      "#[cfg(test)]",
      "mod tests {", // 2
      "    use super::*;",
      "    #[test]",
      '    fn adds() { let s = "}"; }', // 5
      "    #[tokio::test]",
      "    #[ignore]",
      "    async fn async_one() {}", // 8
      "    fn helper() {}",
      "}",
      "fn after() {}",
    ].join("\n");
    expect(pick(detectRunTargets(src, "src/main.rs"))).toEqual([
      [0, "main", ""],
      [2, "suite", "tests"],
      [5, "test", "tests/adds"],
      [8, "test", "tests/async_one"],
    ]);
    expect(pick(detectRunTargets("#[test]\nfn x() {}", "crates/a/src/foo/bar.rs"))).toEqual([[1, "test", "foo/bar/x"]]);
    expect(detectRunTargets("fn main() {}", "src/lib.rs")).toEqual([]);
    // Cargo's multi-file binaries and examples at a package root (`""`); their other files are modules.
    const at = (path: string, roots = [""]) => pick(detectRunTargets("fn main() {}", path, false, false, roots));
    expect(at("src/bin/tool/main.rs")).toEqual([[0, "main", ""]]);
    expect(at("examples/demo/main.rs")).toEqual([[0, "main", ""]]);
    expect(at("examples/demo/main.rs", [])).toEqual([]);
    expect(at("examples/demo/util.rs")).toEqual([]);
    expect(at("src/examples/demo/main.rs")).toEqual([]);
  });

  it("rust: an async runtime's main is a program, not a test", () => {
    const at = (attr: string, path = "src/main.rs") =>
      pick(detectRunTargets(`${attr}\nasync fn main() {}\nfn next() {}`, path));
    for (const attr of ["#[tokio::main]", '#[tokio::main(flavor = "current_thread")]', "#[async_std::main]"])
      expect(at(attr)).toEqual([[1, "main", ""]]);
    expect(at("#[actix_rt::main]", "src/bin/tool.rs")).toEqual([[1, "main", ""]]);
    expect(at("#[tokio::main]", "src/lib.rs")).toEqual([]);
    expect(at("#[rstest::fixture]")).toEqual([[1, "main", ""]]);
  });

  it("rust: test attributes of the runtimes and test crates", () => {
    const attrs = [
      "#[tokio::test]",
      '#[tokio::test(flavor = "multi_thread")]',
      "#[::core::prelude::v1::test]",
      "#[rstest]",
      "#[rstest::rstest]",
      '#[test_case(1, 2; "adds")]',
      "#[test_case::test_case(1)]",
    ];
    for (const attr of attrs)
      expect(pick(detectRunTargets(`${attr}\nfn x() {}`, "src/lib.rs"))).toEqual([[1, "test", "x"]]);
  });

  it("rust: attributes that span lines", () => {
    const src = [
      "#[tokio::main(", // 0
      '    flavor = "current_thread"',
      ")]",
      "async fn main() {}", // 3
      "#[cfg(test)]",
      "#[allow(",
      "    dead_code,",
      ")]",
      "mod checks {", // 8
      "    #[tokio::test(",
      '        flavor = "multi_thread",',
      "        worker_threads = 4",
      "    )]",
      "    async fn a() {}", // 13
      "    #[rstest]",
      "    #[case(",
      "        // ünïcode ]",
      "        Point { x: 1 },",
      "",
      "        [[1, 2], [3, 4]],",
      "    )] #[ignore]",
      "    fn b(#[case] p: Point, #[case] v: [[u8; 2]; 2]) {}", // 21
      "    #[test]",
      "    #[should_panic(",
      '        expected = "no"',
      "    )] fn c() {}", // 25
      "    #[allow(",
      "        dead_code",
      "    )]",
      "    fn helper() {}",
      "    #[test]",
      "    const N: [u8; 2] = [",
      "        1, 2",
      "    ];",
      "    fn not_a_test() {}",
      "}",
    ].join("\n");
    expect(pick(detectRunTargets(src, "src/main.rs"))).toEqual([
      [3, "main", ""],
      [8, "suite", "checks"],
      [13, "test", "checks/a"],
      [21, "test", "checks/b"],
      [25, "test", "checks/c"],
    ]);
  });

  it("rust: only the function the attribute marks is a test", () => {
    for (const src of [
      "#[test]\n#[allow(\n    dead_code\n)] const N: u8 = 1;\nfn helper() {}",
      "#[test] const N: u8 = 1;\nfn helper() {}",
      "#[tokio::test(\nstruct Foo;\nfn helper() {}",
      'm! { ($name:ident) => {\n#[test]\n#[ignore = "see https://a.dev/1"]\nfn $name() {}\n}}\nfn helper() {}',
    ])
      expect(detectRunTargets(src, "src/lib.rs"), src).toEqual([]);
  });

  it("rust: raw strings in attributes", () => {
    const src = '#[rstest]\n#[case(r#"a "b"#, &["b"])]\nfn a() {}';
    expect(pick(detectRunTargets(src, "src/lib.rs"))).toEqual([[2, "test", "a"]]);
  });

  it("rust: an attribute left unclosed doesn't hide the tests below", () => {
    const src = "#[allow(\nfn a() {}\n#[derive(\n#[test]\nfn b() {}\n#[path(\nmod tests {\n#[test]\nfn c() {}\n}";
    expect(pick(detectRunTargets(src, "src/lib.rs"))).toEqual([
      [4, "test", "b"],
      [6, "suite", "tests"],
      [8, "test", "tests/c"],
    ]);
  });

  it("rust: benchmarks, and modules that hold nothing else", () => {
    const src = [
      "#[bench]", // 0
      "fn top(b: &mut Bencher) {}",
      "#[cfg(test)]",
      "mod benches {", // 3
      "    #[inline(never)]",
      "    #[bench]",
      "    pub fn sum(b: &mut Bencher) {}", // 6
      "}",
      "mod tests {", // 8
      "    #[bench] fn mixed(b: &mut Bencher) {}",
      "    #[test]",
      "    fn works() {}", // 11
      "    fn helper() {}",
      "}",
      "// #[bench]",
      "fn plain(b: &mut Bencher) {}",
      "#[bench]",
      "const N: u32 = 1;",
      "fn after() {}",
      "#[benchmark]",
      "fn other() {}",
      "#[divan::bench]",
      "fn divan() {}",
    ].join("\n");
    expect(
      detectRunTargets(src, "src/parse.rs").map((t) => [t.line, t.kind, t.path.join("::"), t.bench ?? false]),
    ).toEqual([
      [1, "test", "parse::top", true],
      [3, "suite", "parse::benches", true],
      [6, "test", "parse::benches::sum", true],
      [8, "suite", "parse::tests", false],
      [9, "test", "parse::tests::mixed", true],
      [11, "test", "parse::tests::works", false],
    ]);
  });
  it("rust: attributes on the line of the item they mark", () => {
    const src = [
      "#[tokio::main] async fn main() {}", // 0
      "mod plain {",
      "    #[test] fn a() {}", // 2
      "}",
      "#[cfg(test)] mod checks {", // 4
      "    #[test] #[ignore] pub fn b() {}", // 5
      "    #[rstest] #[case([1, 2])] fn c(#[case] v: [u8; 2]) {}", // 6
      "    #[inline] fn helper() {}",
      "    #[test] /* slow */",
      "    fn d() {}", // 9
      "    #[rstest]",
      '    #[case("](http://x)")]',
      "    fn e(#[case] s: &str) {}", // 12
      "}",
    ].join("\n");
    expect(pick(detectRunTargets(src, "src/main.rs"))).toEqual([
      [0, "main", ""],
      [2, "test", "plain/a"],
      [4, "suite", "checks"],
      [5, "test", "checks/b"],
      [6, "test", "checks/c"],
      [9, "test", "checks/d"],
      [12, "test", "checks/e"],
    ]);
  });

  it("js/ts: describe chains and test names", () => {
    const src = [
      "describe('math', () => {",
      "  it('adds', () => {});",
      '  describe("nested", () => {',
      "    test.each([[1]])('n=%i', () => {});",
      "  });",
      "  test.skip(`subs`, () => {});",
      "});",
      "const item = items.find((x) => x);",
      "test('top', () => {});",
    ].join("\n");
    const ts = detectRunTargets(src, "src/math.test.ts");
    expect(pick(ts)).toEqual([
      [0, "suite", "math"],
      [1, "test", "math/adds"],
      [2, "suite", "math/nested"],
      [3, "test", "math/nested/n=%i"],
      [5, "test", "math/subs"],
      [8, "test", "top"],
    ]);
    expect(ts[3]!.parameterized).toBe(true);
    expect(jsNamePattern(ts[1]!)).toBe("^math adds$");
    expect(jsNamePattern(ts[3]!)).toBe("^math nested n=.*$");
    expect(jsNamePattern(ts[0]!)).toBe("^math");
    expect(detectRunTargets("test('x', () => {})", "src/math.ts")).toEqual([]);
  });

  it("python: test functions, Test classes, __main__", () => {
    const src = [
      "class TestCalc:",
      "    def test_add(self):",
      "        pass",
      "def test_top():",
      "    pass",
      "class Helper:",
      "    def test_no(self): pass",
      'if __name__ == "__main__":',
    ].join("\n");
    expect(pick(detectRunTargets(src, "tests/test_calc.py"))).toEqual([
      [0, "suite", "TestCalc"],
      [1, "test", "TestCalc/test_add"],
      [3, "test", "test_top"],
      [7, "main", ""],
    ]);
  });

  it("python: unittest TestCase subclasses in tests.py (Django's default test module)", () => {
    const src = [
      "from django.test import TestCase",
      "class QuestionTests(TestCase):",
      "    def test_recent(self):",
      "        pass",
      "class Helper(Mixin):",
      "    def test_no(self): pass",
    ].join("\n");
    expect(pick(detectRunTargets(src, "polls/tests.py"))).toEqual([
      [1, "suite", "QuestionTests"],
      [2, "test", "QuestionTests/test_recent"],
    ]);
    expect(pick(detectRunTargets(src, "polls/models.py"))).toEqual([
      [1, "suite", "QuestionTests"],
      [2, "test", "QuestionTests/test_recent"],
    ]);
  });

  it("python: keeps methods in a multiline TestCase declaration", () => {
    const src = "class MathChecks(\n    unittest.TestCase,\n):\n    def test_add(self): pass";
    const targets = detectRunTargets(src, "checks.py");
    expect(pick(targets)).toEqual([
      [0, "suite", "MathChecks"],
      [3, "test", "MathChecks/test_add"],
    ]);
    expect(targets.every((t) => t.unittest)).toBe(true);
  });

  it("python: classes that extend a TestCase subclass of the same file", () => {
    const src = [
      "class ApiCase(unittest.TestCase):",
      "    def login(self): pass",
      "class OrderChecks(Mixin, ApiCase):",
      "    def test_create(self): pass",
      "class PaidOrderChecks(",
      "    OrderChecks,  # inherits test_create",
      "    metaclass=ABCMeta,",
      "):",
      "    pass",
      "class TestRefund(ApiCase):",
      "    def __init__(self, *args): super().__init__(*args)",
      "    def test_refund(self): pass",
    ].join("\n");
    const targets = detectRunTargets(src, "tests/orders.py");
    expect(pick(targets)).toEqual([
      [0, "suite", "ApiCase"],
      [2, "suite", "OrderChecks"],
      [3, "test", "OrderChecks/test_create"],
      [4, "suite", "PaidOrderChecks"],
      [9, "suite", "TestRefund"],
      [11, "test", "TestRefund/test_refund"],
    ]);
    expect(targets.every((t) => t.unittest)).toBe(true);
  });

  it("python: resolves a nested TestCase subclass by its scope", () => {
    const src = [
      "class TestOrders:",
      "    class Base(TestCase):",
      "        def test_base(self): pass",
      "    class Paid(Base): pass",
      "class Refunds(TestOrders.Base): pass",
      "class Unrelated(Base):",
      "    def test_no(self): pass",
    ].join("\n");
    expect(pick(detectRunTargets(src, "tests/orders.py"))).toEqual([
      [0, "suite", "TestOrders"],
      [1, "suite", "TestOrders/Base"],
      [2, "test", "TestOrders/Base/test_base"],
      [3, "suite", "TestOrders/Paid"],
      [4, "suite", "Refunds"],
    ]);
  });

  it("python: a base that only mentions a TestCase subclass is not one", () => {
    const src = [
      '"""',
      "class Documented(TestCase): pass",
      '"""',
      "class ApiCase(TestCase): pass",
      "class A(other.ApiCase):",
      "    def test_no(self): pass",
      "class B(Generic[ApiCase]):",
      "    def test_no(self): pass",
      "class E(Generic[K, ApiCase, V], make(a, ApiCase, b)):",
      "    def test_no(self): pass",
      "class C(ApiCaseFactory, case=ApiCase):",
      "    def test_no(self): pass",
      "class D(Documented):",
      "    def test_no(self): pass",
    ].join("\n");
    expect(pick(detectRunTargets(src, "tests/api.py"))).toEqual([[3, "suite", "ApiCase"]]);
  });

  it("python: a base refers to the latest class of that name in the closest scope", () => {
    const src = [
      "class ApiCase(TestCase): pass",
      "class TestOrders:",
      "    class ApiCase: pass",
      "    class Paid(ApiCase):",
      "        def test_no(self): pass",
      "    def test_order(self): pass",
      "class Refunds(Generic[K, V], ApiCase): pass",
      "class ApiCase: pass",
      "class Late(ApiCase):",
      "    def test_no(self): pass",
    ].join("\n");
    expect(pick(detectRunTargets(src, "tests/api.py"))).toEqual([
      [0, "suite", "ApiCase"],
      [1, "suite", "TestOrders"],
      [5, "test", "TestOrders/test_order"],
      [6, "suite", "Refunds"],
    ]);
  });

  it("python: ignores local tests inside a multiline function declaration", () => {
    const src = "def main(\n    number=1,\n):\n    def test_local(): return number";
    expect(detectRunTargets(src, "test_script.py")).toEqual([]);
  });

  it("python: triple quotes in a comment do not hide tests", () => {
    const src = '# """Example\ndef test_add(): pass';
    expect(pick(detectRunTargets(src, "test_real.py"))).toEqual([[1, "test", "test_add"]]);
  });

  it("python: non-ASCII identifiers", () => {
    const src = [
      "class Test用户(unittest.TestCase):",
      "    def test_登录(self): pass",
      "class 订单Tests(TestCase):",
      "    async def test_支付(self): pass",
      "def test_中文():",
      "    pass",
      "def 辅助():",
      "    def test_local(): pass",
      "class Données:",
      "    def test_no(self): pass",
    ].join("\n");
    const targets = detectRunTargets(src, "tests/test_用户.py");
    expect(pick(targets)).toEqual([
      [0, "suite", "Test用户"],
      [1, "test", "Test用户/test_登录"],
      [2, "suite", "订单Tests"],
      [3, "test", "订单Tests/test_支付"],
      [4, "test", "test_中文"],
    ]);
    expect(targets.slice(0, 4).every((t) => t.unittest)).toBe(true);
    const multiline = detectRunTargets(
      "class Test用户(\n    unittest.TestCase,\n):\n    def test_登录(self): pass",
      "t.py",
    );
    expect(pick(multiline)).toEqual([
      [0, "suite", "Test用户"],
      [3, "test", "Test用户/test_登录"],
    ]);
    expect(multiline.every((t) => t.unittest)).toBe(true);
  });

  it("python: ignores examples in strings, local functions and classes without tests", () => {
    const src = [
      '"""',
      "def test_example(): pass",
      '"""',
      "import pytest",
      "# def test_commented(): pass",
      "def main():",
      "    def test_local(): pass",
      "class TestData:",
      "    pass",
      "class TestClient:",
      "    def test_connection(self): pass",
      "    def __init__(self, url): pass",
    ].join("\n");
    expect(detectRunTargets(src, "test_script.py")).toEqual([]);
  });

  it("python: keeps declarations, main guards and doctests", () => {
    expect(pick(detectRunTargets("def test_add():\n    assert 1 + 1 == 2\n", "test_calc.py"))).toEqual([
      [0, "test", "test_add"],
    ]);
    const cls = ["class TestMath:", "    def test_sum(self):", "        pass"].join("\n");
    expect(pick(detectRunTargets(cls, "test_math.py"))).toEqual([
      [0, "suite", "TestMath"],
      [1, "test", "TestMath/test_sum"],
    ]);
    expect(pick(detectRunTargets('if __name__ == "__main__":\n    main()\n', "app.py"))).toEqual([[0, "main", ""]]);
    expect(
      detectRunTargets('"""\n>>> 1 + 1\n2\n"""\n', "calc.py").map((t) => [t.line, t.kind, t.name, t.doctest]),
    ).toEqual([[0, "suite", "calc", true]]);
    const fnDoc = [
      "def add(a, b):",
      '    """Return the sum.',
      "",
      "    >>> add(1, 2)",
      "    3",
      '    """',
      "    return a + b",
    ].join("\n");
    expect(detectRunTargets(fnDoc, "calc.py").map((t) => [t.line, t.kind, t.name, t.doctest])).toEqual([
      [0, "test", "add", true],
    ]);
  });

  it("python: a declaration in a string alone is not a target", () => {
    const src = ['"""', "def test_in_string(): pass", '"""', "x = 1"].join("\n");
    expect(detectRunTargets(src, "app.py")).toEqual([]);
  });

  it("go and jvm", () => {
    expect(
      pick(detectRunTargets("package x\n\nfunc TestAdd(t *testing.T) {}\nfunc helper() {}", "pkg/add_test.go")),
    ).toEqual([[2, "test", "TestAdd"]]);
    expect(pick(detectRunTargets("package main\nfunc main() {}", "cmd/app/main.go"))).toEqual([[1, "main", ""]]);
    // Subtests: literal names, map-keyed tables; a one-line test has none.
    const go = [
      "package x",
      "func TestOne(t *testing.T) {}",
      "func TestMap(t *testing.T) {",
      "\tcases := map[string]struct{ in int }{",
      '\t\t"small n": {in: 1},',
      "\t}",
      "\tfor name, tc := range cases {",
      "\t\tt.Run(name, func(t *testing.T) { _ = tc })",
      "\t}",
      '\tt.Run("a\\"b", nil)',
      "}",
    ].join("\n");
    expect(pick(detectRunTargets(go, "x_test.go"))).toEqual([
      [1, "test", "TestOne"],
      [2, "test", "TestMap"],
      [4, "test", "TestMap/small_n"],
      [9, "test", 'TestMap/a"b'],
    ]);
    const kt = ["class CalcTest {", "  @Test", "  fun `adds numbers`() {}", "  @Test fun subs() {}", "}"].join("\n");
    expect(pick(detectRunTargets(kt, "src/test/kotlin/CalcTest.kt"))).toEqual([
      [0, "suite", "CalcTest"],
      [2, "test", "CalcTest/adds numbers"],
      [3, "test", "CalcTest/subs"],
    ]);
  });
});

describe("targetConfig", () => {
  const configs = [
    cfg({ id: "cargo:test", kind: "cargo", args: ["test"] }),
    cfg({ id: "npm:test", kind: "npm", command: "pnpm", args: ["run", "test"] }),
    cfg({ id: "pytest", kind: "pytest", command: "pytest", args: [] }),
    cfg({ id: "go:test", kind: "go", command: "go", args: ["test", "./..."] }),
    cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"] }),
  ];
  const first = (src: string, rel: string, i = 0) =>
    targetConfig(detectRunTargets(src, rel).filter((t) => t.kind !== "suite")[i]!, rel, configs)!;

  it("runs Rust benchmarks with cargo bench, in the packages and features of the test configuration", () => {
    const bench = "#[bench]\nfn sum(b: &mut Bencher) {}";
    const run = (args: string[], rel: string, src = bench) => {
      const cargo = [cfg({ id: "cargo:test", kind: "cargo", args, debugAdapter: "codelldb" })];
      return targetConfig(detectRunTargets(src, rel)[0]!, rel, cargo)!;
    };
    expect(run(["test"], "src/lib.rs")).toMatchObject({
      name: "sum",
      args: ["bench", "--", "sum", "--exact"],
      isTest: true,
      debugAdapter: null,
    });
    expect(run(["test"], "src/lib.rs", `mod tests {\n${bench}\n}`).args).toEqual(["bench", "--", "tests::"]);
    expect(run(["test", "-p", "app"], "benches/parse.rs").args).toEqual([
      "bench",
      "-p",
      "app",
      "--bench",
      "parse",
      "--",
      "sum",
      "--exact",
    ]);
    expect(run(["test"], "crates/app/benches/parse.rs").args).toEqual([
      "bench",
      "--bench",
      "parse",
      "--",
      "sum",
      "--exact",
    ]);
    // A module of the library, not a bench target.
    expect(run(["test"], "src/benches/parse.rs").args).toEqual(["bench", "--", "benches::parse::sum", "--exact"]);
    // A saved run of the test isn't taken for the benchmark's.
    expect(run(["test"], "src/lib.rs").id).not.toBe(run(["test"], "src/lib.rs", bench.replace("bench", "test")).id);
    expect(run(["test", "--workspace"], "tests/api.rs").args).toEqual([
      "bench",
      "--workspace",
      "--test",
      "api",
      "--",
      "sum",
      "--exact",
    ]);
    expect(
      run(
        ["+nightly", "nextest", "run", "--release", "--features=a b", "-j", "2", "name", "--", "--nocapture"],
        "src/lib.rs",
      ).args,
    ).toEqual(["+nightly", "bench", "--features=a b", "--", "sum", "--exact"]);
    expect(
      run(["test", "--lib", "--target", "wasm32-wasip1", "--offline", "--no-fail-fast"], "src/lib.rs").args,
    ).toEqual(["bench", "--lib", "--target", "wasm32-wasip1", "--offline", "--", "sum", "--exact"]);
  });
  it("derives per-framework filters", () => {
    expect(first("mod tests {\n#[test]\nfn adds() {}\n}", "src/lib.rs").args).toEqual([
      "test",
      "--",
      "tests::adds",
      "--exact",
    ]);
    expect(first("#[test]\nfn it_works() {}", "tests/api.rs").args).toEqual([
      "test",
      "--test",
      "api",
      "--",
      "it_works",
      "--exact",
    ]);
    expect(first("describe('m', () => {\n  it('adds', () => {});\n});", "src/a.test.ts").args).toEqual([
      "run",
      "test",
      "src/a.test.ts",
      "-t",
      "^m (?:> )?adds$",
    ]);
    expect(first("class TestC:\n    def test_a(self): pass", "tests/test_c.py").args).toEqual([
      "tests/test_c.py::TestC::test_a",
    ]);
    // pytest also collects TestCase subclasses.
    expect(first("class QTests(TestCase):\n    def test_a(self): pass", "app/test_q.py").args).toEqual([
      "app/test_q.py::QTests::test_a",
    ]);
    const django = [cfg({ id: "django:test", kind: "django-test", command: "python3", args: ["manage.py", "test"] })];
    const test = detectRunTargets("class QTests(TestCase):\n    def test_a(self): pass", "polls/tests.py")[1]!;
    expect(targetConfig(test, "polls/tests.py", django)!.args).toEqual([
      "manage.py",
      "test",
      "polls.tests.QTests.test_a",
    ]);
    // A module-level function or a plain class: unittest's loader would call it, so no Django run.
    const fn = detectRunTargets("def test_top():\n    pass", "polls/tests.py")[0]!;
    expect(targetConfig(fn, "polls/tests.py", django)).toBeNull();
    // Relative to the working directory, where manage.py is.
    const nested = [{ ...django[0]!, cwd: "backend" }];
    expect(targetConfig(test, "backend/polls/tests/test_q.py", nested)!.args).toEqual([
      "manage.py",
      "test",
      "polls.tests.test_q.QTests.test_a",
    ]);
    expect(first("func TestAdd(t *testing.T) {}", "pkg/add_test.go").args).toEqual([
      "test",
      "./pkg",
      "-run",
      "^TestAdd$",
    ]);
    expect(first("class FooTest {\n  @Test\n  void bar() {}\n}", "src/test/java/FooTest.java").args).toEqual([
      "test",
      "--tests",
      "FooTest.bar",
    ]);
  });

  it("names configs after the target and keeps ids stable", () => {
    const c = first("mod tests {\n#[test]\nfn adds() {}\n}", "src/lib.rs");
    expect(c.name).toBe("adds");
    expect(c.id).toBe("context:target:cargo:test:src/lib.rs:tests/adds");
  });
});

describe("Go test targets", () => {
  it("detects benchmark, fuzz and example functions and runs a benchmark without tests", () => {
    const text =
      "package main\nfunc main() {}\nfunc BenchmarkWork(b *testing.B) {}\nfunc FuzzInput(f *testing.F) {}\nfunc Example() {}\n// func TestComment(t *testing.T) {}";
    const targets = detectRunTargets(text, "work_test.go");
    expect(targets.map((t) => t.name)).toEqual(["main", "BenchmarkWork", "FuzzInput", "Example"]);
    const base = cfg({ id: "go:test", kind: "go", args: ["test", "-tags", "demo", "./...", "-args", "-test.short"] });
    const config = targetConfig(targets[1]!, "work_test.go", [base], text)!;
    expect(config.args).toEqual([
      "test",
      "-tags",
      "demo",
      ".",
      "-run",
      "^$",
      "-bench",
      "^BenchmarkWork$",
      "-args",
      "-test.short",
    ]);
  });
  describe("testify suites", () => {
    const names = (lines: string[], path = "cart_test.go") =>
      detectRunTargets(["package cart", ...lines].join("\n"), path).map((t) => [t.line, t.name]);
    const imports = 'import ("testing"; "github.com/stretchr/testify/suite")';

    it("detects the methods of a suite and their subtests, and runs one under the suite's function", () => {
      const lines = [
        "import (",
        '\t"testing"',
        '\t"github.com/stretchr/testify/suite"',
        ")",
        "type CartSuite struct{ suite.Suite }",
        "func (s *CartSuite) SetupTest() {}",
        "func (s *CartSuite) TestAdd() {",
        '\ts.Run("two items", func() {',
        '\t\ts.Run("same", func() {})',
        "\t})",
        "}",
        "func (s *CartSuite) TestTable() {",
        '\tfor _, tt := range []struct{ name string }{{name: "empty cart"}} {',
        "\t\ts.Run(tt.name, func() {})",
        "\t}",
        "}",
        "func TestCart(t *testing.T) { suite.Run(t, new(CartSuite)) }",
      ];
      expect(names(lines)).toEqual([
        [7, "TestCart/TestAdd"],
        [8, "TestCart/TestAdd/two_items"],
        [9, "TestCart/TestAdd/two_items/same"],
        [12, "TestCart/TestTable"],
        [13, "TestCart/TestTable/empty_cart"],
        [17, "TestCart"],
      ]);
      expect(names(lines, "cart.go")).toEqual([]);
      const target = detectRunTargets(["package cart", ...lines].join("\n"), "cart_test.go")[0]!;
      const base = cfg({ id: "go:test", kind: "go", args: ["test", "./..."] });
      expect(targetConfig(target, "cart_test.go", [base])!.args).toEqual(["test", ".", "-run", "^TestCart$/^TestAdd$"]);
    });

    it.each([
      ["a composite literal", "suite.Run(t, &S{n: 1})"],
      ["a variable", "s := &S{}; s.n = 2; suite.Run(t, s)"],
      ["the address of a variable", "s := S{n: 1}; suite.Run(t, &s)"],
      ["a declared variable", "var s S; suite.Run(t, &s)"],
      ["an initialized variable", "var s = new(S); suite.Run(t, s)"],
      ["a generic suite", "suite.Run(t, new(S[int]))"],
    ])("finds the suite passed as %s", (_, run) => {
      expect(names([imports, "func (s *S) TestA() {}", `func TestS(t *testing.T) { ${run} }`])).toEqual([
        [2, "TestS/TestA"],
        [3, "TestS"],
      ]);
    });

    it("reads receivers without a name, by value and with type parameters", () => {
      const lines = ["func (*S) TestA() {}", "func (S) TestB() {}", "func (suite *S[T]) TestC() {}"];
      expect(names([imports, ...lines, "func TestS(t *testing.T) { suite.Run(t, new(S)) }"])).toEqual([
        [2, "TestS/TestA"],
        [3, "TestS/TestB"],
        [4, "TestS/TestC"],
        [5, "TestS"],
      ]);
    });

    it("follows an import alias and a suite run inside a subtest", () => {
      expect(
        names([
          'import (tst "testing"; ts "github.com/stretchr/testify/suite")',
          "func (s *S) TestA() {}",
          'func TestS(t *tst.T) { s := new(S); t.Run("in memory", func(t *tst.T) { ts.Run(t, s) }) }',
        ]),
      ).toEqual([
        [2, "TestS/in_memory/TestA"],
        [3, "TestS"],
        [3, "TestS/in_memory"],
      ]);
    });

    it("leaves out the methods of a suite that several tests run", () => {
      const method = "func (s *S) TestA() {}";
      const twice = ["Memory", "Postgres"].map((n) => `func Test${n}(t *testing.T) { suite.Run(t, &S{}) }`);
      expect(names([imports, method, ...twice])).toEqual([
        [3, "TestMemory"],
        [4, "TestPostgres"],
      ]);
      const only = (body: string) =>
        expect(names([imports, method, `func TestS(t *testing.T) { ${body} }`])).toEqual([[3, "TestS"]]);
      only("for _, db := range dbs { suite.Run(t, &S{db: db}) }");
      only("for _, n := range []int{1, 2} { suite.Run(t, &S{n: n}) }");
      only("suite.Run(t, new(S)); t.Run(name(), func(t *testing.T) { suite.Run(t, new(S)) })");
      // A loop that ended before the run doesn't repeat it.
      const after = "for _, n := range []int{1, 2} { use(n) }; if ok { suite.Run(t, new(S)) }";
      expect(names([imports, method, `func TestS(t *testing.T) { ${after} }`])).toEqual([
        [2, "TestS/TestA"],
        [3, "TestS"],
      ]);
    });

    it("keeps the names of a suite that several tests run from the next suite", () => {
      expect(
        names([
          imports,
          "func (a *A) TestGet() {}",
          "func (b *B) TestGet() {}",
          "func TestAll(t *testing.T) { suite.Run(t, new(A)); suite.Run(t, new(B)) }",
          "func TestOther(t *testing.T) { suite.Run(t, new(A)) }",
        ]),
      ).toEqual([
        [4, "TestAll"],
        [5, "TestOther"],
      ]);
    });

    it("doesn't guess the suite of a multiple assignment", () => {
      expect(
        names([
          imports,
          "func (a *A) TestA() {}",
          "func TestS(t *testing.T) { a, b := new(A), new(B); _ = a; suite.Run(t, b) }",
        ]),
      ).toEqual([[3, "TestS"]]);
    });

    it("gives a method name two suites of one function share to the suite that runs first", () => {
      expect(
        names([
          imports,
          "func (b *B) TestGet() {}",
          "func (b *B) TestPut() {}",
          "func (a *A) TestGet() {}",
          "func TestAll(t *testing.T) { suite.Run(t, new(A)); suite.Run(t, new(B)) }",
        ]),
      ).toEqual([
        [3, "TestAll/TestPut"],
        [4, "TestAll/TestGet"],
        [5, "TestAll"],
      ]);
    });

    it("doesn't take a wrapped callback of t.Run for one of a suite", () => {
      const wrapped = 't.Run("group", with(func() { t.Run("a", func(t *testing.T) {}) }))';
      expect(names([imports, `func TestX(t *testing.T) { ${wrapped} }`])).toEqual([
        [2, "TestX"],
        [2, "TestX/group"],
      ]);
    });

    it("leaves out methods no function here runs, other methods and other packages' Run", () => {
      const run = "func TestS(t *testing.T) { suite.Run(t, new(S)) }";
      expect(names([imports, "func (o *Other) TestA() {}", run])).toEqual([[3, "TestS"]]);
      expect(names([imports, "func (s *S) TestA(n int) {}", "func (s *S) TestB() error {}", run])).toEqual([
        [4, "TestS"],
      ]);
      expect(names([imports, "func (s *S) helper() {}", "// func (s *S) TestOld() {}", run])).toEqual([[4, "TestS"]]);
      expect(names(['import ("testing"; "example.com/suite")', "func (s *S) TestA() {}", run])).toEqual([[3, "TestS"]]);
      expect(names([imports, "func (s *S) TestA() {}", "func TestS(t *testing.T) { suite.Run(t, newS()) }"])).toEqual([
        [3, "TestS"],
      ]);
    });
  });
  describe("Run with Fuzzing", () => {
    const text = [
      "package parse",
      "func TestParse(t *testing.T) {}",
      "func BenchmarkParse(b *testing.B) {}",
      "func FuzzParse(f *testing.F) {",
      ' f.Add("x")',
      " f.Fuzz(func(t *testing.T, s string) {})",
      "}",
      "func ExampleParse() {}",
    ].join("\n");
    const base = cfg({ id: "go:test", kind: "go", args: ["test", "-tags", "demo", "./...", "-args", "-test.short"] });
    const fuzzOf = (rel: string, name: string, configs = [base]) => {
      const target = detectRunTargets(text, rel).find((t) => t.name === name)!;
      const config = targetConfig(target, rel, configs, text)!;
      return goFuzzConfig(config, target);
    };

    it("adds -fuzz with the -run pattern of a Fuzz function", () => {
      const config = fuzzOf("parse/parse_test.go", "FuzzParse")!;
      expect(config.args).toEqual([
        "test",
        "-tags",
        "demo",
        "./parse",
        "-run",
        "^FuzzParse$",
        "-fuzz",
        "^FuzzParse$",
        "-args",
        "-test.short",
      ]);
      // A temporary configuration of its own, beside the plain run of the fuzz target.
      expect(config.id).not.toBe(
        targetConfig(detectRunTargets(text, "parse/parse_test.go")[2]!, "parse/parse_test.go", [base], text)!.id,
      );
      expect(config.name).toBe("FuzzParse (fuzzing)");
    });

    it("runs a fuzz target at the module root and in nested package directories", () => {
      expect(fuzzOf("parse_test.go", "FuzzParse")!.args.slice(3, 4)).toEqual(["."]);
      expect(fuzzOf("internal/text/parse/parse_test.go", "FuzzParse")!.args.slice(3, 4)).toEqual([
        "./internal/text/parse",
      ]);
    });

    it("is offered for Fuzz functions only", () => {
      for (const name of ["TestParse", "BenchmarkParse", "ExampleParse"])
        expect(fuzzOf("parse/parse_test.go", name)).toBeNull();
      const npm = cfg({ id: "npm:test", kind: "npm", command: "npm", args: ["run", "test"] });
      const js: RunTarget = { line: 0, kind: "test", name: "Fuzz it", path: ["Fuzz it"] };
      expect(goFuzzConfig(targetConfig(js, "src/a.test.ts", [npm])!, js)).toBeNull();
    });

    it("escapes the name and replaces a saved selection", () => {
      const saved = cfg({
        id: "go:saved",
        kind: "go",
        args: ["test", "-fuzz=Old", "-run", "Old", "-bench", ".", "./parse", "-fuzztime", "30s"],
      });
      const target: RunTarget = { line: 0, kind: "test", name: "Fuzz.Δ+", path: ["Fuzz.Δ+"] };
      expect(goFuzzConfig(saved, target)!.args).toEqual([
        "test",
        "-fuzztime",
        "30s",
        "./parse",
        "-run",
        "^Fuzz\\.Δ\\+$",
        "-fuzz",
        "^Fuzz\\.Δ\\+$",
      ]);
    });

    it("needs exactly one package: -fuzz cannot match across packages", () => {
      const target: RunTarget = { line: 0, kind: "test", name: "FuzzParse", path: ["FuzzParse"] };
      const go = (args: string[]) => cfg({ id: "go:x", kind: "go", args });
      expect(goFuzzConfig(go(["test", "./..."]), target)).toBeNull();
      expect(goFuzzConfig(go(["test", "./a", "./b"]), target)).toBeNull();
      expect(goFuzzConfig(go(["run", "."]), target)).toBeNull();
      expect(goFuzzConfig(go(["test", "./a"]), target)).not.toBeNull();
    });

    it("keeps a Go Test configuration's form in step", () => {
      const typed = cfg({
        id: "go:typed",
        kind: "go",
        args: ["test", "-tags", "demo", "."],
        params: { goKind: "test", scope: "package", target: ".", toolArgs: "-tags demo" },
      });
      const config = fuzzOf("parse/parse_test.go", "FuzzParse", [typed])!;
      expect(config.params).toMatchObject({ pattern: "^FuzzParse$", toolArgs: "-tags demo -fuzz '^FuzzParse$'" });
    });
  });
  it("uses the module and overrides a saved filter before binary arguments", () => {
    const base = cfg({
      id: "go:typed",
      kind: "go",
      cwd: "runtime",
      args: [
        "test",
        "-tags",
        "demo",
        "-run",
        "Old",
        ".",
        "-args",
        "-test.run=Old",
        "-test.bench",
        "OldBench",
        "-test.short",
      ],
      params: {
        goKind: "test",
        module: "app",
        scope: "package",
        target: ".",
        pattern: "Old",
        programArgs: "-test.run=Old -test.bench OldBench -test.short",
      },
    });
    const text = 'package calc\nfunc TestNew(t *testing.T) {\n t.Run("child case", func(t *testing.T) {})\n}';
    const targets = detectRunTargets(text, "app/calc_test.go");
    const config = targetConfig(targets[1]!, "app/calc_test.go", [base], text, base)!;
    expect(config.args).toEqual([
      "test",
      "-tags",
      "demo",
      ".",
      "-run",
      "^TestNew$/^child_case$",
      "-args",
      "-test.short",
    ]);
    expect(config.params).toMatchObject({
      module: "app",
      scope: "directory",
      target: ".",
      pattern: "^TestNew$/^child_case$",
      programArgs: "-test.short",
    });
  });
});

describe("php (PHPUnit)", () => {
  const src = [
    "<?php", // 0
    "namespace App\\Tests;",
    "use PHPUnit\\Framework\\TestCase;",
    "final class CalcTest extends TestCase", // 3
    "{",
    "    public function testAdd(): void {}", // 5
    "    #[Test]",
    "    public function subtracts(): void {}", // 7
    "    /** @test */",
    "    public function multiplies(): void {}", // 9
    "    public function helper(): void {}",
    "    private function testHidden(): void {}",
    "}",
    "class Helper {}",
    "    public function testNotInTestClass() {}",
  ].join("\n");

  it("finds test classes and test methods", () => {
    expect(pick(detectRunTargets(src, "tests/CalcTest.php"))).toEqual([
      [3, "suite", "CalcTest"],
      [5, "test", "CalcTest/testAdd"],
      [7, "test", "CalcTest/subtracts"],
      [9, "test", "CalcTest/multiplies"],
    ]);
  });

  it("ignores files that are not tests", () => {
    expect(detectRunTargets(src, "src/Calc.php")).toEqual([]);
  });

  it("keeps test markers on final public methods and off the following helpers", () => {
    const source = [
      "<?php",
      "class CalcTest {",
      "    #[Test]",
      "    final public function adds() {}",
      "    public function helper() {}",
      "    /** @test */",
      "    public final function subtracts() {}",
      "    static final public function testMultiply()",
      "    {",
      "    }",
      "    #[\\PHPUnit\\Framework\\Attributes\\Test]",
      "    public static final function divides() {}",
      "    #[Test]",
      "    final protected function hidden() {}",
      "    public function other() {}",
      "    /** @test */",
      "    static private function testPrivate() {}",
      "    public function another() {}",
      "    #[Test]",
      "    final function implicit() {}",
      "    public function afterImplicit() {}",
      "    /** @test */",
      "    final const RATE = 1;",
      "    public function afterConstant() {}",
      "}",
    ].join("\r\n");
    const rel = "tests/CalcTest.php";
    const targets = detectRunTargets(source, rel);
    expect(pick(targets)).toEqual([
      [1, "suite", "CalcTest"],
      [3, "test", "CalcTest/adds"],
      [6, "test", "CalcTest/subtracts"],
      [7, "test", "CalcTest/testMultiply"],
      [11, "test", "CalcTest/divides"],
      [19, "test", "CalcTest/implicit"],
    ]);
    const phpunit = cfg({ id: "phpunit", kind: "phpunit", command: "vendor/bin/phpunit" });
    const run = targetConfig(targets[1]!, rel, [phpunit], source);
    expect(run?.args).toEqual(["--filter", "/(CalcTest::adds( with data set .*)?)$/", rel]);
  });

  it("finds methods without a modifier or after an attribute, but not functions outside the class body", () => {
    const source = [
      "<?php",
      "class CalcTest extends TestCase",
      "{",
      "    function testImplicit() { $this->assertSame('}', close()); }",
      "    static function testStatic() {}",
      "    #[Test] public function attribute() {}",
      "    #[Test] #[TestWith([1, 'a]'])] function attributes(int $a, string $b) {}",
      "    /** @test */ function documented() {}",
      "    #[Test] private function hidden() {}",
      "    function afterHidden() {}",
      "    public function testNested()",
      "    {",
      "        function testInner() {}",
      "        $source = <<<PHP",
      "class Generated {",
      "    public function testGenerated() {}",
      "PHP;",
      "        new class { function testAnonymous() {} };",
      "        new class {",
      "            function testInAnonymous() {}",
      "        };",
      "    }",
      "    /*",
      "    function testCommented() {}",
      "    */",
      "    function testLast() {}",
      "}",
      "function testTopLevel() {}",
      "final class EmptyTest extends TestCase {}",
      "function testAfterEmpty() {}",
    ].join("\n");
    expect(pick(detectRunTargets(source, "tests/CalcTest.php"))).toEqual([
      [1, "suite", "CalcTest"],
      [3, "test", "CalcTest/testImplicit"],
      [4, "test", "CalcTest/testStatic"],
      [5, "test", "CalcTest/attribute"],
      [6, "test", "CalcTest/attributes"],
      [7, "test", "CalcTest/documented"],
      [10, "test", "CalcTest/testNested"],
      [25, "test", "CalcTest/testLast"],
      [28, "suite", "EmptyTest"],
    ]);
  });

  it("keeps markers off the methods after generated code, and reads past inline HTML", () => {
    const source = [
      "<?php",
      "class PageTest extends TestCase {",
      "    public function testGenerates() {",
      "        $code = <<<'PHP'",
      "    #[Test]",
      "    /** @test */",
      "    public function generated() {}",
      "PHP;",
      "    }",
      "    public function helper() {}",
      "    /*",
      "    #[Test]",
      "    public function old() {}",
      "    */",
      "    public static function provider() {}",
      "    public function testHtml() { ?>",
      "        <p>Don't panic {</p>",
      "    <?php }",
      "    public function testAfterHtml() {}",
      "    #[Test]",
      "    #[TestWith([",
      "        [1],",
      "    ])]",
      "    function rows(array $row) {}",
      "    #[TestWith([[1, 2], 3])] function testSum(array $a, int $b) {}",
      "}",
      "interface Named {",
      "    function testName();",
      "}",
    ].join("\n");
    expect(pick(detectRunTargets(source, "tests/PageTest.php"))).toEqual([
      [1, "suite", "PageTest"],
      [2, "test", "PageTest/testGenerates"],
      [15, "test", "PageTest/testHtml"],
      [18, "test", "PageTest/testAfterHtml"],
      [23, "test", "PageTest/rows"],
      [24, "test", "PageTest/testSum"],
    ]);
  });

  it("ends a line comment at ?> and a class at its closing brace", () => {
    const source = [
      "<?php",
      "class PageTest extends TestCase {",
      "    public function testStyles() { // styles ?>",
      "        <style>",
      "        #id {",
      "            color: red;",
      "        }",
      "        </style>",
      "    <?PHP # end ?>",
      "    <p>Don't</p>",
      "    <?php }",
      "    // Really? Yes",
      "    public function testAfterStyles() {}",
      "}",
      "final class EmptyTest extends TestCase { use Helpers; }",
      "interface Named {",
      "    function testName();",
      "}",
    ].join("\n");
    expect(pick(detectRunTargets(source, "tests/PageTest.php"))).toEqual([
      [1, "suite", "PageTest"],
      [2, "test", "PageTest/testStyles"],
      [12, "test", "PageTest/testAfterStyles"],
      [14, "suite", "EmptyTest"],
    ]);
  });

  it("runs uppercase #[Test] methods even when the method shares the class name", () => {
    const source = [
      "<?php",
      "class OrderTest extends TestCase {",
      "    #[Test]",
      "    public function Adds() {}",
      "    #[Test]",
      "    public function OrderTest() {}",
      "}",
    ].join("\n");
    const rel = "tests/OrderTest.php";
    const phpunit = cfg({ id: "phpunit", kind: "phpunit", command: "vendor/bin/phpunit" });
    const [suite, method, sameName] = detectRunTargets(source, rel);
    expect(targetConfig(suite!, rel, [phpunit], source)?.args).toEqual(["--filter", "/(OrderTest::.*)$/", rel]);
    expect(targetConfig(method!, rel, [phpunit], source)?.args).toEqual([
      "--filter",
      "/(OrderTest::Adds( with data set .*)?)$/",
      rel,
    ]);
    expect(targetConfig(sameName!, rel, [phpunit], source)?.args).toEqual([
      "--filter",
      "/(OrderTest::OrderTest( with data set .*)?)$/",
      rel,
    ]);
  });

  it("runs a method with --filter ahead of the file", () => {
    const phpunit = cfg({ id: "phpunit", kind: "phpunit", command: "vendor/bin/phpunit" });
    const target = detectRunTargets(src, "tests/CalcTest.php")[1]!;
    const run = targetConfig(target, "tests/CalcTest.php", [phpunit], src);
    expect(run?.args).toEqual(["--filter", "/(CalcTest::testAdd( with data set .*)?)$/", "tests/CalcTest.php"]);
    expect(run?.command).toBe("vendor/bin/phpunit");
  });

  it("keeps PHPUnit option values when selecting a file or replacing its filter", () => {
    const rel = "tests/CalcTest.php";
    const options = [
      "vendor/bin/phpunit",
      "-d",
      "memory_limit=512M",
      "--coverage-html=build/html",
      "--log-junit",
      "my report.xml",
    ];
    const phpunit = cfg({
      id: "phpunit",
      kind: "phpunit",
      command: "php",
      args: [...options, "--filter", "old", "--coverage-text", "tests"],
    });
    expect(testConfigFor(rel, [phpunit], undefined, src)?.args).toEqual([
      ...options,
      "--filter",
      "old",
      "--coverage-text",
      rel,
    ]);
    const method = detectRunTargets(src, rel)[1]!;
    expect(targetConfig(method, rel, [phpunit], src)?.args).toEqual([
      ...options,
      "--coverage-text",
      "--filter",
      "/(CalcTest::testAdd( with data set .*)?)$/",
      rel,
    ]);
  });
});

describe("php (Pest)", () => {
  const src = [
    "<?php", // 0
    "",
    "test('adds numbers', function () {", // 2
    "    expect(1 + 1)->toBe(2);",
    "});",
    "",
    'it("handles \\"quoted\\" names", fn () => true);', // 6
    "",
    "describe('division', function () {", // 8
    "    it('divides', function () {", // 9
    "        expect(4 / 2)->toBe(2);",
    "    });",
    "",
    "    describe('by zero', function () {", // 13
    "        test('throws', fn () => true);", // 14
    "    });",
    "});",
    "",
    "it('doubles', function (int $n) {", // 18
    "    expect($n * 2)->toBe($n + $n);",
    "})->with([1, 2, 3]);",
    "// it('is commented out')",
  ].join("\n");
  const pest = cfg({ id: "phpunit", kind: "phpunit", command: "vendor/bin/pest" });
  const run = (line: number) => {
    const target = detectRunTargets(src, "tests/Unit/MathTest.php").find((t) => t.line === line)!;
    return targetConfig(target, "tests/Unit/MathTest.php", [pest], src);
  };

  it("finds tests and describe blocks with the names Pest gives them", () => {
    expect(pick(detectRunTargets(src, "tests/Unit/MathTest.php"))).toEqual([
      [2, "test", "adds numbers"],
      [6, "test", 'it handles "quoted" names'],
      [8, "suite", "division"],
      [9, "test", "division/it divides"],
      [13, "suite", "division/by zero"],
      [14, "test", "division/by zero/throws"],
      [18, "test", "it doubles"],
    ]);
    expect(detectRunTargets(src, "tests/Unit/MathTest.php")[3]).toMatchObject({
      name: "division → it divides",
      pest: true,
    });
  });

  it("ignores files that are not tests", () => {
    expect(detectRunTargets(src, "src/Math.php")).toEqual([]);
  });

  it("runs one test by the name Pest matches, data sets included", () => {
    expect(run(2)?.args).toEqual(["--filter", "/::adds numbers( with data set .*)?$/", "tests/Unit/MathTest.php"]);
    expect(run(14)?.args).toEqual([
      "--filter",
      "/::`division` → `by zero` → throws( with data set .*)?$/",
      "tests/Unit/MathTest.php",
    ]);
    expect(run(18)?.args[1]).toBe("/::it doubles( with data set .*)?$/");
    expect(run(18)?.command).toBe("vendor/bin/pest");
  });

  it("runs a named architecture test under its describe block", () => {
    const file = "tests/ArchTest.php";
    const source = [
      "<?php",
      "describe('shipping', function () {",
      "    arch('objects [final]')",
      "        ->expect([Parcel::class, Tariff::class])",
      "        ->toBeFinal();",
      "});",
    ].join("\r\n");
    const targets = detectRunTargets(source, file);
    expect(pick(targets)).toEqual([
      [1, "suite", "shipping"],
      [2, "test", "shipping/objects [final]"],
    ]);
    expect(targetConfig(targets[1]!, file, [pest], source)?.args).toEqual([
      "--filter",
      "/::`shipping` → objects \\[final\\]( with data set .*)?$/",
      file,
    ]);
  });

  it("keeps a split arch call on its first line and skips comments and computed names", () => {
    const source = [
      "<?php",
      "/*",
      "arch('disabled');",
      "*/",
      "arch()->expect(Parcel::class)->toBeFinal();",
      "arch($description);",
      "arch('objects ' . $suffix);",
      'arch("rules for $model");',
      "$policy->arch('method');",
      "// arch('disabled');",
      "arch",
      "(",
      '    "objects are final",',
      "    function () { expect(Parcel::class)->toBeFinal(); },",
      ");",
    ].join("\r\n");
    expect(pick(detectRunTargets(source, "tests/ArchTest.php"))).toEqual([[10, "test", "objects are final"]]);
    expect(detectRunTargets(source, "src/Rules.php")).toEqual([]);
  });

  it("ignores a commented describe and comments around the arch description", () => {
    const source = [
      "<?php",
      "/*",
      "describe('inactive', function () {",
      "*/",
      "    arch /* rule */ (",
      "        # Description",
      "        'active /* rule */' /* note */",
      "    )->expect(Parcel::class)->toBeFinal();",
    ].join("\r\n");
    const file = "tests/ArchTest.php";
    const targets = detectRunTargets(source, file);
    expect(pick(targets)).toEqual([[4, "test", "active /* rule */"]]);
    expect(targetConfig(targets[0]!, file, [pest], source)?.args[1]).toBe(
      "/::active \\/\\* rule \\*\\/( with data set .*)?$/",
    );
  });

  it("skips PHP document strings without losing the tests that follow them", () => {
    const source = [
      "<?php",
      "$example = <<<'EXAMPLE'",
      "    EXAMPLE_more",
      "    describe('inactive', function () {",
      "    arch('example');",
      "    EXAMPLE;",
      "arch('after nowdoc');",
      '$help = <<<"TEXT"',
      "Don't remove the object",
      "TEXT;",
      "arch('after heredoc');",
      "$body = <<<RULE",
      '    "',
      "    arch('sample');",
      "    RULE;",
      "arch('visible');",
    ].join("\r\n");
    expect(pick(detectRunTargets(source, "tests/ArchTest.php"))).toEqual([
      [6, "test", "after nowdoc"],
      [10, "test", "after heredoc"],
      [15, "test", "visible"],
    ]);
  });

  it("uses literal escapes but skips names that need PHP string evaluation", () => {
    const source = [
      "<?php",
      'arch("a\\tb");',
      'arch("hex\\x20escape");',
      'arch("unicode\\u{20}escape");',
      'arch("keeps \\"quotes\\", \\$ and \\\\t");',
      "arch('a\\tb');",
    ].join("\n");
    expect(pick(detectRunTargets(source, "tests/ArchTest.php"))).toEqual([
      [4, "test", 'keeps "quotes", $ and \\t'],
      [5, "test", "a\\tb"],
    ]);
  });

  it("runs every test of a describe block", () => {
    expect(run(8)?.args[1]).toBe("/::`division` → /");
    expect(run(13)?.args[1]).toBe("/::`division` → `by zero` → /");
  });

  it("keeps PHPUnit classes in the same file", () => {
    const mixed = [
      "<?php",
      "final class CalcTest extends TestCase",
      "{",
      "    public function testAdd() {}",
      "}",
      "test('x', fn () => 1);",
    ];
    expect(pick(detectRunTargets(mixed.join("\n"), "tests/CalcTest.php"))).toEqual([
      [1, "suite", "CalcTest"],
      [3, "test", "CalcTest/testAdd"],
      [5, "test", "x"],
    ]);
  });
});

describe("Go declaration and callback scopes", () => {
  it("finds aliased, dot-imported and multiline testing declarations", () => {
    const text = [
      "package p",
      'import check "testing"',
      "func TestAlias(",
      "  subject *check.T,",
      ") {",
      '  subject.Run("outer", func(child *check.T) {',
      "    child.Run(`nested/leaf case`, func(last *check.T) {})",
      "  })",
      '  subject.Run("sibling", func(child *check.T) {})',
      "}",
      "func BenchmarkAlias(b *check.B) {}",
      "func FuzzAlias(f *check.F) {}",
      "func Example() {}",
      "func TestMain(m *check.M) {}",
      "func Testlower(t *check.T) {}",
      "func (s Suite) TestMethod(t *check.T) {}",
    ].join("\n");
    expect(detectRunTargets(text, "alias_test.go").map((target) => target.path)).toEqual([
      ["TestAlias"],
      ["TestAlias", "outer"],
      ["TestAlias", "outer", "nested", "leaf_case"],
      ["TestAlias", "sibling"],
      ["BenchmarkAlias"],
      ["FuzzAlias"],
      ["Example"],
    ]);
    expect(
      detectRunTargets('package p\nimport . "testing"\nfunc TestDot(t *T) {}', "dot_test.go").map(
        (target) => target.path,
      ),
    ).toEqual([["TestDot"]]);
  });

  it("ignores comments, strings, methods and unrelated Run receivers", () => {
    const text = [
      "package p",
      "/* func TestComment(t *testing.T) {} */",
      "var fake = `",
      "func TestString(t *testing.T) {}",
      "//go:generate fake",
      "`",
      "func TestReal(t *testing.T) {",
      '  // t.Run("comment", nil)',
      '  _ = `t.Run("string", nil) }`',
      '  other.Run("unrelated", nil)',
      '  t.Run("a\\x20b", func(sub *testing.T) {',
      '    sub.Run("quote\\\"brace}", nil)',
      "  })",
      "}",
      "//go:generate real",
    ].join("\n");
    expect(detectRunTargets(text, "real_test.go").map((target) => [target.line, target.path])).toEqual([
      [6, ["TestReal"]],
      [10, ["TestReal", "a_b"]],
      [11, ["TestReal", "a_b", 'quote"brace}']],
      [14, ["14"]],
    ]);
  });

  it("keeps nested benchmark paths and tolerates incomplete source", () => {
    const text =
      'package p\nfunc BenchmarkWork(b *testing.B) { b.Run("group", func(inner *testing.B) { inner.Run("leaf", nil) }) }';
    expect(detectRunTargets(text, "bench_test.go").map((target) => target.path)).toEqual([
      ["BenchmarkWork"],
      ["BenchmarkWork", "group"],
      ["BenchmarkWork", "group", "leaf"],
    ]);
    expect(() =>
      detectRunTargets('func TestBroken(t *testing.T) { t.Run("\\UFFFFFFFF", nil) }', "broken_test.go"),
    ).not.toThrow();
  });
});

describe("scala test targets", () => {
  const scalatest = [
    "package com.acme.calc", // 0
    "", // 1
    "import org.scalatest.funsuite.AnyFunSuite", // 2
    "", // 3
    "class CalcTest extends AnyFunSuite {", // 4
    '  test("adds numbers") {', // 5
    "    assert(1 + 1 === 2)", // 6
    "  }", // 7
    "", // 8
    '  // test("commented out")', // 9
    "", // 10
    '  val note = "test(\\"not a test\\")"', // 11
    "", // 12
    "  def helper(): Unit = {}", // 13
    "", // 14
    '  test("subs numbers") {', // 15
    "    assert(1 - 1 === 0)", // 16
    "  }", // 17
    "}", // 18
  ].join("\n");
  const rel = "src/test/scala/CalcTest.scala";
  const munitSrc = [
    "package com.acme", // 0
    "", // 1
    "class MUnitTest extends munit.FunSuite {", // 2
    '  test("adds numbers") { assertEquals(1 + 1, 2) }', // 3
    "}", // 4
  ].join("\n");
  const junitSrc = [
    "package com.acme", // 0
    "import org.junit.Test", // 1
    "", // 2
    "class JUnitScalaTest {", // 3
    "  @Test def adds(): Unit = {}", // 4
    "  @Test", // 5
    "  def subs(): Unit = {}", // 6
    "  def helper(): Unit = {}", // 7
    "}", // 8
  ].join("\n");

  it("finds ScalaTest suites and tests, not comments, strings or plain defs", () => {
    const targets = detectRunTargets(scalatest, rel);
    expect(pick(targets)).toEqual([
      [4, "suite", "CalcTest"],
      [5, "test", "CalcTest/adds numbers"],
      [15, "test", "CalcTest/subs numbers"],
    ]);
    expect(targets.map((t) => t.className)).toEqual([
      "com.acme.calc.CalcTest",
      "com.acme.calc.CalcTest",
      "com.acme.calc.CalcTest",
    ]);
  });

  it("finds MUnit suites and tests", () => {
    expect(pick(detectRunTargets(munitSrc, "src/test/scala/MUnitTest.scala"))).toEqual([
      [2, "suite", "MUnitTest"],
      [3, "test", "MUnitTest/adds numbers"],
    ]);
  });

  it("finds the tests of a suite whose heading spans lines", () => {
    const src = [
      "package com.acme", // 0
      "import org.scalatest.funsuite.AnyFunSuite", // 1
      "class CalcTest", // 2
      "    extends AnyFunSuite", // 3
      "    // Shared setup", // 4
      "    with Matchers", // 5
      "    with BeforeAndAfterEach {", // 6
      '  test("adds") {', // 7
      '    test("inner") {}', // 8
      "  }", // 9
      '  test("subs") {}', // 10
      "}", // 11
      'test("outside") {}', // 12
      "class WiredTest(", // 13
      "    port: Int = { 1 },", // 14
      ") extends AnyFunSuite", // 15
      "{", // 16
      '  test("wired") {}', // 17
      "}", // 18
      "class Marker", // 19
      "", // 20
      "class IndentedTest", // 21
      "    extends AnyFunSuite,", // 22
      "      Matchers:", // 23
      '  test("indented") {}', // 24
      'test("dedented") {}', // 25
    ];
    const found = detectRunTargets(src.join("\n"), rel);
    expect(pick(found)).toEqual([
      [2, "suite", "CalcTest"],
      [7, "test", "CalcTest/adds"],
      [10, "test", "CalcTest/subs"],
      [13, "suite", "WiredTest"],
      [17, "test", "WiredTest/wired"],
      [21, "suite", "IndentedTest"],
      [24, "test", "IndentedTest/indented"],
    ]);
    expect(detectRunTargets(src.join("\r\n"), rel)).toEqual(found);
  });

  it("keeps an indented suite going past the classes nested in it", () => {
    const src = [
      "class CalcTest extends AnyFunSuite:", // 0
      "  @nowarn class Fake extends Service", // 1
      '  test("adds") {}', // 2
      "  class Other", // 3
      "      extends AnyFunSuite:", // 4
      '    test("nested") {}', // 5
      "  object Braces extends Service {", // 6
      "    def run() = {}", // 7
      "  }", // 8
      '  test("subs") {}', // 9
      "class NextTest extends AnyFunSuite:", // 10
      '  test("next") {}', // 11
    ].join("\n");
    expect(pick(detectRunTargets(src, rel))).toEqual([
      [0, "suite", "CalcTest"],
      [2, "test", "CalcTest/adds"],
      [9, "test", "CalcTest/subs"],
      [10, "suite", "NextTest"],
      [11, "test", "NextTest/next"],
    ]);
  });

  it("reads the framework and JUnit tests of a suite whose heading spans lines", () => {
    const munit = [
      "package a",
      "class WrapTest",
      "  extends munit.FunSuite",
      "  with Fixtures {",
      '  test("x") {}',
      "}",
    ];
    expect(detectRunTargets(munit.join("\n"), rel).map((t) => [t.line, t.scalaFramework])).toEqual([
      [1, "munit"],
      [4, "munit"],
    ]);
    const junit = [
      "class WrapTest",
      "    extends Base",
      "    with Fixtures {",
      "  @Test",
      "  def adds(): Unit = {}",
      "}",
    ];
    expect(detectRunTargets(junit.join("\n"), rel).map((t) => [t.line, t.junit])).toEqual([
      [0, undefined],
      [4, true],
    ]);
  });

  it("finds suites with annotations on the class's line", () => {
    for (const annotation of [
      "@DoNotDiscover",
      "@RunWith(classOf[JUnitRunner])",
      '@org.scalatest.Ignore @Tagged("a (b", f(1)) final',
    ])
      expect(
        pick(detectRunTargets(`${annotation} class CalcTest extends AnyFunSuite {\n  test("x") {}\n}`, rel)),
      ).toEqual([
        [0, "suite", "CalcTest"],
        [1, "test", "CalcTest/x"],
      ]);
    // Not a suite of its own: only its subclasses run.
    expect(
      detectRunTargets('@DoNotDiscover abstract class Base extends AnyFunSuite {\n  test("x") {}\n}', rel),
    ).toEqual([]);
  });

  it("finds JUnit @Test defs and marks them", () => {
    const targets = detectRunTargets(junitSrc, "src/test/scala/JUnitScalaTest.scala");
    expect(pick(targets)).toEqual([
      [3, "suite", "JUnitScalaTest"],
      [4, "test", "JUnitScalaTest/adds"],
      [6, "test", "JUnitScalaTest/subs"],
    ]);
    expect(targets.filter((t) => t.kind === "test").every((t) => t.junit)).toBe(true);
  });

  it("uses declarations instead of guessing from the filename", () => {
    expect(detectRunTargets("package a\nclass CalcTest {\n  def x: Int = 1\n}", rel)).toEqual([]);
    expect(
      detectRunTargets('package a\nclass Helper extends AnyFunSuite {\n  test("x") {}\n}', rel)[0]?.className,
    ).toBe("a.Helper");
  });

  it("reads the package of a package object", () => {
    const src = ["package object calc", "", "class CalcTest {", '  test("adds") {}', "}"].join("\n");
    expect(detectRunTargets(src, rel).map((t) => t.className)).toEqual(["calc.CalcTest", "calc.CalcTest"]);
  });

  it("quotes ScalaTest names inside the sbt command and rejects command separators", () => {
    const root = cfg({ id: "sbt:test", kind: "sbt", args: ["test"] });
    const one = (name: string) => {
      const src = scalatest.replace('"adds numbers"', JSON.stringify(name));
      return targetConfig(detectRunTargets(src, rel)[1]!, rel, [root], src);
    };
    expect(one('two "quotes"')?.args).toEqual(['testOnly com.acme.calc.CalcTest -- -t "two \\"quotes\\""']);
    expect(one("first; second")).toBeNull();
  });

  it("runs a file, its suite and one test on the project's sbt test configuration", () => {
    const root = cfg({ id: 'sbt:task:["",root]:test', kind: "sbt", command: "sbt", args: ["test"] });
    const core = cfg({ id: 'sbt:task:["core",core]:test', kind: "sbt", command: "sbt", args: ["core/test"] });
    // The file: a suite glob of the build owning it, in the owning project's task.
    expect(testConfigFor(rel, [root], undefined, scalatest)!.args).toEqual(["testOnly *CalcTest"]);
    expect(testConfigFor("core/src/test/scala/CalcTest.scala", [core], undefined, scalatest)!.args).toEqual([
      "core/testOnly *CalcTest",
    ]);
    const target = (src: string, relPath: string, path: string) =>
      detectRunTargets(src, relPath).find((t) => t.path.join("/") === path)!;
    // The suite: its class, unfiltered.
    expect(targetConfig(target(scalatest, rel, "CalcTest"), rel, [root], scalatest)!.args).toEqual([
      "testOnly com.acme.calc.CalcTest",
    ]);
    // One test: the framework's filter, after sbt's `--`.
    expect(targetConfig(target(scalatest, rel, "CalcTest/adds numbers"), rel, [root], scalatest)!.args).toEqual([
      'testOnly com.acme.calc.CalcTest -- -t "adds numbers"',
    ]);
    expect(
      targetConfig(
        target(munitSrc, "src/test/scala/MUnitTest.scala", "MUnitTest/adds numbers"),
        "src/test/scala/MUnitTest.scala",
        [root],
        munitSrc,
      )!.args,
    ).toEqual(['testOnly com.acme.MUnitTest -- "com.acme.MUnitTest.adds numbers"']);
    // A ScalaTest file that merely mentions another framework in a comment stays ScalaTest.
    const mentioning = scalatest.replace(
      "import org.scalatest.funsuite.AnyFunSuite",
      "// Ported from the munit suite; org.scalatest stays.\nimport org.scalatest.funsuite.AnyFunSuite",
    );
    expect(targetConfig(target(mentioning, rel, "CalcTest/adds numbers"), rel, [root], mentioning)!.args).toEqual([
      'testOnly com.acme.calc.CalcTest -- -t "adds numbers"',
    ]);
    expect(
      targetConfig(
        target(junitSrc, "src/test/scala/JUnitScalaTest.scala", "JUnitScalaTest/adds"),
        "src/test/scala/JUnitScalaTest.scala",
        [root],
        junitSrc,
      )!.args,
    ).toEqual(['testOnly com.acme.JUnitScalaTest -- "--tests=^adds$"']);
    // A file whose framework says nothing: one test cannot be selected, so only the suite runs.
    const bare = ["class CalcTest {", '  test("adds numbers") {', "  }", "}"].join("\n");
    expect(detectRunTargets(bare, rel).some((t) => t.kind === "test")).toBe(true);
    expect(targetConfig(target(bare, rel, "CalcTest/adds numbers"), rel, [root], bare)).toBeNull();
    // sbt wins over Gradle for Scala files when the project has both.
    const gradle = cfg({ id: "gradle:test", kind: "gradle", command: "./gradlew", args: ["test"] });
    expect(testConfigFor(rel, [gradle, root], undefined, scalatest)!.args).toEqual(["testOnly *CalcTest"]);
    // Gradle runs a JUnit Scala method by its name…
    expect(
      targetConfig(
        target(junitSrc, "src/test/scala/JUnitScalaTest.scala", "JUnitScalaTest/adds"),
        "src/test/scala/JUnitScalaTest.scala",
        [gradle],
        junitSrc,
      )!.args,
    ).toEqual(["test", "--tests", "com.acme.JUnitScalaTest.adds"]);
    // …but a framework test name is not a method: one test has no Gradle run of its own.
    expect(targetConfig(target(scalatest, rel, "CalcTest/adds numbers"), rel, [gradle], scalatest)).toBeNull();
    // Its suite still does.
    expect(targetConfig(target(scalatest, rel, "CalcTest"), rel, [gradle], scalatest)!.args).toEqual([
      "test",
      "--tests",
      "com.acme.calc.CalcTest",
    ]);
  });
});
