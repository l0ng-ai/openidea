import { describe, expect, it, vi } from "vitest";
import { IpcError } from "@/platform/ipc";
import { writeBeside } from "./convert";
import { notebookCells, notebookToScript, scriptToCells, scriptToNotebook } from "./script";

describe("notebookToScript", () => {
  it("writes # %% cells, comments Markdown, raw cells and IPython-only lines", () => {
    const script = notebookToScript([
      { cellType: "markdown", source: "# Title\n\nSome *text*" },
      { cellType: "code", source: "%matplotlib inline\nimport os\n!pip list\nx = 1\n" },
      { cellType: "code", source: "%%bash\necho hi" },
      { cellType: "raw", source: "raw text" },
      { cellType: "code", source: "" },
    ]);
    expect(script).toBe(
      [
        "# %% [markdown]\n# # Title\n#\n# Some *text*",
        "# %%\n# %matplotlib inline\nimport os\n# !pip list\nx = 1",
        "# %%\n# %%bash\n# echo hi",
        "# %% [raw]\n# raw text",
        "# %%",
      ].join("\n\n") + "\n",
    );
  });

  it("keeps Python operators on continuation lines and comments a following magic", () => {
    const code = ["n = (17", "     % 5", ")", "ok = (n", "      != 0)", "print(n, ok)"].join("\n");
    expect(notebookToScript([{ cellType: "code", source: code + "\n%time n" }])).toBe(`# %%\n${code}\n# %time n\n`);
  });

  it("keeps a modulo expression continued with a backslash", () => {
    const source = "n = 17 \\\n    % divisor";
    expect(notebookToScript([{ cellType: "code", source }])).toBe(`# %%\n${source}\n`);
  });

  it("ignores brackets in strings and comments when identifying IPython escapes", () => {
    const source = ['s = "("  # [', "!pwd", 'text = """', "% literal", '"""', "?len"].join("\n");
    expect(notebookToScript([{ cellType: "code", source }])).toBe(
      ["# %%", 's = "("  # [', "# !pwd", 'text = """', "% literal", '"""', "# ?len", ""].join("\n"),
    );
  });

  const converted = (source: string) =>
    notebookToScript([{ cellType: "code", source }])
      .replace(/^# %%\n/, "")
      .replace(/\n$/, "");

  it("comments assignments from a magic or a shell command", () => {
    for (const line of [
      "files = !ls *.csv",
      'out=!echo "it\'s ("',
      "t = %timeit -o f()",
      "a, b = !cat f",
      "d['k'] = !ls",
    ])
      expect(converted(`${line}\nx = 1`)).toBe(`# ${line}\nx = 1`);
  });

  it("comments help requests that end with a question mark", () => {
    for (const line of ["df?", "df.head??", "%time?", "x[0]? "])
      expect(converted(`${line}\nx = 1`)).toBe(`# ${line}\nx = 1`);
    expect(converted("f(\n  1,\n)?\nx = 1")).toBe("# f(\n#   1,\n# )?\nx = 1");
  });

  it("comments every line of a command continued with a backslash", () => {
    expect(converted("!pip install \\\n  numpy \\\n  pandas\nx = 1")).toBe(
      "# !pip install \\\n#   numpy \\\n#   pandas\nx = 1",
    );
    expect(converted("out = !ls \\\n  -la\nx = 1")).toBe("# out = !ls \\\n#   -la\nx = 1");
    expect(converted("!ls \\")).toBe("# !ls \\");
  });

  it("keeps a block whose only statement is commented out", () => {
    expect(converted("try:\n    import x\nexcept ImportError:\n    !pip install \\\n      x\ny = 1")).toBe(
      "try:\n    import x\nexcept ImportError:\n    pass  # !pip install \\\n#       x\ny = 1",
    );
    expect(converted("if a:\n\tn = !nproc")).toBe("if a:\n\tpass  # n = !nproc");
    expect(converted("\n !ls")).toBe("\n#  !ls");
    expect(converted("    # why\nif a:\n  !ls")).toBe("    # why\nif a:\n  pass  # !ls");
  });

  it("keeps the block header in front of a commented assignment", () => {
    expect(converted("try: f = !ls\nexcept OSError: f = []")).toBe("try: pass  # f = !ls\nexcept OSError: f = []");
    expect(converted("if (a and\n    b[1:]): f = !ls \\\n  -l\nelse: f = 1")).toBe(
      "if (a and\n    b[1:]): pass  # f = !ls \\\n#   -l\nelse: f = 1",
    );
    expect(converted("if n := g(): f = !ls")).toBe("if n := g(): pass  # f = !ls");
    expect(converted("f: list = !ls")).toBe("# f: list = !ls");
  });

  it("leaves Python with the same characters alone", () => {
    const source = [
      "ok = a != b",
      "n %= 3",
      'url = "http://h/?q=!x"',
      "s = '= !ls'  # why?",
      "f(a=1, b='?')",
      'print(f"{n = !r}")',
      'doc = """',
      "x = !ls",
      "df?",
      '"""',
      "z = (a",
      "  % b)",
    ].join("\n");
    expect(converted(source)).toBe(source);
  });

  it("escapes a commented line that would read as a cell marker", () => {
    expect(notebookToScript([{ cellType: "markdown", source: "%% a\n  %% b\n\\%% c\nd %% e\n%f\n# %% g" }])).toBe(
      "# %% [markdown]\n# \\%% a\n#   \\%% b\n# \\\\%% c\n# d %% e\n# %f\n# # %% g\n",
    );
    expect(converted("%%mermaid\ngraph TD\n%% the flow")).toBe("# %%mermaid\n# graph TD\n# \\%% the flow");
    expect(converted("\n  %%bash\n  %% a")).toBe("#   %%bash\n#   \\%% a");
  });

  it("escapes a comment in code that would read as a cell marker", () => {
    expect(converted("# %%time\nx = 1\n#%% a\n#  %% b\n# \\%% c")).toBe(
      "# \\%%time\nx = 1\n#\\%% a\n#  \\%% b\n# \\\\%% c",
    );
    expect(converted("!ls\n# %% a")).toBe("# !ls\n# \\%% a");
    // Once, also where the line is commented out here.
    expect(converted("x = 1\n%%time\n!echo a \\\n%% b")).toBe("x = 1\n# \\%%time\n# !echo a \\\n# \\%% b");
    const source =
      'x = 1  # %% a\n    # %% b\n# # %% c\n## %% d\n# 5 %% e\ntext = """\n# %% f\n"""\nf("%s"\n% """\n# %% g\n""")';
    expect(converted(source)).toBe(source);
  });

  it("writes the title and tags of a cell on its marker", () => {
    const marker = (cellType: string, metadata: unknown) => notebookToScript([{ cellType, source: "", metadata }]);
    const metadata = { title: " Load\n data ", tags: ["a", "b"], collapsed: true };
    expect(marker("code", metadata)).toBe('# %% Load data tags=["a","b"]\n');
    expect(marker("markdown", metadata)).toBe('# %% [markdown] Load data tags=["a","b"]\n');
    expect(marker("raw", { title: "x" })).toBe("# %% [raw] x\n");
    // As a title these would turn the code into text.
    expect(marker("code", { title: "md notes", tags: ["a"] })).toBe('# %% tags=["a"]\n');
    expect(marker("code", { title: "Notes [markdown]" })).toBe("# %%\n");
    expect(marker("code", { title: 'x tags=["q"]' })).toBe("# %%\n");
    expect(marker("code", { title: 'x tags=["q"]', tags: ["a"] })).toBe('# %% tags=["a"]\n');
    expect(marker("code", { tags: ["a\u2028b"] })).toBe("# %%\n");
    for (const other of [{}, null, undefined, [], { title: 1, tags: "a" }, { title: " ", tags: [] }])
      expect(marker("code", other)).toBe("# %%\n");
  });

  it("leaves out a title that Python would read as the encoding of the file", () => {
    const cell = { cellType: "code", source: "", metadata: { title: "Encoding: one-hot", tags: ["a"] } };
    expect(notebookToScript([cell, cell])).toBe('# %% tags=["a"]\n\n# %% Encoding: one-hot tags=["a"]\n');
    expect(notebookToScript([{ ...cell, metadata: { tags: ["coding:x"] } }])).toBe("# %%\n");
  });

  it("leaves out the title of a cell with a cell magic, which would read as a marker below it", () => {
    const cells = [{ cellType: "code", source: "%%bash\necho hi", metadata: { title: "List", tags: ["a"] } }];
    expect(notebookToScript(cells)).toBe("# %%\n# %%bash\n# echo hi\n");
  });

  it("keeps an empty notebook empty", () => {
    expect(notebookToScript([])).toBe("");
  });
});

describe("scriptToCells", () => {
  it("reads the cells notebookToScript writes", () => {
    const cells = [
      { cellType: "markdown", source: "# Title\n\nSome *text*" },
      { cellType: "code", source: "import os\nx = 1" },
      { cellType: "raw", source: "raw text" },
    ];
    expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
  });

  it("reads a cell magic back as the cell it was", () => {
    const cells = [
      { cellType: "code", source: "%%bash\nfor f in *; do\n\n  echo $f # name\ndone" },
      { cellType: "code", source: "%%time" },
      { cellType: "code", source: "x = 1" },
    ];
    expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
  });

  it("restores indented cell magics without changing the body or the next cell", () => {
    for (const source of ["  %%bash\n  echo hi", "\t%%time\nx = 1"]) {
      const cells = [
        { cellType: "code", source },
        { cellType: "code", source: "print(x)" },
      ];
      expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
    }
  });

  it("round-trips a cell magic whose name starts with an underscore", () => {
    const cells = [
      { cellType: "code", source: "%%_preview\nhello" },
      { cellType: "code", source: "print(1)" },
    ];
    expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
  });

  it("reads back lines that start with %%", () => {
    for (const source of [
      "```mermaid\n%% the flow\ngraph TD\n  %% indented\n```",
      "%%",
      "%% a\n\\%% b\n\\\\%% c",
      "%% a\n\n# %% [markdown]\n# b",
    ]) {
      const cells = [
        { cellType: "markdown", source },
        { cellType: "raw", source },
        { cellType: "code", source: `%%mermaid\n${source}` },
        { cellType: "code", source: "x = 1" },
      ];
      expect(scriptToCells(notebookToScript(cells)), source).toEqual(cells);
    }
    expect(scriptToCells(notebookToScript([{ cellType: "code", source: "\n%%bash\necho hi" }]))).toEqual([
      { cellType: "code", source: "%%bash\necho hi" },
    ]);
  });

  it("reads back code with comments that look like cell markers", () => {
    for (const source of [
      "# %%time\nx = 1",
      "# %%bash\n# rm -rf build",
      "x = 1\n# %% [markdown]\ny = 2",
      "#%% Load\nx = 1\n\n#  %% Plot\ny = 2",
      "# %%",
      "# \\%% a\n# \\\\%% b",
      'text = """\n# %% a\n# \\%% b\n"""\n# %% c',
      "x = [\n    1,\n# %% two\n    2,\n]",
      `f("""a\n# \\%% b""", '''\n# %% c''')\n# %% d`,
      'f("%s"\n% """\n# %% a\n# \\%% b\n""")\n# %% c',
      'f("%s %s"\n%("""\n# \\%% a\n""", 1))',
    ]) {
      const cells = [
        { cellType: "code", source },
        { cellType: "markdown", source: "text" },
        { cellType: "code", source: "z = 3" },
      ];
      expect(scriptToCells(notebookToScript(cells)), source).toEqual(cells);
    }
  });

  it("reads a magic in the middle of a cell back as a comment", () => {
    expect(scriptToCells(notebookToScript([{ cellType: "code", source: "x = 1\n%%time" }]))).toEqual([
      { cellType: "code", source: "x = 1\n# %%time" },
    ]);
  });

  it("keeps a marker written without a space after an empty cell", () => {
    expect(scriptToCells("# %%\n# %%setup\nx = 1\n")).toEqual([
      { cellType: "code", source: "" },
      { cellType: "code", source: "x = 1", metadata: { title: "setup" } },
    ]);
  });

  // The metadata is what Jupytext 1.19 reads, except for `md` without brackets, which it takes for a title,
  // and for options other than tags, which stay in the title here.
  it.each([
    ["# %% Load data", "code", { title: "Load data" }],
    ["#%% Load data", "code", { title: "Load data" }],
    ["# %%% Load data", "code", { title: "Load data" }],
    ["# %% Notes [markdown]", "markdown", { title: "Notes" }],
    ["# %% [markdown] Notes", "markdown", { title: "Notes" }],
    ["# %% md Notes", "markdown", { title: "Notes" }],
    ["# %% Header [raw]", "raw", { title: "Header" }],
    ["# %% [raw]", "raw", undefined],
    ['# %% tags=["parameters"]', "code", { tags: ["parameters"] }],
    ['# %% Load tags=["a", "b [x]"]', "code", { title: "Load", tags: ["a", "b [x]"] }],
    ['# %% Notes [markdown] tags=["a"]', "markdown", { title: "Notes", tags: ["a"] }],
    ["# %% Load tags=['a', 'b']", "code", { title: "Load", tags: ["a", "b"] }],
    ['# %% Notes [markdown]  tags=["a", "a"]', "markdown", { title: "Notes", tags: ["a"] }],
    ['# %% Notes [markdown] tags=["a"] id="x"', "markdown", { title: 'Notes id="x"', tags: ["a"] }],
    ['# %% tags=["a"] Load', "code", { title: "Load", tags: ["a"] }],
    ["# %% Train lr=0.1", "code", { title: "Train lr=0.1" }],
    ["# %% Check a=b", "code", { title: "Check a=b" }],
    ["# %% Parse [raw] data", "code", { title: "Parse [raw] data" }],
    ["# %% Parse [RAW]", "code", { title: "Parse [RAW]" }],
    ["# %% Step [1]", "code", { title: "Step [1]" }],
    ["# %%", "code", undefined],
  ])("reads the marker %s", (marker, cellType, metadata) => {
    expect(scriptToCells(`${marker}\n# text\n`)).toEqual([
      { cellType, source: cellType === "code" ? "# text" : "text", metadata },
    ]);
  });

  it("starts a cell at a marker without a space under a titled one", () => {
    expect(scriptToCells("# %% Section\n# %%Load\n# text\n")).toEqual([
      { cellType: "code", source: "", metadata: { title: "Section" } },
      { cellType: "code", source: "# text", metadata: { title: "Load" } },
    ]);
  });

  it("keeps tags it can't read in the title", () => {
    for (const title of ["tags=[]", "tags=[a]", "tags=[1]", 'tags=["a,b"]', 'tags=["a"', 'tags=["a"]b'])
      expect(scriptToCells(`# %% ${title}`)).toEqual([{ cellType: "code", source: "", metadata: { title } }]);
  });

  it("reads back titles and tags", () => {
    for (const metadata of [
      { title: "Load data" },
      { tags: ["a", 'b "c" ]'] },
      { title: "Train [x] lr=0.1", tags: ["a\u00a0k=1"] },
    ]) {
      const cells = [
        { cellType: "code", source: "x = 1", metadata },
        { cellType: "code", source: "", metadata },
        { cellType: "markdown", source: "text", metadata },
        { cellType: "raw", source: "", metadata },
      ];
      expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
    }
  });

  it("accepts #%% and md markers and keeps text before the first marker", () => {
    expect(scriptToCells("import sys\n\n#%% md\n# Notes\n#%%\nprint(1)\r\n")).toEqual([
      { cellType: "code", source: "import sys" },
      { cellType: "markdown", source: "Notes" },
      { cellType: "code", source: "print(1)" },
    ]);
  });

  it("does not mistake a cell title starting with md or markdown for a type marker", () => {
    const cells = scriptToCells("# %% MD5 checksum\nprint(123)\n# %% markdownify\nprint(456)");
    expect(cells).toEqual([
      { cellType: "code", source: "print(123)", metadata: { title: "MD5 checksum" } },
      { cellType: "code", source: "print(456)", metadata: { title: "markdownify" } },
    ]);
  });

  it("still recognizes a Markdown marker followed by a title", () => {
    for (const marker of ["MD", "[md]", "markdown", "[Markdown]"]) {
      expect(scriptToCells(`# %% ${marker} Notes\n# hello`)).toEqual([
        { cellType: "markdown", source: "hello", metadata: { title: "Notes" } },
      ]);
    }
  });

  it("reads a Markdown or raw cell written as a triple-quoted string", () => {
    const cases: [string, string][] = [
      ['"""\n# Title\n\n    # indented\n- item\n"""', "# Title\n\n    # indented\n- item"],
      ["'''# Title\ntext'''", "# Title\ntext"],
      ['\n"""One line"""\n\n', "One line"],
      ['r"""\n$\\alpha$\n"""', "$\\alpha$"],
      ['R"""\n$\\alpha$\n"""', "$\\alpha$"],
      [`"""\n'''x''' and "q" and \\"""\n"""`, `'''x''' and "q" and \\"""`],
      ['"""\nends with a backslash \\\n"""', "ends with a backslash \\"],
      ['"""\n"""', ""],
      ['""""""', ""],
    ];
    for (const kind of ["markdown", "raw"])
      for (const [text, source] of cases)
        expect(scriptToCells(`# %% [${kind}]\n${text}\n# %%\nx = 1\n`), text).toEqual([
          { cellType: kind, source },
          { cellType: "code", source: "x = 1" },
        ]);
    expect(scriptToCells('# %% [markdown]\r\n"""\r\n# Hi\r\n"""')).toEqual([{ cellType: "markdown", source: "# Hi" }]);
  });

  it("keeps a cell marker inside a quoted Markdown cell as its text", () => {
    expect(
      scriptToCells('# %% [markdown]\n"""\nStart a cell with\n# %%\n"""\n\n# %% [md]\n"""b"""\n# %%\nf()'),
    ).toEqual([
      { cellType: "markdown", source: "Start a cell with\n# %%" },
      { cellType: "markdown", source: "b" },
      { cellType: "code", source: "f()" },
    ]);
  });

  it("leaves quotes that are not the whole Markdown cell", () => {
    for (const source of [
      '"""\na\n"""\nx = 1',
      '"""\na\n""" + b',
      '"""\na\n"""\n"""\nb\n"""',
      'intro\n"""\na\n"""',
      '"""\nnever closed',
      '"text"',
      'f"""\na\n"""',
    ])
      expect(scriptToCells(`# %% [markdown]\n${source}\n\n# %%\ny = 2`), source).toEqual([
        { cellType: "markdown", source },
        { cellType: "code", source: "y = 2" },
      ]);
    // The same quotes written as comments are the text of the cell.
    expect(scriptToCells('# %% [markdown]\n# """\n# a\n# """')).toEqual([
      { cellType: "markdown", source: '"""\na\n"""' },
    ]);
    expect(scriptToCells('# %%\n"""\n# doc\n"""')).toEqual([{ cellType: "code", source: '"""\n# doc\n"""' }]);
  });

  it("keeps markers inside a multiline string after a continued != comparison", () => {
    const source = 'changed = (text\n           != """before\n# %% [markdown]\nafter""")';
    const cells = [
      { cellType: "code", source },
      { cellType: "code", source: "print(changed)" },
    ];
    expect(scriptToCells(`${source}\n# %%\nprint(changed)`)).toEqual(cells);
    expect(scriptToCells(notebookToScript(cells))).toEqual(cells);
  });

  it("keeps a cell marker inside a string as code", () => {
    for (const source of [
      'text = """\n# %%\nx = 1\n"""\nprint(text)',
      "text = '''\n# %% [markdown]\n# Title\n'''",
      'text = f(r"""\n#%%\n""", 1)',
      'text = """a""" + """\n# %%\n"""',
      'text = """it\'s \\"""\n# %%\n"""',
      `text = """\n'''\n# %%\n"""`,
      "text = 'a \\\n# %%\nb'",
    ]) {
      const cells = [
        { cellType: "code", source },
        { cellType: "code", source: "y = 2" },
      ];
      expect(scriptToCells(`# %%\n${source}\n\n# %%\ny = 2`), source).toEqual(cells);
      expect(scriptToCells(`${source}\n# %%\ny = 2`), source).toEqual(cells);
      expect(scriptToCells(notebookToScript(cells)), source).toEqual(cells);
    }
  });

  it("starts a cell after quotes that leave no string open", () => {
    const next = 'def f():\n    """Doc.\n\n    More.\n    """';
    for (const source of [
      '# it is """',
      'x = \'"""\'',
      "x = 'it\\'s \"\"\"'",
      'x = "" # """',
      `x = """it's 'a"""`,
      'print("a \\\nb", """c""")',
      "x = [",
      `!echo '"""' it's """`,
    ])
      expect(scriptToCells(`# %%\n${source}\n# %%\n${next}`), source).toEqual([
        { cellType: "code", source },
        { cellType: "code", source: next },
      ]);
    expect(scriptToCells('# %%\nx = """never closed\n# %%\ny = 2')).toEqual([
      { cellType: "code", source: 'x = """never closed' },
      { cellType: "code", source: "y = 2" },
    ]);
    expect(scriptToCells(`# %% [raw]\nuse """ here\n# %%\n${next}`)).toEqual([
      { cellType: "raw", source: 'use """ here' },
      { cellType: "code", source: next },
    ]);
  });

  it("makes a script without markers one code cell", () => {
    expect(scriptToCells("print(1)\n\nprint(2)\n")).toEqual([{ cellType: "code", source: "print(1)\n\nprint(2)" }]);
    expect(scriptToCells("")).toEqual([]);
  });
});

describe("scriptToNotebook", () => {
  it("writes nbformat 4.5 with a Python kernelspec", () => {
    let n = 0;
    const nb = JSON.parse(scriptToNotebook("# %% [markdown]\n# Hi\n# %% Print\na = 1\nprint(a)", () => `c${n++}`));
    expect(nb.nbformat).toBe(4);
    expect(nb.nbformat_minor).toBe(5);
    expect(nb.metadata.kernelspec.name).toBe("python3");
    expect(nb.cells).toEqual([
      { cell_type: "markdown", id: "c0", metadata: {}, source: ["Hi"] },
      {
        cell_type: "code",
        id: "c1",
        metadata: { title: "Print" },
        source: ["a = 1\n", "print(a)"],
        execution_count: null,
        outputs: [],
      },
    ]);
  });
});

describe("notebookCells", () => {
  it("joins list sources", () => {
    const text = JSON.stringify({
      nbformat: 4,
      cells: [{ cell_type: "code", source: ["a\n", "b"], metadata: { title: "t" } }],
    });
    expect(notebookCells(text)).toEqual([{ cellType: "code", source: "a\nb", metadata: { title: "t" } }]);
  });

  it("refuses other formats", () => {
    expect(() => notebookCells(JSON.stringify({ nbformat: 3, worksheets: [] }))).toThrow(/nbformat 4/);
    expect(() => notebookCells("not json")).toThrow();
  });
});

describe("writeBeside", () => {
  it("picks the next free name", async () => {
    const taken = new Set(["/p/nb.py", "/p/nb-1.py"]);
    const create = vi.fn(async (path: string) => {
      if (taken.has(path)) throw new IpcError({ kind: "alreadyExists", message: "exists" });
      return null;
    });
    await expect(writeBeside("/p/nb.ipynb", ".py", "x", create)).resolves.toBe("/p/nb-2.py");
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("stops on other errors", async () => {
    const create = vi.fn(async () => {
      throw new IpcError({ kind: "permissionDenied", message: "no" });
    });
    await expect(writeBeside("/p/a.py", ".ipynb", "x", create)).rejects.toThrow("no");
    expect(create).toHaveBeenCalledTimes(1);
  });
});
