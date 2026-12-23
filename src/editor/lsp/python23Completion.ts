import type { Completion, CompletionContext, CompletionResult, CompletionSource } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import type { FileEntry } from "@/bindings";

const PYTHON23_NAMES: readonly Completion[] = [
  ..."and as assert break class continue def del elif else except exec finally for from global if import in is lambda not or pass print raise return try while yield"
    .split(" ")
    .map((label) => ({ label, type: "keyword" })),
  ..."Ellipsis False None NotImplemented True".split(" ").map((label) => ({ label, type: "constant" })),
  ..."ArithmeticError AssertionError AttributeError DeprecationWarning EOFError EnvironmentError Exception FloatingPointError FutureWarning IOError ImportError IndentationError IndexError KeyError KeyboardInterrupt LookupError MemoryError NameError NoneType NotImplementedError OSError OverflowError OverflowWarning PendingDeprecationWarning ReferenceError RuntimeError RuntimeWarning StandardError StopIteration SyntaxError SyntaxWarning SystemError SystemExit TabError TypeError UnboundLocalError UnicodeDecodeError UnicodeEncodeError UnicodeError UnicodeTranslateError UserWarning ValueError Warning WindowsError ZeroDivisionError basestring bool buffer classmethod complex dict enumerate float object property staticmethod super"
    .split(" ")
    .map((label) => ({ label, type: "class" })),
  ..."abs apply callable chr cmp coerce compile copyright credits delattr dir divmod eval execfile exit file filter getattr globals hasattr hash help hex id input int intern isinstance issubclass iter len license list locals long map max min oct open ord pow quit range raw_input reduce reload repr round setattr slice str sum tuple type unichr unicode vars xrange zip"
    .split(" ")
    .map((label) => ({ label, type: "function" })),
];

const TIME_MEMBERS = [
  "accept2dyear",
  "altzone",
  "asctime",
  "clock",
  "ctime",
  "daylight",
  "gmtime",
  "localtime",
  "mktime",
  "sleep",
  "strftime",
  "strptime",
  "time",
  "timezone",
  "tzname",
  "tzset",
];
const PYTHON23_BUILTIN_MODULES = new Set(
  "__builtin__ __main__ _codecs _hotshot _locale _random _weakref array audioop binascii cPickle cStringIO cmath errno exceptions gc imageop imp itertools marshal math md5 msvcrt nt operator pcre regex rgbimg rotor sha signal strop struct sys thread time xreadlines xxsubtype zipimport".split(
    " ",
  ),
);
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const WORD_BEFORE = /[\p{L}\p{N}_$]+$/u;
const interpreters = new Map<string, Promise<InterpreterData | null>>();
let pythonSupport: ReturnType<typeof loadSupport> | null = null;

interface InterpreterData {
  path: string;
  roots: string[];
  modules: Map<string, string>;
  directoryEntries: Map<string, Promise<FileEntry[]>>;
}

function selectedInterpreter(): string | null {
  const path = useProject.getState().settings?.languages?.python?.interpreter?.trim();
  return path && !path.startsWith("target:") ? path : null;
}

function python23Data(path: string): Promise<InterpreterData | null> {
  const configured = useProject.getState().settings?.languages?.python?.interpreterPaths?.[path] ?? [];
  const key = `${path}\0${configured.join("\0")}`;
  let pending = interpreters.get(key);
  if (!pending) {
    pending = loadInterpreterData(path, configured).catch(() => null);
    interpreters.set(key, pending);
  }
  return pending;
}

async function loadInterpreterData(path: string, configured: string[]): Promise<InterpreterData | null> {
  const sdk = await call(commands.sdkPythonInterpreter(path));
  if (!/^2\.3(?:\.|$)/.test(sdk?.version ?? "")) return null;
  const sysPath = await call(commands.sdkPythonSysPath(path, nextRequestId())).catch(() => []);
  const roots = [...new Set([...sysPath, ...configured])];
  const data: InterpreterData = { path, roots, modules: new Map(), directoryEntries: new Map() };
  await Promise.all(roots.map((root) => listDirectory(data, root)));
  return data;
}

async function listDirectory(data: InterpreterData, directory: string): Promise<FileEntry[]> {
  let entries = data.directoryEntries.get(directory);
  if (!entries) {
    entries = call(commands.fsReadDir(directory)).catch(() => []);
    data.directoryEntries.set(directory, entries);
  }
  const names = await entries;
  for (const { name, kind } of names) {
    if (kind !== "file") continue;
    const module = name.match(/^([A-Za-z_]\w*)\.(?:py|pyd|pyc|so|dll)$/i)?.[1];
    if (module && !module.startsWith("_")) {
      const previous = data.modules.get(module);
      if (!previous || (name.toLowerCase().endsWith(".py") && !previous.toLowerCase().endsWith(".py")))
        data.modules.set(module, `${directory}/${name}`);
    }
  }
  for (const { name, kind } of names) {
    if (kind !== "dir") continue;
    const packageName = name.match(/^([A-Za-z_]\w*)$/)?.[1];
    if (packageName && !packageName.startsWith("_") && !data.modules.has(packageName)) {
      const child = `${directory}/${packageName}`;
      data.modules.set(packageName, child);
    }
  }
  return names;
}

function lineBefore(ctx: CompletionContext): string {
  const line = ctx.state.doc.lineAt(ctx.pos);
  return line.text.slice(0, ctx.pos - line.from);
}

function option(label: string, type = "variable"): Completion {
  return { label, type };
}

async function moduleOptions(data: InterpreterData, prefix: string): Promise<Completion[]> {
  const dot = prefix.lastIndexOf(".");
  const parent = dot >= 0 ? prefix.slice(0, dot) : "";
  const partial = dot >= 0 ? prefix.slice(dot + 1) : prefix;
  let names: string[];
  if (!parent) {
    names = [...new Set([...PYTHON23_BUILTIN_MODULES, ...data.modules.keys()])];
  } else {
    const folder = data.modules.get(parent.split(".")[0]!);
    if (!folder) return [];
    const nested = parent
      .split(".")
      .slice(1)
      .reduce((path, part) => `${path}/${part}`, folder);
    names = (await listDirectory(data, nested)).flatMap(({ name, kind }) => {
      const py = kind === "file" ? name.match(/^([A-Za-z_]\w*)\.(?:py|pyd|pyc|so|dll)$/i)?.[1] : null;
      const dir = kind === "dir" ? name.match(/^([A-Za-z_]\w*)$/)?.[1] : null;
      return py && !py.startsWith("_") ? [py] : dir && !dir.startsWith("_") ? [dir] : [];
    });
  }
  return names
    .filter((name) => name.startsWith(partial))
    .sort()
    .map((name) => option(name, "module"));
}

function importedModule(line: string): { module: string; kind: "member" | "attribute"; prefix: string } | null {
  const fromImport = line.match(/^\s*from\s+([\w.]+)\s+import\s+([\w]*)$/);
  if (fromImport) return { module: fromImport[1]!, kind: "member", prefix: fromImport[2]! };
  const dot = line.match(/\b([\w.]+)\.([\w]*)$/);
  if (dot) return { module: dot[1]!, kind: "attribute", prefix: dot[2]! };
  return null;
}

function importedName(line: string, expression: string): string {
  const imports = /\bimport\s+([\w.]+)\s+as\s+(\w+)/g;
  for (const match of line.matchAll(imports)) if (match[2] === expression) return match[1]!;
  return expression;
}

async function membersFromSource(text: string): Promise<Completion[]> {
  pythonSupport ??= loadSupport(findLanguageDescription("Python", "module.py")!);
  const support = await pythonSupport;
  if (!support) return [];
  const state = EditorState.create({ doc: text, extensions: [support] });
  const tree = ensureSyntaxTree(state, state.doc.length, 1000);
  if (!tree) return [];
  const members = new Map<string, Completion>();
  tree.iterate({
    enter(node) {
      if (node.name === "VariableName") {
        const label = state.sliceDoc(node.from, node.to);
        if (IDENTIFIER.test(label) && !label.startsWith("_") && !members.has(label)) members.set(label, option(label));
      }
    },
  });
  return [...members.values()];
}

async function moduleMembers(data: InterpreterData, module: string): Promise<Completion[]> {
  if (module === "time") return TIME_MEMBERS.map((name) => option(name));
  const first = module.split(".")[0]!;
  let path = data.modules.get(first);
  if (!path) return [];
  for (const part of module.split(".").slice(1)) {
    if (path.endsWith(".py") || /\.(?:pyd|so|dll)$/i.test(path)) return [];
    // Each package segment depends on the directory resolved for the previous one.
    // oxlint-disable-next-line no-await-in-loop
    const entries = await listDirectory(data, path);
    if (entries.some((entry) => entry.kind === "file" && entry.name === `${part}.py`)) path = `${path}/${part}.py`;
    else if (
      entries.some((entry) => entry.kind === "file" && new RegExp(`^${part}\\.(?:pyd|so|dll)$`, "i").test(entry.name))
    )
      return [];
    else if (entries.some((entry) => entry.kind === "dir" && entry.name === part)) path = `${path}/${part}`;
    else return [];
  }
  if (/\.(?:pyd|so|dll)$/i.test(path)) return [];
  const source = path.endsWith(".py")
    ? path
    : /\.(?:pyc|pyd|so|dll)$/i.test(path)
      ? null
      : (await listDirectory(data, path)).some((entry) => entry.kind === "file" && entry.name === "__init__.py")
        ? `${path}/__init__.py`
        : `${path}.py`;
  if (!source) return [];
  const text = await call(commands.fsReadText(source)).catch(() => "");
  return (await membersFromSource(text)).filter((member) => member.label.startsWith("_") === false);
}

function currentFileNames(ctx: CompletionContext): Completion[] {
  const names = new Map<string, Completion>();
  syntaxTree(ctx.state).iterate({
    enter(node) {
      if (node.name !== "VariableName") return;
      const label = ctx.state.sliceDoc(node.from, node.to);
      if (IDENTIFIER.test(label) && !names.has(label)) names.set(label, option(label));
    },
  });
  return [...names.values()];
}

export const python23CompletionSource: CompletionSource = async (
  ctx: CompletionContext,
): Promise<CompletionResult | null> => {
  if (ctx.aborted) return null;
  const interpreter = selectedInterpreter();
  if (!interpreter) return null;
  const data = await python23Data(interpreter);
  if (!data || ctx.aborted) return null;

  const line = lineBefore(ctx);
  const word = ctx.matchBefore(WORD_BEFORE);
  const fromModule = line.match(/^\s*from\s+[\w.]+\s+import\s+([\w]*)$/);
  if (fromModule) {
    const module = line.match(/^\s*from\s+([\w.]+)\s+import/)![1]!;
    const options = await moduleMembers(data, module);
    return { from: ctx.pos - fromModule[1]!.length, options, validFor: IDENTIFIER };
  }

  const importing = line.match(/^\s*import\s+([\w.]*)$/);
  if (importing)
    return {
      from: ctx.pos - importing[1]!.length,
      options: await moduleOptions(data, importing[1]!),
      validFor: IDENTIFIER,
    };

  const access = importedModule(line);
  if (access) {
    const module = importedName(ctx.state.doc.toString(), access.module);
    const options = await moduleMembers(data, module);
    return { from: ctx.pos - access.prefix.length, options, validFor: IDENTIFIER };
  }

  if (!ctx.explicit && !word) return null;
  const options = new Map<string, Completion>();
  for (const item of PYTHON23_NAMES) options.set(item.label, item);
  for (const item of currentFileNames(ctx)) if (!options.has(item.label)) options.set(item.label, item);
  return { from: word?.from ?? ctx.pos, options: [...options.values()], validFor: IDENTIFIER };
};

export function _clearPython23CompletionCache(): void {
  interpreters.clear();
  pythonSupport = null;
}
