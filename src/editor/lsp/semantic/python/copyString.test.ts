import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonCopiedString, pythonCopyStringIntentions } from "./copyString";
import "./index";

const clipboard = vi.hoisted(() => ({ write: vi.fn<(text: string) => Promise<void>>(async () => {}) }));
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: clipboard.write }));

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

beforeEach(() => clipboard.write.mockClear());
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `doc` with the caret at `|`. */
function at(doc: string): string | null {
  const pos = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.slice(0, pos) + doc.slice(pos + 1),
    extensions: [python],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return pythonCopiedString(state, pos);
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, context: Partial<EditorDocContext> = {}) {
  const parts = marked.split("¦");
  const anchor = parts[0]!.length;
  const ctx: EditorDocContext = {
    doc: 3,
    path: "/p/m.py",
    language: "python",
    uiMode: "Python",
    readOnly: false,
    ...context,
  };
  const state = completedSyntaxState(
    EditorState.create({
      doc: parts.join(""),
      selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
      extensions: [python, lspDoc.of(ctx)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  pythonCopyStringIntentions(view).find((intention) => intention.id === "python.copyStringLiteral");

describe("Python string literal values", () => {
  it("decodes escapes, unicode and octal", () => {
    expect(at(String.raw`x = "a|\tb\u0041\x42\101\n"`)).toBe("a\tbABA\n");
    expect(at(String.raw`x = "\u00e9\U0001F600|"`)).toBe("é😀");
    expect(at(String.raw`x = "\a\b\f\v\r\t\\\'\"|"`)).toBe("\x07\b\f\v\r\t\\'\"");
  });

  it("keeps unknown and invalid escapes as written", () => {
    expect(at(String.raw`x = "\q\8\x4\u12\U00110000\N{GREEK SMALL LETTER ALPHA}|"`)).toBe(
      String.raw`\q\8\x4\u12\U00110000\N{GREEK SMALL LETTER ALPHA}`,
    );
  });

  it("removes line continuations", () => {
    expect(at('x = "line \\\n|continued"')).toBe("line continued");
  });

  it("keeps raw strings as written", () => {
    expect(at(String.raw`x = r'C:\d|ir\n'`)).toBe(String.raw`C:\dir\n`);
    expect(at(String.raw`x = R"\u0041|"`)).toBe(String.raw`\u0041`);
  });

  it("copies triple-quoted and multiline strings", () => {
    expect(at("x = '''multi\n|line\\tend'''")).toBe("multi\nline\tend");
    expect(at("x = '''|'''")).toBe("");
    expect(at('x = """|"""')).toBe("");
  });

  it("decodes bytes escapes but leaves Unicode escapes as written", () => {
    expect(at(String.raw`x = b"\x41\101\u1234\n|"`)).toBe("AA\\u1234\n");
    expect(at(String.raw`x = b"\N{GREEK}|"`)).toBe(String.raw`\N{GREEK}`);
  });

  it("joins implicit concatenation parts, including f-strings", () => {
    expect(at(String.raw`x = "a|" "b\n" f"{c}"`)).toBe("ab\n?");
    expect(at('x = ("a|"\n     "b")')).toBe("ab");
    expect(at('x = "a|" \\\n    "b"')).toBe("ab");
    expect(at('x = "a" | "b"')).toBe("ab");
  });

  it("replaces f-string fields with ?", () => {
    expect(at('x = f"pre| {b} post"')).toBe("pre ? post");
    expect(at('x = f"{a|}{b}"')).toBe("??");
    expect(at('x = f"{a:{w}.2f}|"')).toBe("?");
    expect(at('x = f"{a!r:>10|}"')).toBe("?");
    expect(at('x = f"text {a}| more {b} end"')).toBe("text ? more ? end");
  });

  it("copies a string nested in a replacement field, otherwise the f-string", () => {
    expect(at('x = f"{d["|k"]} {y}"')).toBe("k");
    expect(at('x = f"{d["k"]}| {y}"')).toBe("? ?");
  });

  it("turns doubled braces in f-strings into single braces", () => {
    expect(at('x = f"{{a}} {b!r:>10} c|"')).toBe("{a} ? c");
    expect(at('x = f"{{{a}}}|"')).toBe("{?}");
    expect(at('x = f"{{}}|"')).toBe("{}");
    expect(at('x = f"\\x7b {a} \\x7d|"')).toBe("{ ? }");
  });

  it("keeps raw f-string backslashes", () => {
    expect(at(String.raw`x = rf"\d{a}|\n"`)).toBe(String.raw`\d?\n`);
  });

  it("finds fields and doubled braces next to backslashes in f-strings", () => {
    expect(at(String.raw`x = rf"C:\{folder}|\file.txt"`)).toBe(String.raw`C:\?\file.txt`);
    expect(at(String.raw`x = rf"\{{2|}}"`)).toBe(String.raw`\{2}`);
    expect(at(String.raw`x = rf"\{|{"`)).toBe(String.raw`\{`);
    expect(at(String.raw`x = f"\|{{a}}"`)).toBe(String.raw`\{a}`);
    expect(at(String.raw`x = f"\|}}"`)).toBe(String.raw`\}`);
  });

  it("copies an empty string", () => {
    expect(at("x = '|'")).toBe("");
    expect(at('x = f"|"')).toBe("");
  });

  it("needs the caret strictly inside the literal", () => {
    expect(at('x = "wor|d"')).toBe("word");
    expect(at('x = "word|"')).toBe("word");
    expect(at('x = "word"|')).toBeNull();
    expect(at('x = |"word"')).toBeNull();
    expect(at('x = "a"|')).toBeNull();
    expect(at('x = |"a"')).toBeNull();
  });

  it("is not offered outside strings", () => {
    expect(at("x = |1\n")).toBeNull();
    expect(at("# 'co|mment'\n")).toBeNull();
    expect(at('x = "a" + |"b"')).toBeNull();
  });

  it("is not offered on template strings", () => {
    expect(at('x = t"te|xt"')).toBeNull();
    expect(at("x = rt'\\d{y}|'")).toBeNull();
    expect(at('x = t"{a}|"')).toBeNull();
    expect(at('x = "a" t"b|"')).toBeNull();
  });

  it("is not offered on unterminated or malformed literals", () => {
    expect(at('x = "unterminated|')).toBeNull();
    expect(at('x = r"abc\\|"')).toBeNull();
    expect(at('x = f"{a|"')).toBeNull();
    expect(at('x = f"{a b}|"')).toBeNull();
    expect(at('x = f"{a + }|"')).toBeNull();
    expect(at('x = f"{a[b}|"')).toBeNull();
    expect(at('x = f"a}b|"')).toBeNull();
    expect(at('x = f"}|"')).toBeNull();
  });
});

describe("Python Copy string literal content intention", () => {
  it("offers the action with the caret inside a string", () => {
    const view = mount('x = "a¦b"');
    expect(actionOf(view)).toMatchObject({
      id: "python.copyStringLiteral",
      label: "Copy string literal content to clipboard",
      icon: "bulb",
    });
  });

  it("copies the decoded value without changing the document", async () => {
    const view = mount('x = "a¦\\tb\\u0041"');
    const before = view.state.doc.toString();
    await actionOf(view)!.run();
    expect(clipboard.write).toHaveBeenCalledWith("a\tbA");
    expect(view.state.doc.toString()).toBe(before);
  });

  it("copies an f-string with ? for each field", async () => {
    const view = mount('x = f"a¦{b}c"');
    await actionOf(view)!.run();
    expect(clipboard.write).toHaveBeenCalledWith("a?c");
  });

  it("is offered and copies in a read-only file", async () => {
    const view = mount('x = "a¦b"', { readOnly: true });
    const action = actionOf(view);
    expect(action).toBeDefined();
    await action!.run();
    expect(clipboard.write).toHaveBeenCalledWith("ab");
  });

  it("offers and copies an empty string", async () => {
    const view = mount("x = '¦'");
    const action = actionOf(view);
    expect(action).toBeDefined();
    await action!.run();
    expect(clipboard.write).toHaveBeenCalledWith("");
  });

  it("is not offered with a selection", () => {
    expect(actionOf(mount('x = "¦ab¦"'))).toBeUndefined();
  });

  it("is not offered outside Python mode", () => {
    const view = mount('x = "a¦b"', { uiMode: "Java" });
    expect(actionOf(view)).toBeUndefined();
  });

  it("does nothing when the caret left the string before it ran", async () => {
    const view = mount('x = "a¦b"');
    const action = actionOf(view)!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await action.run();
    expect(clipboard.write).not.toHaveBeenCalled();
  });

  it("is registered among Python semantic intentions", () => {
    const view = mount('x = "a¦b"');
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.copyStringLiteral",
    );
  });
});
