import DOMPurify from "dompurify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tx } from "@/platform/i18n";
import { useExternalDocsSettings } from "@/platform/externalDocsSettings";
import { markdownToSafeHtml } from "./markdownParser";
import { detectPythonDocstringFormat, isPythonLanguage, preprocessPythonDocstring } from "./pythonDocstring";

function render(value: string, language: string | null = "Python"): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = markdownToSafeHtml(value, true, language);
  return root;
}

const headings = (root: HTMLElement): (string | null)[] =>
  [...root.querySelectorAll("h4")].map((heading) => heading.textContent);

afterEach(() => {
  vi.restoreAllMocks();
  useExternalDocsSettings.setState({ mappings: [] }, true);
});

describe("Python docstrings", () => {
  it("recognizes Python language names", () => {
    expect(isPythonLanguage("Python")).toBe(true);
    expect(isPythonLanguage("python")).toBe(true);
    expect(isPythonLanguage("python3")).toBe(true);
    expect(isPythonLanguage("Java")).toBe(false);
    expect(isPythonLanguage(null)).toBe(false);
  });

  it("detects docstring formats and ignores fenced examples", () => {
    expect(detectPythonDocstringFormat("Just **Markdown** prose.")).toBe("plain");
    expect(detectPythonDocstringFormat("Args:\n    x (int): value")).toBe("google");
    expect(detectPythonDocstringFormat("Parameters\n----------\nx : int\n    value")).toBe("numpy");
    expect(detectPythonDocstringFormat(":param x: value")).toBe("rest");
    expect(detectPythonDocstringFormat(".. note:: text")).toBe("rest");
    expect(detectPythonDocstringFormat("See :class:`X`.")).toBe("rest");
    expect(detectPythonDocstringFormat("@param x: value")).toBe("epytext");
    expect(detectPythonDocstringFormat("```python\nArgs:\n    x (int): value\n```")).toBe("plain");
    expect(detectPythonDocstringFormat("```python\ndef f():\n    ...\n```\n\nArgs:\n    x (int): value")).toBe(
      "google",
    );
  });

  it("leaves raw Markdown unchanged when there is nothing to restructure", () => {
    const raw = "**Bold** with `code`, $x^2$, and a [link](https://example.com).";
    expect(preprocessPythonDocstring(raw)).toBe(raw);
    expect(preprocessPythonDocstring("**Bold** and :func:`load`.")).toBe("**Bold** and :func:`load`.");
  });

  it("leaves Markdown indented code samples unchanged", () => {
    const samples: [string, string][] = [
      ["Example:\n\n    Args:\n        x: value", "Args:\n    x: value"],
      ["Usage:\n\n    :param x: value", ":param x: value"],
      ["Usage:\n\n    .. note:: text", ".. note:: text"],
      ["Usage:\n\n    Parameters\n    ----------\n    x : int", "Parameters\n----------\nx : int"],
    ];
    for (const [source, code] of samples) {
      expect(detectPythonDocstringFormat(source)).toBe("plain");
      expect(preprocessPythonDocstring(source)).toBe(source);
      const root = render(source);
      expect(root.querySelector("h4")).toBeNull();
      expect(root.querySelector("ul")).toBeNull();
      expect(root.querySelector("pre > code")?.textContent?.trim()).toBe(code);
    }
    const mixed = render("Args:\n    x (int): value\n\nExample:\n\n    Args:\n        y: str");
    expect(headings(mixed)).toEqual(["Args"]);
    expect(mixed.querySelectorAll("ul li")).toHaveLength(1);
    expect(mixed.querySelector("pre > code")?.textContent?.trim()).toBe("Args:\n    y: str");
  });

  it("renders reStructuredText fields with merged types and linked roles", () => {
    const root = render(
      [
        "```python",
        "def load(path: str) -> bytes",
        "```",
        "",
        "Load a file.",
        "",
        ":param path: read :func:`os.path.join`",
        ":type path: str",
        ":returns: file bytes",
        ":rtype: bytes",
        ":raises OSError: unreadable",
        ":note: Cached.",
        ":seealso: :class:`pathlib.Path`",
      ].join("\n"),
    );
    expect(headings(root)).toEqual([tx("Parameters"), tx("Returns"), tx("Raises"), tx("Note"), tx("See Also")]);
    expect(root.querySelector("pre > code")?.textContent?.trim()).toBe("def load(path: str) -> bytes");
    const parameters = root.querySelector("ul li");
    expect(parameters?.querySelectorAll("code")[0]?.textContent).toBe("path");
    expect(parameters?.querySelectorAll("code")[1]?.textContent).toBe("str");
    const join = parameters?.querySelector("a.cm-lsp-doc-role");
    expect(join?.textContent).toBe("os.path.join");
    expect(join?.getAttribute("href")).toContain("docs.python.org");
    const returns = root.querySelectorAll("ul")[1]?.querySelector("li");
    expect(returns?.querySelector("code")?.textContent).toBe("bytes");
    expect(returns?.textContent).toContain("file bytes");
    const raises = root.querySelectorAll("ul")[2]?.querySelector("li");
    expect(raises?.querySelector("code")?.textContent).toBe("OSError");
    expect(raises?.textContent).toContain("unreadable");
    expect(root.textContent).toContain("Cached.");
    const path = root.querySelector("p a.cm-lsp-doc-role");
    expect(path?.textContent).toBe("pathlib.Path");
    expect(path?.getAttribute("href")).toContain("pathlib.html");
  });

  it("renders Google sections and doctest examples", () => {
    const root = render(
      [
        "Args:",
        "    path (str): file to read",
        "    strict (bool, optional): fail on errors",
        "",
        "Returns:",
        "    bytes: file contents",
        "",
        "Raises:",
        "    OSError: when unreadable",
        "",
        "Examples:",
        '    >>> load("a")',
        '    b""',
      ].join("\n"),
    );
    expect(headings(root)).toEqual(["Args", "Returns", "Raises", "Examples"]);
    const lists = root.querySelectorAll("ul");
    expect(lists).toHaveLength(3);
    const args = lists[0]!.querySelectorAll("li");
    expect(args).toHaveLength(2);
    expect(args[0]!.querySelectorAll("code")[0]?.textContent).toBe("path");
    expect(args[0]!.querySelectorAll("code")[1]?.textContent).toBe("str");
    expect(args[1]!.querySelector("code")?.textContent).toBe("strict");
    expect(args[1]!.textContent).toContain("bool, optional");
    expect(lists[1]!.querySelector("li code")?.textContent).toBe("bytes");
    expect(lists[2]!.querySelector("li code")?.textContent).toBe("OSError");
    const example = root.querySelector("pre > code.language-python");
    expect(example?.textContent).toContain('>>> load("a")');
    expect(example?.textContent).toContain('b""');
  });

  it("keeps Google Methods signatures intact", () => {
    const root = render(
      [
        "Methods:",
        "    connect(host, port): Connect to the server.",
        "    disconnect(): Close the connection.",
        "    query(sql):",
        "        Run a query.",
      ].join("\n"),
    );
    expect(headings(root)).toEqual(["Methods"]);
    const items = [...root.querySelectorAll("ul li")];
    expect(items).toHaveLength(3);
    expect(items[0]!.querySelector("code")?.textContent).toBe("connect(host, port)");
    expect(items[0]!.querySelectorAll("code")).toHaveLength(1);
    expect(items[0]!.textContent).toContain("Connect to the server.");
    expect(items[1]!.querySelector("code")?.textContent).toBe("disconnect()");
    expect(items[1]!.textContent).toContain("Close the connection.");
    expect(items[2]!.querySelector("code")?.textContent).toBe("query(sql)");
    expect(items[2]!.textContent).toContain("Run a query.");
    const single = render("Methods:\n    disconnect(): Close.");
    expect(single.querySelectorAll("ul li")).toHaveLength(1);
    expect(single.querySelector("ul li code")?.textContent).toBe("disconnect()");
  });

  it("handles inline Sphinx types, type-only Google returns and plain example code", () => {
    const sphinx = render(":param str path: file\n:returns: data");
    const params = sphinx.querySelector("ul li");
    expect(params?.querySelectorAll("code")[0]?.textContent).toBe("path");
    expect(params?.querySelectorAll("code")[1]?.textContent).toBe("str");
    const google = render("Returns:\n    bytes\n        file contents");
    expect(google.querySelector("h4")?.textContent).toBe("Returns");
    expect(google.querySelector("ul li code")?.textContent).toBe("bytes");
    expect(google.querySelector("ul li")?.textContent).toContain("file contents");
    const plain = render('Examples:\n    x = load("a")');
    expect(plain.querySelector("pre > code.language-python")?.textContent?.trim()).toBe('x = load("a")');
  });

  it("renders Google generic and union type expressions", () => {
    const args = render("Args:\n    items (list[int]): values");
    expect(args.querySelector("ul li code")?.textContent).toBe("items");
    expect(args.querySelectorAll("ul li code")[1]?.textContent).toBe("list[int]");
    const returns = render(
      ["Returns:", "    list[int]", "        values", "    dict[str, int] | None", "        mapping"].join("\n"),
    );
    const items = [...returns.querySelectorAll("ul li")];
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector("code")?.textContent).toBe("list[int]");
    expect(items[0]!.textContent).toContain("values");
    expect(items[1]!.querySelector("code")?.textContent).toBe("dict[str, int] | None");
    expect(items[1]!.textContent).toContain("mapping");
  });

  it("renders NumPy sections", () => {
    const root = render(
      [
        "Parameters",
        "----------",
        "path : str",
        "    File to read.",
        "strict : bool, optional",
        "    Fail on errors.",
        "",
        "Returns",
        "-------",
        "bytes",
        "    File contents.",
        "",
        "Examples",
        "--------",
        '>>> load("a")',
        'b""',
      ].join("\n"),
    );
    expect(headings(root)).toEqual(["Parameters", "Returns", "Examples"]);
    const lists = root.querySelectorAll("ul");
    expect(lists).toHaveLength(2);
    const args = lists[0]!.querySelectorAll("li");
    expect(args).toHaveLength(2);
    expect(args[0]!.querySelectorAll("code")[0]?.textContent).toBe("path");
    expect(args[0]!.querySelectorAll("code")[1]?.textContent).toBe("str");
    expect(args[0]!.textContent).toContain("File to read.");
    expect(args[1]!.querySelector("code")?.textContent).toBe("strict");
    expect(lists[1]!.querySelector("li code")?.textContent).toBe("bytes");
    expect(lists[1]!.textContent).toContain("File contents.");
    const example = root.querySelector("pre > code.language-python");
    expect(example?.textContent).toContain('>>> load("a")');
  });

  it("ends NumPy sections at custom setext headings", () => {
    const root = render(
      [
        "Parameters",
        "----------",
        "path : str",
        "    File to read.",
        "",
        "History",
        "-------",
        "Older versions.",
        "",
        "Deprecation Warning",
        "-------------------",
        "Use load_v2 instead.",
      ].join("\n"),
    );
    expect(headings(root)).toEqual(["Parameters"]);
    const items = [...root.querySelectorAll("ul li")];
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain("File to read.");
    expect(items[0]!.textContent).not.toContain("History");
    expect([...root.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
      "History",
      "Deprecation Warning",
    ]);
  });

  it("ends NumPy sections at Sphinx directives", () => {
    const root = render(
      ["Parameters", "----------", "x : int", "    Desc.", "", ".. note::", "    Careful."].join("\n"),
    );
    expect(headings(root)).toEqual(["Parameters", tx("Note")]);
    const items = [...root.querySelectorAll("ul li")];
    expect(items).toHaveLength(1);
    expect(items[0]!.querySelector("code")?.textContent).toBe("x");
    expect(items[0]!.textContent).toContain("Desc.");
    expect(items[0]!.textContent).not.toContain(".. note::");
    expect(root.textContent).toContain("Careful.");
  });

  it("ends NumPy sections at colon-style headers", () => {
    const root = render(
      ["Parameters", "----------", "x : int", "    Desc.", "", "Returns:", "    int: result"].join("\n"),
    );
    expect(headings(root)).toEqual(["Parameters", "Returns"]);
    const lists = root.querySelectorAll("ul");
    expect(lists).toHaveLength(2);
    const parameters = lists[0]!.querySelectorAll("li");
    expect(parameters).toHaveLength(1);
    expect(parameters[0]!.textContent).not.toContain("Returns");
    expect(lists[1]!.querySelector("li code")?.textContent).toBe("int");
    expect(lists[1]!.textContent).toContain("result");
  });

  it("renders Epytext fields", () => {
    const root = render(
      [
        "@param path: file to read",
        "@type path: str",
        "@return: file contents",
        "@rtype: bytes",
        "@raise OSError: unreadable",
      ].join("\n"),
    );
    expect(headings(root)).toEqual([tx("Parameters"), tx("Returns"), tx("Raises")]);
    expect(root.querySelector("ul li")?.textContent).toContain("file to read");
    expect(root.querySelector("ul li code")?.textContent).toBe("path");
    expect(root.querySelectorAll("ul")[1]?.querySelector("li code")?.textContent).toBe("bytes");
    expect(root.querySelectorAll("ul")[2]?.querySelector("li code")?.textContent).toBe("OSError");
  });

  it("renders reStructuredText directives and literal blocks", () => {
    const root = render(
      [
        ".. note::",
        "    Cached in memory.",
        "",
        ".. warning:: Experimental.",
        "",
        ".. code-block:: python",
        "    :linenos:",
        "",
        "    data = 1",
        "",
        ".. versionadded:: 3.1",
        "    Added support for paths.",
        "",
        "Example::",
        "",
        '    load("a")',
      ].join("\n"),
    );
    expect(headings(root)).toEqual([tx("Note"), tx("Warning"), tx("Version Added")]);
    const codeBlocks = [...root.querySelectorAll("pre > code")];
    expect(codeBlocks[0]?.classList.contains("language-python")).toBe(true);
    expect(codeBlocks[0]?.textContent?.trim()).toBe("data = 1");
    expect(codeBlocks[1]?.textContent?.trim()).toBe('load("a")');
    expect(root.textContent).not.toContain(":linenos:");
    expect(root.textContent).toContain("Cached in memory.");
    expect(root.textContent).toContain("Experimental.");
    expect(root.textContent).toContain("3.1");
    expect(root.textContent).toContain("Added support for paths.");
    expect(root.textContent).toContain("Example:");
  });

  it("strips Sphinx option lines from math directives", () => {
    const root = render(
      [
        ".. math::",
        "    :label: eq",
        "    :nowrap:",
        "",
        "    a^2 + b^2",
        "",
        ".. math:: c = 1",
        "    :name: eq2",
      ].join("\n"),
    );
    expect(root.querySelectorAll(".katex-display")).toHaveLength(2);
    expect(root.querySelector(".katex-error")).toBeNull();
    expect([...root.querySelectorAll(".katex annotation")].map((el) => el.textContent)).toEqual(["a^2 + b^2", "c = 1"]);
  });

  it("links known Sphinx roles and shows unresolved targets as code", () => {
    useExternalDocsSettings.setState(
      { mappings: [{ prefix: "shop", url: "https://example.com/docs/{name}.html" }] },
      true,
    );
    const root = render(
      [
        "See :class:`~pathlib.Path`, :func:`load`, :meth:`Cart.add`, :attr:`Cart.items`, :mod:`os`, and :ref:`intro <intro-label>`.",
        "",
        ":class:`Cart <shop.Cart>` and :code:`x = 1` and :math:`a^2 + b^2`.",
        ":attr:`Cart.extra` and :var:`global_x`",
        "",
        ":type:`int`",
      ].join("\n"),
    );
    const links = [...root.querySelectorAll("a.cm-lsp-doc-role")];
    expect(links.map((link) => link.textContent)).toEqual(["Path", "os", "Cart", "int"]);
    expect(links[0]?.getAttribute("href")).toContain("pathlib.html");
    expect(links[1]?.getAttribute("href")).toContain("os.html");
    expect(links[2]?.getAttribute("href")).toBe("https://example.com/docs/Cart.html");
    expect(links[3]?.getAttribute("href")).toContain("stdtypes.html#int");
    const code = [...root.querySelectorAll("code.cm-lsp-doc-role")];
    expect(code.map((el) => el.textContent)).toEqual([
      "load",
      "Cart.add",
      "Cart.items",
      "intro",
      "x = 1",
      "Cart.extra",
      "global_x",
    ]);
    expect(code[0]?.getAttribute("title")).toContain(":func:");
    expect(root.querySelector(".katex")).not.toBeNull();
  });

  it("keeps role content literal so underscores do not turn into emphasis", () => {
    const root = render("Call :func:`__init__` now.");
    expect(root.querySelector("strong, em")).toBeNull();
    expect(root.querySelector("code.cm-lsp-doc-role")?.textContent).toBe("__init__");
  });

  it("escapes role HTML and rejects unsafe documentation URL mappings", () => {
    useExternalDocsSettings.setState({ mappings: [{ prefix: "evil", url: "javascript:alert(1)" }] }, true);
    const root = render(
      ":class:`<img src=x onerror=alert(1)>` :class:`evil.Thing` :func:`safe <img src=x onerror=alert(1)>`",
    );
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("a")).toBeNull();
    expect([...root.querySelectorAll("code.cm-lsp-doc-role")].map((el) => el.textContent)).toEqual([
      "<img src=x onerror=alert(1)>",
      "evil.Thing",
      "safe",
    ]);
  });

  it("finds Sphinx roles at line start, mid-line, after punctuation and non-role colons", () => {
    const source = [
      ":func:`load` starts a line.",
      "",
      "Inline :class:`~pathlib.Path` and ::func:`load` after punctuation, plus ratio:value and a: b.",
      "",
      "Times 10:30, URLs https://example.com/a:b, paths C:/tmp:dir and :meth:`Cart.add` near the end.",
      "",
      ":attr:`Cart.items` at the end",
    ].join("\n");
    const root = render(source);
    const links = [...root.querySelectorAll("a.cm-lsp-doc-role")];
    expect(links.map((link) => link.textContent)).toEqual(["Path"]);
    const code = [...root.querySelectorAll("code.cm-lsp-doc-role")];
    expect(code.map((el) => el.textContent)).toEqual(["load", "load", "Cart.add", "Cart.items"]);
    expect(root.textContent).toContain("ratio:value");
    expect(root.textContent).toContain("https://example.com/a:b");
    expect(root.textContent).toContain("C:/tmp:dir");
  });

  it("keeps unknown and blank Sphinx roles literal while rendering later roles", () => {
    expect(detectPythonDocstringFormat(":notarole:`x`")).toBe("plain");
    expect(detectPythonDocstringFormat(":func:`  `")).toBe("plain");
    expect(detectPythonDocstringFormat(":func:`load`")).toBe("rest");
    const root = render(":notarole:`x` and :func:`  ` then :func:`load`.");
    const code = [...root.querySelectorAll("code.cm-lsp-doc-role")];
    expect(code.map((el) => el.textContent)).toEqual(["load"]);
    expect(root.textContent).toContain(":notarole:");
    expect(root.textContent).toContain("then");
  });

  it("keeps LaTeX math and escaped hover brackets inside Python docstrings", () => {
    const root = render("Energy $E = mc^2$ and :math:`a^2 + b^2`.");
    expect(root.querySelectorAll(".katex")).toHaveLength(2);
    const escaped = render("Call \\(x\\) with $y$.");
    expect(escaped.querySelectorAll(".katex")).toHaveLength(1);
    expect(escaped.textContent).toContain("(x)");
  });

  it("only treats roles as Sphinx roles for Python", () => {
    const source = "See :func:`load`.";
    const python = render(source, "Python");
    expect(python.querySelector("code.cm-lsp-doc-role")?.textContent).toBe("load");
    const java = render(source, "Java");
    expect(java.querySelector("code.cm-lsp-doc-role")).toBeNull();
    expect(java.textContent).toContain(":func:");
  });

  it("caches identical markdown renders", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const markdown = "Cache hit **docstring** with a [link](https://example.com).";
    const first = markdownToSafeHtml(markdown, true, "python");
    const second = markdownToSafeHtml(markdown, true, "python");
    expect(second).toBe(first);
    expect(sanitize).toHaveBeenCalledTimes(1);
  });

  it("keys cached HTML by passive mode and language", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const markdown = 'Cache key **docstring** with <img src="https://example.com/a.png"> and $x^2$.';
    const active = markdownToSafeHtml(markdown, false, "python");
    const passive = markdownToSafeHtml(markdown, true, "python");
    const otherLanguage = markdownToSafeHtml(markdown, true, null);
    const emptyLanguage = markdownToSafeHtml(markdown, true, "");
    expect(sanitize).toHaveBeenCalledTimes(4);
    expect(passive).not.toBe(active);
    expect(markdownToSafeHtml(markdown, false, "python")).toBe(active);
    expect(markdownToSafeHtml(markdown, true, "python")).toBe(passive);
    expect(markdownToSafeHtml(markdown, true, null)).toBe(otherLanguage);
    expect(markdownToSafeHtml(markdown, true, "")).toBe(emptyLanguage);
    expect(sanitize).toHaveBeenCalledTimes(4);
  });

  it("evicts the oldest cached render after the limit", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const prefix = "Eviction cache check";
    for (let i = 0; i < 129; i++) markdownToSafeHtml(`${prefix} doc ${i}`);
    expect(sanitize).toHaveBeenCalledTimes(129);
    markdownToSafeHtml(`${prefix} doc 128`);
    expect(sanitize).toHaveBeenCalledTimes(129);
    markdownToSafeHtml(`${prefix} doc 0`);
    expect(sanitize).toHaveBeenCalledTimes(130);
  });

  it("refreshes recency on a cache hit", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const prefix = "Recency cache check";
    for (let i = 0; i < 128; i++) markdownToSafeHtml(`${prefix} doc ${i}`);
    expect(sanitize).toHaveBeenCalledTimes(128);
    markdownToSafeHtml(`${prefix} doc 0`);
    expect(sanitize).toHaveBeenCalledTimes(128);
    markdownToSafeHtml(`${prefix} doc 128`);
    expect(sanitize).toHaveBeenCalledTimes(129);
    markdownToSafeHtml(`${prefix} doc 0`);
    expect(sanitize).toHaveBeenCalledTimes(129);
    markdownToSafeHtml(`${prefix} doc 1`);
    expect(sanitize).toHaveBeenCalledTimes(130);
  });

  it("returns the same Python docstring HTML when rendered fresh after eviction", () => {
    const markdown = [
      "Cache parity docstring",
      "",
      "Args:",
      "    path (str): file to read",
      "",
      "Example::",
      "",
      '    load("a")',
    ].join("\n");
    const cached = markdownToSafeHtml(markdown, true, "Python");
    expect(cached).toContain("<pre>");
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    for (let i = 0; i < 129; i++) markdownToSafeHtml(`Cache parity filler ${i}`);
    const fresh = markdownToSafeHtml(markdown, true, "Python");
    expect(sanitize).toHaveBeenCalledTimes(130);
    expect(fresh).toBe(cached);
  });

  it("drops cached HTML when the external doc mappings change", () => {
    const markdown = "See :class:`Cart <shop.Cart>`.";
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    useExternalDocsSettings.setState(
      { mappings: [{ prefix: "shop", url: "https://example.com/docs/{name}.html" }] },
      true,
    );
    const mapped = markdownToSafeHtml(markdown, true, "python");
    expect(mapped).toContain("https://example.com/docs/Cart.html");
    useExternalDocsSettings.setState({ mappings: [] }, true);
    const unmapped = markdownToSafeHtml(markdown, true, "python");
    expect(sanitize).toHaveBeenCalledTimes(2);
    expect(unmapped).not.toContain("https://example.com/docs/Cart.html");
  });
});
