import { expect, it } from "vitest";
import { getIndentation, IndentContext, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { completedSyntaxState } from "@/test/syntax";
import { linesInRawStrings } from "./goIndent";
import { findLanguageDescription, loadSupport } from "./languages";

async function state(doc: string) {
  const support = await loadSupport(findLanguageDescription("Go", "/p/a.go")!);
  return completedSyntaxState(
    EditorState.create({ doc, extensions: [support!, indentUnit.of("\t"), EditorState.tabSize.of(4)] }),
  );
}

/** The depth, in tabs, of the line that Enter at `|` starts. */
async function enter(code: string) {
  const at = code.indexOf("|");
  const s = await state(code.replace("|", ""));
  return getIndentation(new IndentContext(s, { simulateBreak: at }), at)! / 4;
}

it.each([
  ["an argument list", "package p\n\nfunc f() {\n\tquery(ctx,|)\n}\n", 2],
  ["a composite literal", 'package p\n\nfunc f() {\n\tu := User{Name: "a",|}\n}\n', 2],
  ["a parameter list", "package p\n\nfunc f(a int,|) {\n}\n", 1],
  ["a switch before its first case", "package p\n\nfunc f() {\n\tswitch x {|\n\t}\n}\n", 1],
  ["a case", "package p\n\nfunc f() {\n\tswitch x {\n\tcase 1:|\n\t}\n}\n", 2],
  ["a range without variables", "package p\n\nfunc f() {\n\tfor range t.C {|\n\t}\n}\n", 2],
])("indents Enter in %s as gofmt does", async (_, code, depth) => {
  expect(await enter(code)).toBe(depth);
});

it("keeps every formatted line where it is", async () => {
  const code = [
    "package p",
    "",
    "func f(",
    "\ta int,",
    ") {",
    "\tswitch a {",
    "\tcase 1:",
    "\t\tcall(",
    "\t\t\ta,",
    "\t\t)",
    "\t}",
    "\tif a == 1 {",
    "\t\treturn",
    "\t}",
    "}",
  ].join("\n");
  const s = await state(code);
  for (let n = 1; n <= s.doc.lines; n++) {
    const line = s.doc.line(n);
    if (line.text) expect(getIndentation(s, line.from), line.text).toBe(/^\t*/.exec(line.text)![0].length * 4);
  }
});

it("knows the pasted lines that start inside a raw string", () => {
  expect(linesInRawStrings("", "x := `a\n  b`\ny()")).toEqual([false, true, false]);
  expect(linesInRawStrings("x := `a", "b\nc`\nd")).toEqual([true, true, false]);
  expect(linesInRawStrings("", '// `\na := "`"\nb')).toEqual([false, false, false]);
});
