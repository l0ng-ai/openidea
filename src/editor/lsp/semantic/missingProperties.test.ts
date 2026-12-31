import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indentUnit } from "@codemirror/language";
import { setDiagnostics } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { commands, type CompletionItem, type Pos } from "@/platform/ipc";
import type { EditorDiagnostic } from "../diagnostics";
import { lspDoc } from "../lsp";
import { posToOffset } from "../positions";
import { ensureLanguageSemantics, languageSemantics } from "./languages";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

vi.mock("@/platform/ipc", async (original) => {
  const ipc = await original<typeof import("@/platform/ipc")>();
  return { ...ipc, isTauri: () => true };
});

await ensureLanguageSemantics("json");
await ensureLanguageSemantics("yaml");
const yaml = (await loadSupport(findLanguageDescription("YAML", "a.yaml")!))!;

const views: EditorView[] = [];
/** The text right after each place the server was asked at. */
let asked: string[] = [];
/** Name → what the server inserts for it. */
let completions: Record<string, string> = {};
let whileAsked: (() => void) | undefined;

beforeEach(() => {
  asked = [];
  completions = {};
  whileAsked = undefined;
  vi.spyOn(commands, "lspCompletion").mockImplementation(async (_request, _doc, pos: Pos) => {
    const { doc } = views.at(-1)!.state;
    asked.push(doc.sliceString(posToOffset(doc, pos)));
    whileAsked?.();
    const items = Object.entries(completions).map(
      ([label, insertText]) => ({ label, insertText, isSnippet: true }) as CompletionItem,
    );
    return { status: "ok", data: { isIncomplete: false, items } };
  });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
});

/** The text of `marked`, where what the `«»` pair number n encloses has the messages `problems[n]`. */
function mount(language: "json" | "yaml", marked: string, problems: string[][], readOnly = false) {
  const marks: { from: number; to: number }[] = [];
  let text = "";
  for (const part of marked.split(/([«»])/)) {
    if (part === "«") marks.push({ from: text.length, to: -1 });
    else if (part === "»") marks.findLast((m) => m.to < 0)!.to = text.length;
    else text += part;
  }
  const context: EditorDocContext = {
    doc: 3,
    path: `/p/a.${language}`,
    language,
    uiMode: language.toUpperCase(),
    readOnly,
  };
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of(context), indentUnit.of("  "), language === "yaml" ? yaml : []],
    }),
  });
  views.push(view);
  const diagnostics = problems.flatMap((messages, i) =>
    messages.map(
      (message) =>
        ({ ...marks[i]!, severity: "warning", message, problem: { message } }) as unknown as EditorDiagnostic,
    ),
  );
  view.dispatch(setDiagnostics(view.state, diagnostics));
  return { view, marks };
}

const missing = (...names: string[]) => names.map((name) => `Missing property "${name}".`);
const fixesAt = (view: EditorView, language: string, at: { from: number; to: number }) =>
  languageSemantics(language)!.quickFixes!(view, at.from, at.to);

/** The text after the only fix at the first mark, the caret or selection in `‹›`; null when there is none. */
async function fix(language: "json" | "yaml", marked: string, ...names: string[]): Promise<string | null> {
  const { view, marks } = mount(language, marked, [missing(...names)]);
  const [first, ...others] = fixesAt(view, language, marks[0]!);
  expect(others).toEqual([]);
  // ⌥↵ lists it at the caret too.
  view.dispatch({ selection: { anchor: marks[0]!.from } });
  const atCaret = languageSemantics(language)!.intentions!(view).map((i) => i.id);
  expect(atCaret.includes(first?.id ?? "")).toBe(!!first);
  if (!first) return null;
  await first.run();
  const { from, to } = view.state.selection.main;
  const text = view.state.doc.toString();
  return `${text.slice(0, from)}‹${text.slice(from, to)}›${text.slice(to)}`;
}

describe("Add missing properties in JSON", () => {
  beforeEach(() => {
    completions = {
      name: '"name": "$1",',
      port: '"port": ${1:8080},',
      on: '"on": $1,',
      any: '"any"',
      tags: '"tags": [$1],',
    };
  });

  it("adds them after the last property, with the values the server completes", async () => {
    expect(await fix("json", '«{»\n  "a": 1\n}\n', "name", "port", "tags")).toBe(
      '{\n  "a": 1,\n  "name": "‹›",\n  "port": 8080,\n  "tags": []\n}\n',
    );
    expect(asked).toEqual(['\n  "a": 1\n}\n']);
  });

  it("writes null, selected, for a value with no empty form", async () => {
    expect(await fix("json", '«{» "a": 1 }', "on", "any")).toBe('{ "a": 1, "on": ‹null›, "any": null }');
  });

  it("opens an empty object", async () => {
    expect(await fix("json", '{\n  «"a"»: {}\n}', "name")).toBe('{\n  "a": {\n    "name": "‹›"\n  }\n}');
    expect(await fix("json", "«{»\n  // c\n}", "name")).toBe('{\n  // c\n  "name": "‹›"\n}');
  });

  it("keeps comments and a trailing comma where they are", async () => {
    expect(await fix("json", '«{»\n  "a": 1 // c\n  // d\n}', "name")).toBe(
      '{\n  "a": 1, // c\n  "name": "‹›"\n  // d\n}',
    );
    expect(await fix("json", '«{»\n  "a": 1, // c\n}', "name")).toBe('{\n  "a": 1, // c\n  "name": "‹›",\n}');
  });

  it("indents a default that takes several lines", async () => {
    completions = { env: '"env": {\n\t"a": {\n\t\t"b": 1\n\t}\n}$1,' };
    expect(await fix("json", '[\n  «{»\n    "x": 1\n  }\n]', "env")).toBe(
      '[\n  {\n    "x": 1,\n    "env": {\n      "a": {\n        "b": 1\n      }\n    }‹›\n  }\n]',
    );
  });

  it("asks after a comma when a name follows the brace, and not at all without such a place", async () => {
    expect(await fix("json", '«{»"a": 1, "b": 2}', "name")).toBe('{"a": 1, "b": 2, "name": "‹›"}');
    expect(asked).toEqual([' "b": 2}']);
    expect(await fix("json", '«{»"a":1}', "name")).toBe('{"a":1, "name": ‹null›}');
    expect(asked).toHaveLength(1);
  });

  it("finds the object of the property the server marks, not one in its array", async () => {
    expect(await fix("json", '{ "l": [{ «"a"»: { "x": 1 } }] }', "name")).toBe(
      '{ "l": [{ "a": { "x": 1, "name": "‹›" } }] }',
    );
    expect(await fix("json", '{ «"a"»: [{ "x": 1 }] }', "name")).toBeNull();
  });

  it("uses the value completed for a name with a dollar sign", async () => {
    completions = { $schema: '"\\$schema": "$1"' };
    expect(await fix("json", "«{» }", "$schema")).toBe('{\n  "$schema": "‹›"\n}');
  });

  it("completes a name with a dollar sign and no type, and one whose label is shortened", async () => {
    completions = { $any: '"\\$any"', "lon…...": '"longer": "$1"', long: '"long": [$1]' };
    expect(await fix("json", "«{» }", "$any", "longer", "long")).toBe(
      '{\n  "$any": ‹null›,\n  "longer": "",\n  "long": []\n}',
    );
  });

  it("leaves text typed while the document was being sent, also with nothing to ask", async () => {
    const { view, marks } = mount("json", '«{»"a":1}', [missing("name")]);
    const running = fixesAt(view, "json", marks[0]!)[0]!.run();
    view.dispatch({ changes: { from: 0, insert: "[1, " } });
    await running;
    expect(view.state.doc.toString()).toBe('[1, {"a":1}');
  });

  it("does nothing when the text changed since it was listed", async () => {
    const { view, marks } = mount("json", '[{ "a": 1 }, «{» "b": 2 }]', [missing("name")]);
    const [first] = fixesAt(view, "json", marks[0]!);
    await first!.run();
    const text = '[{ "a": 1 }, { "b": 2, "name": "" }]';
    expect(view.state.doc.toString()).toBe(text);
    await first!.run();
    expect(view.state.doc.toString()).toBe(text);
  });

  it("escapes a name the server does not complete", async () => {
    expect(await fix("json", "«{»}", "$a}\\")).toBe('{\n  "$a}\\\\": ‹null›\n}');
  });

  it("is not offered for other problems, names already there, broken or read-only text", async () => {
    expect(await fix("json", '«{» "name": "" }', "name")).toBeNull();
    expect(await fix("json", '«{» "a": }', "name")).toBeNull();
    expect(await fix("json", "«{»}", "a | b")).toBeNull();
    const other = mount("json", "«{»}", [["Incorrect type."]]);
    expect(fixesAt(other.view, "json", other.marks[0]!)).toEqual([]);
    const locked = mount("json", "«{»}", [missing("name")], true);
    expect(fixesAt(locked.view, "json", locked.marks[0]!)).toEqual([]);
  });

  it("lists the names, three at most", () => {
    const { view, marks } = mount("json", '«{» "o": «{»} }', [missing("a", "b", "c", "d"), missing("e")]);
    expect(fixesAt(view, "json", marks[0]!).map((f) => f.label)).toEqual(["Add missing properties 'a', 'b', 'c', …"]);
    expect(fixesAt(view, "json", marks[1]!).map((f) => f.label)).toEqual(["Add missing property 'e'"]);
  });

  it("leaves a document edited while the server was answering", async () => {
    whileAsked = () => views.at(-1)!.dispatch({ changes: { from: 0, insert: " " } });
    expect(await fix("json", "«{» }", "name")).toBe("‹› { }");
  });

  it("adds the names when the server fails", async () => {
    whileAsked = () => {
      throw new Error("no server");
    };
    expect(await fix("json", "«{»}", "name")).toBe('{\n  "name": ‹null›\n}');
  });
});

describe("Add missing properties in YAML", () => {
  beforeEach(() => {
    completions = { name: "name: ", port: "port: ${1:8080}", any: "any", spec: "spec:\n  a: $1\n  b:\n    c: $2" };
  });

  it("adds a property after whitespace-only content in a block scalar", async () => {
    expect(await fix("yaml", "«top»:\n  x: |\n    text\n     \n", "name")).toBe(
      "top:\n  x: |\n    text\n     \n  name: ‹›\n",
    );
  });

  it("adds them after the last key, with what they require inside", async () => {
    expect(await fix("yaml", "# x\n«a»: 1\nlast: 2 # c\n# end\n", "spec", "any", "port")).toBe(
      "# x\na: 1\nlast: 2 # c\nspec:\n  a: ‹›\n  b:\n    c: \nany: \nport: 8080\n# end\n",
    );
    expect(asked).toEqual(["a: 1\nlast: 2 # c\n# end\n"]);
  });

  it("leaves no blank line after a default of several lines", async () => {
    completions = { opts: "opts: \n  - ${1:p}\n  - ${2:q}\n", name: "name: " };
    expect(await fix("yaml", "«top»:\n  x: 1\n", "opts", "name")).toBe(
      "top:\n  x: 1\n  opts: \n    - ‹›p\n    - q\n  name: \n",
    );
  });

  it("finds the mapping of the key the server marks", async () => {
    expect(await fix("yaml", "«top»:\n    x: |\n      1\n\n      2\nend: 1\n", "spec")).toBe(
      "top:\n    x: |\n      1\n\n      2\n    spec:\n      a: ‹›\n      b:\n        c: \nend: 1\n",
    );
    expect(await fix("yaml", "«top»: &a !!map\n  x: 1\n", "name")).toBe("top: &a !!map\n  x: 1\n  name: ‹›\n");
    expect(await fix("yaml", '«"top"»:\n  x: 1', "name")).toBe('"top":\n  x: 1\n  name: ‹›');
  });

  it("adds to the item of a list and to one of several documents", async () => {
    expect(await fix("yaml", "l:\n- «x»: 1\n  y: 2\n- z: 3\n", "spec")).toBe(
      "l:\n- x: 1\n  y: 2\n  spec:\n    a: ‹›\n    b:\n      c: \n- z: 3\n",
    );
    expect(await fix("yaml", "x: 1\n---\n«x»: 2\n---\nx: 3\n", "name")).toBe("x: 1\n---\nx: 2\nname: ‹›\n---\nx: 3\n");
  });

  it("adds only the key to a list item with one key, where the server garbles further lines", async () => {
    completions = { spec: "spec:\n  x:   a: $1", list: "list:\n  x:   - ${1}", port: "port: ${1:8080}" };
    expect(await fix("yaml", "- «x»: 1\n", "spec", "list", "port")).toBe(
      "- x: 1\n  spec: ‹›\n  list: \n  port: 8080\n",
    );
    expect(await fix("yaml", "- &a\n  «x»: 1\n", "spec")).toBe("- &a\n  x: 1\n  spec: ‹›\n");
  });

  it("adds only the key where the server fails to write out an object", async () => {
    completions = { list: "list: \n  - [object Object]\n", cst: "cst: \n  a}: ${2:1\n" };
    expect(await fix("yaml", "«x»: 1\ny: 2\n", "list", "cst")).toBe("x: 1\ny: 2\nlist: ‹›\ncst: \n");
  });

  it("tells a one-letter key from its mapping only when it has none", async () => {
    expect(await fix("yaml", "«b»: 1\n", "name")).toBe("b: 1\nname: ‹›\n");
    expect(await fix("yaml", "«b»:\n  c: 1\n", "name")).toBeNull();
    expect(await fix("yaml", "a: &x { c: 1 }\nw:\n  «b»: *x\n", "name")).toBeNull();
    expect(await fix("yaml", "a: 1\n«b»:\n  c: 1\n", "name")).toBe("a: 1\nb:\n  c: 1\n  name: ‹›\n");
  });

  it("adds a separator after a quoted key that itself contains a colon and a space", async () => {
    const doc = "«top»:\n  x: 1\n";
    expect(await fix("yaml", doc, "app: port")).toBe('top:\n  x: 1\n  "app: port": ‹›\n');
    completions = { port: "'app: port'" };
    expect(await fix("yaml", doc, "app: port")).toBe("top:\n  x: 1\n  'app: port': ‹›\n");
    completions = { port: '"app: port": ${1:8080}' };
    expect(await fix("yaml", doc, "app: port")).toBe('top:\n  x: 1\n  "app: port": ‹›8080\n');
  });

  it("recognizes anchored and string-tagged YAML keys before adding missing properties", async () => {
    expect(await fix("yaml", "«top»:\n  &key name: a\n", "name")).toBeNull();
    expect(await fix("yaml", '«top»:\n  !!str &key "na\\u006de": a\n', "name", "port")).toBe(
      'top:\n  !!str &key "na\\u006de": a\n  port: ‹›8080\n',
    );
  });

  it("checks escaped YAML keys by value before adding a missing property", async () => {
    expect(await fix("yaml", "«x»x: 1\n'it''s': 2\n", "it's")).toBeNull();
    expect(await fix("yaml", '«x»x: 1\n"na\\u006de": 2\n', "name")).toBeNull();
    expect(await fix("yaml", '«x»x: 1\n"na\\\\u006de": 2\n', "name")).toBe('xx: 1\n"na\\\\u006de": 2\nname: ‹›\n');
  });

  it("is not offered for mappings in braces, names already there, or broken text", async () => {
    expect(await fix("yaml", "«top»: {x: 1}\n", "name")).toBeNull();
    expect(await fix("yaml", "«{»x: 1}\n", "name")).toBeNull();
    expect(await fix("yaml", "«x»x: 1\n'name': 2\n", "name")).toBeNull();
    expect(await fix("yaml", "«x»x: 1\nb: [1\n", "name")).toBeNull();
  });
});
