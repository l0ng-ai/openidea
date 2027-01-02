/** Built-in live templates (IDEA-style sets for the major languages). */
import { ASMDEF_BODY, ASMREF_BODY } from "../assemblyTemplates";
import type { LiveTemplate, TemplateVariable } from "./model";

export const TS_LANGS = ["typescript", "typescriptreact", "javascript", "javascriptreact", "vue", "svelte"];

type Def = Omit<LiveTemplate, "id" | "group" | "contexts"> & { id?: string };

const v = (name: string, expression?: string, defaultValue?: string, skipIfDefined?: boolean): TemplateVariable => ({
  name,
  expression,
  defaultValue,
  skipIfDefined,
});

function group(name: string, key: string, contexts: string[], defs: Def[]): LiveTemplate[] {
  return defs.map((d) => ({ ...d, id: `${key}.${d.id ?? d.abbrev}`, group: name, contexts }));
}

const unityJson = Object.entries({ asmdef: ASMDEF_BODY, asmref: ASMREF_BODY }).flatMap(([abbrev, body]) =>
  group(
    "Unity JSON",
    "unity.json",
    [`unity-${abbrev}`],
    [
      {
        abbrev,
        description: `.${abbrev}`,
        body: body.trimEnd(),
        variables: [v("NAME", "fileNameWithoutExtension()", '"Assembly"')],
      },
    ],
  ),
);

const rust = group(
  "Rust",
  "rust",
  ["rust"],
  [
    { abbrev: "fn", description: "Function", body: "fn $NAME$($PARAMS$) {\n\t$END$\n}" },
    { abbrev: "pfn", description: "Public function", body: "pub fn $NAME$($PARAMS$) {\n\t$END$\n}" },
    { abbrev: "afn", description: "Async function", body: "async fn $NAME$($PARAMS$) {\n\t$END$\n}" },
    { abbrev: "fnr", description: "Function with return type", body: "fn $NAME$($PARAMS$) -> $RET$ {\n\t$END$\n}" },
    { abbrev: "main", description: "main function", body: "fn main() {\n\t$END$\n}" },
    {
      abbrev: "test",
      description: "Test function",
      body: "#[test]\nfn $NAME$() {\n\t$END$\n}",
      variables: [v("NAME", undefined, '"it_works"')],
    },
    {
      abbrev: "tmod",
      description: "Test module",
      body: "#[cfg(test)]\nmod tests {\n\tuse super::*;\n\n\t#[test]\n\tfn $NAME$() {\n\t\t$END$\n\t}\n}",
      variables: [v("NAME", undefined, '"it_works"')],
    },
    { abbrev: "impl", description: "impl block", body: "impl $TYPE$ {\n\t$END$\n}" },
    { abbrev: "implt", description: "Trait implementation", body: "impl $TRAIT$ for $TYPE$ {\n\t$END$\n}" },
    { abbrev: "st", description: "Struct", body: "struct $NAME$ {\n\t$END$\n}" },
    { abbrev: "en", description: "Enum", body: "enum $NAME$ {\n\t$END$\n}" },
    { abbrev: "tr", description: "Trait", body: "trait $NAME$ {\n\t$END$\n}" },
    { abbrev: "match", description: "match expression", body: "match $EXPR$ {\n\t$PAT$ => $END$,\n}" },
    { abbrev: "ifl", description: "if let", body: "if let $PAT$ = $EXPR$ {\n\t$END$\n}" },
    { abbrev: "whilel", description: "while let", body: "while let $PAT$ = $EXPR$ {\n\t$END$\n}" },
    { abbrev: "for", description: "for loop", body: "for $ITEM$ in $ITER$ {\n\t$END$\n}" },
    { abbrev: "loop", description: "loop", body: "loop {\n\t$END$\n}" },
    { abbrev: "let", description: "let binding", body: "let $NAME$ = $END$;" },
    { abbrev: "letm", description: "let mut binding", body: "let mut $NAME$ = $END$;" },
    {
      abbrev: "derive",
      description: "#[derive(...)]",
      body: "#[derive($TRAITS$)]",
      variables: [v("TRAITS", undefined, '"Debug, Clone"')],
    },
    { abbrev: "p", description: "println!", body: 'println!("$END$");' },
    { abbrev: "pd", description: "println! with Debug", body: 'println!("{:?}", $END$);' },
    { abbrev: "ep", description: "eprintln!", body: 'eprintln!("$END$");' },
    { abbrev: "mod", description: "Module", body: "mod $NAME$ {\n\t$END$\n}" },
  ],
);

const ts = group("JavaScript / TypeScript", "ts", TS_LANGS, [
  { abbrev: "log", description: "console.log", body: "console.log($END$);" },
  { abbrev: "logv", description: "console.log a value with its name", body: 'console.log("$EXPR$:", $EXPR$);' },
  {
    abbrev: "fori",
    description: "Indexed for loop",
    body: "for (let $I$ = 0; $I$ < $ARR$.length; $I$++) {\n\t$END$\n}",
    variables: [v("I", undefined, '"i"')],
  },
  {
    abbrev: "iter",
    description: "for…of loop",
    body: "for (const $ITEM$ of $ITER$) {\n\t$END$\n}",
    variables: [v("ITER"), v("ITEM", "suggestVariableName()", '"item"')],
  },
  {
    abbrev: "itin",
    description: "for…in loop",
    body: "for (const $KEY$ in $OBJ$) {\n\t$END$\n}",
    variables: [v("OBJ"), v("KEY", undefined, '"key"')],
  },
  { abbrev: "arrow", description: "Arrow function", body: "($PARAMS$) => {\n\t$END$\n}" },
  { abbrev: "fun", description: "Function", body: "function $NAME$($PARAMS$) {\n\t$END$\n}" },
  { abbrev: "afun", description: "Async function", body: "async function $NAME$($PARAMS$) {\n\t$END$\n}" },
  {
    abbrev: "imp",
    description: "import { … } from",
    body: 'import { $NAMES$ } from "$MODULE$";$END$',
    variables: [v("MODULE"), v("NAMES")],
  },
  {
    abbrev: "impd",
    description: "import default",
    body: 'import $NAME$ from "$MODULE$";$END$',
    variables: [v("MODULE"), v("NAME")],
  },
  { abbrev: "describe", description: "Test suite", body: 'describe("$NAME$", () => {\n\t$END$\n});' },
  { abbrev: "it", description: "Test case", body: 'it("$NAME$", () => {\n\t$END$\n});' },
  { abbrev: "ita", description: "Async test case", body: 'it("$NAME$", async () => {\n\t$END$\n});' },
  { abbrev: "test", description: "Test case (test)", body: 'test("$NAME$", () => {\n\t$END$\n});' },
  { abbrev: "cls", description: "Class", body: "class $NAME$ {\n\tconstructor($PARAMS$) {\n\t\t$END$\n\t}\n}" },
  { abbrev: "try", description: "try / catch", body: "try {\n\t$END$\n} catch (e) {\n\t\n}" },
  { abbrev: "if", description: "if statement", body: "if ($COND$) {\n\t$END$\n}" },
  { abbrev: "ife", description: "if / else", body: "if ($COND$) {\n\t$END$\n} else {\n\t\n}" },
  { abbrev: "const", description: "const declaration", body: "const $NAME$ = $END$;" },
  {
    abbrev: "useState",
    description: "React useState hook",
    body: "const [$NAME$, set$SETTER$] = useState($INIT$);$END$",
  },
  { abbrev: "useEffect", description: "React useEffect hook", body: "useEffect(() => {\n\t$END$\n}, [$DEPS$]);" },
]);

/** React components named after the file; the TSX variants declare a `Props` type. */
function reactComponents(tsx: boolean): LiveTemplate[] {
  const ext = tsx ? "tsx" : "jsx";
  const props = tsx ? "type Props = {};\n\n" : "";
  const param = tsx ? "{}: Props" : "";
  const render = (t: string) => `${t}return (\n${t}\t<div>\n${t}\t\t$END$\n${t}\t</div>\n${t});\n`;
  const variables = [v("NAME", "componentName(fileNameWithoutExtension())", '"Component"', true)];
  const defs: Def[] = [
    {
      abbrev: "rfc",
      description: tsx ? "React function component with Props" : "React function component",
      body: `${props}export default function $NAME$(${param}) {\n${render("\t")}}`,
    },
    {
      abbrev: "rfce",
      description: tsx
        ? "React function component with Props and export default"
        : "React function component with export default",
      body: `${props}function $NAME$(${param}) {\n${render("\t")}}\n\nexport default $NAME$;`,
    },
    {
      abbrev: "rafce",
      description: tsx
        ? "React arrow function component with Props and export default"
        : "React arrow function component with export default",
      body: `${props}const $NAME$ = (${param}) => {\n${render("\t")}};\n\nexport default $NAME$;`,
    },
    {
      abbrev: "rcc",
      description: tsx ? "React class component with Props" : "React class component",
      body: `import React from "react";\n\n${props}export default class $NAME$ extends React.Component${tsx ? "<Props>" : ""} {\n\trender() {\n${render("\t\t")}\t}\n}`,
    },
  ];
  return group(
    "JavaScript / TypeScript",
    "ts",
    [tsx ? "typescriptreact" : "javascriptreact"],
    defs.map((d) => ({ ...d, id: `${d.abbrev}.${ext}`, variables })),
  );
}

const django = group(
  "Django",
  "django",
  ["django-html", "jinja-html"],
  [
    {
      abbrev: "autoescape",
      description: "Django autoescape block",
      body: "{% autoescape $MODE$ %}\n\t$END$\n{% endautoescape %}",
      variables: [v("MODE", undefined, '"on"')],
    },
    {
      abbrev: "block",
      description: "Django block tag",
      body: "{% block $NAME$ %}\n\t$END$\n{% endblock %}",
      variables: [v("NAME", undefined, '"content"')],
    },
    { abbrev: "comment", description: "Django comment block", body: "{% comment %}\n\t$END$\n{% endcomment %}" },
    { abbrev: "csrf_token", description: "Django CSRF token tag", body: "{% csrf_token %}$END$" },
    {
      abbrev: "cycle",
      description: "Django cycle tag",
      body: "{% cycle '$A$' '$B$' %}$END$",
      variables: [v("A", undefined, '"odd"'), v("B", undefined, '"even"')],
    },
    {
      abbrev: "extends",
      description: "Django extends tag",
      body: '{% extends "$NAME$" %}$END$',
      variables: [v("NAME", undefined, '"base.html"')],
    },
    {
      abbrev: "filter",
      description: "Django filter block",
      body: "{% filter $NAME$ %}\n\t$END$\n{% endfilter %}",
      variables: [v("NAME", undefined, '"lower"')],
    },
    {
      abbrev: "firstof",
      description: "Django firstof tag",
      body: "{% firstof $FIRST$ $SECOND$ %}$END$",
      variables: [v("FIRST", undefined, '"var1"'), v("SECOND", undefined, '"var2"')],
    },
    {
      abbrev: "for",
      description: "Django for loop tag",
      body: "{% for $ITEM$ in $ITEMS$ %}\n\t$END$\n{% endfor %}",
      variables: [v("ITEM", undefined, '"item"'), v("ITEMS", undefined, '"items"')],
    },
    {
      abbrev: "if",
      description: "Django if block",
      body: "{% if $COND$ %}\n\t$END$\n{% endif %}",
      variables: [v("COND", undefined, '"condition"')],
    },
    {
      abbrev: "ifchanged",
      description: "Django ifchanged block",
      body: "{% ifchanged %}\n\t$END$\n{% endifchanged %}",
    },
    {
      abbrev: "include",
      description: "Django include tag",
      body: '{% include "$NAME$" %}$END$',
      variables: [v("NAME", undefined, '"partial.html"')],
    },
    {
      abbrev: "load",
      description: "Django load tag",
      body: "{% load $NAME$ %}$END$",
      variables: [v("NAME", undefined, '"static"')],
    },
    {
      abbrev: "now",
      description: "Django now tag",
      body: '{% now "$FORMAT$" %}$END$',
      variables: [v("FORMAT", undefined, '"Y-m-d"')],
    },
    {
      abbrev: "spaceless",
      description: "Django spaceless block",
      body: "{% spaceless %}\n\t$END$\n{% endspaceless %}",
    },
    {
      abbrev: "static",
      description: "Django static tag",
      body: "{% static '$PATH$' %}$END$",
      variables: [v("PATH", undefined, '"path/to/file"')],
    },
    {
      abbrev: "templatetag",
      description: "Django templatetag tag",
      body: "{% templatetag $NAME$ %}$END$",
      variables: [v("NAME", undefined, '"openblock"')],
    },
    {
      abbrev: "url",
      description: "Django url tag",
      body: "{% url '$NAME$' %}$END$",
      variables: [v("NAME", undefined, '"home"')],
    },
    { abbrev: "verbatim", description: "Django verbatim block", body: "{% verbatim %}\n\t$END$\n{% endverbatim %}" },
    {
      abbrev: "with",
      description: "Django with block",
      body: "{% with $NAME$=$VALUE$ %}\n\t$END$\n{% endwith %}",
      variables: [v("NAME", undefined, '"total"'), v("VALUE", undefined, '"value"')],
    },
  ],
);

const python = group(
  "Python",
  "py",
  ["python"],
  [
    {
      abbrev: "main",
      description: "main function with __main__ guard",
      body: 'def main():\n\t$END$\n\n\nif __name__ == "__main__":\n\tmain()',
    },
    { abbrev: "ifmain", description: "if __name__ == '__main__'", body: 'if __name__ == "__main__":\n\t$END$' },
    { abbrev: "def", description: "Function", body: "def $NAME$($PARAMS$):\n\t$END$" },
    { abbrev: "adef", description: "Async function", body: "async def $NAME$($PARAMS$):\n\t$END$" },
    { abbrev: "defs", description: "Method", body: "def $NAME$(self$PARAMS$):\n\t$END$" },
    { abbrev: "class", description: "Class", body: "class $NAME$:\n\tdef __init__(self$PARAMS$):\n\t\t$END$" },
    { abbrev: "with", description: "with statement", body: "with $EXPR$ as $NAME$:\n\t$END$" },
    {
      abbrev: "try",
      description: "try / except",
      body: "try:\n\t$END$\nexcept $EXC$ as e:\n\traise",
      variables: [v("EXC", undefined, '"Exception"')],
    },
    { abbrev: "for", description: "for loop", body: "for $ITEM$ in $ITER$:\n\t$END$" },
    {
      abbrev: "fori",
      description: "for i in range",
      body: "for $I$ in range($N$):\n\t$END$",
      variables: [v("I", undefined, '"i"'), v("N")],
    },
    { abbrev: "prop", description: "Property", body: "@property\ndef $NAME$(self):\n\treturn self._$NAME$$END$" },
    { abbrev: "p", description: "print", body: "print($END$)" },
    { abbrev: "test", description: "pytest test function", body: "def test_$NAME$():\n\t$END$" },
  ],
);

const flask = group(
  "Flask",
  "flask",
  ["python"],
  [
    {
      abbrev: "route",
      description: "Flask route",
      body: "@app.route('/$PATH$')\ndef $NAME$($ARGS$):\n\t$END$",
      variables: [v("PATH"), v("NAME", undefined, '"index"'), v("ARGS")],
    },
  ],
);

const go = group(
  "Go",
  "go",
  ["go"],
  [
    { abbrev: "iferr", description: "if err != nil { return … }", body: "if err != nil {\n\treturn $RET$err\n}$END$" },
    {
      abbrev: "fori",
      description: "Indexed for loop",
      body: "for $I$ := 0; $I$ < $N$; $I$++ {\n\t$END$\n}",
      variables: [v("I", undefined, '"i"'), v("N")],
    },
    {
      abbrev: "forr",
      description: "for range loop",
      body: "for $K$, $V$ := range $X$ {\n\t$END$\n}",
      variables: [v("X"), v("K", undefined, '"_"'), v("V", undefined, '"v"')],
    },
    { abbrev: "func", description: "Function", body: "func $NAME$($PARAMS$) $RET$ {\n\t$END$\n}" },
    { abbrev: "meth", description: "Method", body: "func ($R$ $TYPE$) $NAME$($PARAMS$) $RET$ {\n\t$END$\n}" },
    { abbrev: "main", description: "main function", body: "func main() {\n\t$END$\n}" },
    { abbrev: "test", description: "Test function", body: "func Test$NAME$(t *testing.T) {\n\t$END$\n}" },
    {
      abbrev: "bench",
      description: "Benchmark function",
      body: "func Benchmark$NAME$(b *testing.B) {\n\tfor i := 0; i < b.N; i++ {\n\t\t$END$\n\t}\n}",
    },
    { abbrev: "st", description: "Struct type", body: "type $NAME$ struct {\n\t$END$\n}" },
    { abbrev: "inf", description: "Interface type", body: "type $NAME$ interface {\n\t$END$\n}" },
    { abbrev: "p", description: "fmt.Println", body: "fmt.Println($END$)" },
    { abbrev: "pf", description: "fmt.Printf", body: 'fmt.Printf("$FMT$\\n", $END$)' },
    { abbrev: "go", description: "goroutine", body: "go func() {\n\t$END$\n}()" },
  ],
);

const zig = group(
  "Zig",
  "zig",
  ["zig"],
  [
    {
      abbrev: "fn",
      description: "Function",
      body: "fn $NAME$($PARAMS$) $RET$ {\n\t$END$\n}",
      variables: [v("RET", undefined, '"void"')],
    },
    {
      abbrev: "pfn",
      description: "Public function",
      body: "pub fn $NAME$($PARAMS$) $RET$ {\n\t$END$\n}",
      variables: [v("RET", undefined, '"void"')],
    },
    { abbrev: "main", description: "main function", body: "pub fn main() !void {\n\t$END$\n}" },
    {
      abbrev: "test",
      description: "Test block",
      body: 'test "$NAME$" {\n\t$END$\n}',
      variables: [v("NAME", undefined, '"it works"')],
    },
    { abbrev: "st", description: "Struct type", body: "pub const $NAME$ = struct {\n\t$END$\n};" },
    { abbrev: "en", description: "Enum type", body: "pub const $NAME$ = enum {\n\t$END$\n};" },
    { abbrev: "un", description: "Tagged union type", body: "pub const $NAME$ = union(enum) {\n\t$END$\n};" },
    { abbrev: "if", description: "if statement", body: "if ($COND$) {\n\t$END$\n}" },
    { abbrev: "ife", description: "if / else", body: "if ($COND$) {\n\t$END$\n} else {\n\t\n}" },
    {
      abbrev: "iferr",
      description: "if result / error",
      body: "if ($EXPR$) |$VAL$| {\n\t$END$\n} else |$ERR$| {\n\t\n}",
      variables: [v("VAL", undefined, '"value"'), v("ERR", undefined, '"err"')],
    },
    { abbrev: "while", description: "while loop", body: "while ($COND$) {\n\t$END$\n}" },
    {
      abbrev: "for",
      description: "for loop",
      body: "for ($ITER$) |$ITEM$| {\n\t$END$\n}",
      variables: [v("ITER"), v("ITEM", undefined, '"item"')],
    },
    { abbrev: "defer", description: "defer block", body: "defer {\n\t$END$\n}" },
    { abbrev: "const", description: "const declaration", body: "const $NAME$ = $END$;" },
    { abbrev: "var", description: "var declaration", body: "var $NAME$ = $END$;" },
    { abbrev: "try", description: "try expression", body: "try $END$;" },
    { abbrev: "catch", description: "catch block", body: "$EXPR$ catch {\n\t$END$\n}" },
    { abbrev: "sw", description: "switch expression", body: "switch ($EXPR$) {\n\t$END$\n}" },
    { abbrev: "p", description: "std.debug.print", body: 'std.debug.print("{any}\\n", .{$END$});' },
  ],
);

/*
 * C / C++ (CLion's set plus common C++ idioms). The C group also applies to
 * C++ and Objective-C(++), since they accept the same statements.
 */
export const C_LANGS = ["c", "cpp", "objective-c", "objective-cpp"];
export const CPP_LANGS = ["cpp", "objective-cpp"];
const guard = v("GUARD", "capitalizeAndUnderscore(fileName())", '"HEADER_H"', true);
const cFamily = group("C / C++", "c", C_LANGS, [
  { abbrev: "main", description: "main function", body: "int main(int argc, char *argv[]) {\n\t$END$\n\treturn 0;\n}" },
  {
    abbrev: "fori",
    description: "Indexed for loop",
    body: "for (int $I$ = 0; $I$ < $N$; ++$I$) {\n\t$END$\n}",
    variables: [v("N"), v("I", undefined, '"i"')],
  },
  { abbrev: "if", description: "if statement", body: "if ($COND$) {\n\t$END$\n}" },
  { abbrev: "ife", description: "if / else", body: "if ($COND$) {\n\t$END$\n} else {\n\t\n}" },
  { abbrev: "while", description: "while loop", body: "while ($COND$) {\n\t$END$\n}" },
  { abbrev: "do", description: "do / while loop", body: "do {\n\t$END$\n} while ($COND$);" },
  {
    abbrev: "sw",
    description: "switch statement",
    body: "switch ($EXPR$) {\n\tcase $VAL$:\n\t\t$END$\n\t\tbreak;\n\tdefault:\n\t\tbreak;\n}",
  },
  { abbrev: "st", description: "struct", body: "struct $NAME$ {\n\t$END$\n};" },
  { abbrev: "tds", description: "typedef struct", body: "typedef struct $NAME$ {\n\t$END$\n} $NAME$;" },
  { abbrev: "en", description: "enum", body: "enum $NAME$ {\n\t$END$\n};" },
  { abbrev: "inc", description: "#include <…>", body: "#include <$END$>" },
  { abbrev: "incl", description: '#include "…"', body: '#include "$END$"' },
  {
    abbrev: "incg",
    description: "Include guard",
    body: "#ifndef $GUARD$\n#define $GUARD$\n\n$END$\n\n#endif // $GUARD$",
    variables: [guard],
  },
  { abbrev: "ifdef", description: "#ifdef … #endif", body: "#ifdef $NAME$\n$END$\n#endif" },
  { abbrev: "ifndef", description: "#ifndef … #endif", body: "#ifndef $NAME$\n$END$\n#endif" },
  { abbrev: "pf", description: "printf", body: 'printf("$FMT$\\n"$END$);', variables: [v("FMT", undefined, '"%d"')] },
]);
const cpp = group("C++", "cpp", CPP_LANGS, [
  {
    abbrev: "iter",
    description: "Range-based for loop",
    body: "for ($TYPE$ $ITEM$ : $RANGE$) {\n\t$END$\n}",
    variables: [v("RANGE"), v("TYPE", undefined, '"auto &"'), v("ITEM", "suggestVariableName()", '"item"')],
  },
  {
    abbrev: "itit",
    description: "Iterate with begin() / end()",
    body: "for (auto $IT$ = $C$.begin(); $IT$ != $C$.end(); ++$IT$) {\n\t$END$\n}",
    variables: [v("C"), v("IT", undefined, '"it"')],
  },
  {
    abbrev: "ritit",
    description: "Iterate with rbegin() / rend()",
    body: "for (auto $IT$ = $C$.rbegin(); $IT$ != $C$.rend(); ++$IT$) {\n\t$END$\n}",
    variables: [v("C"), v("IT", undefined, '"it"')],
  },
  { abbrev: "cl", description: "class", body: "class $NAME$ {\npublic:\n\t$END$\n};" },
  {
    abbrev: "cls",
    description: "class with constructor and virtual destructor",
    body: "class $NAME$ {\npublic:\n\t$NAME$();\n\tvirtual ~$NAME$();\n\t$END$\n};",
  },
  { abbrev: "nsp", description: "namespace", body: "namespace $NAME$ {\n$END$\n} // namespace $NAME$" },
  {
    abbrev: "tmpl",
    description: "template <typename T>",
    body: "template <typename $T$>\n$END$",
    variables: [v("T", undefined, '"T"')],
  },
  {
    abbrev: "lam",
    description: "Lambda",
    body: "[$CAPTURE$]($PARAMS$) {\n\t$END$\n}",
    variables: [v("CAPTURE", undefined, '"&"')],
  },
  {
    abbrev: "try",
    description: "try / catch",
    body: "try {\n\t$END$\n} catch (const $EXC$ &$E$) {\n\t\n}",
    variables: [v("EXC", undefined, '"std::exception"'), v("E", undefined, '"e"')],
  },
  { abbrev: "cout", description: "std::cout", body: "std::cout << $END$ << std::endl;" },
  { abbrev: "cerr", description: "std::cerr", body: "std::cerr << $END$ << std::endl;" },
  { abbrev: "cin", description: "std::cin", body: "std::cin >> $END$;" },
  { abbrev: "uptr", description: "std::make_unique", body: "auto $NAME$ = std::make_unique<$TYPE$>($END$);" },
  { abbrev: "sptr", description: "std::make_shared", body: "auto $NAME$ = std::make_shared<$TYPE$>($END$);" },
  { abbrev: "sc", description: "static_cast", body: "static_cast<$TYPE$>($END$)" },
  {
    abbrev: "test",
    description: "GoogleTest test",
    body: "TEST($SUITE$, $NAME$) {\n\t$END$\n}",
    variables: [v("SUITE", undefined, '"Suite"'), v("NAME", undefined, '"Works"')],
  },
  {
    abbrev: "tc",
    description: "Catch2 / doctest test case",
    body: 'TEST_CASE("$NAME$") {\n\t$END$\n}',
    variables: [v("NAME", undefined, '"it works"')],
  },
]);

const java = group(
  "Java",
  "java",
  ["java"],
  [
    { abbrev: "psvm", description: "main() method", body: "public static void main(String[] args) {\n\t$END$\n}" },
    { abbrev: "main", description: "main() method", body: "public static void main(String[] args) {\n\t$END$\n}" },
    { abbrev: "sout", description: "System.out.println", body: "System.out.println($END$);" },
    { abbrev: "soutc", description: "System.out::println", body: "System.out::println" },
    { abbrev: "souf", description: "System.out.printf", body: 'System.out.printf("$END$");' },
    { abbrev: "serr", description: "System.err.println", body: "System.err.println($END$);" },
    { abbrev: "serrc", description: "System.err::println", body: "System.err::println" },
    {
      abbrev: "soutm",
      description: "Print class and method name",
      body: 'System.out.println("$CLASS$.$METHOD$");',
      variables: [v("CLASS", "className()", undefined, true), v("METHOD", "methodName()", undefined, true)],
    },
    {
      abbrev: "fori",
      description: "Indexed for loop",
      body: "for (int $I$ = 0; $I$ < $N$; $I$++) {\n\t$END$\n}",
      variables: [v("I", undefined, '"i"'), v("N")],
    },
    {
      abbrev: "iter",
      description: "Enhanced for loop",
      body: "for ($TYPE$ $ITEM$ : $ITER$) {\n\t$END$\n}",
      variables: [v("ITER"), v("TYPE", undefined, '"var"'), v("ITEM", "suggestVariableName()", '"item"')],
    },
    { abbrev: "St", description: "String", body: "String $END$" },
    { abbrev: "psf", description: "public static final", body: "public static final $END$" },
    { abbrev: "psfi", description: "public static final int", body: "public static final int $END$" },
    { abbrev: "psfs", description: "public static final String", body: "public static final String $END$" },
    { abbrev: "prsf", description: "private static final", body: "private static final $END$" },
    { abbrev: "else-if", description: "Add else-if branch", body: "else if ($CONDITION$) {\n\t$END$\n}" },
    { abbrev: "ifn", description: "if (x == null)", body: "if ($VAR$ == null) {\n\t$END$\n}" },
    { abbrev: "inn", description: "if (x != null)", body: "if ($VAR$ != null) {\n\t$END$\n}" },
    { abbrev: "thr", description: "throw new", body: "throw new $END$" },
    {
      abbrev: "try",
      description: "try / catch",
      body: "try {\n\t$END$\n} catch ($EXC$ e) {\n\tthrow new RuntimeException(e);\n}",
      variables: [v("EXC", undefined, '"Exception"')],
    },
  ],
);

const kotlin = group(
  "Kotlin",
  "kt",
  ["kotlin"],
  [
    { abbrev: "main", description: "main() function", body: "fun main() {\n\t$END$\n}" },
    { abbrev: "maina", description: "main(args) function", body: "fun main(args: Array<String>) {\n\t$END$\n}" },
    { abbrev: "psvma", description: "main(args) function", body: "fun main(args: Array<String>) {\n\t$END$\n}" },
    {
      abbrev: "maino",
      description: "main(args) function",
      body: "@JvmStatic\nfun main(args: Array<String>) {\n\t$END$\n}",
    },
    {
      abbrev: "psvmo",
      description: "main(args) function",
      body: "@JvmStatic\nfun main(args: Array<String>) {\n\t$END$\n}",
    },
    { abbrev: "fun", description: "Function", body: "fun $NAME$($PARAMS$) {\n\t$END$\n}" },
    { abbrev: "void", description: "Function returning nothing", body: "fun $NAME$($PARAMS$) {\n\t$END$\n}" },
    {
      abbrev: "fun0",
      description: "Function with no parameters",
      body: "fun $NAME$(): $RETURN$ {\n\t$END$\n}",
      variables: [v("NAME"), v("RETURN", undefined, '"Unit"')],
    },
    { abbrev: "fun1", description: "Function with return type", body: "fun $NAME$($PARAMS$): $RET$ {\n\t$END$\n}" },
    {
      abbrev: "fun2",
      description: "Function with two parameters",
      body: "fun $NAME$($PARAM1$: $PARAM1TYPE$, $PARAM2$: $PARAM2TYPE$): $RETURN$ {\n\t$END$\n}",
      variables: [
        v("NAME"),
        v("PARAM1", undefined, '"x"'),
        v("PARAM1TYPE", undefined, '"Any"'),
        v("PARAM2", undefined, '"y"'),
        v("PARAM2TYPE", undefined, '"Any"'),
        v("RETURN", undefined, '"Unit"'),
      ],
    },
    {
      abbrev: "closure",
      description: "Closure (function without name)",
      body: "{ $PARAM$ -> $PARAM_COPY$ }",
      variables: [v("PARAM", undefined, '"x"'), v("PARAM_COPY", "PARAM")],
    },
    {
      abbrev: "exfun",
      description: "Extension function",
      body: "fun $RECEIVER$.$NAME$($PARAMS$): $RETURN$ {\n\t$END$\n}",
      variables: [
        v("RECEIVER", undefined, '"Any"'),
        v("NAME", undefined, '"f"'),
        v("PARAMS"),
        v("RETURN", undefined, '"Unit"'),
      ],
    },
    {
      abbrev: "exval",
      description: "Extension read-only property",
      body: "val $RECEIVER$.$NAME$: $TYPE$\n\tget() {\n\t\t$END$\n\t}",
      variables: [v("RECEIVER", undefined, '"Any"'), v("NAME", undefined, '"v"'), v("TYPE", undefined, '"Any"')],
    },
    {
      abbrev: "exvar",
      description: "Extension read-write property",
      body: "var $RECEIVER$.$NAME$: $TYPE$\n\tget() {\n\t\t$END$\n\t}\n\tset(value) {\n\t\t\n\t}",
      variables: [v("RECEIVER", undefined, '"Any"'), v("NAME", undefined, '"v"'), v("TYPE", undefined, '"Any"')],
    },
    { abbrev: "val", description: "val declaration", body: "val $NAME$ = $END$" },
    { abbrev: "var", description: "var declaration", body: "var $NAME$ = $END$" },
    { abbrev: "sout", description: "println", body: "println($END$)" },
    { abbrev: "serr", description: "System.err.println", body: "System.err.println($END$)" },
    {
      abbrev: "fori",
      description: "for (i in 0 until n)",
      body: "for ($I$ in 0 until $N$) {\n\t$END$\n}",
      variables: [v("I", undefined, '"i"'), v("N")],
    },
    {
      abbrev: "iter",
      description: "for (item in items)",
      body: "for ($ITEM$ in $ITER$) {\n\t$END$\n}",
      variables: [v("ITER"), v("ITEM", "suggestVariableName()", '"item"')],
    },
    { abbrev: "ifn", description: "if (x == null)", body: "if ($VAR$ == null) {\n\t$END$\n}" },
    { abbrev: "inn", description: "if (x != null)", body: "if ($VAR$ != null) {\n\t$END$\n}" },
    { abbrev: "cls", description: "Class", body: "class $NAME$ {\n\t$END$\n}" },
    { abbrev: "interface", description: "Interface", body: "interface $NAME$ {\n\t$END$\n}" },
    { abbrev: "singleton", description: "Singleton", body: "object $NAME$ {\n\t$END$\n}" },
    { abbrev: "dcls", description: "Data class", body: "data class $NAME$($PARAMS$)$END$" },
    { abbrev: "obj", description: "Object", body: "object $NAME$ {\n\t$END$\n}" },
    { abbrev: "comp", description: "Companion object", body: "companion object {\n\t$END$\n}" },
    { abbrev: "test", description: "JUnit test", body: "@Test\nfun $NAME$() {\n\t$END$\n}" },
  ],
);

/** Unity messages and common idioms, for C# scripts. */
const unityMessage = (name: string): Def => ({
  abbrev: name.toLowerCase(),
  description: `void ${name}()`,
  body: `void ${name}()\n{\n\t$END$\n}`,
});

const unity = group(
  "Unity C#",
  "unity",
  ["unity-csharp"],
  [
    unityMessage("Awake"),
    unityMessage("Start"),
    unityMessage("Update"),
    unityMessage("FixedUpdate"),
    unityMessage("LateUpdate"),
    unityMessage("OnEnable"),
    unityMessage("OnDisable"),
    unityMessage("OnDestroy"),
    unityMessage("OnValidate"),
    unityMessage("Reset"),
    {
      abbrev: "oncollisionenter",
      description: "void OnCollisionEnter(Collision)",
      body: "void OnCollisionEnter(Collision $COLLISION$)\n{\n\t$END$\n}",
      variables: [v("COLLISION", undefined, '"collision"')],
    },
    {
      abbrev: "oncollisionexit",
      description: "void OnCollisionExit(Collision)",
      body: "void OnCollisionExit(Collision $COLLISION$)\n{\n\t$END$\n}",
      variables: [v("COLLISION", undefined, '"collision"')],
    },
    {
      abbrev: "oncollisionstay",
      description: "void OnCollisionStay(Collision)",
      body: "void OnCollisionStay(Collision $COLLISION$)\n{\n\t$END$\n}",
      variables: [v("COLLISION", undefined, '"collision"')],
    },
    {
      abbrev: "ontriggerenter",
      description: "void OnTriggerEnter(Collider)",
      body: "void OnTriggerEnter(Collider $OTHER$)\n{\n\t$END$\n}",
      variables: [v("OTHER", undefined, '"other"')],
    },
    {
      abbrev: "ontriggerexit",
      description: "void OnTriggerExit(Collider)",
      body: "void OnTriggerExit(Collider $OTHER$)\n{\n\t$END$\n}",
      variables: [v("OTHER", undefined, '"other"')],
    },
    {
      abbrev: "ontriggerstay",
      description: "void OnTriggerStay(Collider)",
      body: "void OnTriggerStay(Collider $OTHER$)\n{\n\t$END$\n}",
      variables: [v("OTHER", undefined, '"other"')],
    },
    unityMessage("OnMouseDown"),
    unityMessage("OnMouseUp"),
    unityMessage("OnMouseUpAsButton"),
    unityMessage("OnMouseEnter"),
    unityMessage("OnMouseExit"),
    unityMessage("OnMouseOver"),
    unityMessage("OnMouseDrag"),
    {
      abbrev: "onapplicationfocus",
      description: "void OnApplicationFocus(bool)",
      body: "void OnApplicationFocus(bool $HAS_FOCUS$)\n{\n\t$END$\n}",
      variables: [v("HAS_FOCUS", undefined, '"hasFocus"')],
    },
    {
      abbrev: "onapplicationpause",
      description: "void OnApplicationPause(bool)",
      body: "void OnApplicationPause(bool $PAUSE_STATUS$)\n{\n\t$END$\n}",
      variables: [v("PAUSE_STATUS", undefined, '"pauseStatus"')],
    },
    unityMessage("OnApplicationQuit"),
    unityMessage("OnBecameVisible"),
    unityMessage("OnBecameInvisible"),
    unityMessage("OnDrawGizmos"),
    unityMessage("OnDrawGizmosSelected"),
    unityMessage("OnGUI"),
    {
      abbrev: "serializefield",
      description: "[SerializeField] private …",
      body: "[SerializeField] private $TYPE$ $NAME$;$END$",
      variables: [v("TYPE", undefined, '"float"'), v("NAME", undefined, '"value"')],
    },
    {
      abbrev: "debuglog",
      description: "Debug.Log(…)",
      body: 'Debug.Log("$MESSAGE$");$END$',
      variables: [v("MESSAGE", undefined, '"message"')],
    },
    {
      abbrev: "ifnull",
      description: "if (… == null)",
      body: "if ($VALUE$ == null)\n{\n\t$END$\n}",
      variables: [v("VALUE", undefined, '"target"')],
    },
  ],
);

const method = (abbrev: string, modifiers: string): Def => ({
  abbrev,
  description: `${modifiers} function`,
  body: `${modifiers} function $NAME$($PARAMETERS$)\n{\n\t$END$\n}`,
});

/** PHP's `$` is written `$$` in a template body. */
const php = group(
  "PHP",
  "php",
  ["php"],
  [
    {
      abbrev: "fore",
      description: "foreach (iterable as value)",
      body: "foreach ($ITERABLE$ as $$$VALUE$) {\n\t$END$\n}",
      variables: [v("ITERABLE"), v("VALUE", undefined, '"value"')],
    },
    {
      abbrev: "forek",
      description: "foreach (iterable as key => value)",
      body: "foreach ($ITERABLE$ as $$$KEY$ => $$$VALUE$) {\n\t$END$\n}",
      variables: [v("ITERABLE"), v("KEY", undefined, '"key"'), v("VALUE", undefined, '"value"')],
    },
    method("pubf", "public"),
    method("prof", "protected"),
    method("prif", "private"),
    method("pubsf", "public static"),
    method("prosf", "protected static"),
    method("prisf", "private static"),
    { abbrev: "thr", description: "throw new", body: "throw new $END$;" },
    { abbrev: "eco", description: "echo", body: 'echo "$END$";' },
    { abbrev: "inc", description: "include", body: "include '$END$';" },
    { abbrev: "inco", description: "include_once", body: "include_once '$END$';" },
    { abbrev: "rqr", description: "require", body: "require '$END$';" },
    { abbrev: "rqro", description: "require_once", body: "require_once '$END$';" },
  ],
);

const general = group(
  "General",
  "any",
  ["any"],
  [
    {
      abbrev: "todo",
      description: "TODO comment",
      body: "$C$TODO: $END$$CE$",
      scope: "any",
      variables: [v("C", "commentStart()", undefined, true), v("CE", "commentEnd()", undefined, true)],
    },
    {
      abbrev: "fixme",
      description: "FIXME comment",
      body: "$C$FIXME: $END$$CE$",
      scope: "any",
      variables: [v("C", "commentStart()", undefined, true), v("CE", "commentEnd()", undefined, true)],
    },
    {
      abbrev: "hack",
      description: "HACK comment",
      body: "$C$HACK: $END$$CE$",
      scope: "any",
      variables: [v("C", "commentStart()", undefined, true), v("CE", "commentEnd()", undefined, true)],
    },
    {
      abbrev: "date",
      description: "Current date",
      body: "$D$$END$",
      scope: "any",
      variables: [v("D", "date()", undefined, true)],
    },
  ],
);

/**
 * `$SELECTION$` templates offered by Surround With (⌥⌘T) after the
 * language surrounders (`./surrounders`).
 */
const surround = [
  ...group(
    "Surround",
    "surround.html",
    ["html", "jinja-html", "gohtml", "xml", "axaml", "vue", "svelte", "markdown", "mdx", "jsx"],
    [
      {
        abbrev: "T",
        id: "tag",
        description: "Surround with <tag></tag>",
        body: "<$TAG$>$SELECTION$</$TAG$>$END$",
        variables: [v("TAG", undefined, '"div"')],
      },
    ],
  ),
  ...group(
    "Surround",
    "surround.java",
    ["java"],
    [
      {
        abbrev: "C",
        id: "callable",
        description: "Surround with Callable",
        body: "java.util.concurrent.Callable<$RET$> callable = new java.util.concurrent.Callable<$RET$>() {\n\tpublic $RET$ call() throws Exception {\n\t\t$SELECTION$\n\t\t$END$\n\t}\n};",
        variables: [v("RET", undefined, '"Object"')],
      },
      {
        abbrev: "RL",
        id: "readLock",
        description: "Surround with ReadWriteLock.readLock",
        body: "$LOCK$.readLock().lock();\ntry {\n\t$SELECTION$\n} finally {\n\t$LOCK$.readLock().unlock();\n}$END$",
        variables: [v("LOCK")],
      },
      {
        abbrev: "WL",
        id: "writeLock",
        description: "Surround with ReadWriteLock.writeLock",
        body: "$LOCK$.writeLock().lock();\ntry {\n\t$SELECTION$\n} finally {\n\t$LOCK$.writeLock().unlock();\n}$END$",
        variables: [v("LOCK")],
      },
      {
        abbrev: "I",
        id: "iterate",
        description: "Iterate Iterable or array",
        body: "for ($ELEMENT_TYPE$ $VAR$ : $SELECTION$) {\n\t$END$\n}",
        variables: [v("ELEMENT_TYPE", undefined, '"var"'), v("VAR", "suggestVariableName()", '"item"')],
      },
    ],
  ),
];

/*
 * SQL (IDEA's set, written as its formatter lays them out). Contexts come from
 * the query console: `sql-statement` where a statement starts, `sql-query`
 * where a query may (also subqueries), `sql-code` anywhere in SQL code.
 * `dbObjectName()` / `dbColumns()` fields open the console's completion.
 */
const table = v("table", "dbObjectName()");
const alias = v("alias", "complete()", '"alias"');
const sqlQuery = group(
  "SQL",
  "sql",
  ["sql-query"],
  [
    {
      abbrev: "sel",
      description: "select all rows from a table",
      body: "select *\nfrom $table$$END$;",
      variables: [table],
    },
    {
      abbrev: "selw",
      description: "select specific rows from a table",
      body: "select *\nfrom $table$ $alias$\nwhere $alias$.$END$;",
      variables: [v("table", "complete()"), alias],
    },
    {
      abbrev: "selc",
      description: "select the number of specific rows in a table",
      body: "select count(*)\nfrom $table$ $alias$\nwhere $alias$.$END$;",
      variables: [v("table", "complete()"), alias],
    },
    {
      abbrev: "lim",
      description: "select a limited number of rows from a table",
      body: "select *\nfrom $table$\nlimit $size$$END$;",
      variables: [table, v("size", undefined, '"100"')],
    },
  ],
);
const sqlStatement = group(
  "SQL",
  "sql",
  ["sql-statement"],
  [
    {
      abbrev: "ins",
      description: "insert rows into a table",
      body: "insert into $table$ ($columns$)\nvalues ($END$);",
      variables: [table, v("columns", "dbColumns()")],
    },
    {
      abbrev: "upd",
      description: "update values in a table",
      body: "update $table$\nset $col$ = $value$\nwhere $END$;",
      variables: [table, v("col", "complete()"), v("value")],
    },
    {
      abbrev: "del",
      description: "delete specific rows from a table",
      body: "delete\nfrom $table$\nwhere $END$;",
      variables: [table],
    },
    {
      abbrev: "tab",
      description: "new table definition",
      body: "create table $table$\n(\n    $col$ $type$ $null$$END$\n);",
      variables: [
        v("table", undefined, '"new_table"'),
        v("col", undefined, '"col"'),
        v("type", undefined, '"int"'),
        v("null", undefined, '"not null"'),
      ],
    },
    {
      abbrev: "view",
      description: "new view definition",
      body: "create view $view$ as\nselect *\nfrom $table$$END$;",
      variables: [v("view", undefined, '"new_view"'), table],
    },
  ],
);
const sqlCode = group(
  "SQL",
  "sql",
  ["sql-code"],
  [
    {
      abbrev: "col",
      description: "new column definition",
      body: "$col$ $type$ $null$$END$",
      variables: [v("col", undefined, '"col"'), v("type", undefined, '"int"'), v("null", undefined, '"not null"')],
    },
  ],
);

/**
 * HTTP Client requests, as IDEA writes them: each ends with a separator, so the next one can follow.
 * `http-request` is reported by the HTTP client where a request line may start.
 */
const httpRequest = (method: string, rest: string, end = "$END$") =>
  `${method} http://$HOST$/$PATH$${rest}\n\n###\n${end}`;
const httpAddress = [v("HOST", undefined, '"localhost:80"'), v("PATH", undefined, '"api/item"')];
const http = group(
  "HTTP Request",
  "http",
  ["http-request"],
  [
    {
      abbrev: "gtr",
      description: "GET request",
      body: httpRequest("GET", "\nAccept: application/json"),
      variables: httpAddress,
    },
    {
      abbrev: "gtrp",
      description: "GET request with query parameters",
      body: httpRequest("GET", "?$NAME$=$VALUE$\nAccept: application/json"),
      variables: [...httpAddress, v("NAME", undefined, '"id"'), v("VALUE", undefined, '"99"')],
    },
    {
      abbrev: "ptr",
      description: "POST request with a JSON body",
      // Not a field: Enter in the body starts a new line.
      body: httpRequest("POST", "\nContent-Type: application/json\n\n{$END$}", ""),
      variables: httpAddress,
    },
    {
      abbrev: "ptrp",
      description: "POST request with form parameters",
      body: httpRequest("POST", "\nContent-Type: application/x-www-form-urlencoded\n\n$NAME$=$VALUE$"),
      variables: [...httpAddress, v("NAME", undefined, '"id"'), v("VALUE", undefined, '"99"')],
    },
    {
      abbrev: "fptr",
      description: "POST request with the body from a file",
      body: httpRequest("POST", "\nContent-Type: application/json\n\n< $FILE$"),
      variables: [...httpAddress, v("FILE", undefined, '"./input.json"')],
    },
    {
      abbrev: "mptr",
      description: "POST request with a multipart/form-data body",
      body: httpRequest(
        "POST",
        '\nContent-Type: multipart/form-data; boundary=WebAppBoundary\n\n--WebAppBoundary\nContent-Disposition: form-data; name="$NAME$"\n\n$VALUE$\n--WebAppBoundary--',
      ),
      variables: [...httpAddress, v("NAME", undefined, '"field-name"'), v("VALUE", undefined, '"field-value"')],
    },
  ],
);

export const BUILTIN_TEMPLATES: readonly LiveTemplate[] = [
  ...unityJson,
  ...rust,
  ...ts,
  ...reactComponents(false),
  ...reactComponents(true),
  ...django,
  ...python,
  ...flask,
  ...go,
  ...zig,
  ...cFamily,
  ...cpp,
  ...java,
  ...kotlin,
  ...unity,
  ...php,
  ...sqlQuery,
  ...sqlStatement,
  ...sqlCode,
  ...http,
  ...general,
  ...surround,
];

export const BUILTIN_IDS = new Set(BUILTIN_TEMPLATES.map((t) => t.id));
