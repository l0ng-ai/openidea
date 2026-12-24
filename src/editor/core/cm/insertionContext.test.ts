import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { languages } from "@codemirror/language-data";
import { javascript } from "@codemirror/lang-javascript";
import { syntaxTreeAvailable } from "@codemirror/language";
import { insertionContext } from "./literals";

describe("semantic context at the insertion point", () => {
  const js = (text: string) => EditorState.create({ doc: text, extensions: [javascript()] });
  it.each([
    ['let a = |"x";', "code"],
    ['let a = "|x";', "string"],
    ['let a = "x"|;', "code"],
    ["// one|\nlet x", "comment"],
    ["// one\n|let x", "code"],
    ["/*x|*/", "comment"],
    ["/*x*/|", "code"],
    ['let x = "abc|', "string"],
    ["const x=`foo ${ v| + 1 } bar`;", "code"],
    ["const x=`foo ${v} b|ar`;", "string"],
    ['const x="a\\|nb";', "string"],
  ])("classifies %s as %s", (text, kind) => {
    expect(insertionContext(js(text.replace("|", "")), text.indexOf("|"))).toBe(kind);
  });
  it.each([
    ["Python", "#"],
    ["Java", "//"],
    ["Kotlin", "//"],
  ])("uses the %s editor grammar", async (name, prefix) => {
    const mode = await languages.find((entry) => entry.name === name)!.load();
    const text = `x = "hi"\n${prefix} note\n`;
    const state = EditorState.create({ doc: text, extensions: [mode] });
    expect(insertionContext(state, 1)).toBe("code");
    expect(insertionContext(state, text.indexOf("hi") + 1)).toBe("string");
    expect(insertionContext(state, text.indexOf("hi") + 3)).toBe("code");
    expect(insertionContext(state, text.indexOf("note") + 4)).toBe("comment");
  });
  it.each([
    ["Kotlin", 'val x = "abc', "string"],
    ["Kotlin", "/* abc", "comment"],
    ["Kotlin", 'val x = "abc"', "code"],
    ["Kotlin", "/* abc */", "code"],
    ["Java", "class C { /*note", "unknown"],
    ["Java", 'var s = "unclosed', "unknown"],
    ["Python", 's = "unclosed', "string"],
  ])("does not call unfinished %s syntax code: %s", async (name, text, kind) => {
    const mode = await languages.find((entry) => entry.name === name)!.load();
    const state = EditorState.create({ doc: text, extensions: [mode] });
    expect(insertionContext(state, text.length)).toBe(kind);
  });
  it("reads a mounted grammar in an HTML document without guessing another document language", async () => {
    const mode = await languages.find((entry) => entry.name === "HTML")!.load();
    const doc = '<div></div><script>const x = "abc"; // note\n</script>';
    const state = EditorState.create({ doc, extensions: [mode] });
    expect(insertionContext(state, doc.indexOf("abc") + 1)).toBe("string");
    expect(insertionContext(state, doc.indexOf("note") + 4)).toBe("comment");
  });
  it("does not call an unsupported grammar code", () => {
    expect(insertionContext(EditorState.create({ doc: "// opaque" }), 4)).toBe("unknown");
  });
  it("does not parse unseen code just to classify a caret", () => {
    const state = js("const a=1;\n".repeat(30000));
    expect(syntaxTreeAvailable(state, state.doc.length)).toBe(false);
    expect(insertionContext(state, state.doc.length)).toBe("unknown");
    expect(syntaxTreeAvailable(state, state.doc.length)).toBe(false);
  });
});
