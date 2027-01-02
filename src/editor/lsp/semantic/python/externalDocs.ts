/**
 * Python external documentation (PyCharm's Shift+F1): maps the qualified symbol
 * or module under the caret to its documentation URL — the standard library on
 * docs.python.org, a table of common third-party packages, and the user's
 * prefix → URL mappings, which take precedence.
 */
import type { EditorState, Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { ExternalDocMapping } from "@/platform/externalDocsSettings";

const PYTHON_LIBRARY = "https://docs.python.org/3/library/";

/** Standard library modules → their docs.python.org page filename. */
const STDLIB_PAGES: Readonly<Record<string, string>> = {
  __future__: "__future__.html",
  abc: "abc.html",
  argparse: "argparse.html",
  array: "array.html",
  asyncio: "asyncio.html",
  atexit: "atexit.html",
  base64: "base64.html",
  binascii: "binascii.html",
  bisect: "bisect.html",
  builtins: "builtins.html",
  calendar: "calendar.html",
  cmath: "cmath.html",
  codecs: "codecs.html",
  collections: "collections.html",
  "collections.abc": "collections.abc.html",
  "concurrent.futures": "concurrent.futures.html",
  configparser: "configparser.html",
  contextlib: "contextlib.html",
  contextvars: "contextvars.html",
  copy: "copy.html",
  csv: "csv.html",
  ctypes: "ctypes.html",
  dataclasses: "dataclasses.html",
  datetime: "datetime.html",
  decimal: "decimal.html",
  difflib: "difflib.html",
  dis: "dis.html",
  email: "email.html",
  "email.message": "email.message.html",
  "email.parser": "email.parser.html",
  enum: "enum.html",
  errno: "errno.html",
  faulthandler: "faulthandler.html",
  fnmatch: "fnmatch.html",
  fractions: "fractions.html",
  functools: "functools.html",
  gc: "gc.html",
  getpass: "getpass.html",
  gettext: "gettext.html",
  glob: "glob.html",
  graphlib: "graphlib.html",
  gzip: "gzip.html",
  hashlib: "hashlib.html",
  heapq: "heapq.html",
  hmac: "hmac.html",
  http: "http.html",
  "http.client": "http.client.html",
  "http.server": "http.server.html",
  importlib: "importlib.html",
  "importlib.metadata": "importlib.metadata.html",
  "importlib.resources": "importlib.resources.html",
  inspect: "inspect.html",
  io: "io.html",
  ipaddress: "ipaddress.html",
  itertools: "itertools.html",
  json: "json.html",
  keyword: "keyword.html",
  locale: "locale.html",
  logging: "logging.html",
  "logging.handlers": "logging.handlers.html",
  marshal: "marshal.html",
  math: "math.html",
  mimetypes: "mimetypes.html",
  multiprocessing: "multiprocessing.html",
  numbers: "numbers.html",
  operator: "operator.html",
  os: "os.html",
  "os.path": "os.path.html",
  pathlib: "pathlib.html",
  pickle: "pickle.html",
  platform: "platform.html",
  pprint: "pprint.html",
  profile: "profile.html",
  pstats: "pstats.html",
  queue: "queue.html",
  random: "random.html",
  re: "re.html",
  secrets: "secrets.html",
  shutil: "shutil.html",
  signal: "signal.html",
  site: "site.html",
  smtplib: "smtplib.html",
  socket: "socket.html",
  sqlite3: "sqlite3.html",
  ssl: "ssl.html",
  stat: "stat.html",
  statistics: "statistics.html",
  string: "string.html",
  struct: "struct.html",
  subprocess: "subprocess.html",
  sys: "sys.html",
  sysconfig: "sysconfig.html",
  tarfile: "tarfile.html",
  tempfile: "tempfile.html",
  textwrap: "textwrap.html",
  threading: "threading.html",
  time: "time.html",
  timeit: "timeit.html",
  tkinter: "tkinter.html",
  token: "token.html",
  tokenize: "tokenize.html",
  tomllib: "tomllib.html",
  trace: "trace.html",
  traceback: "traceback.html",
  tracemalloc: "tracemalloc.html",
  types: "types.html",
  typing: "typing.html",
  unicodedata: "unicodedata.html",
  unittest: "unittest.html",
  "unittest.mock": "unittest.mock.html",
  urllib: "urllib.html",
  "urllib.error": "urllib.error.html",
  "urllib.parse": "urllib.parse.html",
  "urllib.request": "urllib.request.html",
  uuid: "uuid.html",
  venv: "venv.html",
  warnings: "warnings.html",
  wave: "wave.html",
  weakref: "weakref.html",
  zipapp: "zipapp.html",
  zipfile: "zipfile.html",
  zlib: "zlib.html",
  zoneinfo: "zoneinfo.html",
  "xml.etree.ElementTree": "xml.etree.elementtree.html",
};

const STDLIB_MODULES = Object.keys(STDLIB_PAGES);

/** Built-in types documented in stdtypes.html; methods use `#Type.method`. */
const BUILTIN_TYPES = new Set(
  "bool bytearray bytes complex dict float frozenset int list memoryview object range set slice str tuple type".split(
    " ",
  ),
);

/** Built-in functions documented in functions.html. */
const BUILTIN_FUNCTIONS = new Set(
  "abs aiter all anext any ascii bin breakpoint callable chr classmethod compile delattr dir divmod enumerate eval exec filter format getattr globals hasattr hash help hex id input isinstance issubclass iter len locals map max min next oct open ord pow print property repr reversed round setattr sorted staticmethod sum super vars zip __import__".split(
    " ",
  ),
);

/** Built-in exceptions documented in exceptions.html. */
const BUILTIN_EXCEPTIONS = new Set(
  "BaseException BaseExceptionGroup Exception ExceptionGroup GeneratorExit KeyboardInterrupt SystemExit StopIteration StopAsyncIteration ArithmeticError FloatingPointError OverflowError ZeroDivisionError AssertionError AttributeError BufferError EOFError ImportError ModuleNotFoundError LookupError IndexError KeyError MemoryError NameError UnboundLocalError OSError BlockingIOError ChildProcessError ConnectionError BrokenPipeError ConnectionAbortedError ConnectionRefusedError ConnectionResetError FileExistsError FileNotFoundError InterruptedError IsADirectoryError NotADirectoryError PermissionError ProcessLookupError TimeoutError ReferenceError RuntimeError NotImplementedError RecursionError SyntaxError IndentationError TabError SystemError TypeError ValueError UnicodeError UnicodeDecodeError UnicodeEncodeError UnicodeTranslateError Warning DeprecationWarning PendingDeprecationWarning RuntimeWarning SyntaxWarning UserWarning FutureWarning ImportWarning UnicodeWarning BytesWarning ResourceWarning EncodingWarning".split(
    " ",
  ),
);

/** Built-in constants documented in constants.html. */
const BUILTIN_CONSTANTS = new Set(["None", "False", "True", "NotImplemented", "Ellipsis", "__debug__"]);

interface PackageDocs {
  prefix: string;
  /** URL template with `{name}`, `{qname}` and `{module}`. */
  template: string;
  /** The package's own page when the symbol is the package/module itself. */
  root: string;
}

/** Common third-party packages with stable documentation URL shapes. */
const PACKAGES: readonly PackageDocs[] = [
  {
    prefix: "numpy",
    template: "https://numpy.org/doc/stable/reference/generated/numpy.{name}.html",
    root: "https://numpy.org/doc/stable/reference/",
  },
  {
    prefix: "pandas",
    template: "https://pandas.pydata.org/docs/reference/api/pandas.{name}.html",
    root: "https://pandas.pydata.org/docs/reference/",
  },
  {
    prefix: "matplotlib",
    template: "https://matplotlib.org/stable/api/_as_gen/matplotlib.{name}.html",
    root: "https://matplotlib.org/stable/api/",
  },
  {
    prefix: "matplotlib.pyplot",
    template: "https://matplotlib.org/stable/api/_as_gen/matplotlib.pyplot.{name}.html",
    root: "https://matplotlib.org/stable/api/pyplot_api.html",
  },
  {
    prefix: "matplotlib.axes",
    template: "https://matplotlib.org/stable/api/_as_gen/matplotlib.axes.{name}.html",
    root: "https://matplotlib.org/stable/api/axes_api.html",
  },
  {
    prefix: "scipy",
    template: "https://docs.scipy.org/doc/scipy/reference/generated/scipy.{name}.html",
    root: "https://docs.scipy.org/doc/scipy/reference/",
  },
  {
    prefix: "flask",
    template: "https://flask.palletsprojects.com/en/stable/api/#flask.{name}",
    root: "https://flask.palletsprojects.com/en/stable/api/",
  },
  {
    prefix: "django",
    template: "https://docs.djangoproject.com/en/stable/search/?q={qname}",
    root: "https://docs.djangoproject.com/en/stable/",
  },
  {
    prefix: "requests",
    template: "https://requests.readthedocs.io/en/latest/api/#requests.{name}",
    root: "https://requests.readthedocs.io/en/latest/api/",
  },
  {
    prefix: "pytest",
    template: "https://docs.pytest.org/en/stable/reference/reference.html#pytest.{name}",
    root: "https://docs.pytest.org/en/stable/reference/reference.html",
  },
  {
    prefix: "sqlalchemy",
    template: "https://docs.sqlalchemy.org/en/20/search.html?q={qname}",
    root: "https://docs.sqlalchemy.org/en/20/",
  },
  {
    prefix: "fastapi",
    template: "https://fastapi.tiangolo.com/reference/fastapi/#fastapi.{name}",
    root: "https://fastapi.tiangolo.com/reference/",
  },
  {
    prefix: "pydantic",
    template: "https://docs.pydantic.dev/latest/api/base_model/#pydantic.{name}",
    root: "https://docs.pydantic.dev/latest/api/",
  },
  {
    prefix: "sklearn",
    template: "https://scikit-learn.org/stable/modules/generated/sklearn.{name}.html",
    root: "https://scikit-learn.org/stable/modules/classes.html",
  },
  {
    prefix: "seaborn",
    template: "https://seaborn.pydata.org/generated/seaborn.{name}.html",
    root: "https://seaborn.pydata.org/api.html",
  },
  {
    prefix: "torch",
    template: "https://pytorch.org/docs/stable/generated/torch.{name}.html",
    root: "https://pytorch.org/docs/stable/",
  },
  {
    prefix: "click",
    template: "https://click.palletsprojects.com/en/stable/api/#click.{name}",
    root: "https://click.palletsprojects.com/en/stable/api/",
  },
  {
    prefix: "httpx",
    template: "https://www.python-httpx.org/api/#httpx.{name}",
    root: "https://www.python-httpx.org/api/",
  },
];

function normalizePrefix(prefix: string): string {
  return prefix.trim().replace(/^\.+|\.+$/g, "");
}

function normalizeQualifiedName(raw: string): string | null {
  const qname = raw.trim().replace(/^\.+|\.+$/g, "");
  if (!qname) return null;
  const parts = qname.split(".");
  if (parts.some((part) => !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(part))) return null;
  return qname;
}

/** Absolute http(s) URL, unchanged; anything else (including `javascript:`) is rejected. */
function webUrl(candidate: string): string | undefined {
  if (!candidate || candidate !== candidate.trim()) return undefined;
  try {
    const { protocol } = new URL(candidate);
    return protocol === "http:" || protocol === "https:" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function expandTemplate(template: string, qname: string, prefix: string): string | undefined {
  const name = qname === prefix ? "" : qname.slice(prefix.length + 1);
  const expanded = template
    .replace(/\{name\}/g, name)
    .replace(/\{qname\}/g, qname)
    .replace(/\{module\}/g, prefix);
  return webUrl(expanded);
}

function fieldUrl(qname: string): string {
  return `${PYTHON_LIBRARY}${STDLIB_PAGES[qname]}`;
}

function userDocsUrl(qname: string, mappings: readonly ExternalDocMapping[]): string | undefined {
  const candidates: { prefix: string; template: string; segments: number }[] = [];
  for (const mapping of mappings) {
    if (!mapping || typeof mapping.prefix !== "string" || typeof mapping.url !== "string") continue;
    const prefix = normalizePrefix(mapping.prefix);
    const template = mapping.url.trim();
    if (!prefix || !template) continue;
    if (qname !== prefix && !qname.startsWith(`${prefix}.`)) continue;
    candidates.push({ prefix, template, segments: prefix.split(".").length });
  }
  // Longest prefix at segment boundaries; the order in settings breaks ties.
  candidates.sort((a, b) => b.segments - a.segments || b.prefix.length - a.prefix.length);
  for (const { prefix, template } of candidates) {
    const url = expandTemplate(template, qname, prefix);
    if (url) return url;
  }
  return undefined;
}

function builtinDocsUrl(qname: string): string | undefined {
  const dot = qname.indexOf(".");
  const first = dot === -1 ? qname : qname.slice(0, dot);
  if (BUILTIN_CONSTANTS.has(qname)) return `${PYTHON_LIBRARY}constants.html#${qname}`;
  if (BUILTIN_EXCEPTIONS.has(first)) return `${PYTHON_LIBRARY}exceptions.html#${qname}`;
  if (BUILTIN_TYPES.has(first)) return `${PYTHON_LIBRARY}stdtypes.html#${qname}`;
  if (BUILTIN_FUNCTIONS.has(first)) return `${PYTHON_LIBRARY}functions.html#${first}`;
  return undefined;
}

function longestModule(qname: string): string | undefined {
  let best: string | undefined;
  for (const module of STDLIB_MODULES) {
    if (qname !== module && !qname.startsWith(`${module}.`)) continue;
    if (!best || module.length > best.length) best = module;
  }
  return best;
}

function stdlibDocsUrl(qname: string): string | undefined {
  const module = longestModule(qname);
  if (!module) return undefined;
  const page = fieldUrl(module);
  return qname === module ? page : `${page}#${qname}`;
}

function thirdPartyDocsUrl(qname: string): string | undefined {
  const matches = PACKAGES.filter((pkg) => qname === pkg.prefix || qname.startsWith(`${pkg.prefix}.`)).sort(
    (a, b) => b.prefix.length - a.prefix.length,
  );
  for (const pkg of matches) {
    if (qname === pkg.prefix) return webUrl(pkg.root);
    const url = expandTemplate(pkg.template, qname, pkg.prefix);
    if (url) return url;
  }
  return undefined;
}

/**
 * Documentation URL for a canonical qualified Python name or module
 * (`dict.get`, `json.loads`, `os.path.join`, `numpy.array`). User mappings win,
 * then standard-library builtins/modules, then the third-party table.
 */
export function resolvePythonExternalDoc(
  raw: string,
  mappings: readonly ExternalDocMapping[] = [],
): string | undefined {
  const qname = normalizeQualifiedName(raw);
  if (!qname) return undefined;
  const direct = userDocsUrl(qname, mappings);
  if (direct) return direct;
  // `builtins.print` is the built-in `print`; user mappings may name either.
  const bare = qname.startsWith("builtins.") ? qname.slice("builtins.".length) : qname;
  if (bare !== qname) {
    const inner = userDocsUrl(bare, mappings);
    if (inner) return inner;
  }
  return builtinDocsUrl(bare) ?? stdlibDocsUrl(bare) ?? thirdPartyDocsUrl(bare);
}

interface PythonImportsEntry {
  imports: readonly [name: string, target: string][];
  bindings?: Map<string, string>;
}

const pythonImportsCache = new WeakMap<Text, PythonImportsEntry>();

function parsePythonImports(lines: Iterator<string>): [name: string, target: string][] {
  const out: [string, string][] = [];
  const nextLine = () => {
    const next = lines.next();
    return next.done ? undefined : next.value;
  };
  for (let line = nextLine(); line !== undefined; line = nextLine()) {
    let text = line;
    if (!/^\s*(?:from|import)\s/.test(text)) continue;
    // `from m import a, \` + `b` and `import os, \` + `sys`: one statement.
    while (text.trimEnd().endsWith("\\")) {
      const continuation = nextLine();
      if (continuation === undefined) break;
      text = text.trimEnd().slice(0, -1) + " " + continuation;
    }
    text = text.replace(/#.*$/, "").trim();
    const from = /^from\s+(\S+)\s+import\s+([\s\S]*)$/.exec(text);
    if (from) {
      const module = from[1]!;
      let names = from[2]!;
      // `from m import (a,\n    b)`.
      if (names.includes("(")) {
        while (!names.includes(")")) {
          const continuation = nextLine();
          if (continuation === undefined) break;
          names += " " + continuation.replace(/#.*$/, "");
        }
      }
      for (const part of names.replace(/[()]/g, "").split(",")) {
        const m = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
        if (!m || m[1] === "*") continue;
        out.push([m[2] ?? m[1]!, `${module}.${m[1]!}`]);
      }
      continue;
    }
    const imp = /^import\s+([\s\S]*)$/.exec(text);
    if (!imp) continue;
    for (const part of imp[1]!.split(",")) {
      const m = /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (!m) continue;
      const module = m[1]!;
      if (m[2]) out.push([m[2], module]);
      else {
        const root = module.split(".")[0]!;
        out.push([root, root]);
      }
    }
  }
  return out;
}

function importsOfDoc(doc: Text): PythonImportsEntry {
  let entry = pythonImportsCache.get(doc);
  if (!entry) {
    entry = { imports: parsePythonImports(doc.iterLines()) };
    pythonImportsCache.set(doc, entry);
  }
  return entry;
}

/** Local import bindings (`np` → `numpy`, `date` → `datetime.date`) of a Python source file. */
export function pythonImportBindings(source: string): Map<string, string>;
export function pythonImportBindings(source: Text): ReadonlyMap<string, string>;
export function pythonImportBindings(source: string | Text): Map<string, string> | ReadonlyMap<string, string> {
  if (typeof source === "string") {
    return new Map(pythonImports(source).filter(([, target]) => !target.startsWith(".")));
  }
  const entry = importsOfDoc(source);
  let bindings = entry.bindings;
  if (!bindings) {
    bindings = new Map(entry.imports.filter(([, target]) => !target.startsWith(".")));
    entry.bindings = bindings;
  }
  return bindings;
}

/** Every import binding of an immutable document snapshot, parsed once per snapshot. */
export function pythonImportsOf(doc: Text): readonly [name: string, target: string][] {
  return importsOfDoc(doc).imports;
}

/**
 * Every name an import binds with what it stands for, in order; relative ones keep their dots (`.models.Order`).
 * A document snapshot is parsed once and reused until the text changes.
 */
export function pythonImports(source: string): [name: string, target: string][];
export function pythonImports(source: Text): readonly [name: string, target: string][];
export function pythonImports(source: string | Text): readonly [name: string, target: string][] {
  if (typeof source !== "string") return pythonImportsOf(source);
  return parsePythonImports(source.split(/\r\n?|\n/)[Symbol.iterator]());
}

/** The dotted identifier chain ending at the token under `pos` (`np.array` from `np.array(...)`). */
export function pythonDottedChainAt(source: string | Text, pos: number): string | null {
  if (typeof source !== "string") {
    if (pos < 0 || pos > source.length) return null;
    const line = source.lineAt(pos);
    return pythonDottedChainAt(line.text, pos - line.from);
  }
  if (pos < 0 || pos > source.length) return null;
  const isPart = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
  const isDigit = (ch: string | undefined) => ch !== undefined && /[0-9]/.test(ch);
  let at = -1;
  if (pos > 0 && isPart(source[pos - 1])) at = pos - 1;
  else if (pos < source.length && isPart(source[pos])) at = pos;
  if (at < 0) return null;
  let start = at;
  let end = at + 1;
  while (start > 0 && isPart(source[start - 1])) start--;
  while (end < source.length && isPart(source[end])) end++;
  if (isDigit(source[start])) return null;
  // Include the preceding segments of a member expression, up to the caret's segment.
  while (start > 0 && source[start - 1] === ".") {
    const p = start - 1;
    let s = p;
    while (s > 0 && isPart(source[s - 1])) s--;
    if (s === p || isDigit(source[s])) break;
    start = s;
  }
  const chain = source.slice(start, end);
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(chain) ? chain : null;
}

/** Qualify an identifier chain with the file's imports (`np.array` → `numpy.array`). */
export function canonicalPythonChain(chain: string, bindings: ReadonlyMap<string, string>): string {
  const dot = chain.indexOf(".");
  const head = dot === -1 ? chain : chain.slice(0, dot);
  const base = bindings.get(head);
  return base ? base + (dot === -1 ? "" : chain.slice(dot)) : chain;
}

/** Resolve a chain as written in Python source through its imports and mappings. */
export function resolvePythonChain(
  chain: string,
  bindings: ReadonlyMap<string, string>,
  mappings: readonly ExternalDocMapping[] = [],
): string | undefined {
  const qname = canonicalPythonChain(chain, bindings);
  if (bindings.has(chain.split(".")[0]!)) return resolvePythonExternalDoc(qname, mappings);
  // Without an import, `time.x` or `requests.x` is a variable of the file: only built-ins are known by name.
  return userDocsUrl(qname, mappings) ?? builtinDocsUrl(qname);
}

function inLiteral(node: SyntaxNode | null): boolean {
  let inReplacement = false;
  for (let n = node; n; n = n.parent) {
    if (n.name === "String" || n.name === "Comment") return true;
    if (n.name === "FormatReplacement") inReplacement = true;
    if (n.name === "FormatString") return !inReplacement;
  }
  return false;
}

function literalAt(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  if (!tree || tree.length === 0) return false;
  const at = Math.min(pos, tree.length);
  return inLiteral(tree.resolveInner(at, 1)) || (at > 0 && inLiteral(tree.resolveInner(at - 1, -1)));
}

/** Resolve the documentation URL of the Python symbol at `pos` in source text. */
export function pythonExternalDocUrlInText(
  source: string,
  pos: number,
  mappings: readonly ExternalDocMapping[] = [],
): string | undefined {
  const chain = pythonDottedChainAt(source, pos);
  if (!chain) return undefined;
  return resolvePythonChain(chain, pythonImportBindings(source), mappings);
}

/** Resolve the documentation URL of the Python symbol at `pos` in an editor state. */
export function pythonExternalDocUrl(
  state: EditorState,
  pos: number,
  mappings: readonly ExternalDocMapping[] = [],
): string | undefined {
  if (literalAt(state, pos)) return undefined;
  const chain = pythonDottedChainAt(state.doc, pos);
  if (!chain) return undefined;
  return resolvePythonChain(chain, pythonImportBindings(state.doc), mappings);
}
