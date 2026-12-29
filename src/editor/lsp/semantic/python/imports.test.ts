import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  importChanges,
  importContext,
  importLine,
  importedFrom,
  neededImports,
  placeImports,
  topLevelBindings,
} from "./imports";

const models = `from __future__ import annotations

import os
from datetime import date
from enum import IntEnum
from .util import (
    slug,
    clean as tidy,
)

Alias = dict[str, int]


class Priority(IntEnum):
    LOW = 1


class TaskList:
    def add(self, title: str, priority: Priority = Priority.NORMAL, due: date | None = None) -> Task:
        pass
`.split("\n");

describe("override imports", () => {
  it("reads the top-level bindings of a module", () => {
    const b = topLevelBindings(models);
    expect(b.get("date")).toEqual({ import: "from datetime import date" });
    expect(b.get("os")).toEqual({ import: "import os" });
    expect(b.get("tidy")).toEqual({ import: "from .util import clean as tidy" });
    expect(b.get("slug")).toEqual({ import: "from .util import slug" });
    expect(b.get("Priority")).toEqual({ defined: true });
    expect(b.get("Alias")).toEqual({ defined: true });
    expect(b.has("add")).toBe(false);
  });

  it("finds where a base class is imported from", () => {
    const current = [
      "from tasks.models import TaskList",
      "import abc",
      "from tasks import models",
      "import numpy as np",
    ];
    expect(importedFrom(current, "TaskList")).toBe("tasks.models");
    expect(importedFrom(current, "abc.ABC")).toBe("abc");
    expect(importedFrom(current, "models.Base")).toBe("tasks.models");
    expect(importedFrom(current, "np.ndarray")).toBe("numpy");
    expect(importedFrom(current, "Local")).toBeNull();
  });

  it("imports the names a copied signature needs, as the base module binds them", () => {
    const sig = ["str", "Priority", "NORMAL", "date", "None", "Task"];
    const current = topLevelBindings(["from tasks.models import TaskList", "from datetime import date"]);
    expect(neededImports(sig, current, topLevelBindings(models), "tasks.models")).toEqual([
      "from tasks.models import Priority",
    ]);
    expect(neededImports(["slug", "None"], current, topLevelBindings(models), "tasks.models")).toEqual([]);
    expect(neededImports(["slug", "None"], current, topLevelBindings(models), "")).toEqual(["from .util import slug"]);
    expect(neededImports(sig, new Map(), topLevelBindings(models), null)).toEqual(["from datetime import date"]);
  });

  it("puts new imports after the last import, else after the module docstring", () => {
    expect(importLine(models)).toBe(9);
    expect(importLine(["from x import a, \\", "    b", "", "y = 1"])).toBe(2);
    expect(topLevelBindings(["from x import a, \\", "    b"]).get("b")).toEqual({ import: "from x import b" });
    expect(importLine(['"""Doc', 'string."""', "# note", "", "class A:", "    pass"])).toBe(4);
    expect(importLine(['"""Doc."""', "x = 1"])).toBe(1);
    expect(importLine(["class A:", "    pass"])).toBe(0);
  });

  it("adds names to an existing one-line import of the module, else one new line per module", () => {
    const lines = ["from tasks.models import TaskList", "from x import (a,", "  b)"];
    expect(
      placeImports(lines, [
        "from tasks.models import Priority",
        "from datetime import date",
        "from tasks.models import Task",
        "from x import c",
        "import os",
        "from datetime import time",
      ]),
    ).toEqual({
      appended: new Map([[0, ", Priority, Task"]]),
      added: ["import os", "from datetime import date, time", "from x import c"],
    });
  });

  /** `source` with `from typing import Optional` added. */
  const imported = (source: string) => {
    let text = source;
    for (const { from, insert } of importChanges(Text.of(source.split("\n")), [
      "from typing import Optional",
    ]).reverse())
      text = text.slice(0, from) + insert + text.slice(from);
    return text;
  };
  const added = "from typing import Optional\n";

  it.each([
    ["a license comment", "# Copyright\n"],
    ["a shebang and a coding line", "#!/usr/bin/env python3\n# coding: utf-8\n\n"],
    ["blank lines", "\n\n"],
  ])("keeps the module docstring first after %s", (_, head) => {
    expect(imported(`${head}"""Doc.\n\nMore.\n"""\nx = 1\n`)).toBe(`${head}"""Doc.\n\nMore.\n"""\n${added}x = 1\n`);
  });

  it("knows a docstring in any quotes, but no other string", () => {
    for (const doc of [
      `"Doc."`,
      `'Doc.'`,
      `r"""Doc."""`,
      `"""It's "it"."""`,
      `"""Doc.\\"""."""`,
      `"a" "b"`,
      `("Doc.")`,
      `"""Doc."""; y = 2`,
    ])
      expect(imported(`${doc}\nx = 1\n`)).toBe(`${doc}\n${added}x = 1\n`);
    for (const code of [`b"Doc."`, `f"Doc."`, `"Doc.".strip()`])
      expect(imported(`${code}\nx = 1\n`)).toBe(`${added}${code}\nx = 1\n`);
  });

  it("takes no line of a string for an import", () => {
    const doc = '"""Example:\n\nfrom typing import List\nimport this\n"""\n';
    expect(imported(`${doc}\nx = 1\n`)).toBe(`${doc}\n${added}x = 1\n`);
    expect(imported(`${doc}import os\nx = 1\n`)).toBe(`${doc}import os\n${added}x = 1\n`);
    const code = 'import os\nSQL = """\nfrom typing import List\n"""\n';
    expect(imported(code)).toBe(`import os\n${added}SQL = """\nfrom typing import List\n"""\n`);
    expect(topLevelBindings(code.split("\n")).has("List")).toBe(false);
  });

  it("reads on after a very long string", () => {
    const code = `import os\nDATA = """${"QUJD".repeat(500_000)}"""\nimport sys\n`;
    expect(imported(`${code}x = 1\n`)).toBe(`${code}${added}x = 1\n`);
  });

  it("goes below a parenthesised import whose comments have parentheses", () => {
    for (const code of [
      "from m import (  # noqa (x)\n    a,\n)\n",
      "from m import (\n    a,  # see f()\n    b,\n)\n",
      "from m import (\n    a,  # :(\n)\n",
    ])
      expect(imported(`${code}\nx = 1\n`)).toBe(`${code}${added}\nx = 1\n`);
  });

  it("goes below an import whose list isn't closed yet, not to the end of the file", () => {
    expect(imported("from m import (\n    a,\n\ndef f():\n    pass\n")).toBe(
      `from m import (\n    a,\n\n${added}def f():\n    pass\n`,
    );
    for (const next of ["X = 1", "print(X)", "if X:", '"text"'])
      expect(imported(`from m import (\n    a,\n\n${next}\ny = 2\n`)).toBe(
        `from m import (\n    a,\n\n${added}${next}\ny = 2\n`,
      );
    // Names may stand in the first column of a list that is closed.
    const list = "from m import (\na,\nb as c\n)\n";
    expect(imported(`${list}x = 1\n`)).toBe(`${list}${added}x = 1\n`);
  });

  it("extends only an import that takes another name at its end", () => {
    expect(imported("from typing import Any\n")).toBe("from typing import Any, Optional\n");
    for (const line of [
      "from typing import *",
      "from typing import Any; import os",
      "from typing import Any  # noqa",
      "from typing import (Any)",
    ])
      expect(imported(`${line}\nx = 1\n`)).toBe(`${line}\n${added}x = 1\n`);
  });

  it("reads every name of an import with comments, and each statement of a line", () => {
    const b = topLevelBindings(["from m import (  # m", "    a,  # one", "    b as c,  # two (2)", "    d,", ")"]);
    expect(b.get("a")).toEqual({ import: "from m import a" });
    expect(b.get("c")).toEqual({ import: "from m import b as c" });
    expect(b.get("d")).toEqual({ import: "from m import d" });
    const line = topLevelBindings(["import os; from re import sub; x = 1", "def f(): a = 1; y = 2"]);
    expect([...line.keys()]).toEqual(["os", "sub", "x", "f"]);
  });
});

describe("importContext", () => {
  /** Plans `statements` for `source`, checks parity with `importChanges`, and returns the edited text. */
  const planned = (source: string, statements: readonly string[]) => {
    const doc = Text.of(source.split("\n"));
    const context = importContext(doc);
    expect(context.lines).toEqual(doc.toJSON());
    const changes = context.changes(statements);
    expect(changes).toEqual(importChanges(doc, statements));
    let text = source;
    for (const { from, insert } of [...changes].reverse()) text = text.slice(0, from) + insert + text.slice(from);
    return { changes, text };
  };

  it("inserts a new module line after existing imports like importChanges", () => {
    const { changes, text } = planned("import os\nfrom typing import Any\n\nx = 1\n", [
      "from shop.models import Order",
    ]);
    expect(changes).toEqual([{ from: 33, insert: "from shop.models import Order\n" }]);
    expect(text).toBe("import os\nfrom typing import Any\nfrom shop.models import Order\n\nx = 1\n");
  });

  it("appends a name to an existing one-line import like importChanges", () => {
    const { changes, text } = planned("from shop.models import Order\n\nx = 1\n", [
      "from shop.models import OrderLine",
    ]);
    expect(changes).toEqual([{ from: 29, insert: ", OrderLine" }]);
    expect(text).toBe("from shop.models import Order, OrderLine\n\nx = 1\n");
  });

  it("matches importChanges on empty and import-free documents", () => {
    expect(planned("", ["from shop.models import Order"])).toEqual({
      changes: [{ from: 0, insert: "\nfrom shop.models import Order" }],
      text: "\nfrom shop.models import Order",
    });
    expect(planned("x = 1\ny = 2\n", ["from shop.models import Order"])).toEqual({
      changes: [{ from: 0, insert: "from shop.models import Order\n" }],
      text: "from shop.models import Order\nx = 1\ny = 2\n",
    });
  });

  it("places imports after a lone module docstring like importChanges", () => {
    expect(planned('"""Doc."""\n', ["from shop.models import Order"])).toEqual({
      changes: [{ from: 11, insert: "\nfrom shop.models import Order" }],
      text: '"""Doc."""\n\nfrom shop.models import Order',
    });
  });

  it("groups statements passed together like importChanges", () => {
    const { changes, text } = planned("import os\nfrom shop.models import Order\n\nx = 1\n", [
      "from shop.models import OrderLine",
      "from shop.models import OrderItem",
      "from billing import Invoice",
      "from billing import Payment",
      "import json",
      "from shop.types import Color",
    ]);
    expect(changes).toEqual([
      { from: 39, insert: ", OrderLine, OrderItem" },
      { from: 40, insert: "import json\nfrom billing import Invoice, Payment\nfrom shop.types import Color\n" },
    ]);
    expect(text).toBe(
      "import os\nfrom shop.models import Order, OrderLine, OrderItem\n" +
        "import json\nfrom billing import Invoice, Payment\nfrom shop.types import Color\n\nx = 1\n",
    );
  });

  it("keeps matching importChanges across repeated calls", () => {
    const doc = Text.of("from shop.models import Order\n\nx = 1\n".split("\n"));
    const context = importContext(doc);
    for (const statements of [
      ["from shop.models import OrderLine"],
      ["from billing import Invoice"],
      ["from shop.models import OrderItem"],
      ["from billing import Payment", "import json"],
    ])
      expect(context.changes(statements)).toEqual(importChanges(doc, statements));
  });
});
