import { afterEach, describe, expect, it } from "vitest";
import type { OutlineItem } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  pytestStubEdit,
  pythonImportPath,
  pythonTestClassConflict,
  pythonTestClassName,
  pythonTestDefaults,
  pythonTestFilePath,
  pythonTestProblem,
  pythonTestSubjects,
  subjectsAtLine,
  unittestStubEdit,
  type PythonTestSettings,
  type PythonTestSubject,
} from "./pythonTests";

const range = (from: number, to: number) => ({ start: { line: from, col: 0 }, end: { line: to, col: 0 } });
const item = (name: string, kind: OutlineItem["kind"], from: number, to: number, children: OutlineItem[] = []) =>
  ({ name, kind, detail: null, range: range(from, to), selection_range: range(from, from), children }) as OutlineItem;

const OUTLINE = [
  item("Priority", "class", 0, 3, [item("LOW", "field", 1, 1)]),
  item("TaskList", "class", 5, 20, [
    item("__init__", "method", 6, 7),
    item("add", "method", 9, 12),
    item("_index", "method", 14, 15),
    item("__len__", "method", 17, 18),
    item("pending", "method", 19, 20),
  ]),
  item("parse", "function", 22, 24),
  item("_helper", "function", 26, 27),
];

const apply = (text: string, edit: { changes: Array<{ from: number; to?: number; insert: string }> }) => {
  let out = text;
  for (const c of [...edit.changes].reverse()) out = out.slice(0, c.from) + c.insert + out.slice(c.to ?? c.from);
  return out;
};

const subjects = pythonTestSubjects(OUTLINE);
const pick = (...ids: string[]): PythonTestSubject[] => subjects.filter((s) => ids.includes(s.id));
const subject = (cls: string | null, name: string): PythonTestSubject => ({
  id: cls ? `${cls}.${name}` : name,
  cls,
  name,
  lines: { from: 0, to: 1 },
});

describe("pythonTestSubjects", () => {
  it("lists public functions and methods, __init__ included, in source order", () => {
    expect(subjects.map((s) => s.id)).toEqual(["TaskList.__init__", "TaskList.add", "TaskList.pending", "parse"]);
  });

  it("lists a repeated name once (overloads, conditional definitions)", () => {
    const repeated = pythonTestSubjects([
      item("f", "function", 0, 1),
      item("f", "function", 3, 4),
      item("f", "function", 6, 7),
    ]);
    expect(repeated.map((s) => s.id)).toEqual(["f"]);
  });

  it("preselects the function at the caret, else the class's methods", () => {
    expect(subjectsAtLine(subjects, 10).map((s) => s.id)).toEqual(["TaskList.add"]);
    expect(subjectsAtLine(subjects, 5).map((s) => s.id)).toEqual([
      "TaskList.__init__",
      "TaskList.add",
      "TaskList.pending",
    ]);
    expect(subjectsAtLine(subjects, 23).map((s) => s.id)).toEqual(["parse"]);
    expect(subjectsAtLine(subjects, 30)).toEqual([]);
  });
});

describe("pythonImportPath", () => {
  it("is relative to the innermost source root, else the project with `src/` dropped", () => {
    expect(pythonImportPath("/p/backend/app/core.py", "/p", ["/p/backend"])).toBe("app.core");
    expect(pythonImportPath("/p/src/tasks/models.py", "/p", [])).toBe("tasks.models");
    expect(pythonImportPath("/p/pkg/__init__.py", "/p", [])).toBe("pkg");
    expect(pythonImportPath("/p/scripts/my-tool.py", "/p", [])).toBeNull();
  });
});

describe("pythonTestClassName", () => {
  it("names a unittest class after the subject module", () => {
    expect(pythonTestClassName("/p/src/tasks/models.py")).toBe("TestModels");
    expect(pythonTestClassName("/p/src/task_list.py")).toBe("TestTaskList");
    expect(pythonTestClassName("/p/src/TestThing.py")).toBe("TestThing");
    expect(pythonTestClassName("/p/src/my-tool.py")).toBe("TestMyTool");
    expect(pythonTestClassName("/p/src/__init__.py")).toBe("TestInit");
  });
});

const setTestRunner = (testRunner: string) =>
  useProject.setState({ settings: { languages: { python: { testRunner } } } } as never);

describe("pythonTestDefaults", () => {
  afterEach(() => useProject.setState({ settings: null } as never));

  it("uses the test file Go to Test found, or its conventional path, with pytest", () => {
    expect(pythonTestDefaults("/p/src/tasks/models.py", null, "/p/tests/tasks/test_models.py")).toEqual({
      directory: "/p/tests/tasks",
      fileName: "test_models.py",
      className: "TestModels",
      framework: "pytest",
    });
    expect(
      pythonTestDefaults("/p/src/tasks/models.py", "/p/tests/models_test.py", "/p/tests/tasks/test_models.py"),
    ).toEqual({
      directory: "/p/tests",
      fileName: "models_test.py",
      className: "TestModels",
      framework: "pytest",
    });
  });

  it("follows an explicit unittest or pytest test runner setting", () => {
    setTestRunner("unittest");
    expect(pythonTestDefaults("/p/src/tasks/models.py", null, "/p/tests/tasks/test_models.py")).toEqual({
      directory: "/p/tests/tasks",
      fileName: "test_models.py",
      className: "TestModels",
      framework: "unittest",
    });
    setTestRunner("pytest");
    expect(
      pythonTestDefaults(
        "/p/src/tasks/models.py",
        "/p/tests/test_models.py",
        "/p/tests/tasks/test_models.py",
        "import unittest\n\n\nclass TestModels(unittest.TestCase):\n    pass\n",
      ),
    ).toEqual({
      directory: "/p/tests",
      fileName: "test_models.py",
      className: "TestModels",
      framework: "pytest",
    });
  });

  it("with Autodetect, defaults an existing unittest test file to unittest and pytest's to pytest", () => {
    const unittestText = "import unittest\n\n\nclass TestModels(unittest.TestCase):\n    pass\n";
    const pytestText = "import pytest\n\n\ndef test_models():\n    pass\n";
    const defaults = (text: string) =>
      pythonTestDefaults("/p/src/models.py", "/p/tests/test_models.py", "/p/tests/tasks/test_models.py", text);
    expect(defaults(unittestText).framework).toBe("unittest");
    const imported = defaults("from unittest import TestCase\n\n\nclass TestModels(TestCase):\n    pass\n");
    expect(imported.framework).toBe("unittest");
    expect(defaults(pytestText).framework).toBe("pytest");
    expect(defaults(`${unittestText}${pytestText}`).framework).toBe("pytest");
    // Autodetect only reads an existing file; without one the default stays pytest.
    expect(pythonTestDefaults("/p/src/models.py", null, "/p/tests/tasks/test_models.py", unittestText).framework).toBe(
      "pytest",
    );
  });

  it("falls back to pytest when the existing test file's text is missing", () => {
    setTestRunner("auto");
    expect(
      pythonTestDefaults("/p/src/tasks/models.py", "/p/tests/test_models.py", "/p/tests/tasks/test_models.py", null)
        .framework,
    ).toBe("pytest");
    expect(
      pythonTestDefaults("/p/src/tasks/models.py", "/p/tests/test_models.py", "/p/tests/tasks/test_models.py")
        .framework,
    ).toBe("pytest");
  });

  it("keeps the root slash of a test file at a Windows drive root", () => {
    expect(pythonTestDefaults("C:/src/models.py", null, "C:/test_models.py")).toEqual({
      directory: "C:/",
      fileName: "test_models.py",
      className: "TestModels",
      framework: "pytest",
    });
    expect(pythonTestDefaults("C:\\src\\models.py", "C:\\test_models.py", "C:/tests/test_models.py")).toEqual({
      directory: "C:/",
      fileName: "test_models.py",
      className: "TestModels",
      framework: "pytest",
    });
  });
});

describe("pythonTestFilePath", () => {
  it("joins a directory and bare file name, keeping the root", () => {
    expect(pythonTestFilePath("/p/tests/tasks/", "test_models.py")).toBe("/p/tests/tasks/test_models.py");
    expect(pythonTestFilePath("/", "test_models.py")).toBe("/test_models.py");
    expect(pythonTestFilePath("C:/", "test_models.py")).toBe("C:/test_models.py");
    expect(pythonTestFilePath("C:\\p\\tests\\", "test_models.py")).toBe("C:/p/tests/test_models.py");
  });
});

const settings = (patch: Partial<PythonTestSettings> = {}): PythonTestSettings => ({
  directory: "/p/tests",
  fileName: "test_models.py",
  className: "TestModels",
  framework: "pytest",
  ...patch,
});

describe("pythonTestProblem", () => {
  it("requires a directory, a .py file name and at least one method", () => {
    expect(pythonTestProblem(settings(), 1)).toBeNull();
    expect(pythonTestProblem(settings({ directory: "  " }), 1)).toBe("Enter a target directory");
    expect(pythonTestProblem(settings({ fileName: "" }), 1)).toBe("Enter a test file name");
    expect(pythonTestProblem(settings({ fileName: "tests/test_models.py" }), 1)).toBe(
      "The test file name must not contain a path",
    );
    expect(pythonTestProblem(settings({ fileName: "test_models" }), 1)).toBe("The test file name must end with .py");
    expect(pythonTestProblem(settings(), 0)).toBe("Select the methods to test");
  });

  it("requires an absolute target directory", () => {
    expect(pythonTestProblem(settings({ directory: "tests" }), 1)).toBe("Enter an absolute target directory");
    expect(pythonTestProblem(settings({ directory: "..\\tests" }), 1)).toBe("Enter an absolute target directory");
    expect(pythonTestProblem(settings({ directory: "C:\\p\\tests" }), 1)).toBeNull();
    expect(pythonTestProblem(settings({ directory: "C:/" }), 1)).toBeNull();
    expect(pythonTestProblem(settings({ directory: "\\\\server\\share\\tests" }), 1)).toBeNull();
  });

  it("requires a valid class identifier for unittest only", () => {
    expect(pythonTestProblem(settings({ className: "" }), 1)).toBeNull();
    expect(pythonTestProblem(settings({ framework: "unittest", className: "" }), 1)).toBe("Enter a test class name");
    expect(pythonTestProblem(settings({ framework: "unittest", className: "1Bad" }), 1)).toBe(
      "Test class name is not a valid identifier",
    );
    expect(pythonTestProblem(settings({ framework: "unittest", className: "class" }), 1)).toBe(
      "Test class name is not a valid identifier",
    );
    expect(pythonTestProblem(settings({ framework: "unittest", className: "TestModels" }), 1)).toBeNull();
  });
});

describe("pytestStubEdit", () => {
  it("writes a new file: the import, then functions, then a class per subject class", () => {
    const edit = pytestStubEdit("", "tasks.models", pick("parse", "TaskList.add", "TaskList.__init__"))!;
    const out = apply("", edit);
    expect(out).toBe(
      `from tasks.models import TaskList, parse


def test_parse():
    assert False


class TestTaskList:
    def test_init(self):
        assert False

    def test_add(self):
        assert False
`,
    );
    expect(out.slice(edit.caret).startsWith("assert False")).toBe(true);
    expect(out.slice(0, edit.caret)).toContain("def test_parse");
    expect(out.slice(0, edit.caret)).not.toContain("class TestTaskList");
  });

  it("adds only missing tests to an existing file and extends its import", () => {
    const text = `import pytest

from tasks.models import TaskList


class TestTaskList:
    def test_add(self):
        assert TaskList().add("x").title == "x"


def test_other():
    pass
`;
    const edit = pytestStubEdit(text, "tasks.models", pick("TaskList.add", "TaskList.pending", "parse"))!;
    const out = apply(text, edit);
    expect(out).toBe(`import pytest

from tasks.models import TaskList, parse


class TestTaskList:
    def test_add(self):
        assert TaskList().add("x").title == "x"

    def test_pending(self):
        assert False


def test_other():
    pass


def test_parse():
    assert False
`);
    // The first new test in the file: `test_pending`.
    expect(out.slice(0, edit.caret).endsWith("def test_pending(self):\n        ")).toBe(true);
  });

  it("adds an import after the existing ones when the module is not imported yet", () => {
    const text = `import os\n\n\ndef test_env():\n    assert os.sep\n`;
    const out = apply(text, pytestStubEdit(text, "tasks", pick("parse"))!);
    expect(out).toBe(
      `import os\nfrom tasks import parse\n\n\ndef test_env():\n    assert os.sep\n\n\ndef test_parse():\n    assert False\n`,
    );
  });

  it("keeps a class on the last line without a trailing newline apart from its new method, in the class's indent", () => {
    const text = `from m import TaskList\n\n\nclass TestTaskList:\n    def test_add(self):\n        pass`;
    const out = apply(text, pytestStubEdit(text, "m", pick("TaskList.pending", "parse"), "  ")!);
    expect(out).toBe(
      `from m import TaskList, parse\n\n\nclass TestTaskList:\n    def test_add(self):\n        pass\n\n    def test_pending(self):\n        assert False\n\n\ndef test_parse():\n  assert False\n`,
    );
  });

  it("adds methods to a tab-indented class with tabs", () => {
    const text = `from m import TaskList\n\n\nclass TestTaskList:\n\tdef test_add(self):\n\t\tpass\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("TaskList.pending"))!);
    expect(out).toBe(`${text}\n\tdef test_pending(self):\n\t\tassert False\n`);
  });

  it("puts an import after a last import line that has no newline", () => {
    const out = apply("import pytest", pytestStubEdit("import pytest", "m", pick("parse"))!);
    expect(out).toBe(`import pytest\nfrom m import parse\n\n\ndef test_parse():\n    assert False\n`);
  });

  it("puts the first import below a shebang, coding line and module docstring", () => {
    const text = `#!/usr/bin/env python\n# -*- coding: utf-8 -*-\n"""Tests.\n\nMore.\n"""\n\n\ndef test_a():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
    expect(
      out.startsWith(
        `#!/usr/bin/env python\n# -*- coding: utf-8 -*-\n"""Tests.\n\nMore.\n"""\n\nfrom m import parse\n\n\ndef test_a():`,
      ),
    ).toBe(true);
  });

  it("writes stubs without an import when the module has no importable name", () => {
    const out = apply("", pytestStubEdit("", null, pick("parse"))!);
    expect(out).toBe(`\n\ndef test_parse():\n    assert False\n`.replace(/^\n+/, ""));
  });

  it("does not import a name the file already imports from elsewhere (a package re-export)", () => {
    const text = `from tasks import Priority, TaskList\n\n\ndef test_x():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "tasks.models", pick("TaskList.add", "parse"))!);
    expect(out).toBe(
      `from tasks import Priority, TaskList\nfrom tasks.models import parse\n\n\ndef test_x():\n    pass\n\n\ndef test_parse():\n    assert False\n\n\nclass TestTaskList:\n    def test_add(self):\n        assert False\n`,
    );
  });

  it("reads a parenthesized import over several lines and adds a new one after it", () => {
    const text = `import os\nfrom tasks.models import (\n    TaskList,  # the list\n)\n\n\ndef test_env():\n    assert os.sep\n`;
    const out = apply(text, pytestStubEdit(text, "tasks.models", pick("TaskList.add", "parse"))!);
    expect(
      out.startsWith(
        `import os\nfrom tasks.models import (\n    TaskList,  # the list\n)\nfrom tasks.models import parse\n`,
      ),
    ).toBe(true);
    expect(out).not.toContain("import TaskList");
  });

  it("reads a backslash-continued import", () => {
    const text = `from tasks.models import Priority, \\\n    TaskList\n\n\ndef test_x():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "tasks.models", pick("TaskList.add"))!);
    expect(out.split("\n").slice(0, 3)).toEqual(["from tasks.models import Priority, \\", "    TaskList", ""]);
    expect(out).toContain("class TestTaskList:");
  });

  it("leaves a star import alone and imports the name below it", () => {
    const text = `from m import *\n\n\ndef test_x():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
    expect(out.startsWith("from m import *\nfrom m import parse\n\n\ndef test_x():")).toBe(true);
  });

  it("does not add names to the statement after a `;`", () => {
    const text = `from m import other; LIMIT = 1\n\n\ndef test_x():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
    expect(out.startsWith("from m import other; LIMIT = 1\nfrom m import parse\n")).toBe(true);
  });

  it("reads every import of a line joined by `;`", () => {
    const text = `from os import sep; from m import parse\n`;
    expect(apply(text, pytestStubEdit(text, "m", pick("parse"))!)).toBe(
      `${text}\n\ndef test_parse():\n    assert False\n`,
    );
  });

  it("does not take a docstring line for an import", () => {
    const text = `"""Tests.\n\nfrom m import other\nimport this module first\n"""\n\n\ndef test_x():\n    pass\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
    expect(
      out.startsWith(`${text.slice(0, text.indexOf("\n\n\ndef"))}\n\nfrom m import parse\n\n\ndef test_x():`),
    ).toBe(true);
  });

  it("puts the first import below a docstring in parentheses or with an escaped quote", () => {
    for (const doc of [`("""Tests."""\n "More.")`, `"""Say \\"""hi\\"""\nthere."""`, `'It\\'s a test'`]) {
      const text = `${doc}\n\nx = 1\n`;
      const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
      expect(out.startsWith(`${doc}\n\nfrom m import parse\n`)).toBe(true);
    }
  });

  it("puts the first import above a statement that only starts with a string", () => {
    const text = `"a b".split()\n`;
    expect(apply(text, pytestStubEdit(text, "m", pick("parse"))!).startsWith(`from m import parse\n\n\n"a b"`)).toBe(
      true,
    );
  });

  it("adds a method below a multi-line string that reaches the first column", () => {
    const text = `from m import TaskList


class TestTaskList:
    def test_add(self):
        text = """
# title
def test_pending():
class TestOther:
"""
        assert TaskList().add(text)


def test_x():
    pass
`;
    const out = apply(text, pytestStubEdit(text, "m", pick("TaskList.pending"))!);
    expect(out).toBe(text.replace("add(text)\n", "add(text)\n\n    def test_pending(self):\n        assert False\n"));
  });

  it("adds a method to a class whose bases or last call close in the first column", () => {
    const text = `from m import TaskList


class TestTaskList(
    Base,
):
    def test_add(self):
        check(
    "a",
)
`;
    const out = apply(text, pytestStubEdit(text, "m", pick("TaskList.pending"))!);
    expect(out).toBe(`${text}\n    def test_pending(self):\n        assert False\n`);
  });

  it("does not take a test named in a string for an existing one", () => {
    const text = `from m import parse\n\nSOURCE = """\ndef test_parse():\n    pass\n"""\n`;
    expect(apply(text, pytestStubEdit(text, "m", pick("parse"))!)).toBe(
      `${text}\n\ndef test_parse():\n    assert False\n`,
    );
  });

  it("still sees the tests below a bracket that isn't closed", () => {
    const text = `from m import TaskList\n\nx = foo(\n\nclass TestTaskList:\n    y = [\n    def test_add(self):\n        pass\n`;
    expect(pytestStubEdit(text, "m", pick("TaskList.add"))).toBeNull();
  });

  it("ends a class at the code below it when a bracket above isn't closed", () => {
    // An f-string that reuses its quotes (Python 3.12) looks like one: the `#` starts no comment.
    for (const call of ["foo(", `foo(f"{"#".join(x)}")`]) {
      const cls = `from m import TaskList\n\n\nclass TestTaskList:\n    def test_add(self):\n        ${call}\n`;
      const text = `${cls}\nx = 1\ny = 2\n`;
      expect(apply(text, pytestStubEdit(text, "m", pick("TaskList.pending"))!)).toBe(
        `${cls}\n    def test_pending(self):\n        assert False\n\nx = 1\ny = 2\n`,
      );
    }
  });

  it("reads the names of an import whose bracket isn't closed, and adds nothing inside it", () => {
    const text = `from m import (\n    parse,\n\ndef test_x():\n    pass\n`;
    expect(apply(text, pytestStubEdit(text, "m", pick("parse"))!)).toBe(
      `${text}\n\ndef test_parse():\n    assert False\n`,
    );
    const more = apply(text, pytestStubEdit(text, "m", pick("TaskList.add"))!);
    expect(more.startsWith("from m import (\n    parse,\nfrom m import TaskList\n\ndef test_x")).toBe(true);
  });

  it("still sees the tests below a triple quote that isn't closed", () => {
    const text = `from m import parse\n\nx = """abc\n\ndef test_parse():\n    pass\n`;
    expect(pytestStubEdit(text, "m", pick("parse"))).toBeNull();
  });

  it("reads a long leading string at once", () => {
    const text = `"${"a".repeat(5000)}".split()\n`;
    const out = apply(text, pytestStubEdit(text, "m", pick("parse"))!);
    expect(out.startsWith(`from m import parse\n\n\n"aaa`)).toBe(true);
  });

  it("is null when every chosen test exists", () => {
    const text = `from m import parse\n\n\ndef test_parse():\n    pass\n`;
    expect(pytestStubEdit(text, "m", pick("parse"))).toBeNull();
  });
});

describe("unittestStubEdit", () => {
  it("writes a new file: unittest and module imports, then one TestCase class", () => {
    const edit = unittestStubEdit(
      "",
      "tasks.models",
      pick("parse", "TaskList.add", "TaskList.__init__"),
      "TestModels",
    )!;
    const out = apply("", edit);
    expect(out).toBe(`import unittest
from tasks.models import TaskList, parse


class TestModels(unittest.TestCase):
    def test_init(self):
        assert False

    def test_add(self):
        assert False

    def test_parse(self):
        assert False
`);
    expect(out.slice(edit.caret).startsWith("assert False")).toBe(true);
    expect(out.slice(0, edit.caret).endsWith("def test_init(self):\n        ")).toBe(true);
  });

  it("adds missing methods to the named existing class and imports what it lacks", () => {
    const text = `from tasks.models import TaskList


class TestModels(unittest.TestCase):
    def test_existing(self):
        pass
`;
    const edit = unittestStubEdit(
      text,
      "tasks.models",
      pick("TaskList.add", "TaskList.pending", "parse"),
      "TestModels",
    )!;
    const out = apply(text, edit);
    expect(out).toBe(`import unittest
from tasks.models import TaskList, parse


class TestModels(unittest.TestCase):
    def test_existing(self):
        pass

    def test_add(self):
        assert False

    def test_pending(self):
        assert False

    def test_parse(self):
        assert False
`);
    expect(out.slice(0, edit.caret).endsWith("def test_add(self):\n        ")).toBe(true);
  });

  it("keeps an existing unittest import and a tab-indented class without a final newline", () => {
    const text = `import os, unittest\n\n\nclass TestModels(unittest.TestCase):\n\tdef test_add(self):\n\t\tpass`;
    const out = apply(text, unittestStubEdit(text, null, pick("TaskList.pending"), "TestModels")!);
    expect(out).toBe(`${text}\n\n\tdef test_pending(self):\n\t\tassert False\n`);
  });

  it("gives every subject whose bare name is shared a scoped method name", () => {
    const chosen: PythonTestSubject[] = [
      { id: "A.run", cls: "A", name: "run", lines: { from: 0, to: 1 } },
      { id: "B.run", cls: "B", name: "run", lines: { from: 0, to: 1 } },
      { id: "B.step", cls: "B", name: "step", lines: { from: 0, to: 1 } },
      { id: "step", cls: null, name: "step", lines: { from: 0, to: 1 } },
    ];
    const out = apply("", unittestStubEdit("", "m", chosen, "TestM")!);
    expect(out).toContain("    def test_A_run(self):\n        assert False\n");
    expect(out).toContain("    def test_B_run(self):\n        assert False\n");
    expect(out).toContain("    def test_B_step(self):\n        assert False\n");
    expect(out).toContain("    def test_step(self):\n        assert False\n");
    expect(out).not.toContain("    def test_run(self):");
    expect(unittestStubEdit(out, "m", chosen, "TestM")).toBeNull();
  });

  it("puts new imports after a future import", () => {
    const text = `from __future__ import annotations\n\n\ndef test_a():\n    pass\n`;
    const out = apply(text, unittestStubEdit(text, "m", pick("parse"), "TestM")!);
    expect(
      out.startsWith(`from __future__ import annotations\nimport unittest\nfrom m import parse\n\n\ndef test_a():`),
    ).toBe(true);
    expect(out).toContain("class TestM(unittest.TestCase):");
  });

  it("writes stubs without a module import when the module has no importable name", () => {
    const out = apply("", unittestStubEdit("", null, pick("parse"), "TestParse")!);
    expect(out).toBe(`import unittest


class TestParse(unittest.TestCase):
    def test_parse(self):
        assert False
`);
  });

  it("recognizes a conventional test_<name> in the class as covering the only subject with that name", () => {
    const text = `import unittest

from m import TaskList


class TestModels(unittest.TestCase):
    def test_add(self):
        pass
`;
    expect(unittestStubEdit(text, "m", [subject("TaskList", "add")], "TestModels")).toBeNull();
  });

  it("keeps a conventional existing test_add while adding a missing method", () => {
    const text = `import unittest

from m import TaskList


class TestModels(unittest.TestCase):
    def test_add(self):
        pass
`;
    const chosen = [subject("TaskList", "add"), subject("TaskList", "pending")];
    const out = apply(text, unittestStubEdit(text, "m", chosen, "TestModels")!);
    expect(out).toBe(`${text}\n    def test_pending(self):\n        assert False\n`);
    expect(out).not.toContain("test_TaskList_add");
  });

  it("is idempotent when a plain test it created is recognized on a re-run", () => {
    const chosen = [subject("TaskList", "add")];
    const first = apply("", unittestStubEdit("", "m", chosen, "TestModels")!);
    expect(first).toContain("    def test_add(self):\n        assert False\n");
    expect(unittestStubEdit(first, "m", chosen, "TestModels")).toBeNull();
  });

  it("scopes methods whose plain name is shared, leaving an ambiguous plain test alone", () => {
    const text = `import unittest


class TestModels(unittest.TestCase):
    def test_run(self):
        pass
`;
    const chosen = [subject("Model", "run"), subject("Other", "run")];
    const edit = unittestStubEdit(text, "m", chosen, "TestModels")!;
    const out = apply(text, edit);
    expect(out).toContain("from m import Model, Other\n");
    expect(out).toContain("    def test_Model_run(self):\n        assert False\n");
    expect(out).toContain("    def test_Other_run(self):\n        assert False\n");
    expect(out).not.toContain("    def test_run(self):\n        assert False");
    expect(unittestStubEdit(out, "m", chosen, "TestModels")).toBeNull();
  });

  it("recognizes scoped names from an earlier run beside an ambiguous plain test", () => {
    const text = `import unittest

from m import Model, Other


class TestModels(unittest.TestCase):
    def test_run(self):
        pass

    def test_Model_run(self):
        pass
`;
    const chosen = [subject("Model", "run"), subject("Other", "run")];
    const out = apply(text, unittestStubEdit(text, "m", chosen, "TestModels")!);
    expect(out).toContain("    def test_Other_run(self):\n        assert False\n");
    expect(out).not.toContain("    def test_Model_run(self):\n        assert False");
  });

  it("keeps the plain name for a top-level function when a method shares it", () => {
    const chosen = [subject(null, "run"), subject("Model", "run")];
    const out = apply("", unittestStubEdit("", "m", chosen, "TestM")!);
    expect(out).toContain("    def test_run(self):\n        assert False\n");
    expect(out).toContain("    def test_Model_run(self):\n        assert False\n");
    expect(unittestStubEdit(out, "m", chosen, "TestM")).toBeNull();
  });

  it("recognizes a previously generated scoped test name instead of adding a duplicate", () => {
    const text = `import unittest

from m import Model


class TestModels(unittest.TestCase):
    def test_Model_run(self):
        pass
`;
    expect(unittestStubEdit(text, "m", [subject("Model", "run")], "TestModels")).toBeNull();
  });

  it("does not reuse a class that is not a unittest.TestCase", () => {
    const text = `from m import Model


class TestModels:
    def test_existing(self):
        pass
`;
    expect(unittestStubEdit(text, "m", [subject("Model", "run")], "TestModels")).toBeNull();
    expect(pythonTestClassConflict(text, "TestModels")).toBe(true);
  });

  it("recognizes bare and dotted TestCase bases and ignores unrelated classes", () => {
    const bare = `from unittest import TestCase\n\n\nclass TestModels(TestCase):\n    pass\n`;
    const dotted = `import unittest\n\n\nclass TestModels(Mixin, unittest.TestCase):\n    pass\n`;
    expect(pythonTestClassConflict(bare, "TestModels")).toBe(false);
    expect(pythonTestClassConflict(dotted, "TestModels")).toBe(false);
    expect(pythonTestClassConflict("class Other:\n    pass\n", "TestModels")).toBe(false);
  });

  it("recognizes aliased, inherited and multiline TestCase bases", () => {
    const alias = `from unittest import TestCase as TC


class TestModels(TC):
    pass
`;
    const inherited = `import unittest


class Base(unittest.TestCase):
    pass


class TestModels(Base):
    pass
`;
    const multiline = `import unittest


class TestModels(
    unittest.TestCase,
):
    pass
`;
    expect(pythonTestClassConflict(alias, "TestModels")).toBe(false);
    expect(pythonTestClassConflict(inherited, "Base")).toBe(false);
    expect(pythonTestClassConflict(inherited, "TestModels")).toBe(false);
    expect(pythonTestClassConflict(multiline, "TestModels")).toBe(false);
  });

  it("appends methods to a class with an aliased, inherited or multiline TestCase base", () => {
    const alias = `from unittest import TestCase as TC


class TestModels(TC):
    def test_existing(self):
        pass
`;
    const inherited = `import unittest


class Base(unittest.TestCase):
    pass


class TestModels(Base):
    def test_existing(self):
        pass
`;
    const multiline = `import unittest


class TestModels(
    unittest.TestCase,
):
    def test_existing(self):
        pass
`;
    const chosen = [subject("Model", "run")];
    for (const text of [alias, inherited, multiline]) {
      const out = apply(text, unittestStubEdit(text, "m", chosen, "TestModels")!);
      expect(out).toContain("from m import Model\n");
      expect(out).toContain("    def test_run(self):\n        assert False\n");
      expect(out.indexOf("def test_existing")).toBeLessThan(out.indexOf("def test_run"));
    }
  });

  it("is null when every chosen test exists in the named class", () => {
    const text = `import unittest

from m import parse


class TestM(unittest.TestCase):
    def test_parse(self):
        pass
`;
    expect(unittestStubEdit(text, "m", pick("parse"), "TestM")).toBeNull();
  });
});
