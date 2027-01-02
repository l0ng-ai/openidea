import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { snippet } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import { completedSyntaxState } from "@/test/syntax";
import {
  applicableTemplates,
  bodyFromText,
  bodyVariables,
  evaluateExpression,
  expandTemplate,
  formatDate,
  parseBody,
  type LiveTemplate,
  unsupportedExpressionFunctions,
} from "../live/model";
import { BUILTIN_TEMPLATES } from "../live/builtins";
import { duplicateTemplate, mergeImportedTemplates, mergeTemplates } from "../live/store";
import { enclosingName, suggestVariableName, templateFunctions } from "../editorContext";
import { pythonTemplateContexts } from "../live/python";

/** Applies a snippet template to a state and returns the resulting text and selection. */
function apply(doc: string, tpl: string, from: number, to = from) {
  let state = EditorState.create({ doc, extensions: [EditorState.allowMultipleSelections.of(true)] });
  snippet(tpl)({ state, dispatch: (tr) => (state = tr.state) }, null, from, to);
  return { text: state.doc.toString(), sel: state.selection.ranges.map((r) => [r.from, r.to]) };
}

async function stateFor(lang: string, doc: string) {
  const desc = languages.find((l) => l.name === lang)!;
  const support = await desc.load();
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [support] }));
  return state;
}

describe("template parsing", () => {
  it("splits variables, END, SELECTION and $$", () => {
    expect(parseBody("a $X$ $$ $END$ $SELECTION$ $ b")).toEqual([
      { t: "text", v: "a " },
      { t: "var", name: "X" },
      { t: "text", v: " $ " },
      { t: "end" },
      { t: "text", v: " " },
      { t: "selection" },
      { t: "text", v: " $ b" },
    ]);
    expect(bodyVariables("for ($I$ = 0; $I$ < $N$; $I$++) $END$")).toEqual(["I", "N"]);
  });
});

describe("expressions", () => {
  it("evaluates calls, literals and references", () => {
    const fns = { className: () => "UserService" };
    expect(evaluateExpression("className()", fns)).toBe("UserService");
    expect(evaluateExpression('capitalize("abc")', {})).toBe("Abc");
    expect(evaluateExpression("snakeCase(className())", fns)).toBe("user_service");
    expect(evaluateExpression("camelCase(NAME)", {}, { NAME: "foo-bar" })).toBe("fooBar");
    expect(evaluateExpression("unknownFn()", {})).toBe("");
    expect(evaluateExpression("broken(", {})).toBe("");
  });

  it("identifies expressions the evaluator cannot run without inventing values", () => {
    expect(unsupportedExpressionFunctions("capitalize(fileNameWithoutExtension())")).toEqual([]);
    expect(unsupportedExpressionFunctions("className()")).toEqual([]);
    expect(unsupportedExpressionFunctions('groovyScript("return 1")')).toEqual(["groovyScript"]);
    expect(unsupportedExpressionFunctions("broken(")).toEqual(["broken("]);
  });

  it("replaces with regularExpression() as Java's String.replaceAll does", () => {
    const re = (value: string, pattern: string, replacement: string) =>
      evaluateExpression("regularExpression(V, P, R)", {}, { V: value, P: pattern, R: replacement });
    expect(re("UserServiceTest", "Test$", "")).toBe("UserService");
    expect(re("a.b.c", "\\.", "/")).toBe("a/b/c");
    expect(re("john.smith", "(\\w+)\\.(\\w+)", "$2, $1")).toBe("smith, john");
    expect(re("2026-12-18", "(?<y>\\d+)-(?<m>\\d+)-(?<d>\\d+)", "${d}.${m}.${y}")).toBe("18.12.2026");
    // `\` quotes the next character; `$12` with one group is group 1 then "2".
    expect(re("cost", "cost", "\\$5")).toBe("$5");
    expect(re("ab", "(a)", "$12")).toBe("a2b");
    // An optional group that took no part in the match adds nothing.
    expect(re("ab", "(x)?b", "[$1]")).toBe("a[]");
    expect(evaluateExpression('regularExpression("a-b", "-", "_")', {})).toBe("a_b");
    // Java's leading inline flags.
    expect(re("Foo foo", "(?i)foo", "x")).toBe("x x");
    expect(re("a\nb", "(?s)a.b", "x")).toBe("x");
  });

  it("gives no value for an invalid regularExpression() pattern or replacement", () => {
    const re = (pattern: string, replacement: string) =>
      evaluateExpression("regularExpression(V, P, R)", {}, { V: "abc", P: pattern, R: replacement });
    expect(re("(", "x")).toBe("");
    expect(re("(b)", "$2")).toBe("");
    expect(re("b", "$x")).toBe("");
    expect(re("b", "${name}")).toBe("");
    expect(re("b", "x\\")).toBe("");
    expect(re("(?x)b", "")).toBe("");
    expect(evaluateExpression('regularExpression("abc", "b")', {})).toBe("");
  });

  it("converts underscores, spaces and words like IDEA's string functions", () => {
    const fn = (call: string, value: string) => evaluateExpression(`${call}(V)`, {}, { V: value });
    expect(fn("underscoresToCamelCase", "foo_bar")).toBe("fooBar");
    expect(fn("underscoresToCamelCase", "FOO_BAR_BAZ")).toBe("fooBarBaz");
    expect(fn("underscoresToCamelCase", "_foo__bar_")).toBe("FooBar");
    expect(fn("underscoresToCamelCase", "foo_-bar")).toBe("foo");
    expect(fn("underscoresToCamelCase", "plain")).toBe("plain");
    expect(fn("spaceSeparated", "fooBar")).toBe("foo Bar");
    expect(fn("spaceSeparated", "user_name-field")).toBe("user name field");
    expect(fn("spaceSeparated", "caféLatte")).toBe("café Latte");
    expect(fn("spaceSeparated", "имяПользователя")).toBe("имя Пользователя");
    expect(fn("spaceSeparated", "parseHTTPResponse")).toBe("parse HTTP Response");
    expect(fn("underscoresToCamelCase", "foo_²bar")).toBe("foo");
    expect(fn("spacesToUnderscores", "foo bar  baz")).toBe("foo_bar__baz");
    expect(fn("underscoresToSpaces", "foo_bar__baz")).toBe("foo bar  baz");
    expect(fn("firstWord", "hello big world")).toBe("hello");
    expect(fn("firstWord", "single")).toBe("single");
    expect(fn("firstWord", " leading")).toBe("");
  });

  it("escapes a value for a string literal with escapeString()", () => {
    const esc = (value: string) => evaluateExpression("escapeString(V)", {}, { V: value });
    expect(esc('say "hi"\\n')).toBe('say \\"hi\\"\\\\n');
    expect(esc("a\tb\nc\rd\be\ff")).toBe("a\\tb\\nc\\rd\\be\\ff");
    expect(esc("\u0001​ ")).toBe("\\u0001\\u200B\\u2028");
    expect(esc("😀")).toBe("\\uD83D\\uDE00");
    expect(esc("café ünï 文字")).toBe("café ünï 文字");
  });

  it("does not report IDEA's string functions as unsupported", () => {
    for (const fn of [
      "regularExpression",
      "underscoresToCamelCase",
      "spaceSeparated",
      "spacesToUnderscores",
      "underscoresToSpaces",
      "firstWord",
      "escapeString",
    ])
      expect(unsupportedExpressionFunctions(`${fn}(fileName())`)).toEqual([]);
  });

  it("formats dates", () => {
    const d = new Date(2026, 0, 5, 9, 7, 3);
    expect(formatDate(d)).toBe("2026-01-05");
    expect(formatDate(d, "dd.MM.yy HH:mm:ss")).toBe("05.01.26 09:07:03");
  });

  it("formats every SimpleDateFormat field a date() or time() pattern names", () => {
    const morning = new Date(2026, 0, 5, 9, 7, 3, 42);
    const afternoon = new Date(2026, 0, 4, 21, 5, 9, 500);
    const midnight = new Date(2026, 0, 5, 0, 30);
    expect(formatDate(morning, "yyyy-MM-dd HH:mm:ss.SSS")).toBe("2026-01-05 09:07:03.042");
    expect(formatDate(morning, "h:mm a")).toBe("9:07 AM");
    expect(formatDate(afternoon, "hh:mm:ss a")).toBe("09:05:09 PM");
    expect(formatDate(midnight, "h:m a, k:mm, K:mm")).toBe("12:30 AM, 24:30, 0:30");
    expect(formatDate(morning, "H:m:s.S")).toBe("9:7:3.42");
    expect(formatDate(morning, "E EEEE u, MMM MMMM M, y yyyyy")).toBe("Mon Monday 1, Jan January 1, 2026 02026");
    expect(formatDate(afternoon, "EEE u")).toBe("Sun 7");
    expect(formatDate(morning, "G D DDD LLL")).toBe("AD 5 005 Jan");
    expect(formatDate(new Date(2024, 11, 31), "D")).toBe("366");
  });

  it("reads quotes like SimpleDateFormat and keeps letters without a field", () => {
    const d = new Date(2026, 0, 5, 9, 7);
    expect(formatDate(d, "h 'o''clock' a")).toBe("9 o'clock AM");
    expect(formatDate(d, "HH''mm")).toBe("09'07");
    expect(formatDate(d, "'yyyy' yyyy")).toBe("yyyy 2026");
    expect(formatDate(d, "dd 'of MMMM")).toBe("05 of MMMM");
    expect(formatDate(d, "w W F Y z")).toBe("w W F Y z");
  });

  it("formats time zone offsets", () => {
    const d = new Date(2026, 0, 5, 9, 7);
    const zone = vi.spyOn(d, "getTimezoneOffset");
    zone.mockReturnValue(-330);
    expect(formatDate(d, "Z X XX XXX")).toBe("+0530 +05 +0530 +05:30");
    zone.mockReturnValue(480);
    expect(formatDate(d, "yyyy-MM-dd'T'HH:mmZ")).toBe("2026-01-05T09:07-0800");
    expect(formatDate(d, "XXX")).toBe("-08:00");
    zone.mockReturnValue(0);
    expect(formatDate(d, "Z XXX")).toBe("+0000 Z");
  });
});

describe("expansion", () => {
  it("ships Unity JSON assembly templates for assembly files only", () => {
    const templates = BUILTIN_TEMPLATES.filter((t) => t.group === "Unity JSON");
    expect(templates.map((t) => t.abbrev)).toEqual(["asmdef", "asmref"]);
    expect(templates.every((t) => t.id.startsWith("unity."))).toBe(true);
    expect(templates.every((t) => t.contexts.length === 1 && t.contexts[0] === `unity-${t.abbrev}`)).toBe(true);
    for (const lang of ["jsonc", "json", "csharp", "typescript", "rust", "plaintext"])
      expect(applicableTemplates(BUILTIN_TEMPLATES, lang).some((t) => t.group === "Unity JSON")).toBe(false);
    for (const t of templates) {
      expect(t.description).toBeTruthy();
      expect(t.body).toContain("$END$");
      for (const name of bodyVariables(t.body)) expect(t.variables?.some((v) => v.name === name)).toBe(true);
    }
  });

  it.each([
    ["asmdef", { name: "Game.Core", references: [] }],
    ["asmref", { reference: "Game.Core" }],
  ] as const)("expands Unity %s as valid JSON named after the file", (abbrev, expected) => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "jsonc", { contexts: [`unity-${abbrev}`] }).find(
      (t) => t.abbrev === abbrev,
    )!;
    expect(template).toBeDefined();
    const expanded = expandTemplate(template, { fns: { fileNameWithoutExtension: () => "Game.Core" } });
    expect(expanded.fields).toEqual(["NAME"]);
    expect(expanded.preview).toContain('"Game.Core"');
    const result = apply(abbrev, expanded.snippet, 0, abbrev.length);
    expect(JSON.parse(result.text)).toMatchObject(expected);
  });

  it("numbers stops, links repeats and ends at $END$", () => {
    const e = expandTemplate({
      body: "for (let $I$ = 0; $I$ < $N$; $I$++) {\n\t$END$\n}",
      variables: [{ name: "I", defaultValue: '"i"' }],
    });
    expect(e.snippet).toBe("for (let ${1:i} = 0; ${1:i} < ${2}; ${1:i}++) \\{\n\t${0}\n\\}");
    const r = apply("", e.snippet, 0);
    expect(r.text).toBe("for (let i = 0; i < ; i++) {\n  \n}");
    // All occurrences of the first field are selected together (linked editing).
    expect(r.sel).toEqual([
      [9, 10],
      [16, 17],
      [22, 23],
    ]);
  });

  it("appends the final caret when $END$ is missing", () => {
    expect(expandTemplate({ body: "console.log()" }).snippet).toBe("console.log()${0}");
  });

  it("inlines skipIfDefined values and keeps empty ones as stops", () => {
    const fns = { className: () => "Foo", methodName: () => "" };
    const e = expandTemplate(
      {
        body: 'System.out.println("$C$.$M$");',
        variables: [
          { name: "C", expression: "className()", skipIfDefined: true },
          { name: "M", expression: "methodName()", skipIfDefined: true },
        ],
      },
      { fns },
    );
    expect(e.snippet).toBe('System.out.println("Foo.${1}");${0}');
  });

  it("flags complete() on the first stop", () => {
    expect(expandTemplate({ body: "$T$ x", variables: [{ name: "T", expression: "complete()" }] }).completeFirst).toBe(
      true,
    );
  });

  it("flags completing stops in tab order", () => {
    const e = expandTemplate({
      body: "update $table$ set $col$ = $value$ where $END$",
      variables: [
        { name: "table", expression: "dbObjectName()" },
        { name: "col", expression: "complete()" },
        { name: "value" },
      ],
    });
    expect(e.completing).toEqual([true, true, false]);
  });

  it("indents $SELECTION$ lines relative to the template", () => {
    const e = expandTemplate(
      { body: "if ($C$) {\n\t$SELECTION$\n}$END$" },
      { selection: "foo();\n    if (x) {\n        bar();\n    }", selectionIndent: "    " },
    );
    const doc = "    foo();";
    const r = apply(doc, e.snippet, 4, doc.length);
    expect(r.text).toBe("    if () {\n      foo();\n      if (x) {\n          bar();\n      }\n    }");
  });

  it("indents every $SELECTION$ line when the template is indented with spaces", () => {
    const env = { selection: "a = 1\n    if a:\n        b()", selectionIndent: "    " };
    const doc = "    a = 1";
    const surround = (body: string) => apply(doc, expandTemplate({ body }, env).snippet, 4, doc.length).text;
    expect(surround("with lock:\n    $SELECTION$")).toBe(
      "    with lock:\n        a = 1\n        if a:\n            b()",
    );
    // A tab is one indent unit (two spaces here); spaces after it are kept as they are.
    expect(surround("try:\n\twith lock:\n\t  $SELECTION$")).toBe(
      "    try:\n      with lock:\n        a = 1\n        if a:\n            b()",
    );
    // Only the indentation is repeated, not the text before the selection.
    expect(surround("with lock:\n    x; $SELECTION$")).toBe(
      "    with lock:\n        x; a = 1\n        if a:\n            b()",
    );
    // A second copy on the line is indented like the first, whatever the first one ends with.
    expect(surround("f($SELECTION$, $SELECTION$)")).toBe(
      "    f(a = 1\n    if a:\n        b(), a = 1\n    if a:\n        b())",
    );
    const { preview } = expandTemplate({ body: "with lock:\n    $SELECTION$" }, env);
    expect(preview).toBe("with lock:\n    a = 1\n    if a:\n        b()");
  });

  it("escapes braces from selections and predefined values", () => {
    const e = expandTemplate({ body: "($EXPR$)$END$" }, { predefined: { EXPR: "{a: 1}" } });
    expect(apply("", e.snippet, 0).text).toBe("({a: 1})");
  });

  it("keeps only the first line of a multi-line field value, without an unclosed brace", () => {
    const e = expandTemplate(
      { body: "log($V$);$END$", variables: [{ name: "V", expression: "clipboard()" }] },
      { fns: { clipboard: () => "if (x) {\n  y();\n}" } },
    );
    expect(apply("", e.snippet, 0).text).toBe("log(if (x) );");
  });

  it("filters by context and scope", () => {
    const ts = applicableTemplates(BUILTIN_TEMPLATES, "typescript");
    expect(ts.some((t) => t.abbrev === "log")).toBe(true);
    expect(ts.some((t) => t.abbrev === "todo")).toBe(true);
    expect(ts.some((t) => t.abbrev === "psvm")).toBe(false);
    const inComment = applicableTemplates(BUILTIN_TEMPLATES, "typescript", { inCommentOrString: true });
    expect(inComment.map((t) => t.abbrev)).toContain("todo");
    expect(inComment.map((t) => t.abbrev)).not.toContain("log");
  });

  it("matches fine-grained contexts exactly while language-wide templates still apply", () => {
    const templates: LiveTemplate[] = [
      {
        id: "ctx.statement",
        group: "Python",
        abbrev: "stmt",
        description: "",
        body: "$END$",
        contexts: ["python-statement"],
      },
      {
        id: "ctx.expression",
        group: "Python",
        abbrev: "expr",
        description: "",
        body: "$END$",
        contexts: ["python-expression"],
      },
      { id: "ctx.python", group: "Python", abbrev: "py", description: "", body: "$END$", contexts: ["python"] },
      { id: "ctx.everywhere", group: "User", abbrev: "all", description: "", body: "$END$", contexts: ["any"] },
    ];
    const abbrevs = (language: string, contexts?: string[]) =>
      applicableTemplates(templates, language, { contexts }).map((t) => t.abbrev);
    expect(abbrevs("python")).toEqual(["py", "all"]);
    expect(abbrevs("python", ["python-statement"])).toEqual(["stmt", "py", "all"]);
    expect(abbrevs("python", ["python-expression"])).toEqual(["expr", "py", "all"]);
    expect(abbrevs("typescript")).toEqual(["all"]);
    expect(
      applicableTemplates(templates, "python", { contexts: ["python-statement"], inCommentOrString: true }),
    ).toEqual([]);
  });

  it("keeps built-in Python templates language-wide for statement and expression positions", () => {
    const python = BUILTIN_TEMPLATES.filter((t) => t.contexts.includes("python"));
    expect(python.length).toBeGreaterThan(0);
    expect(python.every((t) => t.contexts.length === 1 && t.contexts[0] === "python")).toBe(true);
    for (const contexts of [["python-statement"], ["python-expression"]]) {
      const abbrevs = applicableTemplates(BUILTIN_TEMPLATES, "python", { contexts }).map((t) => t.abbrev);
      for (const abbrev of ["main", "def", "class", "ifmain", "with", "try"]) expect(abbrevs).toContain(abbrev);
    }
  });

  it("ships the requested built-ins", () => {
    const has = (lang: string, abbrev: string) =>
      applicableTemplates(BUILTIN_TEMPLATES, lang).some((t) => t.abbrev === abbrev);
    for (const a of ["fn", "test", "impl", "match", "ifl", "derive"]) expect(has("rust", a)).toBe(true);
    for (const a of ["log", "fori", "iter", "arrow", "imp", "describe", "it"])
      expect(has("typescriptreact", a)).toBe(true);
    for (const a of ["main", "def", "class", "ifmain", "with", "try"]) expect(has("python", a)).toBe(true);
    for (const a of ["iferr", "fori", "func", "test"]) expect(has("go", a)).toBe(true);
    for (const a of ["pfn", "test", "st", "iferr", "defer", "for"]) expect(has("zig", a)).toBe(true);
    for (const a of ["psvm", "sout", "fori", "iter", "main"]) expect(has("java", a)).toBe(true);
    for (const a of ["main", "fun", "val", "sout"]) expect(has("kotlin", a)).toBe(true);
    for (const a of ["todo", "fixme"]) expect(has("go", a)).toBe(true);
    for (const a of ["fore", "forek", "pubf", "prisf", "thr", "eco", "rqro"]) expect(has("php", a)).toBe(true);
    expect(has("java", "fore")).toBe(false);
    for (const a of ["main", "fori", "incg", "inc", "st", "sw"]) expect(has("c", a)).toBe(true);
    for (const a of ["fori", "iter", "itit", "cl", "nsp", "cout", "lam", "test"]) expect(has("cpp", a)).toBe(true);
    for (const a of ["iter", "cout", "cl"]) expect(has("c", a)).toBe(false);
  });

  it.each([
    ["St", "String "],
    ["psfi", "public static final int "],
    ["soutc", "System.out::println"],
    ["serrc", "System.err::println"],
  ])("expands Java %s with the caret ready for typing", (abbrev, text) => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "java").find((t) => t.abbrev === abbrev)!;
    expect(template).toBeDefined();
    expect(apply(abbrev, expandTemplate(template).snippet, 0, abbrev.length)).toEqual({
      text,
      sel: [[text.length, text.length]],
    });
  });

  it("offers the case-sensitive String abbreviation only in Java code", () => {
    const java = applicableTemplates(BUILTIN_TEMPLATES, "java");
    expect(java.filter((t) => t.abbrev.toLowerCase() === "st").map((t) => t.abbrev)).toEqual(["St"]);
    expect(applicableTemplates(BUILTIN_TEMPLATES, "java", { inCommentOrString: true })).not.toContainEqual(
      expect.objectContaining({ abbrev: "St" }),
    );
    expect(applicableTemplates(BUILTIN_TEMPLATES, "kotlin").some((t) => t.abbrev === "St")).toBe(false);
  });

  it("stops in the Java else-if condition before entering its body", () => {
    const template = BUILTIN_TEMPLATES.find((t) => t.id === "java.else-if")!;
    expect(expandTemplate(template).snippet).toBe("else if (${1}) \\{\n\t${0}\n\\}");
  });

  it.each([
    ["psvma", "fun main(args: Array<String>) {\n\t\n}", []],
    ["maino", "@JvmStatic\nfun main(args: Array<String>) {\n\t\n}", []],
    ["psvmo", "@JvmStatic\nfun main(args: Array<String>) {\n\t\n}", []],
    ["void", "fun () {\n\t\n}", ["NAME", "PARAMS"]],
    ["fun0", "fun (): Unit {\n\t\n}", ["NAME", "RETURN"]],
    ["fun2", "fun (x: Any, y: Any): Unit {\n\t\n}", ["NAME", "PARAM1", "PARAM1TYPE", "PARAM2", "PARAM2TYPE", "RETURN"]],
    ["interface", "interface  {\n\t\n}", ["NAME"]],
    ["singleton", "object  {\n\t\n}", ["NAME"]],
    ["closure", "{ x -> x }", ["PARAM", "PARAM_COPY"]],
    ["exfun", "fun Any.f(): Unit {\n\t\n}", ["RECEIVER", "NAME", "PARAMS", "RETURN"]],
    ["exval", "val Any.v: Any\n\tget() {\n\t\t\n\t}", ["RECEIVER", "NAME", "TYPE"]],
    ["exvar", "var Any.v: Any\n\tget() {\n\t\t\n\t}\n\tset(value) {\n\t\t\n\t}", ["RECEIVER", "NAME", "TYPE"]],
  ] as const)("expands Kotlin %s with its defaults and field order", (abbrev, preview, fields) => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "kotlin").find((t) => t.abbrev === abbrev)!;
    expect(template).toBeDefined();
    expect(expandTemplate(template)).toMatchObject({ preview, fields });
  });

  it("names a C / C++ include guard after the file", () => {
    const incg = BUILTIN_TEMPLATES.find((t) => t.id === "c.incg")!;
    const fns = { fileName: () => "my_widget.hpp" };
    const r = apply("", expandTemplate(incg, { fns }).snippet, 0);
    expect(r.text).toBe("#ifndef MY_WIDGET_HPP\n#define MY_WIDGET_HPP\n\n\n\n#endif // MY_WIDGET_HPP");
  });

  it("offers React component templates only in JSX / TSX, named after the file", () => {
    const abbrevs = ["rfc", "rfce", "rafce", "rcc"];
    const pick = (lang: string) =>
      applicableTemplates(BUILTIN_TEMPLATES, lang).filter((t) => abbrevs.includes(t.abbrev));
    for (const lang of ["javascript", "typescript"]) expect(pick(lang)).toEqual([]);
    for (const lang of ["javascriptreact", "typescriptreact"]) expect(pick(lang).map((t) => t.abbrev)).toEqual(abbrevs);
    // Listed in Settings with the useState / useEffect templates.
    expect(new Set(pick("typescriptreact").map((t) => t.group))).toEqual(new Set(["JavaScript / TypeScript"]));

    const fns = { fileNameWithoutExtension: () => "user-card" };
    const expand = (lang: string, abbrev: string) => {
      const t = pick(lang).find((x) => x.abbrev === abbrev)!;
      const r = apply("", expandTemplate(t, { fns }).snippet, 0);
      const [[from, to]] = r.sel as [[number, number]];
      return `${r.text.slice(0, from)}|${r.text.slice(to)}`;
    };
    expect(expand("javascriptreact", "rfc")).toBe(
      "export default function UserCard() {\n  return (\n    <div>\n      |\n    </div>\n  );\n}",
    );
    expect(expand("typescriptreact", "rafce")).toBe(
      "type Props = {};\n\nconst UserCard = ({}: Props) => {\n  return (\n    <div>\n      |\n    </div>\n  );\n};\n\nexport default UserCard;",
    );
    expect(expand("typescriptreact", "rfce")).toContain("function UserCard({}: Props) {");
    expect(expand("javascriptreact", "rcc")).toBe(
      'import React from "react";\n\nexport default class UserCard extends React.Component {\n  render() {\n    return (\n      <div>\n        |\n      </div>\n    );\n  }\n}',
    );
    expect(expand("typescriptreact", "rcc")).toContain("class UserCard extends React.Component<Props> {");

    const nameFrom = (file: string) =>
      evaluateExpression("componentName(fileNameWithoutExtension())", { fileNameWithoutExtension: () => file });
    expect(nameFrom("APIClient")).toBe("APIClient");
    expect(nameFrom("UIButton")).toBe("UIButton");
    expect(nameFrom("user_card")).toBe("UserCard");
    expect(nameFrom("404")).toBe("Component404");
    expect(nameFrom("2fa-form")).toBe("Component2faForm");
    expect(nameFrom("")).toBe("");
  });

  it("ships the Django template group for Django and Jinja HTML templates", () => {
    const templates = BUILTIN_TEMPLATES.filter((t) => t.group === "Django");
    expect(templates.map((t) => t.abbrev)).toEqual([
      "autoescape",
      "block",
      "comment",
      "csrf_token",
      "cycle",
      "extends",
      "filter",
      "firstof",
      "for",
      "if",
      "ifchanged",
      "include",
      "load",
      "now",
      "spaceless",
      "static",
      "templatetag",
      "url",
      "verbatim",
      "with",
    ]);
    expect(new Set(templates.map((t) => t.id)).size).toBe(templates.length);
    expect(templates.every((t) => t.id.startsWith("django."))).toBe(true);
    expect(
      templates.every(
        (t) => t.contexts.length === 2 && t.contexts.includes("django-html") && t.contexts.includes("jinja-html"),
      ),
    ).toBe(true);
    for (const lang of ["django-html", "jinja-html"])
      expect(
        applicableTemplates(BUILTIN_TEMPLATES, lang)
          .filter((t) => t.group === "Django")
          .map((t) => t.id),
      ).toEqual(templates.map((t) => t.id));
    for (const lang of ["python", "html", "jinja", "typescript", "xml"])
      expect(applicableTemplates(BUILTIN_TEMPLATES, lang).some((t) => t.group === "Django")).toBe(false);
    for (const t of templates) {
      expect(t.description).toBeTruthy();
      expect(t.body).toContain("$END$");
      for (const name of bodyVariables(t.body)) expect(t.variables?.some((v) => v.name === name)).toBe(true);
    }
  });

  it.each([
    ["autoescape", "{% autoescape on %}\n\t\n{% endautoescape %}", ["MODE"]],
    ["block", "{% block content %}\n\t\n{% endblock %}", ["NAME"]],
    ["comment", "{% comment %}\n\t\n{% endcomment %}", []],
    ["csrf_token", "{% csrf_token %}", []],
    ["cycle", "{% cycle 'odd' 'even' %}", ["A", "B"]],
    ["extends", '{% extends "base.html" %}', ["NAME"]],
    ["filter", "{% filter lower %}\n\t\n{% endfilter %}", ["NAME"]],
    ["firstof", "{% firstof var1 var2 %}", ["FIRST", "SECOND"]],
    ["for", "{% for item in items %}\n\t\n{% endfor %}", ["ITEM", "ITEMS"]],
    ["if", "{% if condition %}\n\t\n{% endif %}", ["COND"]],
    ["ifchanged", "{% ifchanged %}\n\t\n{% endifchanged %}", []],
    ["include", '{% include "partial.html" %}', ["NAME"]],
    ["load", "{% load static %}", ["NAME"]],
    ["now", '{% now "Y-m-d" %}', ["FORMAT"]],
    ["spaceless", "{% spaceless %}\n\t\n{% endspaceless %}", []],
    ["static", "{% static 'path/to/file' %}", ["PATH"]],
    ["templatetag", "{% templatetag openblock %}", ["NAME"]],
    ["url", "{% url 'home' %}", ["NAME"]],
    ["verbatim", "{% verbatim %}\n\t\n{% endverbatim %}", []],
    ["with", "{% with total=value %}\n\t\n{% endwith %}", ["NAME", "VALUE"]],
  ] as const)("expands Django %s with its defaults and tab stops", (abbrev, preview, fields) => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "django-html").find(
      (t) => t.group === "Django" && t.abbrev === abbrev,
    )!;
    expect(template).toBeDefined();
    const expanded = expandTemplate(template);
    expect(expanded.preview).toBe(preview);
    expect(expanded.fields).toEqual(fields);
    const result = apply(abbrev, expanded.snippet, 0, abbrev.length);
    expect(result.text).toBe(preview.replaceAll("\t", "  "));
    expect(result.sel.length).toBeGreaterThan(0);
  });

  it("selects the first field of a Django template", () => {
    const block = expandTemplate(BUILTIN_TEMPLATES.find((t) => t.id === "django.block")!);
    const django = apply("block", block.snippet, 0, "block".length);
    expect(django.text).toBe("{% block content %}\n  \n{% endblock %}");
    expect(django.sel[0]).toEqual([9, 16]);
  });

  it("ships the Flask template group for Python", () => {
    const templates = BUILTIN_TEMPLATES.filter((t) => t.group === "Flask");
    expect(templates).toHaveLength(1);
    expect(templates.map((t) => t.abbrev)).toEqual(["route"]);
    expect(new Set(templates.map((t) => t.id)).size).toBe(templates.length);
    expect(templates.every((t) => t.id.startsWith("flask."))).toBe(true);
    expect(templates.every((t) => t.contexts.length === 1 && t.contexts[0] === "python")).toBe(true);
    expect(
      applicableTemplates(BUILTIN_TEMPLATES, "python")
        .filter((t) => t.group === "Flask")
        .map((t) => t.id),
    ).toEqual(templates.map((t) => t.id));
    for (const lang of ["django-html", "jinja-html", "typescript", "rust", "go"])
      expect(applicableTemplates(BUILTIN_TEMPLATES, lang).some((t) => t.group === "Flask")).toBe(false);
    for (const t of templates) {
      expect(t.description).toBeTruthy();
      expect(t.body).toContain("$END$");
      for (const name of bodyVariables(t.body)) expect(t.variables?.some((v) => v.name === name)).toBe(true);
    }
    expect(templates[0]).toEqual({
      id: "flask.route",
      group: "Flask",
      abbrev: "route",
      description: "Flask route",
      body: "@app.route('/$PATH$')\ndef $NAME$($ARGS$):\n\t$END$",
      contexts: ["python"],
      variables: [
        { name: "PATH", expression: undefined, defaultValue: undefined, skipIfDefined: undefined },
        { name: "NAME", expression: undefined, defaultValue: '"index"', skipIfDefined: undefined },
        { name: "ARGS", expression: undefined, defaultValue: undefined, skipIfDefined: undefined },
      ],
    });
  });

  it("expands Flask route into a decorator and a stub view", () => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "python").find(
      (t) => t.group === "Flask" && t.abbrev === "route",
    )!;
    expect(template).toBeDefined();
    const expanded = expandTemplate(template);
    expect(expanded.preview).toBe("@app.route('/')\ndef index():\n\t");
    expect(expanded.fields).toEqual(["PATH", "NAME", "ARGS"]);
    expect(expanded.snippet).toBe("@app.route('/${1}')\ndef ${2:index}(${3}):\n\t${0}");
    const result = apply("route", expanded.snippet, 0, "route".length);
    expect(result.text).toBe("@app.route('/')\ndef index():\n  ");
    const path = result.text.indexOf("/") + 1;
    expect(result.sel[0]).toEqual([path, path]);
  });

  it("writes PHP variables with their $", () => {
    const php = (abbrev: string) => BUILTIN_TEMPLATES.find((t) => t.id === `php.${abbrev}`)!;
    const fore = apply("", expandTemplate(php("fore")).snippet, 0);
    expect(fore.text).toBe("foreach ( as $value) {\n  \n}");
    // The caret starts on the iterable.
    expect(fore.sel[0]).toEqual([9, 9]);
    expect(apply("", expandTemplate(php("forek")).snippet, 0).text).toBe("foreach ( as $key => $value) {\n  \n}");
    expect(apply("", expandTemplate(php("prosf")).snippet, 0).text).toBe("protected static function ()\n{\n  \n}");
  });

  it("ships the Unity C# catalogue for Unity C# only", () => {
    const templates = BUILTIN_TEMPLATES.filter((t) => t.group === "Unity C#");
    expect(templates.map((t) => t.abbrev)).toEqual([
      "awake",
      "start",
      "update",
      "fixedupdate",
      "lateupdate",
      "onenable",
      "ondisable",
      "ondestroy",
      "onvalidate",
      "reset",
      "oncollisionenter",
      "oncollisionexit",
      "oncollisionstay",
      "ontriggerenter",
      "ontriggerexit",
      "ontriggerstay",
      "onmousedown",
      "onmouseup",
      "onmouseupasbutton",
      "onmouseenter",
      "onmouseexit",
      "onmouseover",
      "onmousedrag",
      "onapplicationfocus",
      "onapplicationpause",
      "onapplicationquit",
      "onbecamevisible",
      "onbecameinvisible",
      "ondrawgizmos",
      "ondrawgizmosselected",
      "ongui",
      "serializefield",
      "debuglog",
      "ifnull",
    ]);
    expect(new Set(templates.map((t) => t.id)).size).toBe(templates.length);
    expect(templates.every((t) => t.id.startsWith("unity."))).toBe(true);
    expect(templates.every((t) => t.contexts.length === 1 && t.contexts[0] === "unity-csharp")).toBe(true);
    expect(
      applicableTemplates(BUILTIN_TEMPLATES, "csharp", { contexts: ["unity-csharp"] }).filter(
        (t) => t.group === "Unity C#",
      ),
    ).toEqual(templates);
    for (const lang of ["csharp", "typescript", "java", "rust", "cpp", "xml"])
      expect(applicableTemplates(BUILTIN_TEMPLATES, lang).some((t) => t.group === "Unity C#")).toBe(false);
    for (const t of templates) {
      expect(t.description).toBeTruthy();
      expect(t.body).toContain("$END$");
      for (const name of bodyVariables(t.body)) expect(t.variables?.some((v) => v.name === name)).toBe(true);
    }
  });

  it.each([
    ["awake", "void Awake()\n{\n\t\n}", []],
    ["start", "void Start()\n{\n\t\n}", []],
    ["update", "void Update()\n{\n\t\n}", []],
    ["fixedupdate", "void FixedUpdate()\n{\n\t\n}", []],
    ["lateupdate", "void LateUpdate()\n{\n\t\n}", []],
    ["onenable", "void OnEnable()\n{\n\t\n}", []],
    ["ondisable", "void OnDisable()\n{\n\t\n}", []],
    ["ondestroy", "void OnDestroy()\n{\n\t\n}", []],
    ["onvalidate", "void OnValidate()\n{\n\t\n}", []],
    ["reset", "void Reset()\n{\n\t\n}", []],
    ["oncollisionenter", "void OnCollisionEnter(Collision collision)\n{\n\t\n}", ["COLLISION"]],
    ["oncollisionexit", "void OnCollisionExit(Collision collision)\n{\n\t\n}", ["COLLISION"]],
    ["oncollisionstay", "void OnCollisionStay(Collision collision)\n{\n\t\n}", ["COLLISION"]],
    ["ontriggerenter", "void OnTriggerEnter(Collider other)\n{\n\t\n}", ["OTHER"]],
    ["ontriggerexit", "void OnTriggerExit(Collider other)\n{\n\t\n}", ["OTHER"]],
    ["ontriggerstay", "void OnTriggerStay(Collider other)\n{\n\t\n}", ["OTHER"]],
    ["onmousedown", "void OnMouseDown()\n{\n\t\n}", []],
    ["onmouseup", "void OnMouseUp()\n{\n\t\n}", []],
    ["onmouseupasbutton", "void OnMouseUpAsButton()\n{\n\t\n}", []],
    ["onmouseenter", "void OnMouseEnter()\n{\n\t\n}", []],
    ["onmouseexit", "void OnMouseExit()\n{\n\t\n}", []],
    ["onmouseover", "void OnMouseOver()\n{\n\t\n}", []],
    ["onmousedrag", "void OnMouseDrag()\n{\n\t\n}", []],
    ["onapplicationfocus", "void OnApplicationFocus(bool hasFocus)\n{\n\t\n}", ["HAS_FOCUS"]],
    ["onapplicationpause", "void OnApplicationPause(bool pauseStatus)\n{\n\t\n}", ["PAUSE_STATUS"]],
    ["onapplicationquit", "void OnApplicationQuit()\n{\n\t\n}", []],
    ["onbecamevisible", "void OnBecameVisible()\n{\n\t\n}", []],
    ["onbecameinvisible", "void OnBecameInvisible()\n{\n\t\n}", []],
    ["ondrawgizmos", "void OnDrawGizmos()\n{\n\t\n}", []],
    ["ondrawgizmosselected", "void OnDrawGizmosSelected()\n{\n\t\n}", []],
    ["ongui", "void OnGUI()\n{\n\t\n}", []],
    ["serializefield", "[SerializeField] private float value;", ["TYPE", "NAME"]],
    ["debuglog", 'Debug.Log("message");', ["MESSAGE"]],
    ["ifnull", "if (target == null)\n{\n\t\n}", ["VALUE"]],
  ] as const)("expands Unity %s with editable fields and tab stops", (abbrev, preview, fields) => {
    const template = applicableTemplates(BUILTIN_TEMPLATES, "csharp", { contexts: ["unity-csharp"] }).find(
      (t) => t.abbrev === abbrev,
    )!;
    expect(template).toBeDefined();
    const expanded = expandTemplate(template);
    expect(expanded.preview).toBe(preview);
    expect(expanded.fields).toEqual(fields);
    const result = apply(abbrev, expanded.snippet, 0, abbrev.length);
    expect(result.text).toBe(preview.replaceAll("\t", "  "));
    expect(result.sel.length).toBeGreaterThan(0);
  });

  it("starts Unity callback expansion on the editable parameter name", () => {
    const t = BUILTIN_TEMPLATES.find((x) => x.id === "unity.oncollisionenter")!;
    const r = apply("oncollisionenter", expandTemplate(t).snippet, 0, "oncollisionenter".length);
    const start = r.text.indexOf("collision");
    expect(r.text).toBe("void OnCollisionEnter(Collision collision)\n{\n  \n}");
    expect(r.sel).toEqual([[start, start + "collision".length]]);
  });

  it("merges user edits, deletions and user templates", () => {
    const user: LiveTemplate = {
      id: "user.x",
      group: "User",
      abbrev: "zz",
      description: "",
      body: "z",
      contexts: ["any"],
    };
    const edited = { ...BUILTIN_TEMPLATES[0]!, body: "edited" };
    const merged = mergeTemplates(BUILTIN_TEMPLATES, {
      templates: { [edited.id]: edited, [user.id]: user },
      deleted: [BUILTIN_TEMPLATES[1]!.id],
    });
    expect(merged.find((t) => t.id === edited.id)?.body).toBe("edited");
    expect(merged.some((t) => t.id === BUILTIN_TEMPLATES[1]!.id)).toBe(false);
    expect(merged.at(-1)).toBe(user);
  });

  it("merges imports by stable id without touching unrelated templates or built-ins", () => {
    const builtin = BUILTIN_TEMPLATES[0]!;
    const edited = { ...builtin, body: "my built-in edit" };
    const keep: LiveTemplate = {
      id: "user.keep",
      group: "User",
      abbrev: "keep",
      description: "",
      body: "keep",
      contexts: ["python"],
    };
    const imported: LiveTemplate = {
      id: "jetbrains.Python.iter",
      group: "Python",
      abbrev: "iter",
      description: "",
      body: "for $ITEM$ in $ITEMS$: $END$",
      contexts: ["python"],
    };
    const custom = {
      templates: { [builtin.id]: edited, [keep.id]: keep, [imported.id]: { ...imported, body: "old" } },
      deleted: [builtin.id, imported.id, BUILTIN_TEMPLATES[1]!.id],
    };
    const merged = mergeImportedTemplates(custom, [imported, { ...builtin, body: "must not replace" }]);
    expect(merged.templates[builtin.id]).toBe(edited);
    expect(merged.templates[keep.id]).toBe(keep);
    expect(merged.templates[imported.id]).toBe(imported);
    expect(merged.deleted).toEqual([builtin.id, BUILTIN_TEMPLATES[1]!.id]);
    expect(custom.templates[imported.id]!.body).toBe("old");
    const again = mergeImportedTemplates(merged, [{ ...imported, body: "updated" }]);
    expect(Object.keys(again.templates).filter((id) => id === imported.id)).toHaveLength(1);
    expect(again.templates[imported.id]!.body).toBe("updated");
  });
});

describe("duplicateTemplate", () => {
  it("copies a built-in into an independent user template", () => {
    const source = BUILTIN_TEMPLATES.find((t) => t.id === "rust.test")!;
    const copy = duplicateTemplate(source);
    expect(copy).toEqual({ ...source, id: expect.stringMatching(/^user\./), abbrev: "ABBREVIATION" });
    expect(copy.id).not.toBe(source.id);
    expect(copy.contexts).not.toBe(source.contexts);
    expect(copy.variables).not.toBe(source.variables);
    expect(copy.variables?.[0]).not.toBe(source.variables?.[0]);

    copy.contexts.push("any");
    copy.variables![0]!.defaultValue = '"changed"';
    expect(source.contexts).toEqual(["rust"]);
    expect(source.variables?.[0]?.defaultValue).toBe('"it_works"');
  });

  it("preserves custom template settings in the copy", () => {
    const source: LiveTemplate = {
      id: "user.source",
      group: "Custom",
      abbrev: "custom",
      description: "Custom template",
      body: "$NAME$ = $VALUE$;$END$",
      contexts: ["typescript", "sql-statement"],
      variables: [
        { name: "NAME", expression: "suggestVariableName()", defaultValue: '"name"', skipIfDefined: true },
        { name: "VALUE", defaultValue: '"value"' },
      ],
      enabled: false,
      scope: "any",
    };
    expect(duplicateTemplate(source)).toEqual({
      ...source,
      id: expect.stringMatching(/^user\./),
      abbrev: "ABBREVIATION",
    });
  });

  it("drops plugin origin so the copy is editable", () => {
    const source: LiveTemplate = {
      id: "plugin-snippet:test:file:0",
      pluginOrigin: "Test plugin",
      group: "Test plugin",
      abbrev: "plugin",
      description: "Plugin template",
      body: "$VALUE$$END$",
      contexts: ["typescript"],
      variables: [{ name: "VALUE", defaultValue: '"value"' }],
      scope: "any",
    };
    const copy = duplicateTemplate(source);
    expect(copy).not.toHaveProperty("pluginOrigin");
    expect(copy).toMatchObject({
      id: expect.stringMatching(/^user\./),
      group: source.group,
      abbrev: "ABBREVIATION",
      body: source.body,
      contexts: source.contexts,
      variables: source.variables,
      scope: source.scope,
    });
  });
});

describe("editor context", () => {
  it("finds enclosing class and method via the syntax tree", async () => {
    const java = "class Foo {\n  void bar() {\n    int x;\n  }\n}";
    const s = await stateFor("Java", java);
    const pos = java.indexOf("int x");
    expect(enclosingName(s, pos, "class")).toBe("Foo");
    expect(enclosingName(s, pos, "func")).toBe("bar");

    const rust = "struct A;\nimpl Display for A {\n    fn fmt(&self) {\n        x\n    }\n}";
    const r = await stateFor("Rust", rust);
    expect(enclosingName(r, rust.indexOf("x\n"), "class")).toBe("A");
    expect(enclosingName(r, rust.indexOf("x\n"), "func")).toBe("fmt");

    const py = "class Svc:\n    def run(self):\n        pass\n";
    const p = await stateFor("Python", py);
    expect(enclosingName(p, py.indexOf("pass"), "class")).toBe("Svc");
    expect(enclosingName(p, py.indexOf("pass"), "func")).toBe("run");
  });

  it("falls back to text scanning without a parser", () => {
    const s = EditorState.create({ doc: "class Widget {\n  fun draw() {\n    x\n" });
    expect(enclosingName(s, s.doc.length, "class")).toBe("Widget");
    expect(enclosingName(s, s.doc.length, "func")).toBe("draw");
  });

  it("binds file and comment functions", async () => {
    const s = await stateFor("Rust", "fn main() {\n    \n}");
    const fns = templateFunctions({ state: s, pos: 16, path: "/p/src/main.rs", language: "rust", user: "ann" });
    expect(fns.fileName!()).toBe("main.rs");
    expect(fns.fileNameWithoutExtension!()).toBe("main");
    expect(fns.user!()).toBe("ann");
    expect(fns.commentStart!()).toBe("// ");
  });

  it("suggests variable names", () => {
    expect(suggestVariableName("user.getName()", "java")).toBe("name");
    expect(suggestVariableName("new ArrayList<>()", "java")).toBe("arrayList");
    expect(suggestVariableName("self.items.iter()", "rust")).toBe("items");
    expect(suggestVariableName("loadUserProfile(id)", "python")).toBe("load_user_profile");
    expect(suggestVariableName("fetchUsers()", "typescript")).toBe("fetchUsersValue");
    expect(suggestVariableName("42", "typescript")).toBe("value");
    expect(suggestVariableName("args.Object", "csharp")).toBe("objectValue");
    expect(suggestVariableName("args.object", "java")).toBe("object");
    expect(suggestVariableName("user->get_name()", "cpp")).toBe("name");
    expect(suggestVariableName("getUser(my_id)", "cpp")).toBe("user");
    expect(suggestVariableName("Point{first_x, y}", "cpp")).toBe("point");
    expect(suggestVariableName("load_user(id)", "c")).toBe("load_user_value");
    expect(suggestVariableName("std::placeholders::_1", "cpp")).toBe("value");
    expect(suggestVariableName("*it", "cpp")).toBe("itValue");
    expect(suggestVariableName("node->next", "c")).toBe("next");
    expect(suggestVariableName("static_cast<int>(x)", "cpp")).toBe("value");
    expect(suggestVariableName("std::map<int, std::vector<int>>()", "cpp")).toBe("map");
    expect(suggestVariableName("Foo::Register()", "cpp")).toBe("registerValue");
    expect(suggestVariableName("$user->getName()", "php")).toBe("name");
    expect(suggestVariableName("$user?->first_name", "php")).toBe("first_name");
    expect(suggestVariableName("new \\App\\UserService($db)", "php")).toBe("userService");
    expect(suggestVariableName("$user", "php")).toBe("userValue");
    expect(suggestVariableName("$data['id']", "php")).toBe("dataValue");
    expect(suggestVariableName("$node->class", "php")).toBe("class");
    expect(suggestVariableName("$this", "php")).toBe("thisValue");
    expect(suggestVariableName("user($id)", "php")).toBe("user");
    expect(suggestVariableName('"Hello\\nWorld $name"', "php")).toBe("value");
    expect(suggestVariableName('"Hello\\nWorld\\nfoo"', "typescript")).toBe("value");
  });

  it.each([
    ["typescript", "user(id)", "userValue"],
    ["vue", "user", "userValue"],
    ["typescript", "api.user(user)", "userValue"],
    ["typescript", "max(...max)", "maxValue"],
    ["typescript", "getUser({ user })", "userValue"],
    ["typescript", "getUser(ok ? user : guest)", "userValue"],
    ["typescript", "getUser(ok ? guest:user)", "userValue"],
    ["typescript", "getUser(`${user}`)", "userValue"],
    ["typescript", "getUser(`${ok ? `x` : user}`)", "userValue"],
    ["typescript", "getUser({id:1,user:user})", "userValue"],
    ["typescript", "user(userValue)", "userValueValue"],
    ["typescript", "$(id)", "$Value"],
    ["typescript", "(value + 1)", "result"],
    ["typescript", "(value + result)", "resultValue"],
    ["python", "user(id)", "user_value"],
    ["python", 'get_user(f"{user}")', "user_value"],
    ["python", 'get_user(f"{user=}")', "user_value"],
    ["python", "get_user(user=user)", "user_value"],
    ["python", "get_user({user: 1})", "user_value"],
    ["java", "repo.user(user)", "userValue"],
    ["java", "repo.user(id->user)", "userValue"],
    ["csharp", "user(id)", "userValue"],
    ["csharp", "repo.user(user:user)", "userValue"],
    ["csharp", 'clock.date($"{date:yyyy-MM-dd}")', "dateValue"],
    ["csharp", 'repo.user($"{(ok ? "a" : user)}")', "userValue"],
    ["zig", "user(id)", "userValue"],
  ])("doesn't hide a name the expression uses (%s: %s)", (language, expr, name) => {
    expect(suggestVariableName(expr, language)).toBe(name);
  });

  it.each([
    ["typescript", "this.user", "user"],
    ["typescript", "api?.user(id)", "user"],
    ["typescript", "getUser(userId, $user)", "user"],
    ["typescript", 'getUser("user")', "user"],
    ["typescript", "getUser({ user: 1 })", "user"],
    ["typescript", "(1 + 2)", "value"],
    ["python", "get_user(user=1)", "user"],
    ["java", "user(id)", "user"],
    ["java", 'api.user("/users/{user}")', "user"],
    ["csharp", "repo.user(user: 1)", "user"],
    ["csharp", "User(id)", "user"],
    ["rust", "user(id)", "user"],
    ["go", "user(id)", "user"],
    ["kotlin", "user(id)", "user"],
  ])("keeps a name the expression doesn't use or may reuse (%s: %s)", (language, expr, name) => {
    expect(suggestVariableName(expr, language)).toBe(name);
  });

  it.each([
    ["typescript", "api.delete(id)", "deleteValue"],
    ["javascript", "x.function", "functionValue"],
    ["python", "msg.from", "from_value"],
    ["python", "x.lambda", "lambda_value"],
    ["java", "x.getInt()", "intValue"],
    ["rust", "x.ref()", "ref_value"],
    ["kotlin", "x.getObject()", "objectValue"],
    ["zig", "x.error", "errorValue"],
    ["zig", "x.f32", "f32Value"],
    ["typescript", "msg.from", "from"],
    ["python", "api.delete(id)", "delete"],
    ["java", "x.ref()", "ref"],
  ])("avoids the language's own keywords (%s: %s)", (language, expr, name) => {
    expect(suggestVariableName(expr, language)).toBe(name);
  });
});

describe("bodyFromText (Save as Live Template)", () => {
  it("expands back to the text, dedented, with dollars kept literal", () => {
    const body = bodyFromText('if ($a) {\n      echo "$a$";\n    }\n', "    ");
    expect(body).toBe('if ($$a) {\n  echo "$$a$$";\n}');
    expect(bodyVariables(body)).toEqual([]);
    expect(expandTemplate({ body }).preview).toBe('if ($a) {\n  echo "$a$";\n}');
  });

  it("keeps $END$ and $SELECTION$ as text", () => {
    const body = bodyFromText("$END$ $SELECTION$");
    expect(parseBody(body)).toEqual([{ t: "text", v: "$END$ $SELECTION$" }]);
  });

  it("strips the indentation the lines share when the first line's is unknown", () => {
    expect(bodyFromText("a\n\t\tb\n\t\t\tc")).toBe("a\nb\n\tc");
    expect(bodyFromText("single")).toBe("single");
  });
});

describe("Python template contexts", () => {
  async function contextAt(marked: string): Promise<string[]> {
    const caret = marked.indexOf("|");
    const doc = caret < 0 ? marked : marked.slice(0, caret) + marked.slice(caret + 1);
    const pos = caret < 0 ? doc.length : caret;
    return pythonTemplateContexts(await stateFor("Python", doc), pos);
  }

  const cases: [string, string[]][] = [
    ["abbr|", ["python-statement"]],
    ["def f():\n    abbr|", ["python-statement"]],
    ["if x: abbr|", ["python-statement"]],
    ["if x:\n    abbr|", ["python-statement"]],
    ["x = 1; abbr|", ["python-statement"]],
    ["x = (1)\nabbr|", ["python-statement"]],
    ["x = (1)\n    |", ["python-statement"]],
    ["x = (1)\n    # comment \\\nabbr|", ["python-statement"]],
    ["x = (\n    1\n)\nabbr|", ["python-statement"]],
    ["x = abbr|", ["python-expression"]],
    ["return abbr|", ["python-expression"]],
    ["if abbr|", ["python-expression"]],
    ["for x in abbr|", ["python-expression"]],
    ["f(abbr|", ["python-expression"]],
    ["f(x, g(abbr|))", ["python-expression"]],
    ["x.abbr|", ["python-expression"]],
    ["x: abbr|", ["python-expression"]],
    ["def f(x=abbr|", ["python-expression"]],
    ["@deco|", ["python-expression"]],
    ["@app.route(\n    abbr|", ["python-expression"]],
    ["[x for x in abbr|]", ["python-expression"]],
    ["items = [\n    abbr|", ["python-expression"]],
    ["result = call(\n    [1, 2],\n    abbr|", ["python-expression"]],
    ["x = 1 + \\\n    abbr|", ["python-expression"]],
    ["d = {k: abbr|", ["python-expression"]],
    ["# abbr|", []],
    ['x = "abbr|"', []],
    ["x = f'{abbr|}'", []],
  ];
  it.each(cases)("reports the context at %j", async (marked, expected) => {
    expect(await contextAt(marked)).toEqual(expected);
  });

  it("honours a precomputed comment/string flag instead of checking the tree", async () => {
    const state = await stateFor("Python", "x = abbr");
    const pos = state.doc.length;
    expect(pythonTemplateContexts(state, pos)).toEqual(["python-expression"]);
    expect(pythonTemplateContexts(state, pos, false)).toEqual(["python-expression"]);
    expect(pythonTemplateContexts(state, pos, true)).toEqual([]);
  });
});
