import { beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import type { RootFolder } from "@/platform/languageSettings";
import type { OutlineItem, Pos } from "@/platform/ipc";
import {
  createTestFor,
  gotoTestOrSubject,
  methodAtCaretInOutline,
  testDirectoryFor,
  type CaretMethod,
  type ChooserItem,
  type TestNavDeps,
} from "./gotoTest";

const root = (path: string, kind: RootFolder["kind"]): RootFolder => ({ path, kind, detectedFrom: "pom.xml" });
const ROOTS = [root("src/main/java", "source"), root("src/test/java", "test")];
const PY_ROOTS = [root("src", "source"), root("tests", "test")];

const pos = (line: number, col = 0): Pos => ({ line, col });
const method = (name: string, kind: OutlineItem["kind"], start: Pos, endLine = start.line): OutlineItem => ({
  name,
  detail: null,
  kind,
  range: { start, end: pos(endLine) },
  selection_range: { start, end: pos(start.line, start.col + name.length) },
  children: [],
});
const pyClass = (name: string, start: Pos, children: OutlineItem[]): OutlineItem => ({
  ...method(name, "class", start, start.line + 10),
  children,
});
const caretMethod = (name: string, className: string | null): CaretMethod => ({
  name,
  className,
  range: { start: pos(0), end: pos(1) },
});

function deps(files: string[], roots = ROOTS) {
  const chosen: { title: string; items: ChooserItem[] }[] = [];
  const d: TestNavDeps & { chosen: typeof chosen } = {
    chosen,
    projectRoot: () => "/p",
    roots: () => roots,
    findByName: async (name) => files.filter((f) => f.endsWith(`/${name}`)),
    open: vi.fn(async () => {}),
    choose: (title, items) => void chosen.push({ title, items }),
    hint: vi.fn(),
    createTest: vi.fn(),
    createRustTestModule: vi.fn(),
    createPythonTest: vi.fn(),
  };
  return d;
}

beforeEach(() => {
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: false, settings: {} } as never,
    settings: {} as never,
  });
});

describe("Go to Test / Test Subject", () => {
  it("opens the only test of a class", async () => {
    const d = deps(["/p/src/main/java/a/Foo.java", "/p/src/test/java/a/FooTest.java"]);
    await gotoTestOrSubject("/p/src/main/java/a/Foo.java", "", d);
    expect(d.open).toHaveBeenCalledWith("/p/src/test/java/a/FooTest.java");
  });

  it("uses the top-level class at the caret when a file declares several", async () => {
    const files = [
      "/p/src/main/java/a/Widget.java",
      "/p/src/test/java/a/WidgetTest.java",
      "/p/src/test/java/a/HelperTest.java",
    ];
    const d = { ...deps(files), classAtCaret: async () => "Helper" };
    await gotoTestOrSubject("/p/src/main/java/a/Widget.java", "", d);
    expect(d.open).toHaveBeenCalledWith("/p/src/test/java/a/HelperTest.java");
    const other = { ...deps(files), classAtCaret: async () => null };
    await gotoTestOrSubject("/p/src/main/java/a/Widget.java", "", other);
    expect(other.open).toHaveBeenCalledWith("/p/src/test/java/a/WidgetTest.java");
  });

  it("goes back from a test to its subject", async () => {
    const d = deps(["/p/src/main/java/a/Foo.java", "/p/src/test/java/a/FooTest.java"]);
    await gotoTestOrSubject("/p/src/test/java/a/FooTest.java", "", d);
    expect(d.open).toHaveBeenCalledWith("/p/src/main/java/a/Foo.java");
  });

  it("shows the mirrored test first and the creation action last", async () => {
    const d = deps([
      "/p/src/test/java/b/FooTest.java",
      "/p/src/test/java/a/FooTests.java",
      "/p/src/main/java/a/Foo.java",
    ]);
    await gotoTestOrSubject("/p/src/main/java/a/Foo.java", "", d);
    expect(d.chosen[0]!.title).toBe("Choose Test for Foo (2 found)");
    expect(d.chosen[0]!.items.map((i) => i.label)).toEqual(["FooTests.java", "FooTest.java", "Create New Test…"]);
    expect(d.chosen[0]!.items.map((i) => i.kind)).toEqual(["target", "target", "create"]);
  });

  it("offers Create New Test… in the mirrored test package when there is none", async () => {
    const d = deps(["/p/src/main/java/a/Foo.java"]);
    await gotoTestOrSubject("/p/src/main/java/a/Foo.java", "", d);
    expect(d.chosen[0]!.items.map((i) => i.label)).toEqual(["Create New Test…"]);
    await d.chosen[0]!.items[0]!.run();
    expect(d.createTest).toHaveBeenCalledWith({
      directory: "/p/src/test/java/a",
      name: "FooTest",
      extension: "java",
      subject: "Foo.java",
    });
  });

  it("Python: Create New Test… writes stubs into a new file in the mirrored test package", async () => {
    const py = [root("src", "source"), root("tests", "test")];
    const d = deps(["/p/src/tasks/models.py"], py);
    await gotoTestOrSubject("/p/src/tasks/models.py", "", d);
    await d.chosen[0]!.items[0]!.run();
    expect(d.createPythonTest).toHaveBeenCalledWith({ existing: null, path: "/p/tests/tasks/test_models.py" });
    expect(d.createTest).not.toHaveBeenCalled();
  });

  it("Create Test… adds to the module's existing test file, without a chooser", async () => {
    const py = [root("src", "source"), root("tests", "test")];
    const d = deps(["/p/src/tasks/models.py", "/p/tests/test_models.py"], py);
    await createTestFor("/p/src/tasks/models.py", d);
    expect(d.chosen).toEqual([]);
    expect(d.createPythonTest).toHaveBeenCalledWith({
      existing: "/p/tests/test_models.py",
      path: "/p/tests/tasks/test_models.py",
    });
    await createTestFor("/p/tests/test_models.py", d);
    expect(d.hint).toHaveBeenCalledWith("This is a test file");
  });

  it("Python: Create Test… passes an alternately named existing test and the conventional new path", async () => {
    const py = [root("src", "source"), root("tests", "test")];
    const d = deps(["/p/src/tasks/models.py", "/p/tests/models_test.py"], py);
    await createTestFor("/p/src/tasks/models.py", d);
    expect(d.createPythonTest).toHaveBeenCalledWith({
      existing: "/p/tests/models_test.py",
      path: "/p/tests/tasks/test_models.py",
    });
  });

  it("does not take a non-test file of a test-like name as a test", async () => {
    const d = deps(
      ["/p/src/main/java/a/Foo.java", "/p/src/main/java/a/FooTests.java"],
      [root("src/main/java", "source")],
    );
    // FooTests.java is a test by name, wherever it is.
    await gotoTestOrSubject("/p/src/main/java/a/Foo.java", "", d);
    expect(d.open).toHaveBeenCalledWith("/p/src/main/java/a/FooTests.java");
  });

  it("Go / Python / TS conventions, next to the file", async () => {
    const d = deps(["/p/pkg/foo.go", "/p/pkg/foo_test.go", "/p/m/test_bar.py", "/p/web/x.spec.ts"], []);
    await gotoTestOrSubject("/p/pkg/foo.go", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/pkg/foo_test.go");
    await gotoTestOrSubject("/p/m/bar.py", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/m/test_bar.py");
    await gotoTestOrSubject("/p/web/x.ts", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/web/x.spec.ts");
  });

  it.each([
    ["Dart", "/p/lib/src/counter.dart", "/p/test/src/counter_test.dart"],
    ["Elixir", "/p/lib/app/math.ex", "/p/test/app/math_test.exs"],
  ])("%s: from lib/ to the test and back", async (_lang, subject, test) => {
    const d = deps([subject, test], []);
    await gotoTestOrSubject(subject, "", d);
    expect(d.open).toHaveBeenLastCalledWith(test);
    await gotoTestOrSubject(test, "", d);
    expect(d.open).toHaveBeenLastCalledWith(subject);
  });

  it("Elixir: Create New Test… asks for an .exs script", async () => {
    const d = deps(["/p/lib/math.ex"], []);
    await createTestFor("/p/lib/math.ex", d);
    expect(d.createTest).toHaveBeenCalledWith({
      directory: "/p/lib",
      name: "math_test",
      extension: "exs",
      subject: "math.ex",
    });
  });

  it.each([
    ["header-only library", "/p/include/foo.h", "/p/test/foo_test.cc"],
    ["C++ header", "/p/include/foo.hpp", "/p/test/test_foo.cpp"],
    ["Chromium-style name", "/p/base/foo.h", "/p/base/foo_unittest.cc"],
    ["C source tested from C++", "/p/src/foo.c", "/p/test/foo_test.cc"],
    ["TSX component with a .ts test", "/p/src/Button.tsx", "/p/src/Button.test.ts"],
    ["CommonJS module with an .mjs test", "/p/src/load.cjs", "/p/src/load.test.mjs"],
  ])("finds a test with another extension and goes back: %s", async (_case, subject, test) => {
    const d = deps([subject, test], []);
    await gotoTestOrSubject(subject, "", d);
    expect(d.open).toHaveBeenLastCalledWith(test);
    await gotoTestOrSubject(test, "", d);
    expect(d.open).toHaveBeenLastCalledWith(subject);
    expect(d.chosen).toEqual([]);
  });

  it("C++: goes from the test to the source file, not to a choice of source and header", async () => {
    const d = deps(["/p/src/foo.h", "/p/src/foo.cc", "/p/src/foo_test.cc"], []);
    await gotoTestOrSubject("/p/src/foo.h", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/src/foo_test.cc");
    await gotoTestOrSubject("/p/src/foo_test.cc", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/src/foo.cc");
    expect(d.chosen).toEqual([]);
  });

  it("keeps to the test with the same extension when there is one", async () => {
    const d = deps(["/p/src/foo.ts", "/p/src/foo.test.ts", "/p/dist/foo.test.js"], []);
    await gotoTestOrSubject("/p/src/foo.ts", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/src/foo.test.ts");
    expect(d.chosen).toEqual([]);
  });

  it("prefers the file next to the current one to a namesake with the usual extension elsewhere", async () => {
    const d = deps(
      [
        "/p/liba/utils.h",
        "/p/liba/utils_test.cc",
        "/p/libb/utils.cpp",
        "/p/a/Button.tsx",
        "/p/a/Button.test.ts",
        "/p/b/Button.test.tsx",
      ],
      [],
    );
    await gotoTestOrSubject("/p/liba/utils_test.cc", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/liba/utils.h");
    await gotoTestOrSubject("/p/a/Button.tsx", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/a/Button.test.ts");
    expect(d.chosen).toEqual([]);
  });

  it("prefers the mirrored folder of the test root", async () => {
    const d = deps(["/p/src/x/foo.c", "/p/tests/x/foo_test.cc", "/p/other/foo_test.c"], PY_ROOTS);
    await gotoTestOrSubject("/p/src/x/foo.c", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/tests/x/foo_test.cc");
  });

  it("C++: Create New Test… on a header asks for a source file", async () => {
    const d = deps(["/p/src/foo.h"], []);
    await createTestFor("/p/src/foo.h", d);
    expect(d.createTest).toHaveBeenCalledWith({
      directory: "/p/src",
      name: "foo_test",
      extension: "cpp",
      subject: "foo.h",
    });
  });

  it("Rust: the in-file test module and integration tests", async () => {
    const text = "pub fn lex() {}\n#[cfg(test)]\nmod tests {}\n";
    const d = deps(["/p/src/lexer.rs", "/p/tests/lexer.rs"], []);
    await gotoTestOrSubject("/p/src/lexer.rs", text, d);
    expect(d.chosen[0]!.items.map((i) => i.label)).toEqual(["mod tests", "lexer.rs", "Create New Test…"]);
    await d.chosen[0]!.items[0]!.run();
    expect(d.open).toHaveBeenCalledWith("/p/src/lexer.rs", text.indexOf("#[cfg"));
    await d.chosen[0]!.items[2]!.run();
    expect(d.createRustTestModule).toHaveBeenCalled();
    await gotoTestOrSubject("/p/tests/lexer.rs", "", d);
    expect(d.open).toHaveBeenLastCalledWith("/p/src/lexer.rs");
  });

  it("finds the top-level function or class method at the caret", () => {
    const outline = [
      pyClass("TaskList", pos(4), [
        {
          ...method("add", "method", pos(6), 12),
          children: [method("helper", "function", pos(8, 4), 9)],
        },
      ]),
      method("parse", "function", pos(15), 18),
    ];
    expect(methodAtCaretInOutline(outline, pos(8, 6))).toMatchObject({
      name: "add",
      className: "TaskList",
      range: { start: { line: 6, col: 0 } },
    });
    expect(methodAtCaretInOutline(outline, pos(16, 4))).toMatchObject({ name: "parse", className: null });
    expect(methodAtCaretInOutline(outline, pos(3))).toBeNull();
  });

  it("Python: goes from a method to the matching test method at the caret", async () => {
    const testPath = "/p/tests/tasks/test_models.py";
    const d = {
      ...deps(["/p/src/tasks/models.py", testPath], PY_ROOTS),
      methodAtCaret: async () => caretMethod("add", "TaskList"),
      outline: async (path: string) =>
        path === testPath
          ? [
              pyClass("TestTaskList", pos(4), [
                method("test_add()", "method", pos(7, 8), 9),
                method("test_pending", "method", pos(11, 8), 13),
              ]),
            ]
          : [],
    };
    await gotoTestOrSubject("/p/src/tasks/models.py", "", d);
    expect(d.open).toHaveBeenCalledWith(testPath, { line: 7, col: 8 });
  });

  it("Python: goes from a top-level function to its top-level test function", async () => {
    const testPath = "/p/tests/tasks/test_models.py";
    const d = {
      ...deps(["/p/src/tasks/models.py", testPath], PY_ROOTS),
      methodAtCaret: async () => caretMethod("parse", null),
      outline: async () => [
        pyClass("TestModels", pos(1), [method("test_parse", "method", pos(4, 8), 6)]),
        method("test_parse", "function", pos(9), 11),
      ],
    };
    await gotoTestOrSubject("/p/src/tasks/models.py", "", d);
    expect(d.open).toHaveBeenCalledWith(testPath, { line: 9, col: 0 });
  });

  it("Python: goes from a test method to the subject method", async () => {
    const subjectPath = "/p/src/tasks/models.py";
    const d = {
      ...deps([subjectPath, "/p/tests/tasks/test_models.py"], PY_ROOTS),
      methodAtCaret: async () => caretMethod("test_add", "TestTaskList"),
      outline: async (path: string) =>
        path === subjectPath
          ? [
              method("add", "function", pos(1), 2),
              pyClass("TaskList", pos(5), [
                method("__init__", "method", pos(6, 8), 7),
                method("add", "method", pos(10, 4), 12),
              ]),
            ]
          : [],
    };
    await gotoTestOrSubject("/p/tests/tasks/test_models.py", "", d);
    expect(d.open).toHaveBeenCalledWith(subjectPath, { line: 10, col: 4 });
  });

  it("Python: goes from a top-level test function to its subject function", async () => {
    const subjectPath = "/p/src/tasks/models.py";
    const d = {
      ...deps([subjectPath, "/p/tests/tasks/test_models.py"], PY_ROOTS),
      methodAtCaret: async () => caretMethod("test_parse", null),
      outline: async (path: string) => (path === subjectPath ? [method("parse", "function", pos(2), 4)] : []),
    };
    await gotoTestOrSubject("/p/tests/tasks/test_models.py", "", d);
    expect(d.open).toHaveBeenCalledWith(subjectPath, { line: 2, col: 0 });
  });

  it("Python: falls back to the test file when the test method is absent", async () => {
    const testPath = "/p/tests/tasks/test_models.py";
    const d = {
      ...deps(["/p/src/tasks/models.py", testPath], PY_ROOTS),
      methodAtCaret: async () => caretMethod("remove", "TaskList"),
      outline: async () => [pyClass("TestTaskList", pos(4), [method("test_add", "method", pos(7, 8))])],
    };
    await gotoTestOrSubject("/p/src/tasks/models.py", "", d);
    expect(d.open).toHaveBeenCalledWith(testPath);
  });

  it("Python: falls back to the subject file when the subject method is absent or the outline fails", async () => {
    const testPath = "/p/tests/tasks/test_models.py";
    const missing = {
      ...deps(["/p/src/tasks/models.py", testPath], PY_ROOTS),
      methodAtCaret: async () => caretMethod("test_remove", "TestTaskList"),
      outline: async () => [method("add", "function", pos(1))],
    };
    await gotoTestOrSubject(testPath, "", missing);
    expect(missing.open).toHaveBeenCalledWith("/p/src/tasks/models.py");
    const failed = {
      ...deps(["/p/src/tasks/models.py", testPath], PY_ROOTS),
      methodAtCaret: async () => caretMethod("remove", "TaskList"),
      outline: async () => {
        throw new Error("no outline");
      },
    };
    await gotoTestOrSubject("/p/src/tasks/models.py", "", failed);
    expect(failed.open).toHaveBeenCalledWith(testPath);
  });

  it("Python: chooser items open the method of the chosen test file", async () => {
    const a = "/p/tests/a/test_models.py";
    const b = "/p/tests/b/test_models.py";
    const d = {
      ...deps(["/p/src/tasks/models.py", a, b], PY_ROOTS),
      methodAtCaret: async () => caretMethod("add", "TaskList"),
      outline: async (path: string) =>
        path === a ? [method("test_add", "function", pos(1))] : [method("test_add", "function", pos(2))],
    };
    await gotoTestOrSubject("/p/src/tasks/models.py", "", d);
    const item = d.chosen[0]!.items.find((i) => i.kind === "target" && i.detail === "tests/a")!;
    await item.run();
    expect(d.open).toHaveBeenCalledWith(a, { line: 1, col: 0 });
  });

  it("keeps file-level navigation for non-Python methods", async () => {
    const methodAtCaret = vi.fn(async () => caretMethod("add", "Foo"));
    const outline = vi.fn(async () => [method("testAdd", "method", pos(7, 8))]);
    const d = {
      ...deps(["/p/src/main/java/a/Foo.java", "/p/src/test/java/a/FooTest.java"]),
      methodAtCaret,
      outline,
    };
    await gotoTestOrSubject("/p/src/main/java/a/Foo.java", "", d);
    expect(d.open).toHaveBeenCalledWith("/p/src/test/java/a/FooTest.java");
    expect(methodAtCaret).not.toHaveBeenCalled();
    expect(outline).not.toHaveBeenCalled();
  });

  it("hints when a test has no subject", async () => {
    const d = deps(["/p/src/test/java/a/FooTest.java"]);
    await gotoTestOrSubject("/p/src/test/java/a/FooTest.java", "", d);
    expect(d.hint).toHaveBeenCalledWith("No test subject found");
  });

  it("puts new tests next to the file without source / test roots", () => {
    expect(testDirectoryFor("/p/pkg/foo.go", "/p", [])).toBe("/p/pkg");
    expect(testDirectoryFor("/p/src/main/java/Foo.java", "/p", ROOTS)).toBe("/p/src/test/java");
  });
});
