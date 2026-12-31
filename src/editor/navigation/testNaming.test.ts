import { describe, expect, it } from "vitest";
import {
  fallbackSubjectNamesFor,
  fallbackTestNamesFor,
  isTestName,
  newTestName,
  rankCandidates,
  rustTestModuleOffset,
  subjectClassNamesFor,
  subjectMethodNamesFor,
  subjectNamesFor,
  testClassNamesFor,
  testMethodNamesFor,
  testNamesFor,
} from "./testNaming";

describe("test naming conventions (Go to Test)", () => {
  it.each([
    ["Foo.java", ["FooTest.java", "FooTests.java", "TestFoo.java", "FooIT.java", "FooSpec.java"]],
    ["foo.go", ["foo_test.go"]],
    ["foo.py", ["test_foo.py", "foo_test.py"]],
    ["foo.ts", ["foo.test.ts", "foo.spec.ts"]],
    ["Button.tsx", ["Button.test.tsx", "Button.spec.tsx"]],
    ["lexer.rs", ["lexer.rs", "lexer_test.rs", "lexer_tests.rs"]],
    ["user.rb", ["user_spec.rb", "user_test.rb"]],
    ["counter.dart", ["counter_test.dart"]],
    ["math.ex", ["math_test.exs"]],
    ["math.exs", ["math_test.exs"]],
  ])("%s → tests", (name, tests) => {
    expect(testNamesFor(name)).toEqual(tests);
  });

  it.each([
    ["FooTest.java", ["Foo.java"]],
    ["FooTests.kt", ["Foo.kt"]],
    ["TestFoo.java", ["Foo.java"]],
    ["foo_test.go", ["foo.go"]],
    ["test_foo.py", ["foo.py"]],
    ["foo_test.py", ["foo.py"]],
    ["lexer.rs", ["lexer.rs"]],
    ["counter_test.dart", ["counter.dart"]],
    ["math_test.exs", ["math.ex", "math.exs"]],
    ["foo_unittest.cc", ["foo.cc"]],
    ["test_foo.hxx", ["foo.hxx"]],
    ["KernelTest.cu", ["Kernel.cu"]],
    ["_test.exs", []],
    ["test_helper.exs", []],
  ])("%s → subjects", (name, subjects) => {
    expect(subjectNamesFor(name)).toEqual(subjects);
  });

  it("JS/TS tests may test any script extension", () => {
    expect(subjectNamesFor("foo.spec.ts").slice(0, 3)).toEqual(["foo.ts", "foo.tsx", "foo.js"]);
  });

  it("a C/C++ header is tested from a source file", () => {
    for (const ext of ["h", "hh", "hpp", "hxx"]) {
      const names = testNamesFor(`foo.${ext}`);
      expect(names.slice(0, 3)).toEqual(["foo_test.cpp", "test_foo.cpp", "foo_unittest.cpp"]);
      expect(names).toEqual(expect.arrayContaining(["foo_test.cc", "test_foo.c", "foo_unittest.cxx", "foo_test.mm"]));
      expect(new Set(names).size).toBe(names.length);
      expect(fallbackTestNamesFor(`foo.${ext}`)).toEqual([
        [`foo_test.${ext}`, `test_foo.${ext}`, `foo_unittest.${ext}`],
      ]);
      expect(newTestName(`foo.${ext}`)).toBe("foo_test.cpp");
    }
    expect(newTestName("foo.cc")).toBe("foo_test.cc");
  });

  it("falls back to other extensions of the same language only", () => {
    expect(fallbackTestNamesFor("foo.c")[0]).toEqual(expect.arrayContaining(["foo_test.cc", "test_foo.cpp"]));
    expect(fallbackTestNamesFor("Button.tsx")[0]).toEqual(
      expect.arrayContaining(["Button.test.ts", "Button.spec.ts", "Button.test.jsx"]),
    );
    expect(fallbackSubjectNamesFor("foo.test.ts")).toEqual([["foo.cts", "foo.cjs"]]);
    for (const name of ["Foo.java", "foo.go", "foo.py", "foo.rs", "README"]) {
      expect(fallbackTestNamesFor(name), name).toEqual([]);
      expect(fallbackSubjectNamesFor(name), name).toEqual([]);
    }
    expect(fallbackSubjectNamesFor("foo.cc")).toEqual([]);
  });

  it("recognises test file names", () => {
    for (const n of [
      "FooTest.java",
      "TestFoo.java",
      "FooTests.cs",
      "foo_test.go",
      "test_foo.py",
      "foo.test.tsx",
      "foo.spec.js",
      "foo_spec.rb",
      "bar_test.cc",
      "counter_test.dart",
      "math_test.exs",
    ])
      expect(isTestName(n), n).toBe(true);
    for (const n of [
      "Foo.java",
      "Test.java",
      "Testing.java",
      "foo.go",
      "foo.py",
      "foo.ts",
      "contest.py",
      "latest.ts",
      "contest.dart",
      "math_test.ex",
      "test_helper.exs",
    ])
      expect(isTestName(n), n).toBe(false);
    expect(newTestName("Foo.java")).toBe("FooTest.java");
  });

  it("ranks the mirrored package first, then the closest file", () => {
    const below = (p: string) => p.replace(/^\/p\/(?:a|b)\/src\/(?:main|test)\/java\//, "");
    const ranked = rankCandidates(
      "/p/a/src/main/java/com/x/Foo.java",
      [
        "/p/b/src/test/java/com/y/FooTest.java",
        "/p/a/src/test/java/com/z/FooTest.java",
        "/p/a/src/test/java/com/x/FooTest.java",
      ],
      below,
    );
    expect(ranked).toEqual([
      "/p/a/src/test/java/com/x/FooTest.java",
      "/p/a/src/test/java/com/z/FooTest.java",
      "/p/b/src/test/java/com/y/FooTest.java",
    ]);
  });

  it("finds a Rust #[cfg(test)] module", () => {
    const text = "fn a() {}\n\n#[cfg(test)]\nmod tests {\n}\n";
    expect(rustTestModuleOffset(text)).toBe(text.indexOf("#[cfg"));
    expect(rustTestModuleOffset("fn a() {}")).toBeNull();
  });

  it.each([
    ["foo", ["test_foo"]],
    ["__init__", ["test_init"]],
    ["test_helpers", ["test_helpers"]],
  ])("Python method %s → test methods", (name, tests) => {
    expect(testMethodNamesFor(name)).toEqual(tests);
  });

  it.each([
    ["test_foo", ["foo"]],
    ["test_init", ["init", "__init__"]],
    ["helper", []],
    ["test_", []],
  ])("Python test method %s → subject methods", (name, subjects) => {
    expect(subjectMethodNamesFor(name)).toEqual(subjects);
  });

  it("pairs Python test classes with their subject classes", () => {
    expect(testClassNamesFor("TaskList")).toEqual(["TestTaskList", "TaskListTest"]);
    expect(subjectClassNamesFor("TestTaskList")).toEqual(["TaskList"]);
    expect(subjectClassNamesFor("TaskListTest")).toEqual(["TaskList"]);
    expect(subjectClassNamesFor("TaskList")).toEqual([]);
  });
});
