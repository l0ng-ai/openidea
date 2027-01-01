import { describe, expect, it } from "vitest";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";

const kinds = tagHighlighter([
  { tag: tags.string, class: "string" },
  { tag: tags.comment, class: "comment" },
]);

/** The strings (or comments) of `doc`, adjacent tokens of a line joined. */
async function parts(name: "OCaml" | "F#", doc: string, kind = "string") {
  const support = await loadSupport(findLanguageDescription(name, name === "OCaml" ? "/p/a.ml" : "/p/a.fs")!);
  const found: string[] = [];
  let end = -1;
  highlightTree(support!.language.parser.parse(doc), kinds, (from, to, cls) => {
    if (cls !== kind) return;
    if (from === end) found.push(found.pop() + doc.slice(from, to));
    else found.push(doc.slice(from, to));
    end = to;
  });
  return found;
}

describe.each(["OCaml", "F#"] as const)("%s literals", (name) => {
  it("reads a quote character as a character", async () => {
    expect(await parts(name, `let a = '"'\nlet b = '\\"'\nlet c = "x"`)).toEqual([`'"'`, `'\\"'`, `"x"`]);
    expect(await parts(name, `let a = '\\''\nlet b = '\\\\'\nlet c = "x"`)).toEqual([`'\\''`, `'\\\\'`, `"x"`]);
    expect(await parts(name, `let a = '\\065' "x"`)).toEqual([`'\\065'`, `"x"`]);
  });

  it("leaves type variables and primed names as code", async () => {
    expect(await parts(name, `let f (x : 'a) (y : 'b) = g x' "x"`)).toEqual([`"x"`]);
    expect(await parts(name, `let x' = f x'"a" in x''`)).toEqual([`"a"`]);
  });

  it("does not end a comment inside its strings", async () => {
    expect(await parts(name, `(* "*)" '"' don't (* "(*" *) *) let a = "x"`, "comment")).toEqual([
      `(* "*)" '"' don't (* "(*" *) *)`,
    ]);
    expect(await parts(name, `(* a\n "b\n*)" c\n*) let a = "x"`)).toEqual([`"x"`]);
  });

  it("continues a string over lines and escapes", async () => {
    expect(await parts(name, `let a = "b \\\n  c\\"\n\n d" ^ "x"`)).toEqual([`"b \\`, `  c\\"`, ` d"`, `"x"`]);
  });
});

describe("OCaml quoted strings", () => {
  it("ends only on its own id", async () => {
    expect(await parts("OCaml", `let a = {x|a|}" |x} and b = {|c" |x}|} ^ "x"`)).toEqual([
      `{x|a|}" |x}`,
      `{|c" |x}|}`,
      `"x"`,
    ]);
    expect(await parts("OCaml", `{%sql|a"|} {%sql.raw id|b"|}|id} "x"`)).toEqual([
      `{%sql|a"|}`,
      `{%sql.raw id|b"|}|id}`,
      `"x"`,
    ]);
    expect(await parts("OCaml", `(* {x| *) |x} *) let a = "x"`)).toEqual([`"x"`]);
  });

  it("starts no name at a digit in a comment", async () => {
    expect(await parts("OCaml", `(* 5'"' *) let a = "x"`)).toEqual([`"x"`]);
  });

  it("leaves records and lists of strings alone", async () => {
    expect(await parts("OCaml", `{ a = "b" } @"c\\"" { r with d = "x" }`)).toEqual([`"b"`, `"c\\""`, `"x"`]);
  });

  it("reads the rules after a quote in an ocamllex file", async () => {
    expect(await parts("OCaml", `  | '"'  { text lexbuf }\n  | [' ' '\\t'] { "x" }`)).toEqual([
      `'"'`,
      `' '`,
      `'\\t'`,
      `"x"`,
    ]);
  });
});

describe("F# strings", () => {
  it("reads verbatim strings", async () => {
    expect(await parts("F#", `let a = @"C:\\" + @"say ""hi""" + "x"`)).toEqual([`@"C:\\"`, `@"say ""hi"""`, `"x"`]);
    expect(await parts("F#", `f $@"{a}\\" @$"{a}\\" "x"`)).toEqual([`$@"{a}\\"`, `@$"{a}\\"`, `"x"`]);
  });

  it("does not take the end of an operator for a verbatim prefix", async () => {
    expect(await parts("F#", `a @@"b\\"" + "x"`)).toEqual([`"b\\""`, `"x"`]);
    expect(await parts("F#", `[|@"C:\\"|] "x"`)).toEqual([`@"C:\\"`, `"x"`]);
    expect(await parts("F#", `a::@"C:\\"::[]; r:=@"C:\\"; b=$"x"`)).toEqual([`@"C:\\"`, `@"C:\\"`, `$"x"`]);
    expect(await parts("F#", `C(Path=@$"C:\\") "x"`)).toEqual([`@$"C:\\"`, `"x"`]);
    expect(await parts("F#", `return!@"C:\\" + !@"a\\"b"`)).toEqual([`@"C:\\"`, `"a\\"b"`]);
    expect(await parts("F#", `(*@"C:\\"*) "x"`)).toEqual([`"x"`]);
  });

  it("reads triple-quoted strings and the unescaped apostrophe", async () => {
    expect(await parts("F#", `let a = """say "hi"\\""" + $"""{b} \\" """ + $$"""{{c}}" """ + "x"`)).toEqual([
      `"""say "hi"\\"""`,
      `$"""{b} \\" """`,
      `$$"""{{c}}" """`,
      `"x"`,
    ]);
    expect(await parts("F#", `f ''' "x"`)).toEqual([`'''`, `"x"`]);
    expect(await parts("F#", `(* """ " *) """ *) let a = "x"`)).toEqual([`"x"`]);
  });

  it("reads anonymous records and quoted names as code", async () => {
    expect(await parts("F#", `let a = {| Name = "b" |}\nlet \`\`it's a " quote\`\` = "x"`)).toEqual([`"b"`, `"x"`]);
  });

  it("does not open a comment on the multiplication operator", async () => {
    expect(await parts("F#", `List.fold (*) 1 (* (*) *) xs // "`, "comment")).toEqual([`(* (*) *)`, `// "`]);
  });
});
