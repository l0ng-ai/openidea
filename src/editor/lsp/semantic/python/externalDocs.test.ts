import { describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import type { ExternalDocMapping } from "@/platform/externalDocsSettings";
import {
  canonicalPythonChain,
  pythonDottedChainAt,
  pythonExternalDocUrl,
  pythonExternalDocUrlInText,
  pythonImportBindings,
  pythonImports,
  resolvePythonChain,
  resolvePythonExternalDoc,
} from "./externalDocs";

const LIBRARY = "https://docs.python.org/3/library/";

describe("Python external documentation URLs", () => {
  it.each([
    ["print", `${LIBRARY}functions.html#print`],
    ["len", `${LIBRARY}functions.html#len`],
    ["open", `${LIBRARY}functions.html#open`],
    ["dict", `${LIBRARY}stdtypes.html#dict`],
    ["dict.get", `${LIBRARY}stdtypes.html#dict.get`],
    ["list.append", `${LIBRARY}stdtypes.html#list.append`],
    ["str.split", `${LIBRARY}stdtypes.html#str.split`],
    ["int.from_bytes", `${LIBRARY}stdtypes.html#int.from_bytes`],
    ["ValueError", `${LIBRARY}exceptions.html#ValueError`],
    ["FileNotFoundError", `${LIBRARY}exceptions.html#FileNotFoundError`],
    ["None", `${LIBRARY}constants.html#None`],
    ["NotImplemented", `${LIBRARY}constants.html#NotImplemented`],
    ["builtins.print", `${LIBRARY}functions.html#print`],
    ["builtins.dict.get", `${LIBRARY}stdtypes.html#dict.get`],
    ["builtins.ValueError", `${LIBRARY}exceptions.html#ValueError`],
  ])("maps builtin %s", (name, url) => {
    expect(resolvePythonExternalDoc(name)).toBe(url);
  });

  it.each([
    ["sys", `${LIBRARY}sys.html`],
    ["sys.argv", `${LIBRARY}sys.html#sys.argv`],
    ["os.path", `${LIBRARY}os.path.html`],
    ["os.path.join", `${LIBRARY}os.path.html#os.path.join`],
    ["json", `${LIBRARY}json.html`],
    ["json.loads", `${LIBRARY}json.html#json.loads`],
    ["re.compile", `${LIBRARY}re.html#re.compile`],
    ["typing.Optional", `${LIBRARY}typing.html#typing.Optional`],
    ["collections.defaultdict", `${LIBRARY}collections.html#collections.defaultdict`],
    ["collections.abc.Iterable", `${LIBRARY}collections.abc.html#collections.abc.Iterable`],
    ["itertools.chain", `${LIBRARY}itertools.html#itertools.chain`],
    ["datetime.datetime.now", `${LIBRARY}datetime.html#datetime.datetime.now`],
    ["pathlib.Path", `${LIBRARY}pathlib.html#pathlib.Path`],
    ["unittest.mock.Mock", `${LIBRARY}unittest.mock.html#unittest.mock.Mock`],
    ["urllib.parse.urlparse", `${LIBRARY}urllib.parse.html#urllib.parse.urlparse`],
    ["http.client.HTTPConnection", `${LIBRARY}http.client.html#http.client.HTTPConnection`],
    ["email.message.EmailMessage", `${LIBRARY}email.message.html#email.message.EmailMessage`],
    ["importlib.metadata.version", `${LIBRARY}importlib.metadata.html#importlib.metadata.version`],
    ["asyncio.run", `${LIBRARY}asyncio.html#asyncio.run`],
    ["sqlite3.connect", `${LIBRARY}sqlite3.html#sqlite3.connect`],
  ])("maps standard library %s", (name, url) => {
    expect(resolvePythonExternalDoc(name)).toBe(url);
  });

  it.each([
    ["numpy", "https://numpy.org/doc/stable/reference/"],
    ["numpy.array", "https://numpy.org/doc/stable/reference/generated/numpy.array.html"],
    ["numpy.linalg.norm", "https://numpy.org/doc/stable/reference/generated/numpy.linalg.norm.html"],
    ["pandas.DataFrame", "https://pandas.pydata.org/docs/reference/api/pandas.DataFrame.html"],
    ["pandas.read_csv", "https://pandas.pydata.org/docs/reference/api/pandas.read_csv.html"],
    ["matplotlib", "https://matplotlib.org/stable/api/"],
    ["matplotlib.pyplot", "https://matplotlib.org/stable/api/pyplot_api.html"],
    ["matplotlib.pyplot.plot", "https://matplotlib.org/stable/api/_as_gen/matplotlib.pyplot.plot.html"],
    ["matplotlib.axes.Axes", "https://matplotlib.org/stable/api/_as_gen/matplotlib.axes.Axes.html"],
    [
      "scipy.integrate.solve_ivp",
      "https://docs.scipy.org/doc/scipy/reference/generated/scipy.integrate.solve_ivp.html",
    ],
    ["flask", "https://flask.palletsprojects.com/en/stable/api/"],
    ["flask.Flask", "https://flask.palletsprojects.com/en/stable/api/#flask.Flask"],
    ["django", "https://docs.djangoproject.com/en/stable/"],
    ["django.db.models.Model", "https://docs.djangoproject.com/en/stable/search/?q=django.db.models.Model"],
    ["requests.get", "https://requests.readthedocs.io/en/latest/api/#requests.get"],
    ["pytest.fixture", "https://docs.pytest.org/en/stable/reference/reference.html#pytest.fixture"],
    ["sqlalchemy.select", "https://docs.sqlalchemy.org/en/20/search.html?q=sqlalchemy.select"],
    ["fastapi", "https://fastapi.tiangolo.com/reference/"],
    ["fastapi.FastAPI", "https://fastapi.tiangolo.com/reference/fastapi/#fastapi.FastAPI"],
    ["pydantic", "https://docs.pydantic.dev/latest/api/"],
    ["pydantic.BaseModel", "https://docs.pydantic.dev/latest/api/base_model/#pydantic.BaseModel"],
    [
      "sklearn.linear_model.LinearRegression",
      "https://scikit-learn.org/stable/modules/generated/sklearn.linear_model.LinearRegression.html",
    ],
    ["seaborn.scatterplot", "https://seaborn.pydata.org/generated/seaborn.scatterplot.html"],
    ["torch.nn.Module", "https://pytorch.org/docs/stable/generated/torch.nn.Module.html"],
    ["click.command", "https://click.palletsprojects.com/en/stable/api/#click.command"],
    ["httpx.Client", "https://www.python-httpx.org/api/#httpx.Client"],
  ])("maps third-party %s", (name, url) => {
    expect(resolvePythonExternalDoc(name)).toBe(url);
  });

  it.each(["", "   ", "...", "123abc", "json..loads", "not a name", "unknown_package.helper", "numeric.array"])(
    "leaves %j without documentation",
    (name) => {
      expect(resolvePythonExternalDoc(name)).toBeUndefined();
    },
  );

  it("prefers user mappings, longest prefix first, and expands placeholders", () => {
    const mappings: ExternalDocMapping[] = [
      { prefix: "numpy", url: "https://example.com/numpy/{name}" },
      { prefix: "numpy.linalg", url: "https://example.com/linalg/{module}/{name}?q={qname}" },
      { prefix: "json", url: "https://example.com/json/{qname}" },
      { prefix: "dict", url: "https://example.com/dict/{name}" },
      { prefix: "builtins", url: "https://example.com/builtins/{name}" },
      { prefix: "num", url: "https://example.com/num/{name}" },
      { prefix: " .mymod. ", url: " https://example.com/docs/{module} " },
    ];
    expect(resolvePythonExternalDoc("numpy.array", mappings)).toBe("https://example.com/numpy/array");
    expect(resolvePythonExternalDoc("numpy.linalg.norm", mappings)).toBe(
      "https://example.com/linalg/numpy.linalg/norm?q=numpy.linalg.norm",
    );
    expect(resolvePythonExternalDoc("json.loads", mappings)).toBe("https://example.com/json/json.loads");
    expect(resolvePythonExternalDoc("dict.get", mappings)).toBe("https://example.com/dict/get");
    expect(resolvePythonExternalDoc("builtins.print", mappings)).toBe("https://example.com/builtins/print");
    expect(resolvePythonExternalDoc("num.array", mappings)).toBe("https://example.com/num/array");
    expect(resolvePythonExternalDoc("mymod", mappings)).toBe("https://example.com/docs/mymod");
    expect(resolvePythonExternalDoc("mymod.thing", mappings)).toBe("https://example.com/docs/mymod");
    // Segment boundaries: `num` covers `num.array`, never `numeric.array`.
    expect(resolvePythonExternalDoc("numeric.array", mappings)).toBeUndefined();
  });

  it("maps the bare builtin when the mapping names `print` and the code says `builtins.print`", () => {
    const mappings: ExternalDocMapping[] = [{ prefix: "print", url: "https://example.com/word/{qname}" }];
    expect(resolvePythonExternalDoc("builtins.print", mappings)).toBe("https://example.com/word/print");
    expect(resolvePythonExternalDoc("print", mappings)).toBe("https://example.com/word/print");
  });

  it("skips invalid user mapping URLs and falls back to the next mapping or built-in table", () => {
    expect(
      resolvePythonExternalDoc("numpy.linalg.norm", [
        { prefix: "numpy.linalg", url: "javascript:alert(1)" },
        { prefix: "numpy", url: "https://example.com/{name}" },
      ]),
    ).toBe("https://example.com/linalg.norm");
    expect(resolvePythonExternalDoc("numpy.array", [{ prefix: "numpy", url: "ftp://example.com/{name}" }])).toBe(
      "https://numpy.org/doc/stable/reference/generated/numpy.array.html",
    );
  });

  it("parses imports, aliases and from-imports for qualifying names", () => {
    const source = [
      "import os, sys as system",
      "import numpy as np",
      "import numpy.linalg as la",
      "import urllib.parse",
      "from datetime import datetime as dt, date",
      "from collections.abc import (",
      "  Iterable,",
      "  Mapping as Map,",
      ")",
      "from . import local",
      "from .relative import thing",
      "from math import *",
      "import json",
    ].join("\n");
    const bindings = pythonImportBindings(source);
    expect(bindings.get("os")).toBe("os");
    expect(bindings.get("system")).toBe("sys");
    expect(bindings.get("np")).toBe("numpy");
    expect(bindings.get("la")).toBe("numpy.linalg");
    expect(bindings.get("urllib")).toBe("urllib");
    expect(bindings.get("dt")).toBe("datetime.datetime");
    expect(bindings.get("date")).toBe("datetime.date");
    expect(bindings.get("Iterable")).toBe("collections.abc.Iterable");
    expect(bindings.get("Map")).toBe("collections.abc.Mapping");
    expect(bindings.get("json")).toBe("json");
    expect(bindings.has("local")).toBe(false);
    expect(bindings.has("thing")).toBe(false);
    expect(bindings.has("math")).toBe(false);

    expect(canonicalPythonChain("np.array", bindings)).toBe("numpy.array");
    expect(canonicalPythonChain("date.today", bindings)).toBe("datetime.date.today");
    expect(canonicalPythonChain("np", bindings)).toBe("numpy");
    expect(resolvePythonChain("np.array", bindings)).toBe(
      "https://numpy.org/doc/stable/reference/generated/numpy.array.html",
    );
    expect(resolvePythonChain("la.norm", bindings)).toBe(
      "https://numpy.org/doc/stable/reference/generated/numpy.linalg.norm.html",
    );
    expect(resolvePythonChain("urllib.parse.urlparse", bindings)).toBe(
      `${LIBRARY}urllib.parse.html#urllib.parse.urlparse`,
    );
    expect(resolvePythonChain("dt.now", bindings)).toBe(`${LIBRARY}datetime.html#datetime.datetime.now`);
    expect(resolvePythonChain("date.today", bindings)).toBe(`${LIBRARY}datetime.html#datetime.date.today`);
    expect(resolvePythonChain("Iterable", bindings)).toBe(`${LIBRARY}collections.abc.html#collections.abc.Iterable`);
    expect(resolvePythonChain("Map", bindings)).toBe(`${LIBRARY}collections.abc.html#collections.abc.Mapping`);
    // Names the file doesn't import are its own variables, except the built-ins.
    expect(resolvePythonChain("random.choice", bindings)).toBeUndefined();
    expect(resolvePythonChain("dict.get", bindings)).toBe(`${LIBRARY}stdtypes.html#dict.get`);
    expect(resolvePythonChain("system.exit", bindings)).toBe(`${LIBRARY}sys.html#sys.exit`);
    expect(resolvePythonChain("np.array", bindings, [{ prefix: "numpy", url: "https://custom/{name}" }])).toBe(
      "https://custom/array",
    );
  });

  it("extracts dotted chains up to the segment at the caret", () => {
    const text = "result = np.linalg.norm(data)";
    const np = text.indexOf("np");
    expect(pythonDottedChainAt(text, np)).toBe("np");
    expect(pythonDottedChainAt(text, np + 1)).toBe("np");
    expect(pythonDottedChainAt(text, np + 2)).toBe("np");
    expect(pythonDottedChainAt(text, text.indexOf("linalg") + 2)).toBe("np.linalg");
    expect(pythonDottedChainAt(text, text.indexOf("norm") + 1)).toBe("np.linalg.norm");
    expect(pythonDottedChainAt(text, text.indexOf("data") + 1)).toBe("data");
    expect(pythonDottedChainAt("x = 12.34", "x = 12.34".indexOf("34") + 1)).toBeNull();
    expect(pythonDottedChainAt("foo.", 4)).toBeNull();
    expect(pythonDottedChainAt("", 0)).toBeNull();
    expect(pythonDottedChainAt("x", -1)).toBeNull();
    expect(pythonDottedChainAt("x", 2)).toBeNull();
    expect(pythonDottedChainAt(Text.of(["result = np.linalg.norm(data)"]), text.indexOf("norm") + 1)).toBe(
      "np.linalg.norm",
    );
  });

  it("resolves chains in source text through imports and user mappings", () => {
    const source = [
      "import numpy as np",
      "from datetime import datetime as dt",
      "value = np.array([1, 2])",
      "dt.now()",
    ].join("\n");
    expect(pythonExternalDocUrlInText(source, source.indexOf("array") + 2)).toBe(
      "https://numpy.org/doc/stable/reference/generated/numpy.array.html",
    );
    expect(pythonExternalDocUrlInText(source, source.indexOf("dt.now") + 1)).toBe(
      `${LIBRARY}datetime.html#datetime.datetime`,
    );
    expect(pythonExternalDocUrlInText(source, source.indexOf("now") + 1)).toBe(
      `${LIBRARY}datetime.html#datetime.datetime.now`,
    );
    expect(pythonExternalDocUrlInText(source, source.indexOf("value") + 1)).toBeUndefined();
    expect(
      pythonExternalDocUrlInText(source, source.indexOf("array") + 2, [
        { prefix: "numpy", url: "https://example.com/{qname}" },
      ]),
    ).toBe("https://example.com/numpy.array");
  });

  it("ignores strings and comments but reads f-string expressions", async () => {
    const python = await loadSupport(findLanguageDescription("Python", "demo.py")!);
    const parsed = (doc: string) => completedSyntaxState(EditorState.create({ doc, extensions: [python!] }));
    const source = ["import json", 's = "json.loads()"', "# json.loads()", 'f"{json.loads}"', 'json.loads("{}")'].join(
      "\n",
    );
    const state = parsed(source);
    const stringPos = source.indexOf("json.loads", source.indexOf("s = ")) + 2;
    expect(pythonExternalDocUrl(state, stringPos)).toBeUndefined();
    const commentPos = source.indexOf("json.loads", source.indexOf("# ")) + 2;
    expect(pythonExternalDocUrl(state, commentPos)).toBeUndefined();
    const fstringPos = source.indexOf("loads", source.indexOf('f"')) + 2;
    expect(pythonExternalDocUrl(state, fstringPos)).toBe(`${LIBRARY}json.html#json.loads`);
    const fstringHead = source.indexOf("json.loads", source.indexOf('f"')) + 1;
    expect(pythonExternalDocUrl(state, fstringHead)).toBe(`${LIBRARY}json.html`);
    const callPos = source.lastIndexOf("loads") + 2;
    expect(pythonExternalDocUrl(state, callPos)).toBe(`${LIBRARY}json.html#json.loads`);
  });

  it("parses a document snapshot's imports once and invalidates the cache on edits", async () => {
    const python = await loadSupport(findLanguageDescription("Python", "demo.py")!);
    const source = ["import numpy as np", "value = np.array([1, 2])", "other = np.linalg.norm(value)"].join("\n");
    const state = completedSyntaxState(EditorState.create({ doc: source, extensions: [python!] }));
    const editedSource = source.replace("import numpy as np", "import pandas as np");
    const edited = completedSyntaxState(
      state.update({
        changes: { from: 0, to: "import numpy as np".length, insert: "import pandas as np" },
      }).state,
    );
    const scans = vi.spyOn(Text.prototype, "iterLines");
    const copies = vi.spyOn(Text.prototype, "toString");
    try {
      expect(pythonExternalDocUrl(state, source.indexOf("array") + 2)).toBe(
        "https://numpy.org/doc/stable/reference/generated/numpy.array.html",
      );
      expect(pythonExternalDocUrl(state, source.indexOf("norm") + 1)).toBe(
        "https://numpy.org/doc/stable/reference/generated/numpy.linalg.norm.html",
      );
      expect(pythonImports(state.doc)).toBe(pythonImports(state.doc));
      expect(pythonImportBindings(state.doc).get("np")).toBe("numpy");
      expect(scans).toHaveBeenCalledTimes(1);
      expect(copies).not.toHaveBeenCalled();

      expect(pythonExternalDocUrl(edited, editedSource.indexOf("array") + 2)).toBe(
        "https://pandas.pydata.org/docs/reference/api/pandas.array.html",
      );
      expect(scans).toHaveBeenCalledTimes(2);
      expect(copies).not.toHaveBeenCalled();
    } finally {
      scans.mockRestore();
      copies.mockRestore();
    }
  });
});
