import { afterEach, describe, expect, it, vi } from "vitest";
import type { Extension } from "@codemirror/state";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "@/editor/lsp/lsp";
import { useProject } from "@/platform/project";
import { REFACTORINGS } from "./catalog";
import { canInvertBoolean, invertBoolean, invertBooleanPlan } from "./invertBoolean";

const { showHint } = vi.hoisted(() => ({ showHint: vi.fn() }));
vi.mock("@/editor/lsp/hint", () => ({ showHint }));

const { streamSearch, confirm } = vi.hoisted(() => ({ streamSearch: vi.fn(), confirm: vi.fn() }));
vi.mock("@/platform/textSearch", () => ({ streamSearch }));
vi.mock("@/workbench/messages", () => ({ confirm }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  showHint.mockReset();
  streamSearch.mockReset();
  confirm.mockReset();
  useProject.setState({ project: null });
});

function makeState(
  doc: string,
  selection: { anchor: number; head?: number },
  context: EditorDocContext = ctx,
  extensions: Extension[] = [],
) {
  return completedSyntaxState(
    EditorState.create({
      doc,
      selection: { anchor: selection.anchor, head: selection.head ?? selection.anchor },
      extensions: [python, lspDoc.of(context), ...extensions],
    }),
  );
}

/** `marked` with the caret at `|`. */
function caretState(marked: string, context: EditorDocContext = ctx, extensions: Extension[] = []) {
  const anchor = marked.indexOf("|");
  if (anchor < 0) throw new Error("caret marker missing");
  return makeState(marked.slice(0, anchor) + marked.slice(anchor + 1), { anchor }, context, extensions);
}

function mount(marked: string, context: EditorDocContext = ctx) {
  const view = new EditorView({ state: caretState(marked, context, [history()]) });
  views.push(view);
  return view;
}

function planned(state: EditorState) {
  const plan = invertBooleanPlan(state);
  if (!plan) throw new Error("expected an Invert Boolean plan");
  return plan;
}

function applyEdits(doc: string, edits: { from: number; to: number; insert: string }[]) {
  let out = doc;
  for (const edit of [...edits].sort((a, b) => b.from - a.from || b.to - a.to)) {
    out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  }
  return out;
}

function inverted(marked: string) {
  const state = caretState(marked);
  const plan = planned(state);
  return {
    target: plan.target,
    editCount: plan.edits.length,
    text: applyEdits(state.doc.toString(), plan.edits),
  };
}

function invertedSelection(doc: string, selected: string) {
  const from = doc.indexOf(selected);
  if (from < 0) throw new Error("selection missing");
  const state = makeState(doc, { anchor: from, head: from + selected.length });
  const plan = planned(state);
  return {
    target: plan.target,
    text: applyEdits(state.doc.toString(), plan.edits),
  };
}

describe("catalog entry", () => {
  it("registers a local Invert Boolean refactoring with caret and selection reasons", () => {
    const entry = REFACTORINGS.find((r) => r.id === "invertBoolean");
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({
      action: "refactor.invertBoolean",
      label: "Invert Boolean…",
      kind: null,
    });
    expect(entry!.reason(false)).toBe("Caret should be on a boolean variable, parameter, attribute or method");
    expect(entry!.reason(true)).toBe("Selected code should contain a boolean variable, parameter, attribute or method");
  });
});

describe("Invert Boolean planner", () => {
  it("flips a variable, its not uses and comparisons with boolean literals", () => {
    const result = inverted("|flag = False\nif not flag:\n    pass\nif flag == True:\n    pass\n");
    expect(result.target).toEqual({ kind: "variable", name: "flag" });
    expect(result.text).toBe("flag = True\nif flag:\n    pass\nif flag != True:\n    pass\n");
  });

  it("negates and/or and conditional uses with the least parentheses", () => {
    expect(
      inverted("|flag = True\nother = False\nif flag and other:\n    pass\nresult = 1 if flag else 2\n").text,
    ).toBe("flag = False\nother = False\nif not flag and other:\n    pass\nresult = 1 if not flag else 2\n");
  });

  it("parenthesizes uses where not cannot bind directly", () => {
    expect(inverted("|flag = True\nvalue = flag + 1\n").text).toBe("flag = False\nvalue = (not flag) + 1\n");
  });

  it("keeps self-referential writes equivalent", () => {
    expect(inverted("|flag = False\nflag = not flag\nif flag:\n    pass\n").text).toBe(
      "flag = True\nflag = not flag\nif not flag:\n    pass\n",
    );
  });

  it("uses a bool annotation when the initializer cannot be typed from syntax", () => {
    expect(inverted("|flag: bool = compute()\nif flag:\n    pass\n").text).toBe(
      "flag: bool = not compute()\nif not flag:\n    pass\n",
    );
  });

  it.each([
    ["a comparison with True", "not items", "empty == True", "bool(items)", "empty != True"],
    ["an identity test", "not items", "empty is True", "bool(items)", "empty is not True"],
    ["a use that loses its not", "not items", "not empty", "bool(items)", "empty"],
    ["a use that loses its not in and", "not items", "x and not empty", "bool(items)", "x and empty"],
    ["not before another operand", "not items", "not x or not empty", "bool(items)", "not x or empty"],
    ["several operands", "not a and not b", "empty == True", "bool(a or b)", "empty != True"],
    ["parentheses", "(not a) and (not b)", "(not empty) is True", "bool(a or b)", "(empty) is True"],
    ["a conditional value", "not (a if c else b)", "empty == True", "bool(a if c else b)", "empty != True"],
    ["a call that gives a bool", "not isinstance(a, str)", "empty == True", "isinstance(a, str)", "empty != True"],
    ["a call after not", "not a and b.isdigit()", "empty == True", "bool(a or not b.isdigit())", "empty != True"],
    ["a method that may give a number", "not db.exists(a)", "empty == True", "bool(db.exists(a))", "empty != True"],
    ["a tuple", "not (a, b)", "empty == True", "bool((a, b))", "empty != True"],
    ["a comparison", "not a == b", "empty == True", "a == b", "empty != True"],
    ["a truth test", "not items", "1 if not empty else 2", "items", "1 if empty else 2"],
    ["a use that gains a not", "not items", "[empty]", "items", "[not empty]"],
  ])("keeps the value a bool where a use needs it: %s", (_, value, use, newValue, newUse) => {
    expect(inverted(`|empty = ${value}\nprint(${use})\n`).text).toBe(`empty = ${newValue}\nprint(${newUse})\n`);
  });

  it("keeps an annotated value, return and argument a bool", () => {
    expect(inverted("|empty: bool = not items\nif empty:\n    pass\n").text).toBe(
      "empty: bool = bool(items)\nif not empty:\n    pass\n",
    );
    expect(inverted("def |empty() -> bool:\n    return(not items)\nif empty():\n    pass\n").text).toBe(
      "def empty() -> bool:\n    return bool(items)\nif not empty():\n    pass\n",
    );
    expect(inverted("def show(|empty: bool):\n    if empty:\n        pass\nshow(not items)\n").text).toBe(
      "def show(empty: bool):\n    if not empty:\n        pass\nshow(bool(items))\n",
    );
  });

  it("keeps an attribute a bool", () => {
    const doc =
      "class C:\n    def __init__(self, items):\n        self.em|pty = not items\n        print(self.empty is True)\n";
    expect(inverted(doc).text).toBe(
      "class C:\n    def __init__(self, items):\n        self.empty = bool(items)\n        print(self.empty is not True)\n",
    );
  });

  it("negates the name, not one operator, in a chain of comparisons", () => {
    expect(inverted("|ok = True\nprint(True == ok == True)\nprint(ok == True == x)\n").text).toBe(
      "ok = False\nprint(True == (not ok) == True)\nprint((not ok) == True == x)\n",
    );
  });

  it("keeps a value on several lines in parentheses", () => {
    expect(inverted("|ok = not (a\n    or b)\nif ok:\n    pass\n").text).toBe(
      "ok = (a\n    or b)\nif not ok:\n    pass\n",
    );
  });

  it("does not join a name to the keyword after it", () => {
    expect(inverted("|ok = True\nprint(1 if not(ok)else 2)\n").text).toBe("ok = False\nprint(1 if (ok)else 2)\n");
  });

  it("does not trust a standard name that the file imports from elsewhere", () => {
    expect(inverted("from numpy import any\n|empty = not any(a)\nprint(empty is True)\n").text).toBe(
      "from numpy import any\nempty = bool(any(a))\nprint(empty is not True)\n",
    );
  });

  it("does not call a bool that is not the builtin", () => {
    expect(inverted("from torch import bool\n|empty = not items\nprint(empty is True)\n").text).toBe(
      "from torch import bool\nempty = not not (items)\nprint(empty is not True)\n",
    );
  });

  it("does not take a method's name for proof of a bool", () => {
    expect(invertBooleanPlan(caretState("|cond = User.name.startswith(a)\nquery.filter(cond)\n"))).toBeNull();
    expect(inverted("|ok = not a and b.isdigit()\nif ok:\n    pass\n").text).toBe(
      "ok = a or not b.isdigit()\nif not ok:\n    pass\n",
    );
  });

  it("keeps the parentheses of a yield", () => {
    expect(inverted("def f():\n    |empty = not (yield)\n    print(empty is True)\n").text).toBe(
      "def f():\n    empty = bool((yield))\n    print(empty is not True)\n",
    );
  });

  it("refuses a value that is not a bool", () => {
    expect(invertBooleanPlan(caretState("|ok = not a or b\nif ok:\n    pass\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("def |ok():\n    return a\nprint(ok() == True)\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("def |ok():\n    return a\nx = ok() and b\n"))).toBeNull();
  });

  it("resolves a target from a selected declaration", () => {
    const result = invertedSelection("flag: bool = compute()\nif flag:\n    pass\n", "flag: bool = compute()");
    expect(result.target).toEqual({ kind: "variable", name: "flag" });
    expect(result.text).toBe("flag: bool = not compute()\nif not flag:\n    pass\n");
  });

  it("refuses mixed, unknown or mutated variable values", () => {
    expect(invertBooleanPlan(caretState("|flag = True\nflag = compute()\nif flag:\n    pass\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("|flag = 1\nif flag:\n    pass\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("|flag = True\nflag += 1\nif flag:\n    pass\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("|flag = True\ndel flag\n"))).toBeNull();
  });

  it("inverts an annotated parameter and the argument at its call sites", () => {
    const result = inverted(
      'def set_flag(|flag: bool) -> None:\n    if flag:\n        print("on")\n\nset_flag(True)\n',
    );
    expect(result.target).toEqual({ kind: "parameter", name: "flag" });
    expect(result.text).toBe(
      'def set_flag(flag: bool) -> None:\n    if not flag:\n        print("on")\n\nset_flag(False)\n',
    );
  });

  it("inverts a parameter with a boolean default and all matching call arguments", () => {
    expect(
      inverted("def apply(|flag=False):\n    if flag:\n        return 1\n    return 0\n\napply()\napply(True)\n").text,
    ).toBe("def apply(flag=True):\n    if not flag:\n        return 1\n    return 0\n\napply()\napply(False)\n");
  });

  it("infers an unannotated parameter from consistent boolean call arguments", () => {
    expect(
      inverted('def choose(|flag):\n    if flag:\n        return "yes"\n    return "no"\n\nchoose(False)\n').text,
    ).toBe('def choose(flag):\n    if not flag:\n        return "yes"\n    return "no"\n\nchoose(True)\n');
    expect(
      invertBooleanPlan(caretState('def choose(|flag):\n    if flag:\n        return "yes"\n    return "no"\n')),
    ).toBeNull();
    expect(
      invertBooleanPlan(
        caretState(
          'def choose(|flag):\n    if flag:\n        return "yes"\n    return "no"\n\nchoose(True)\nchoose(1)\n',
        ),
      ),
    ).toBeNull();
  });

  it("inverts a method parameter through implicit self at method calls", () => {
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\ns = Switcher()\ns.set_flag(True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\ns = Switcher()\ns.set_flag(False)\n",
    );
  });

  it("inverts constructor parameters through positional and keyword class calls", () => {
    const result = inverted(
      "class Config:\n    def __init__(self, |enabled: bool = True):\n        self.enabled = enabled\n\nConfig(False)\nConfig(enabled=True)\n",
    );
    expect(result.target).toEqual({ kind: "parameter", name: "enabled" });
    expect(result.text).toBe(
      "class Config:\n    def __init__(self, enabled: bool = False):\n        self.enabled = not enabled\n\nConfig(True)\nConfig(enabled=False)\n",
    );
  });

  it("inverts a class-scoped attribute across class body, external reads and writes", () => {
    const result = inverted(
      "class Config:\n    enabled = False\n\ncfg = Config()\nif cfg.|enabled:\n    cfg.enabled = True\n",
    );
    expect(result.target).toEqual({ kind: "attribute", name: "enabled" });
    expect(result.text).toBe(
      "class Config:\n    enabled = True\n\ncfg = Config()\nif not cfg.enabled:\n    cfg.enabled = False\n",
    );
  });

  it("inverts an instance attribute defined in __init__ and used through self", () => {
    const result = inverted(
      "class Config:\n    def __init__(self):\n        self.enabled = False\n\n    def check(self):\n        if self.|enabled:\n            return True\n        return False\n",
    );
    expect(result.target).toEqual({ kind: "attribute", name: "enabled" });
    expect(result.text).toBe(
      "class Config:\n    def __init__(self):\n        self.enabled = True\n\n    def check(self):\n        if not self.enabled:\n            return True\n        return False\n",
    );
  });

  it("inverts a typed external receiver's instance attribute write and read", () => {
    expect(
      inverted(
        "class Config:\n    def __init__(self, enabled: bool):\n        self.enabled = enabled\n\ndef check(cfg: Config) -> bool:\n    return cfg.|enabled\n",
      ).text,
    ).toBe(
      "class Config:\n    def __init__(self, enabled: bool):\n        self.enabled = not enabled\n\ndef check(cfg: Config) -> bool:\n    return not cfg.enabled\n",
    );
  });

  it("inverts a boolean property getter and its accesses", () => {
    const result = inverted(
      "class Config:\n    @property\n    def ready(self) -> bool:\n        return self._ready\n\n    def check(self):\n        if self.|ready:\n            return True\n        return False\n",
    );
    expect(result.target).toEqual({ kind: "method", name: "ready" });
    expect(result.text).toBe(
      "class Config:\n    @property\n    def ready(self) -> bool:\n        return not self._ready\n\n    def check(self):\n        if not self.ready:\n            return True\n        return False\n",
    );
  });

  it("refuses a property that has a setter", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    @property\n    def |ready(self) -> bool:\n        return self._ready\n\n    @ready.setter\n    def ready(self, value: bool) -> None:\n        self._ready = value\n\nif Config().ready:\n    pass\n",
        ),
      ),
    ).toBeNull();
  });

  it("inverts an annotated function's returns and call uses", () => {
    const result = inverted('def |is_ready() -> bool:\n    return True\n\nif is_ready():\n    print("ready")\n');
    expect(result.target).toEqual({ kind: "function", name: "is_ready" });
    expect(result.text).toBe('def is_ready() -> bool:\n    return False\n\nif not is_ready():\n    print("ready")\n');
  });

  it("infers a function from comparison returns and negates its call target", () => {
    const result = inverted("def is_even(n):\n    return n % 2 == 0\n\nvalue = |is_even(4)\n");
    expect(result.target).toEqual({ kind: "function", name: "is_even" });
    expect(result.text).toBe("def is_even(n):\n    return n % 2 != 0\n\nvalue = not is_even(4)\n");
  });

  it("infers a function from boolean call-site context", () => {
    expect(inverted("def |lookup():\n    return get_value()\n\nif lookup():\n    pass\n").text).toBe(
      "def lookup():\n    return not get_value()\n\nif not lookup():\n    pass\n",
    );
  });

  it("inverts a boolean method and a self method call", () => {
    const result = inverted(
      "class Checker:\n    def |is_valid(self, value: int) -> bool:\n        return value > 0\n\n    def run(self) -> bool:\n        return self.is_valid(1)\n",
    );
    expect(result.target).toEqual({ kind: "method", name: "is_valid" });
    expect(result.text).toBe(
      "class Checker:\n    def is_valid(self, value: int) -> bool:\n        return value <= 0\n\n    def run(self) -> bool:\n        return not self.is_valid(1)\n",
    );
  });

  it("inverts an async function and its awaited calls, refusing an unawaited call", () => {
    expect(
      inverted(
        "async def |is_ready() -> bool:\n    return True\n\nasync def main() -> None:\n    if await is_ready():\n        pass\n",
      ).text,
    ).toBe(
      "async def is_ready() -> bool:\n    return False\n\nasync def main() -> None:\n    if not await is_ready():\n        pass\n",
    );
    expect(invertBooleanPlan(caretState("async def |is_ready() -> bool:\n    return True\n\nis_ready()\n"))).toBeNull();
  });

  it("does not split lambda parameter commas when parsing a call argument", () => {
    expect(
      inverted("def apply(fn, |flag: bool) -> None:\n    if flag:\n        pass\n\napply(lambda x, y: x and y, True)\n")
        .text,
    ).toBe(
      "def apply(fn, flag: bool) -> None:\n    if not flag:\n        pass\n\napply(lambda x, y: x and y, False)\n",
    );
  });

  it("does not split lambda parameter commas when parsing a parameter default", () => {
    expect(
      inverted(
        "def apply(callback=lambda *args, **kwargs: True, |flag: bool = False) -> None:\n    if flag:\n        pass\n\napply(lambda *args: True, True)\n",
      ).text,
    ).toBe(
      "def apply(callback=lambda *args, **kwargs: True, flag: bool = True) -> None:\n    if not flag:\n        pass\n\napply(lambda *args: True, False)\n",
    );
  });

  it("classifies a lambda parameter default with a comparison as a value use", () => {
    expect(inverted("|flag = False\nfn = lambda x=(flag == True): x\n").text).toBe(
      "flag = True\nfn = lambda x=(flag != True): x\n",
    );
  });

  it("refuses a method parameter when a call through an unresolved receiver could use it", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\ns = Switcher()\ns.set_flag(True)\nother.set_flag(True)\n",
        ),
      ),
    ).toBeNull();
  });

  it("refuses a method called through an unresolved receiver", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Checker:\n    def |is_valid(self) -> bool:\n        return True\n\nc = Checker()\nif c.is_valid():\n    pass\nif other.is_valid():\n    pass\n",
        ),
      ),
    ).toBeNull();
  });

  it("refuses a method or parameter when a subclass or super() could use it", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\nclass Sub(Switcher):\n    pass\n\nSub().set_flag(True)\n",
        ),
      ),
    ).toBeNull();
    expect(
      invertBooleanPlan(
        caretState(
          "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\nclass Sub(Switcher):\n    def reset(self) -> None:\n        super().set_flag(True)\n",
        ),
      ),
    ).toBeNull();
    expect(
      invertBooleanPlan(
        caretState(
          "class Checker:\n    def |is_valid(self) -> bool:\n        return True\n\nclass Sub(Checker):\n    def check(self) -> bool:\n        return super().is_valid()\n",
        ),
      ),
    ).toBeNull();
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    def __init__(self, |enabled: bool = False):\n        self.enabled = enabled\n\nclass Sub(Config):\n    pass\n\nSub(True)\n",
        ),
      ),
    ).toBeNull();
  });

  it("refuses a property accessed through a subclass or an unresolved receiver", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    @property\n    def |ready(self) -> bool:\n        return True\n\nclass Sub(Config):\n    pass\n\nif Sub().ready:\n    pass\n",
        ),
      ),
    ).toBeNull();
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    @property\n    def |ready(self) -> bool:\n        return True\n\nother = get_config()\nif other.ready:\n    pass\n",
        ),
      ),
    ).toBeNull();
  });

  it("still inverts a method when the same name belongs to an unrelated class", () => {
    expect(
      inverted(
        "class Switcher:\n    def |is_valid(self) -> bool:\n        return True\n\nclass Other:\n    def is_valid(self) -> bool:\n        return True\n\no = Other()\nif o.is_valid():\n    pass\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def is_valid(self) -> bool:\n        return False\n\nclass Other:\n    def is_valid(self) -> bool:\n        return True\n\no = Other()\nif o.is_valid():\n    pass\n",
    );
  });

  it("inverts a method parameter through cls, a class name and class expressions", () => {
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\n    @classmethod\n    def set_all(cls, target) -> None:\n        cls.set_flag(target, True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\n    @classmethod\n    def set_all(cls, target) -> None:\n        cls.set_flag(target, False)\n",
    );
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\nSwitcher.set_flag(Switcher(), True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\nSwitcher.set_flag(Switcher(), False)\n",
    );
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\n    def reset(self, target) -> None:\n        self.__class__.set_flag(target, True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\n    def reset(self, target) -> None:\n        self.__class__.set_flag(target, False)\n",
    );
  });

  it("inverts a method parameter through type(self) calls", () => {
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\n    def reset(self, target) -> None:\n        type(self).set_flag(target, True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\n    def reset(self, target) -> None:\n        type(self).set_flag(target, False)\n",
    );
  });

  it("treats a local instance named cls as a bound receiver", () => {
    expect(
      inverted(
        "class Switcher:\n    def set_flag(self, |flag: bool) -> None:\n        if flag:\n            pass\n\n    @classmethod\n    def set_all(cls) -> None:\n        cls = Switcher()\n        cls.set_flag(True)\n",
      ).text,
    ).toBe(
      "class Switcher:\n    def set_flag(self, flag: bool) -> None:\n        if not flag:\n            pass\n\n    @classmethod\n    def set_all(cls) -> None:\n        cls = Switcher()\n        cls.set_flag(False)\n",
    );
  });

  it("does not infer a property's boolean type through an untyped receiver", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    @property\n    def ready(self) -> bool:\n        return self._ready\n\n|value = other.ready\n",
        ),
      ),
    ).toBeNull();
  });

  it("does not fall back to the enclosing bool function from a non-invertible parameter", () => {
    expect(invertBooleanPlan(caretState("def desc(|name: str) -> bool:\n    return len(name) > 0\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("def desc(name: |str) -> bool:\n    return len(name) > 0\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("def desc(|name) -> bool:\n    return len(name) > 0\n"))).toBeNull();
    expect(invertBooleanPlan(caretState("def desc(|*args) -> bool:\n    return len(args) > 0\n"))).toBeNull();
  });

  it("does not fall back to the enclosing bool function from a selected parameter", () => {
    const doc = "def desc(name: str) -> bool:\n    return len(name) > 0\n";
    const start = doc.indexOf("name");
    expect(invertBooleanPlan(makeState(doc, { anchor: start, head: start + "name: str".length }))).toBeNull();
    const withParens = doc.indexOf("(name: str)");
    expect(
      invertBooleanPlan(makeState(doc, { anchor: withParens, head: withParens + "(name: str)".length })),
    ).toBeNull();
  });

  it("negates a variable used in a decorator argument", () => {
    const result = inverted("|flag = False\n\n@decorator(flag)\ndef run():\n    pass\n");
    expect(result.target).toEqual({ kind: "variable", name: "flag" });
    expect(result.text).toBe("flag = True\n\n@decorator(not flag)\ndef run():\n    pass\n");
  });

  it("negates a member used in a decorator argument", () => {
    expect(
      inverted(
        "class Config:\n    def __init__(self):\n        self.enabled = False\n\ncfg = Config()\n\n@decorator(cfg.|enabled)\ndef run():\n    pass\n",
      ).text,
    ).toBe(
      "class Config:\n    def __init__(self):\n        self.enabled = True\n\ncfg = Config()\n\n@decorator(not cfg.enabled)\ndef run():\n    pass\n",
    );
  });

  it("refuses a boolean used as a decorator target", () => {
    expect(invertBooleanPlan(caretState("|flag = False\n\n@flag\ndef run():\n    pass\n"))).toBeNull();
  });

  it("refuses to invert a function passed to or used as a decorator", () => {
    expect(
      invertBooleanPlan(
        caretState("def |is_ready() -> bool:\n    return True\n\n@decorator(is_ready)\ndef run():\n    pass\n"),
      ),
    ).toBeNull();
    expect(
      invertBooleanPlan(caretState("def |is_ready() -> bool:\n    return True\n\n@is_ready\ndef run():\n    pass\n")),
    ).toBeNull();
  });

  it("refuses a method used as a dotted decorator target", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Checker:\n    def |is_valid(self) -> bool:\n        return True\n\nchecker = Checker()\n\n@checker.is_valid\ndef run():\n    pass\n",
        ),
      ),
    ).toBeNull();
  });

  it("refuses an attribute used as a dotted decorator target", () => {
    expect(
      invertBooleanPlan(
        caretState(
          "class Config:\n    def __init__(self):\n        self.|enabled = False\n\ncfg = Config()\n\n@cfg.enabled\ndef run():\n    pass\n",
        ),
      ),
    ).toBeNull();
  });
});

describe("Invert Boolean command", () => {
  describe("a function that can end without a return", () => {
    const body = (lines: string) => `def |ok(x) -> bool:\n${lines.replace(/^/gm, "    ")}\nprint(1 if ok(2) else 0)\n`;

    it.each([
      ["a loop", "for i in x:\n    if i:\n        return True"],
      ["an if without else", "if x > 1:\n    return True"],
      ["an elif chain without else", "if x > 1:\n    return True\nelif x < 0:\n    return False"],
      ["one branch of an if", "if x > 1:\n    return True\nelse:\n    print(x)"],
      ["an except that passes", "try:\n    return x > 1\nexcept TypeError:\n    pass"],
      ["a try with an else that ends", "try:\n    print(x)\nexcept TypeError:\n    return False\nelse:\n    print(x)"],
      ["a while loop with a condition", "while x:\n    return True"],
      ["an endless loop with a break", "while True:\n    if x:\n        break\n    return True"],
      [
        "a break in the else of a nested loop",
        "while True:\n    for i in x:\n        print(i)\n    else:\n        break\n    return True",
      ],
      ["a for loop with an else and a break", "for i in x:\n    break\nelse:\n    return True"],
      ["a with that suppresses exceptions", "with suppress(ValueError):\n    return int(x) > 1"],
      ["an unfinished while", "if x:\n    return True\nwhile True"],
      ["an unfinished try", "if x:\n    return True\ntry"],
      ["an unfinished case", "match x:\n    case 1\n    case _:\n        return True"],
      ["a match without a catch-all", "match x:\n    case 1:\n        return True"],
      ["a match whose last case is a literal", "match x:\n    case True:\n        return True"],
      ["a match with a guarded catch-all", "match x:\n    case y if y:\n        return True"],
      ["a comment after the last statement", "if x:\n    return True\n# no match"],
    ])("refuses %s", (_name, lines) => {
      expect(invertBooleanPlan(caretState(body(lines)))).toBeNull();
    });

    it.each([
      ["an if with else", "if x > 1:\n    return True\nelif x:\n    raise ValueError\nelse:\n    return False"],
      ["a raise", "if x > 1:\n    return True\nraise ValueError"],
      ["a try", "try:\n    return True\nexcept TypeError:\n    return False"],
      ["a try with an else", "try:\n    print(x)\nexcept TypeError:\n    return False\nelse:\n    return True"],
      ["a finally that returns", "try:\n    print(x)\nfinally:\n    return True"],
      ["a finally after a return", "try:\n    return True\nfinally:\n    print(x)"],
      ["a with", "with x:\n    return True"],
      ["an endless loop", "while True:\n    for i in x:\n        break\n    if x:\n        return True"],
      ["a for loop with an else", "for i in x:\n    if i:\n        return True\nelse:\n    return False"],
      ["a while loop with an else", "while x:\n    return True\nelse:\n    return False"],
      ["a match with a catch-all", "match x:\n    case 1:\n        return True\n    case _:\n        return False"],
      ["assert False", "if x:\n    return True\nassert False, x"],
      ["assert_never", "match x:\n    case 1:\n        return True\n    case _:\n        assert_never(x)"],
      ["sys.exit", "if x:\n    return True\nsys.exit(1)"],
      ["statements on one line", "print(x); return True"],
      ["a comment after the return", "return True\n# done"],
    ])("still inverts one that always returns: %s", (_name, lines) => {
      const state = caretState(body(lines));
      expect(applyEdits(state.doc.toString(), planned(state).edits)).toContain("print(1 if not ok(2) else 0)");
    });
  });

  it.each([
    ["a parameter default", "def f(fl|ag: bool = None):\n    return flag is None\n"],
    ["an argument", "def f(fl|ag: bool):\n    return flag is None\nf(None)\n"],
    ["a variable", "fl|ag: bool = (None)\nprint(flag is None)\n"],
    ["one branch of a conditional", "fl|ag: bool = True if x else None\nprint(flag is None)\n"],
    ["an operand of or", "fl|ag: bool = x > 1 or None\nprint(flag is None)\n"],
    ["an attribute", "class A:\n    def __init__(self):\n        self.fl|ag: bool = None\n"],
    ["a return value", "def o|k(x) -> bool:\n    if x:\n        return None\n    return True\n"],
  ])("refuses None as %s", (_name, marked) => {
    expect(invertBooleanPlan(caretState(marked))).toBeNull();
  });

  it("still inverts a comparison with None", () => {
    const state = caretState("fl|ag = x is None\nprint(1 if flag else 0)\n");
    expect(applyEdits(state.doc.toString(), planned(state).edits)).toBe(
      "flag = x is not None\nprint(1 if not flag else 0)\n",
    );
  });

  it.each([
    ["a dataclass", "@dataclass\nclass C:\n    o|n: bool = True\nC(on=False)\n"],
    [
      "a dataclass field without a default",
      "@dataclasses.dataclass(frozen=True)\nclass C:\n    o|n: bool\nprint(C(False).on)\n",
    ],
    ["a named tuple", "class C(NamedTuple):\n    o|n: bool = True\nC(False)\n"],
    ["a pydantic model", "class Base(pydantic.BaseModel):\n    pass\nclass C(Base):\n    o|n: bool = True\n"],
    ["a metaclass", "class C(metaclass=ModelMeta):\n    o|n: bool = True\nC(on=False)\n"],
    [
      "a constructor that passes its arguments on",
      "class C(BaseModel):\n    o|n: bool = True\n    def __init__(self, **data):\n        super().__init__(**data)\n",
    ],
    [
      "a constructor that passes the field on",
      "class C(BaseModel):\n    o|n: bool = True\n    def __init__(self, path):\n        super().__init__(path=path, on=False)\n",
    ],
  ])("refuses a field that a generated constructor takes: %s", (_name, marked) => {
    expect(invertBooleanPlan(caretState(marked))).toBeNull();
  });

  it.each([
    ["no constructor", "class C:\n    o|n: bool = True\n", "    on: bool = False\n"],
    ["plain bases", "class C(ABC, Generic[T]):\n    o|n: bool = True\n", "    on: bool = False\n"],
    ["an exception as its base", "class E(ApiError):\n    o|n: bool = True\n", "    on: bool = False\n"],
    ["a plain decorator", "@typing.final\nclass C:\n    o|n: bool = True\n", "    on: bool = False\n"],
    ["no annotation", "@dataclass\nclass C:\n    o|n = True\n", "    on = False\n"],
    ["a class variable", "@dataclass\nclass C:\n    o|n: ClassVar[bool] = True\n", "    on: ClassVar[bool] = False\n"],
    [
      "a constructor of its own",
      "class C(nn.Module):\n    o|n: bool = True\n    def __init__(self):\n        super().__init__()\n",
      "    on: bool = False\n",
    ],
  ])("still inverts a class attribute with %s", (_name, marked, expected) => {
    const state = caretState(marked);
    expect(applyEdits(state.doc.toString(), planned(state).edits)).toContain(expected);
  });

  it.each([
    ["passed on", "def f(o|n: bool):\n    return on\nlist(map(f, [True]))\n"],
    ["given another name", "def f(o|n=False):\n    return on\ng = f\ng(True)\n"],
    [
      "a method passed on",
      "class A:\n    def f(self, o|n: bool):\n        return on\n    def g(self):\n        connect(self.f)\n",
    ],
  ])("refuses a parameter of a function that is %s", (_name, marked) => {
    expect(invertBooleanPlan(caretState(marked))).toBeNull();
  });

  it("still inverts a parameter of a function whose attributes are used", () => {
    const state = caretState(
      'def f(o|n=False):\n    return on\nf.short_description = "F"\nprint(f.__name__, f(True))\n',
    );
    expect(applyEdits(state.doc.toString(), planned(state).edits)).toBe(
      'def f(on=True):\n    return not on\nf.short_description = "F"\nprint(f.__name__, f(False))\n',
    );
  });

  it.each([
    ["def |ok(x):\n    if x:\n        return True\n", "The value can also be None"],
    ["@dataclass\nclass C:\n    o|n: bool = True\n", "A generated constructor may take this attribute as an argument"],
    ["def f(o|n=False):\n    return on\ng = f\n", "The function is also used without a call"],
  ])("explains the refusal of %j", async (marked, reason) => {
    const view = mount(marked);
    await invertBoolean(view);
    expect(showHint).toHaveBeenCalledWith(view, `Cannot perform refactoring. ${reason}`);
  });

  it("applies the plan as one undoable transaction", async () => {
    const v = mount("flag = |True\nif flag:\n    pass\n");
    expect(canInvertBoolean(v)).toBe(true);
    await invertBoolean(v);
    expect(showHint).not.toHaveBeenCalled();
    expect(v.state.doc.toString()).toBe("flag = False\nif not flag:\n    pass\n");
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe("flag = True\nif flag:\n    pass\n");
  });

  it("asks before inverting a name that other files mention", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    const found = (paths: string[]) =>
      streamSearch.mockImplementation(async (_id, _query, onFile: (f: { path: string }) => void) => {
        for (const path of paths) onFile({ path });
        return {};
      });
    const source = "def |ready() -> bool:\n    return True\n";
    const inverted = "def ready() -> bool:\n    return False\n";

    found(["/p/m.py", "/p/other.py"]);
    confirm.mockResolvedValue(false);
    const kept = mount(source);
    await invertBoolean(kept);
    expect(streamSearch.mock.calls[0]![1]).toMatchObject({ pattern: "ready", wholeWord: true });
    expect(confirm).toHaveBeenCalledOnce();
    expect(kept.state.doc.toString()).toBe(source.replace("|", ""));

    confirm.mockResolvedValue(true);
    const agreed = mount(source);
    await invertBoolean(agreed);
    expect(agreed.state.doc.toString()).toBe(inverted);

    // Only this file names it.
    confirm.mockClear();
    found(["/p/m.py"]);
    const alone = mount(source);
    await invertBoolean(alone);
    expect(confirm).not.toHaveBeenCalled();
    expect(alone.state.doc.toString()).toBe(inverted);
  });

  it("does not search the project for a local variable", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    const v = mount("def f():\n    |flag = True\n    return 1 if flag else 2\n");
    await invertBoolean(v);
    expect(streamSearch).not.toHaveBeenCalled();
    expect(v.state.doc.toString()).toBe("def f():\n    flag = False\n    return 1 if not flag else 2\n");
  });

  it("explains why no target is available at the caret or selection", async () => {
    const caret = mount("x = |1\n");
    expect(canInvertBoolean(caret)).toBe(false);
    await invertBoolean(caret);
    expect(showHint).toHaveBeenCalledWith(
      caret,
      "Cannot perform refactoring. Caret should be on a boolean variable, parameter, attribute or method",
    );
    showHint.mockReset();

    const selected = mount("x = |1\n");
    selected.dispatch({ selection: { anchor: 0, head: 5 } });
    await invertBoolean(selected);
    expect(showHint).toHaveBeenCalledWith(
      selected,
      "Cannot perform refactoring. Selected code should contain a boolean variable, parameter, attribute or method",
    );
  });

  it("refuses read-only files and non-Python documents", async () => {
    const readOnly = mount("flag = |True\n", { ...ctx, readOnly: true });
    expect(canInvertBoolean(readOnly)).toBe(false);
    await invertBoolean(readOnly);
    expect(showHint).toHaveBeenCalledWith(readOnly, "Cannot perform refactoring. The file is read-only");

    showHint.mockReset();
    const rust = mount("flag = |True\n", { ...ctx, path: "/p/m.rs", language: "rust", uiMode: "Rust" });
    expect(canInvertBoolean(rust)).toBe(false);
    await invertBoolean(rust);
    expect(showHint).toHaveBeenCalledWith(rust, "Cannot perform refactoring. Invert Boolean is not supported for Rust");
  });

  it("explains why an unresolved member or decorator use refuses the refactoring", async () => {
    const unresolved = mount(
      "class Checker:\n    def |is_valid(self) -> bool:\n        return True\n\nif other.is_valid():\n    pass\n",
    );
    expect(canInvertBoolean(unresolved)).toBe(false);
    await invertBoolean(unresolved);
    expect(showHint).toHaveBeenCalledWith(
      unresolved,
      "Cannot perform refactoring. A use through an unresolved receiver may refer to this boolean",
    );
    showHint.mockReset();

    const attribute = mount(
      "class Config:\n    def __init__(self):\n        self.|enabled = False\n\nother.enabled = True\n",
    );
    expect(canInvertBoolean(attribute)).toBe(false);
    await invertBoolean(attribute);
    expect(showHint).toHaveBeenCalledWith(
      attribute,
      "Cannot perform refactoring. A use through an unresolved receiver may refer to this boolean",
    );
    showHint.mockReset();

    const decorator = mount(
      "class Checker:\n    def |is_valid(self) -> bool:\n        return True\n\nchecker = Checker()\n\n@checker.is_valid\ndef run():\n    pass\n",
    );
    expect(canInvertBoolean(decorator)).toBe(false);
    await invertBoolean(decorator);
    expect(showHint).toHaveBeenCalledWith(
      decorator,
      "Cannot perform refactoring. A decorator target may refer to this boolean",
    );
  });

  /** A file the parser does not finish in one go, with a use of `flag` at its end. */
  function longFile(selection = { anchor: 0, head: 0 }) {
    const body = "def f(a, b):\n    return a[b] + 'abc' * 3\n".repeat(20_000);
    const doc = `flag = True\n${body}if flag:\n    run()\n`;
    const view = new EditorView({
      state: EditorState.create({ doc, selection, extensions: [python, lspDoc.of(ctx)] }),
    });
    views.push(view);
    return { view, body };
  }

  it("negates uses at the end of a long file that is not parsed yet", async () => {
    const { view, body } = longFile();
    await invertBoolean(view);
    expect(view.state.doc.toString().replace(body, "")).toBe("flag = False\nif not flag:\n    run()\n");
  });

  it("inverts what was selected when the caret moves while a long file is parsed", async () => {
    const { view, body } = longFile({ anchor: 0, head: 4 });
    const done = invertBoolean(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await done;
    expect(view.state.doc.toString().replace(body, "")).toBe("flag = False\nif not flag:\n    run()\n");
  });

  it("changes nothing when the text changes while a long file is parsed", async () => {
    const { view, body } = longFile();
    const done = invertBoolean(view);
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    await done;
    expect(view.state.doc.toString().replace(body, "")).toBe("\nflag = True\nif flag:\n    run()\n");
    expect(showHint).toHaveBeenCalledWith(view, "Cannot perform refactoring. The file changed meanwhile");
  });

  it("changes nothing when the text changes right after a short file is parsed", async () => {
    const view = mount("|flag = True\nif flag:\n    run()\n");
    const done = invertBoolean(view);
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    await done;
    expect(view.state.doc.toString()).toBe("\nflag = True\nif flag:\n    run()\n");
    expect(showHint).toHaveBeenCalledWith(view, "Cannot perform refactoring. The file changed meanwhile");
  });
});
