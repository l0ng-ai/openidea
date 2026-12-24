import { describe, expect, it } from "vitest";
import type { OutlineItem } from "@/platform/ipc";
import {
  pytestStubEdit,
  pythonImportPath,
  pythonTestSubjects,
  subjectsAtLine,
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
