import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { clearTemplateStringCache, pythonTemplateStringIntentions } from "./templateString";
import "./index";

const ipc = vi.hoisted(() => ({ sdkPythonEffective: vi.fn(), sdkPythonInterpreter: vi.fn() }));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const files = vi.hoisted(() => ({ readFileLines: vi.fn() }));
vi.mock("../../files", async (orig) => ({ ...(await orig<typeof import("../../files")>()), ...files }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];
const compartments = new WeakMap<EditorView, Compartment>();

const context = (partial: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: 3,
  path: "/p/m.py",
  language: "python",
  uiMode: "Python",
  readOnly: false,
  ...partial,
});

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, ctx: Partial<EditorDocContext> = {}, stateReadOnly = false) {
  const parts = marked.split("¦");
  const anchor = parts[0]!.length;
  const head = anchor + (parts.length > 2 ? parts[1]!.length : 0);
  const compartment = new Compartment();
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head },
    extensions: [python, compartment.of(lspDoc.of(context(ctx))), EditorState.readOnly.of(stateReadOnly)],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  compartments.set(view, compartment);
  views.push(view);
  return view;
}

function setDoc(view: EditorView, ctx: EditorDocContext) {
  view.dispatch({ effects: compartments.get(view)!.reconfigure(lspDoc.of(ctx)) });
}

const actionOf = async (view: EditorView, signal = new AbortController().signal) =>
  (await pythonTemplateStringIntentions(view, signal))[0];

async function converted(marked: string, ctx: Partial<EditorDocContext> = {}): Promise<string | null> {
  const view = mount(marked, ctx);
  const action = await actionOf(view);
  if (!action) return null;
  await action.run();
  return view.state.doc.toString();
}

const requirePython = (version: string) => {
  files.readFileLines.mockResolvedValue([`requires-python = ">=${version}"`]);
  clearTemplateStringCache();
};

const noPyproject = () => {
  files.readFileLines.mockResolvedValue(null);
  clearTemplateStringCache();
};

const useInterpreter = (version: string | null, path = "/usr/bin/python") => {
  ipc.sdkPythonEffective.mockResolvedValue({ status: "ok", data: path });
  ipc.sdkPythonInterpreter.mockResolvedValue({
    status: "ok",
    data:
      version === null ? null : { path, name: `Python ${version}`, version, source: "system", home: null, extra: null },
  });
  clearTemplateStringCache();
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearTemplateStringCache();
  useProject.setState({ project: { root: "/p" } } as never);
  requirePython("3.14");
  ipc.sdkPythonEffective.mockResolvedValue({ status: "ok", data: null });
  ipc.sdkPythonInterpreter.mockResolvedValue({ status: "ok", data: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("Python f-string and t-string conversion", () => {
  it("offers PyCharm's labels, ids and bulb on f-strings and t-strings", async () => {
    const fView = mount(`x = f"Hi {name}"¦\n`);
    const fAction = (await actionOf(fView))!;
    expect(fAction).toMatchObject({
      id: "python.fStringToTString",
      label: "Convert f-string to t-string",
      icon: "bulb",
    });
    const tView = mount(`x = t"Hi {name}"¦\n`);
    const tAction = (await actionOf(tView))!;
    expect(tAction).toMatchObject({
      id: "python.tStringToFString",
      label: "Convert t-string to f-string",
      icon: "bulb",
    });
  });

  it.each([
    [`x = f"Hi {name}"¦\n`, `x = t"Hi {name}"\n`],
    [`x = t"Hi {name}"¦\n`, `x = f"Hi {name}"\n`],
    [`x = f"a{b}"¦\n`, `x = t"a{b}"\n`],
    [`x = t"a{b}"¦\n`, `x = f"a{b}"\n`],
    [`x = f"plain"¦\n`, `x = t"plain"\n`],
    [`x = t"plain"¦\n`, `x = f"plain"\n`],
  ])("converts %j", async (marked, expected) => {
    expect(await converted(marked)).toBe(expected);
  });

  it.each([
    [`x = ¦f"Hi {name}"\n`, `x = t"Hi {name}"\n`],
    [`x = f¦"Hi {name}"\n`, `x = t"Hi {name}"\n`],
    [`x = f"H¦i {name}"\n`, `x = t"Hi {name}"\n`],
    [`x = f"Hi {name}¦"\n`, `x = t"Hi {name}"\n`],
    [`x = f"Hi {name}"¦\n`, `x = t"Hi {name}"\n`],
    [`x = ¦t"Hi {name}"\n`, `x = f"Hi {name}"\n`],
    [`x = t¦"Hi {name}"\n`, `x = f"Hi {name}"\n`],
    [`x = t"H¦i {name}"\n`, `x = f"Hi {name}"\n`],
    [`x = t"Hi {name}¦"\n`, `x = f"Hi {name}"\n`],
    [`x = t"Hi {name}"¦\n`, `x = f"Hi {name}"\n`],
  ])("is offered at every caret position in %j", async (marked, expected) => {
    expect(await converted(marked)).toBe(expected);
  });

  it.each([
    [`x = rf"a{b}"¦\n`, `x = rt"a{b}"\n`],
    [`x = fr"a{b}"¦\n`, `x = tr"a{b}"\n`],
    [`x = rt"a{b}"¦\n`, `x = rf"a{b}"\n`],
    [`x = tr"a{b}"¦\n`, `x = fr"a{b}"\n`],
    [`x = F"a{b}"¦\n`, `x = T"a{b}"\n`],
    [`x = T"a{b}"¦\n`, `x = F"a{b}"\n`],
    [`x = Rf"a{b}"¦\n`, `x = Rt"a{b}"\n`],
    [`x = rF"a{b}"¦\n`, `x = rT"a{b}"\n`],
    [`x = RF"a{b}"¦\n`, `x = RT"a{b}"\n`],
    [`x = FR"a{b}"¦\n`, `x = TR"a{b}"\n`],
    [`x = fR"a{b}"¦\n`, `x = tR"a{b}"\n`],
    [`x = Fr"a{b}"¦\n`, `x = Tr"a{b}"\n`],
    [`x = Rt"a{b}"¦\n`, `x = Rf"a{b}"\n`],
    [`x = rT"a{b}"¦\n`, `x = rF"a{b}"\n`],
    [`x = RT"a{b}"¦\n`, `x = RF"a{b}"\n`],
    [`x = TR"a{b}"¦\n`, `x = FR"a{b}"\n`],
    [`x = tR"a{b}"¦\n`, `x = fR"a{b}"\n`],
    [`x = Tr"a{b}"¦\n`, `x = Fr"a{b}"\n`],
  ])("keeps the raw flag, case and letter order for %j", async (marked, expected) => {
    expect(await converted(marked)).toBe(expected);
  });

  it.each([
    [`x = f"""a {b}"""¦\n`, `x = t"""a {b}"""\n`],
    [`x = t"""a {b}"""¦\n`, `x = f"""a {b}"""\n`],
    [`x = f"""line 1\n{b}\nline 2"""¦\n`, `x = t"""line 1\n{b}\nline 2"""\n`],
    [`x = t"""line 1\n{b}\nline 2"""¦\n`, `x = f"""line 1\n{b}\nline 2"""\n`],
    [`x = f'''a {b}'''¦\n`, `x = t'''a {b}'''\n`],
    [`x = t'''a {b}'''¦\n`, `x = f'''a {b}'''\n`],
    [`x = rf"""\\d+ {x}"""¦\n`, `x = rt"""\\d+ {x}"""\n`],
    [`x = RT"""\\d+ {x}"""¦\n`, `x = RF"""\\d+ {x}"""\n`],
  ])("converts triple-quoted and multiline literal %j", async (marked, expected) => {
    expect(await converted(marked)).toBe(expected);
  });

  it("rounds trips without touching quotes, escapes, raw backslashes or replacement fields", async () => {
    expect(await converted(`x = rf'\\d+ {d["k"]!r:>{w}} {{lit}} {x=}'¦\n`)).toBe(
      `x = rt'\\d+ {d["k"]!r:>{w}} {{lit}} {x=}'\n`,
    );
    expect(await converted(`x = rt'\\d+ {d["k"]!r:>{w}} {{lit}} {x=}'¦\n`)).toBe(
      `x = rf'\\d+ {d["k"]!r:>{w}} {{lit}} {x=}'\n`,
    );
    expect(await converted(`x = t"a {d['k']} {{{x}}}"¦\n`)).toBe(`x = f"a {d['k']} {{{x}}}"\n`);
    expect(await converted(`x = f"a {d['k']} {{{x}}}"¦\n`)).toBe(`x = t"a {d['k']} {{{x}}}"\n`);
    expect(await converted(`x = f"{value:#x}"¦\n`)).toBe(`x = t"{value:#x}"\n`);
    expect(await converted(`x = t"{value:#x}"¦\n`)).toBe(`x = f"{value:#x}"\n`);
    expect(await converted(`x = f"{value:^#10}"¦\n`)).toBe(`x = t"{value:^#10}"\n`);
  });

  it("converts only the outer prefix of a nested f-string", async () => {
    expect(await converted(`x = f"{f'{y}'} |"¦\n`)).toBe(`x = t"{f'{y}'} |"\n`);
    expect(await converted(`x = f"{f"{y}"} |"¦\n`)).toBe(`x = t"{f"{y}"} |"\n`);
    // The caret may also be inside the nested f-string; the outer prefix is the one that flips.
    expect(await converted(`x = f"{f'{y¦}'} |"\n`)).toBe(`x = t"{f'{y}'} |"\n`);
  });

  it.each([
    [`x = "a"¦\n`],
    [`x = 'a'¦\n`],
    [`x = b"a"¦\n`],
    [`x = rb"a"¦\n`],
    [`x = br"a"¦\n`],
    [`x = B"a"¦\n`],
    [`x = u"a"¦\n`],
    [`x = ur"a"¦\n`],
    [`x = ru"a"¦\n`],
    [`x = r"a"¦\n`],
    [`x = R"a"¦\n`],
    [`x = ff"a"¦\n`],
    [`x = tf"a"¦\n`],
    [`x = ft"a"¦\n`],
    [`x = rrt"a"¦\n`],
    [`x = bt"a"¦\n`],
    [`x = rft"a"¦\n`],
    [`x = obj.t"a"¦\n`],
    [`x = xt"a"¦\n`],
    [`x = 1¦\n`],
    [`x = name¦\n`],
    [`x = f"a" + 1¦\n`],
    [`x = f"a" ¦\n`],
    [`x = ¦ f"a"\n`],
    [`x = f"a" +¦ f"b"\n`],
    [`x = t"a" + 1¦\n`],
  ])("is not offered on non-template or unsupported prefixed syntax %j", async (marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it.each([
    [`f"doc"¦\n`],
    [`t"doc"¦\n`],
    [`# leading\nf"doc"¦\n`],
    [`# leading\nt"doc"¦\n`],
    [`(f"doc")¦\n`],
    [`((t"doc"))¦\n`],
    [`(\n    # c\n    f"doc"¦\n)\n`],
    [`f"doc"¦; x = 1\n`],
    [`f"""multi\nline"""¦\n`],
    [`t"""multi\nline"""¦\n`],
    [`class A:\n    f"doc"¦\n`],
    [`class A:\n    t"doc"¦\n`],
    [`class A: t"doc"¦\n`],
    [`class A:\n    # c\n    t"doc"¦\n`],
    [`def g():\n    f"doc"¦\n    pass\n`],
    [`def g():\n    t"doc"¦\n    pass\n`],
    [`def g():\n    # c\n    t"doc"¦\n`],
    [`def g():\n    (f"doc")¦\n`],
    [`def g():\n    : t"doc"¦\n`],
    [`def g(): t"doc"¦\n`],
    [`def g(): f"doc"¦\n`],
    [`async def g():\n    t"doc"¦\n`],
    [`@dec\ndef g():\n    t"doc"¦\n`],
    [`@dec\nclass A:\n    f"doc"¦\n`],
    [`def g():\n    t"doc"¦; x = 1\n`],
  ])("refuses docstrings in either direction %j", async (marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it("still converts f- and t-strings outside docstring position", async () => {
    expect(await converted(`x = 1\nf"a"¦\n`)).toBe(`x = 1\nt"a"\n`);
    expect(await converted(`x = 1\nt"a"¦\n`)).toBe(`x = 1\nf"a"\n`);
    expect(await converted(`if x:\n    t"a"¦\n`)).toBe(`if x:\n    f"a"\n`);
    expect(await converted(`def g():\n    x = 1\n    t"a"¦\n`)).toBe(`def g():\n    x = 1\n    f"a"\n`);
  });

  it.each([
    [`x = f"a"¦ f"b"\n`],
    [`x = f"a" f"b"¦\n`],
    [`x = "a" f"b"¦\n`],
    [`x = f"a"¦ "b"\n`],
    [`x = t"a"¦ t"b"\n`],
    [`x = t"a" t"b"¦\n`],
    [`x = t"a"¦ "b"\n`],
    [`x = "a" t"b"¦\n`],
    [`x = (\n    f"a"\n    f"b"¦\n)\n`],
    [`x = (\n    f"a"¦\n    f"b"\n)\n`],
    [`x = (\n    t"a"\n    t"b"¦\n)\n`],
    [`x = (\n    t"a"¦\n    t"b"\n)\n`],
    [`x = (\n    f"a"  # one\n    f"b"¦\n)\n`],
    [`x = (\n    t"a"  # one\n    t"b"¦\n)\n`],
    [`x = (\n    f"a"  # )\n    f"b"¦\n)\n`],
    [`x = (\n    ")"\n    f"a"¦\n)\n`],
    [`x = f"a" \\\n    f"b"¦\n`],
    [`x = t"a" \\\n    t"b"¦\n`],
  ])("refuses implicit concatenation %j", async (marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it("ignores brackets inside strings and comments in the lookback window", async () => {
    expect(await converted(`x = (\n    "("\n    f"a"\n)\nf"b"¦\n`)).toBe(`x = (\n    "("\n    f"a"\n)\nt"b"\n`);
    expect(await converted(`x = (\n    f"a"  # (\n)\nf"b"¦\n`)).toBe(`x = (\n    f"a"  # (\n)\nt"b"\n`);
  });

  it.each([
    [`x = f"abc¦\n`],
    [`x = t"abc¦\n`],
    [`x = f"abc\\"¦\n`],
    [`x = t"abc\\"¦\n`],
    [`x = f"a{b¦"\n`],
    [`x = t"a{b¦"\n`],
    [`x = f"a¦}b"\n`],
    [`x = t"a¦}b"\n`],
    [`x = f"{a¦\n`],
    [`x = t"{a¦\n`],
    [`x = f"""{a¦\n`],
    [`x = t"""{a¦\n`],
    [`x = t'{d¦['k']}'\n`],
    [`x = ¦t'{d['k']}'\n`],
    [`x = t'{d['k']}'¦\n`],
    [`x = t"{d["k"]}"¦\n`],
    [`x = t"""{f'{x}'}"""¦\n`],
    [`x = t"{f'{x}'}"¦\n`],
    [`x = t"{rf'{x}'}"¦\n`],
    [`x = t"{f'{x}'}¦"\n`],
  ])("refuses cut, malformed or nested template strings %j", async (marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it.each([
    [`# x = f"a"¦\n`],
    [`#¦ x = f"a"\n`],
    [`x = f"a" # comment¦\n`],
    [`x = f"a" # f"b"¦\n`],
    [`x = t"a" # comment¦\n`],
  ])("is not offered when the caret is in a comment %j", async (marked) => {
    expect(await converted(marked)).toBeNull();
  });

  it("needs an editable Python document and an empty selection", async () => {
    expect(await actionOf(mount(`x = f"a"¦\n`, { readOnly: true }))).toBeUndefined();
    expect(await actionOf(mount(`x = f"a"¦\n`, {}, true))).toBeUndefined();
    expect(await actionOf(mount(`x = f"a"¦\n`, { uiMode: "Ruby" }))).toBeUndefined();
    expect(await actionOf(mount(`x = f"a¦b"¦\n`))).toBeUndefined();
    expect(await actionOf(mount(`x = f"a"¦\n`, { path: "/p/m.py" }))).toBeDefined();
  });

  it("uses requires-python when it declares a lower bound", async () => {
    requirePython("3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    requirePython("3.13");
    expect(await converted(`x = f"a"¦\n`)).toBeNull();
    requirePython("3.10");
    useInterpreter("3.14");
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
    requirePython("3.14");
    useInterpreter("3.13");
    expect(await converted(`x = t"a"¦\n`)).toBe(`x = f"a"\n`);
  });

  it("falls back to the selected interpreter when requires-python doesn't say", async () => {
    noPyproject();
    useInterpreter("3.14", "/opt/python3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    expect(ipc.sdkPythonEffective).toHaveBeenCalledWith("/p/m.py");
    expect(ipc.sdkPythonInterpreter).toHaveBeenCalledWith("/opt/python3.14");

    useInterpreter("3.13", "/opt/python3.13");
    expect(await converted(`x = f"a"¦\n`)).toBeNull();

    useInterpreter(null, "/none/python");
    expect(await converted(`x = f"a"¦\n`)).toBeNull();

    ipc.sdkPythonEffective.mockResolvedValue({ status: "ok", data: null });
    clearTemplateStringCache();
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
  });

  it("refuses when the interpreter version is unknown or the project has no interpreter", async () => {
    noPyproject();
    useInterpreter("nightly", "/opt/python");
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
    useInterpreter("3", "/opt/python3");
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
    ipc.sdkPythonInterpreter.mockResolvedValue({
      status: "ok",
      data: { path: "/opt/python", name: "Python", version: null, source: "path", home: null, extra: null },
    });
    clearTemplateStringCache();
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
  });

  it("falls back to the interpreter when pyproject.toml is unreadable or absent", async () => {
    files.readFileLines.mockRejectedValue(new Error("missing"));
    useInterpreter("3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    files.readFileLines.mockResolvedValue(["[project]", 'name = "demo"']);
    clearTemplateStringCache();
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
  });

  it("falls back to the interpreter when no project root is open", async () => {
    useProject.setState({ project: null } as never);
    noPyproject();
    useInterpreter("3.14");
    expect(await converted(`x = t"a"¦\n`)).toBe(`x = f"a"\n`);
    expect(files.readFileLines).not.toHaveBeenCalled();
  });

  it("caches pyproject and interpreter lookups", async () => {
    requirePython("3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    expect(await converted(`x = f"b"¦\n`)).toBe(`x = t"b"\n`);
    expect(files.readFileLines).toHaveBeenCalledTimes(1);
    expect(files.readFileLines).toHaveBeenCalledWith("/p/pyproject.toml");

    noPyproject();
    useInterpreter("3.14", "/opt/python3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    expect(await converted(`x = f"b"¦\n`)).toBe(`x = t"b"\n`);
    expect(ipc.sdkPythonInterpreter).toHaveBeenCalledTimes(1);
    expect(ipc.sdkPythonInterpreter).toHaveBeenCalledWith("/opt/python3.14");
  });

  it("caches the effective interpreter lookup and forgets it on clear or project change", async () => {
    noPyproject();
    useInterpreter("3.14", "/opt/python3.14");
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    expect(await converted(`x = f"b"¦\n`)).toBe(`x = t"b"\n`);
    expect(ipc.sdkPythonEffective).toHaveBeenCalledTimes(1);
    expect(ipc.sdkPythonEffective).toHaveBeenCalledWith("/p/m.py");

    clearTemplateStringCache();
    expect(await converted(`x = f"a"¦\n`)).toBe(`x = t"a"\n`);
    expect(ipc.sdkPythonEffective).toHaveBeenCalledTimes(2);

    useProject.setState({ project: { root: "/q" } } as never);
    expect(await converted(`x = t"a"¦\n`)).toBe(`x = f"a"\n`);
    expect(ipc.sdkPythonEffective).toHaveBeenCalledTimes(3);
  });

  it("remembers a failed effective interpreter lookup for the file", async () => {
    noPyproject();
    ipc.sdkPythonEffective.mockRejectedValue(new Error("no interpreter"));
    expect(await converted(`x = t"a"¦\n`)).toBeNull();
    expect(await converted(`x = f"a"¦\n`)).toBeNull();
    expect(ipc.sdkPythonEffective).toHaveBeenCalledTimes(1);
  });

  it("reads requires-python from the file's workspace member and caches it per member", async () => {
    useProject.setState({
      project: {
        root: "/ws",
        workspace: { version: 1, name: "ws", projects: ["/ws", "/ws/py314", "/ws/py312"] },
      },
    } as never);
    files.readFileLines.mockImplementation(async (path: string) => {
      if (path === "/ws/pyproject.toml") return ['requires-python = ">=3.12"'];
      if (path === "/ws/py314/pyproject.toml") return ['requires-python = ">=3.14"'];
      if (path === "/ws/py312/pyproject.toml") return ['requires-python = ">=3.12"'];
      return null;
    });
    // The workspace root allows only 3.12; the member allows 3.14, so t-strings are offered.
    expect(await converted(`x = f"a"¦\n`, { path: "/ws/py314/a.py" })).toBe(`x = t"a"\n`);
    expect(await converted(`x = f"b"¦\n`, { path: "/ws/py314/b.py" })).toBe(`x = t"b"\n`);
    expect(files.readFileLines.mock.calls.filter(([p]) => p === "/ws/py314/pyproject.toml")).toHaveLength(1);
    expect(files.readFileLines).not.toHaveBeenCalledWith("/ws/pyproject.toml");
    // A member that allows only 3.12 refuses the conversion without asking the interpreter.
    expect(await converted(`x = f"a"¦\n`, { path: "/ws/py312/a.py" })).toBeNull();
    expect(await converted(`x = t"a"¦\n`, { path: "/ws/py312/b.py" })).toBeNull();
    expect(files.readFileLines.mock.calls.filter(([p]) => p === "/ws/py312/pyproject.toml")).toHaveLength(1);
    expect(ipc.sdkPythonEffective).not.toHaveBeenCalled();
  });

  it("returns nothing once the request is aborted", async () => {
    files.readFileLines.mockClear();
    expect(await actionOf(mount(`x = f"a"¦\n`), AbortSignal.abort())).toBeUndefined();
    expect(files.readFileLines).not.toHaveBeenCalled();
  });

  it("returns nothing when aborted while waiting", async () => {
    const load = deferred<string[] | null>();
    files.readFileLines.mockReturnValue(load.promise);
    clearTemplateStringCache();
    const view = mount(`x = f"a"¦\n`);
    const controller = new AbortController();
    const pending = pythonTemplateStringIntentions(view, controller.signal);
    controller.abort();
    load.resolve([`requires-python = ">=3.14"`]);
    expect(await pending).toEqual([]);
  });

  it("returns nothing when the document changes while waiting", async () => {
    const load = deferred<string[] | null>();
    files.readFileLines.mockReturnValue(load.promise);
    clearTemplateStringCache();
    const view = mount(`x = f"a"¦\n`);
    const pending = pythonTemplateStringIntentions(view, new AbortController().signal);
    view.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    load.resolve([`requires-python = ">=3.14"`]);
    expect(await pending).toEqual([]);
  });

  it("returns nothing when the editor switches documents while waiting", async () => {
    const load = deferred<string[] | null>();
    files.readFileLines.mockReturnValue(load.promise);
    clearTemplateStringCache();
    const view = mount(`x = f"a"¦\n`);
    const pending = pythonTemplateStringIntentions(view, new AbortController().signal);
    setDoc(view, context({ doc: 4 }));
    load.resolve([`requires-python = ">=3.14"`]);
    expect(await pending).toEqual([]);

    const load2 = deferred<string[] | null>();
    files.readFileLines.mockReturnValue(load2.promise);
    clearTemplateStringCache();
    const view2 = mount(`x = t"a"¦\n`);
    const pending2 = pythonTemplateStringIntentions(view2, new AbortController().signal);
    setDoc(view2, context({ path: "/p/other.py" }));
    load2.resolve([`requires-python = ">=3.14"`]);
    expect(await pending2).toEqual([]);
  });

  it("revalidates the literal and prefix when run", async () => {
    const shifted = mount(`x = f"a"¦\n`);
    const shiftAction = (await actionOf(shifted))!;
    shifted.dispatch({ changes: { from: 0, insert: "y = 1\n" } });
    await shiftAction.run();
    expect(shifted.state.doc.toString()).toBe(`y = 1\nx = f"a"\n`);

    const changed = mount(`x = f"a"¦\n`);
    const changeAction = (await actionOf(changed))!;
    changed.dispatch({ changes: { from: 4, to: 5, insert: "t" } });
    await changeAction.run();
    expect(changed.state.doc.toString()).toBe(`x = t"a"\n`);

    const selected = mount(`x = f"a"¦\n`);
    const selectAction = (await actionOf(selected))!;
    selected.dispatch({ selection: { anchor: 0, head: 1 } });
    await selectAction.run();
    expect(selected.state.doc.toString()).toBe(`x = f"a"\n`);

    const swapped = mount(`x = f"a"¦\n`);
    const swapAction = (await actionOf(swapped))!;
    setDoc(swapped, context({ doc: 4 }));
    await swapAction.run();
    expect(swapped.state.doc.toString()).toBe(`x = f"a"\n`);

    const edited = mount(`x = f"a"¦\n`);
    const editAction = (await actionOf(edited))!;
    edited.dispatch({ changes: { from: 6, to: 7, insert: "{y}" } });
    await editAction.run();
    expect(edited.state.doc.toString()).toBe(`x = t"{y}"\n`);
  });

  it("keeps the caret at its offset inside the replaced prefix", async () => {
    const view = mount(`x = r¦f"a"\n`);
    const action = (await actionOf(view))!;
    const offset = view.state.selection.main.head;
    expect(offset).toBe(5);
    await action.run();
    expect(view.state.doc.toString()).toBe(`x = rt"a"\n`);
    expect(view.state.selection.main.head).toBe(offset);

    const bodyView = mount(`x = f"a¦b"\n`);
    const bodyAction = (await actionOf(bodyView))!;
    const bodyOffset = bodyView.state.selection.main.head;
    await bodyAction.run();
    expect(bodyView.state.doc.toString()).toBe(`x = t"ab"\n`);
    expect(bodyView.state.selection.main.head).toBe(bodyOffset);
  });

  it("is registered with the Python intentions", async () => {
    const fActions = await languageSemantics("python")!.asyncIntentions!(
      mount(`print(f"a"¦)\n`),
      new AbortController().signal,
    );
    expect(fActions.map((action) => action.id)).toContain("python.fStringToTString");
    const tActions = await languageSemantics("python")!.asyncIntentions!(
      mount(`print(t"a"¦)\n`),
      new AbortController().signal,
    );
    expect(tActions.map((action) => action.id)).toContain("python.tStringToFString");
  });
});
