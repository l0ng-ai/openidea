import { afterEach, describe, expect, it } from "vitest";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { ensureSyntaxTree, indentOnInput, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { findLanguageDescription, loadSupport } from "./languages";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `file` is a file name, or a language mode. */
async function open(file: string, text: string, unit = "  "): Promise<EditorView> {
  const support = (await loadSupport(findLanguageDescription(file.includes(".") ? null : file, file)!))!;
  const head = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: head },
      extensions: [support, indentUnit.of(unit), indentOnInput()],
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

function type(view: EditorView, text: string): string {
  for (const ch of text) {
    if (ch === "\n") insertNewlineAndIndent(view);
    else {
      const at = view.state.selection.main.head;
      view.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    }
  }
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("JavaScript method chains", () => {
  it.each(["a.js", "a.ts", "a.jsx", "a.tsx", "Angular TypeScript"])(
    "indents a line as its leading dot is typed (%s)",
    async (file) => {
      expect(type(await open(file, "const r = load()|"), "\n.")).toBe("const r = load()\n  .|");
      expect(type(await open(file, "load()|\nnext();"), "\n.then()\n.")).toBe("load()\n  .then()\n  .|\nnext();");
      expect(type(await open(file, "load()|", "    "), "\n?.")).toBe("load()\n    ?.|");
    },
  );

  it.each([
    ["run(\n  load()|\n);", "run(\n  load()\n    .|\n);"],
    ["x = [\n  a|\n];", "x = [\n  a\n    .|\n];"],
    ["class A {\n  s = z.object()|\n}", "class A {\n  s = z.object()\n    .|\n}"],
    ["const f = (x) =>\n  load(x)|", "const f = (x) =>\n  load(x)\n    .|"],
    ["function f() {\n  return load()|\n}", "function f() {\n  return load()\n    .|\n}"],
  ])("indents past the expression in arguments, arrays, class fields and arrow bodies (%j)", async (before, after) => {
    expect(type(await open("a.ts", before), "\n.")).toBe(after);
  });

  it("lines up with the chain's previous dot", async () => {
    expect(type(await open("a.ts", "load()\n      .then(() => {\n        go();\n      })|"), "\n.")).toBe(
      "load()\n      .then(() => {\n        go();\n      })\n      .|",
    );
  });

  it("indents Enter before an existing dot the same way", async () => {
    expect(type(await open("a.ts", "run(\n  load()|.then(),\n);"), "\n")).toBe("run(\n  load()\n    |.then(),\n);");
  });

  it.each([
    ["x = [\n  a,\n      |\n];", "...", "x = [\n  a,\n      ...|\n];"],
    ["f({\n      |\n});", "...", "f({\n      ...|\n});"],
    ["if (a) {\n  b();\n}\n|", ".", "if (a) {\n  b();\n}\n.|"],
    ["load();\n|", ".", "load();\n.|"],
    ["x = `\na\n|`;", ".", "x = `\na\n.|`;"],
    ["/*\na\n|*/", ".", "/*\na\n.|*/"],
  ])("leaves dots that continue no expression alone (%j)", async (before, typed, after) => {
    expect(type(await open("a.ts", before), typed)).toBe(after);
  });

  it.each(["a.vue", "a.html", "a.svelte", "a.astro"])("covers <script> but not <style> (%s)", async (file) => {
    expect(type(await open(file, "<script>\n  load()\n  |\n</script>\n"), ".")).toBe(
      "<script>\n  load()\n    .|\n</script>\n",
    );
    expect(type(await open(file, "<style>\na {}\n      |\n</style>\n"), ".")).toBe(
      "<style>\na {}\n      .|\n</style>\n",
    );
  });
});
