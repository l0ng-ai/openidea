/**
 * Postfix completion (`expr.if`, `.not`, `.var` …): expression detection
 * before the dot and the per-language template set. Template bodies use the
 * live-template syntax with `$EXPR$` bound to the expression text.
 */
import { language as languageFacet, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { C_LANGS, CPP_LANGS, TS_LANGS } from "../live/builtins";
import type { TemplateVariable } from "../live/model";
import { charAround } from "@/platform/codePoints";
import { suggestVariableName } from "../editorContext";
import { goErrorReturn } from "./goErrors";

export interface PostfixTemplate {
  /** Stable id: `<lang group>.<key>`. */
  id: string;
  key: string;
  description: string;
  langs: string[];
  body: string;
  variables?: TemplateVariable[];
  /** Only offered when the expression starts its line (statement position). */
  statement?: boolean;
  /** Wrap compound expressions (`a + b`) in parentheses for `$EXPR$`. */
  wrapCompound?: boolean;
  /**
   * An editor action run on the selected expression instead of inserting `body`
   * (IDEA's `.var` is Introduce Variable); `body` remains for when it isn't available.
   */
  action?: string;
  /** More fixed variables, from the expression and the code around it (`at`; absent in the Settings preview). */
  values?: (expression: string, at?: { state: EditorState; pos: number }) => Record<string, string>;
}

const NAME: TemplateVariable = { name: "NAME", expression: "suggestVariableName()", defaultValue: '"value"' };
const ITEM: TemplateVariable = { name: "ITEM", defaultValue: '"item"' };
const I: TemplateVariable = { name: "I", defaultValue: '"i"' };

type Def = Omit<PostfixTemplate, "id" | "langs">;

function set(key: string, langs: string[], defs: Def[]): PostfixTemplate[] {
  return defs.map((d) => ({ ...d, id: `${key}.${d.key}`, langs }));
}

const tsLike = set("ts", TS_LANGS, [
  { key: "if", description: "if (expr)", body: "if ($EXPR$) {\n\t$END$\n}", statement: true },
  { key: "else", description: "if (!expr)", body: "if (!$EXPR$) {\n\t$END$\n}", statement: true, wrapCompound: true },
  { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
  {
    key: "const",
    description: "const name = expr",
    body: "const $NAME$ = $EXPR$;$END$",
    statement: true,
    variables: [NAME],
  },
  {
    key: "var",
    description: "const name = expr",
    body: "const $NAME$ = $EXPR$;$END$",
    statement: true,
    variables: [NAME],
  },
  { key: "let", description: "let name = expr", body: "let $NAME$ = $EXPR$;$END$", statement: true, variables: [NAME] },
  { key: "return", description: "return expr", body: "return $EXPR$;$END$", statement: true },
  { key: "log", description: "console.log(expr)", body: "console.log($EXPR$);$END$", statement: true },
  { key: "await", description: "await expr", body: "await $EXPR$$END$", wrapCompound: true },
  { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
  {
    key: "for",
    description: "for (const item of expr)",
    body: "for (const $ITEM$ of $EXPR$) {\n\t$END$\n}",
    statement: true,
    variables: [ITEM],
  },
  {
    key: "forin",
    description: "for (const key in expr)",
    body: "for (const $KEY$ in $EXPR$) {\n\t$END$\n}",
    statement: true,
    variables: [{ name: "KEY", defaultValue: '"key"' }],
  },
  {
    key: "fori",
    description: "for (let i = 0; i < expr; i++)",
    body: "for (let $I$ = 0; $I$ < $EXPR$; $I$++) {\n\t$END$\n}",
    statement: true,
    variables: [I],
  },
  { key: "nn", description: "if (expr != null)", body: "if ($EXPR$ != null) {\n\t$END$\n}", statement: true },
  { key: "notnull", description: "if (expr != null)", body: "if ($EXPR$ != null) {\n\t$END$\n}", statement: true },
  { key: "null", description: "if (expr == null)", body: "if ($EXPR$ == null) {\n\t$END$\n}", statement: true },
  {
    key: "try",
    description: "try { expr } catch",
    body: "try {\n\t$EXPR$;$END$\n} catch (e) {\n\t\n}",
    statement: true,
  },
  { key: "cast", description: "(expr as Type)", body: "($EXPR$ as $TYPE$)$END$" },
  { key: "typeof", description: "typeof expr", body: "typeof $EXPR$$END$", wrapCompound: true },
  { key: "throw", description: "throw expr", body: "throw $EXPR$;$END$", statement: true },
]);

const rust = set(
  "rust",
  ["rust"],
  [
    { key: "if", description: "if expr", body: "if $EXPR$ {\n\t$END$\n}", statement: true },
    { key: "else", description: "if !expr", body: "if !$EXPR$ {\n\t$END$\n}", statement: true, wrapCompound: true },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    {
      key: "let",
      description: "let name = expr;",
      body: "let $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
    },
    {
      key: "letm",
      description: "let mut name = expr;",
      body: "let mut $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
    },
    { key: "match", description: "match expr", body: "match $EXPR$ {\n\t$PAT$ => $END$,\n}", statement: true },
    { key: "while", description: "while expr", body: "while $EXPR$ {\n\t$END$\n}", statement: true },
    {
      key: "for",
      description: "for item in expr",
      body: "for $ITEM$ in $EXPR$ {\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
    { key: "return", description: "return expr;", body: "return $EXPR$;$END$", statement: true },
    { key: "println", description: 'println!("{:?}", expr)', body: 'println!("{:?}", $EXPR$);$END$', statement: true },
    { key: "dbg", description: "dbg!(expr)", body: "dbg!($EXPR$)$END$" },
    { key: "ok", description: "Ok(expr)", body: "Ok($EXPR$)$END$" },
    { key: "err", description: "Err(expr)", body: "Err($EXPR$)$END$" },
    { key: "some", description: "Some(expr)", body: "Some($EXPR$)$END$" },
    { key: "box", description: "Box::new(expr)", body: "Box::new($EXPR$)$END$" },
    { key: "ref", description: "&expr", body: "&$EXPR$$END$", wrapCompound: true },
    { key: "refm", description: "&mut expr", body: "&mut $EXPR$$END$", wrapCompound: true },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    {
      key: "iflet",
      description: "if let Some(x) = expr",
      body: "if let Some($ITEM$) = $EXPR$ {\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
  ],
);

const python = set(
  "py",
  ["python"],
  [
    { key: "if", description: "if expr:", body: "if $EXPR$:\n\t$END$", statement: true },
    { key: "ifn", description: "if expr is None:", body: "if $EXPR$ is None:\n\t$END$", statement: true },
    { key: "ifnn", description: "if expr is not None:", body: "if $EXPR$ is not None:\n\t$END$", statement: true },
    { key: "nn", description: "if expr is not None:", body: "if $EXPR$ is not None:\n\t$END$", statement: true },
    { key: "null", description: "if expr is None:", body: "if $EXPR$ is None:\n\t$END$", statement: true },
    { key: "not", description: "not expr", body: "not $EXPR$$END$", wrapCompound: true },
    { key: "var", description: "name = expr", body: "$NAME$ = $EXPR$$END$", statement: true, variables: [NAME] },
    { key: "return", description: "return expr", body: "return $EXPR$$END$", statement: true },
    { key: "print", description: "print(expr)", body: "print($EXPR$)$END$", statement: true },
    {
      key: "for",
      description: "for item in expr:",
      body: "for $ITEM$ in $EXPR$:\n\t$END$",
      statement: true,
      variables: [ITEM],
    },
    {
      key: "fori",
      description: "for i in range(expr):",
      body: "for $I$ in range($EXPR$):\n\t$END$",
      statement: true,
      variables: [I],
    },
    { key: "while", description: "while expr:", body: "while $EXPR$:\n\t$END$", statement: true },
    { key: "len", description: "len(expr)", body: "len($EXPR$)$END$" },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    { key: "await", description: "await expr", body: "await $EXPR$$END$", wrapCompound: true },
    {
      key: "try",
      description: "try: expr except",
      body: "try:\n\t$EXPR$$END$\nexcept Exception as e:\n\traise",
      statement: true,
    },
  ],
);

const goReturn = (error: string, at?: { state: EditorState; pos: number }) =>
  at ? goErrorReturn(at.state, at.pos, error) : `return ${error}`;

/** `T{}.f()` in an `if` header needs parentheses, or Go reads its `{` as the start of the block. */
const inHeader = (expression: string) => (/^[^(]*\{/.test(expression) ? `(${expression})` : expression);

/** GoLand's `.rr` / `.reterr`: checks an error variable as is, and any other expression through a new `err`. */
const returnError: Omit<Def, "key"> = {
  description: "if err != nil { return err }",
  body: "if $ERROR$ != nil {\n\t$RETURN$\n}$END$",
  statement: true,
  values: (expression, at) =>
    /^[\p{L}_][\p{L}\p{N}_]*$/u.test(expression)
      ? { ERROR: expression, RETURN: goReturn(expression, at) }
      : { ERROR: `err := ${inHeader(expression)}; err`, RETURN: goReturn("err", at) },
};

const go = set(
  "go",
  ["go"],
  [
    { key: "if", description: "if expr {}", body: "if $EXPR$ {\n\t$END$\n}", statement: true },
    { key: "else", description: "if !expr {}", body: "if !$EXPR$ {\n\t$END$\n}", statement: true, wrapCompound: true },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    { key: "var", description: "name := expr", body: "$NAME$ := $EXPR$$END$", statement: true, variables: [NAME] },
    { key: "return", description: "return expr", body: "return $EXPR$$END$", statement: true },
    { key: "print", description: "fmt.Println(expr)", body: "fmt.Println($EXPR$)$END$", statement: true },
    {
      key: "for",
      description: "for _, v := range expr",
      body: "for _, $ITEM$ := range $EXPR$ {\n\t$END$\n}",
      statement: true,
      variables: [{ name: "ITEM", defaultValue: '"v"' }],
    },
    {
      key: "forr",
      description: "for i, v := range expr",
      body: "for $I$, $ITEM$ := range $EXPR$ {\n\t$END$\n}",
      statement: true,
      variables: [I, { name: "ITEM", defaultValue: '"v"' }],
    },
    {
      key: "fori",
      description: "for i := 0; i < expr; i++",
      body: "for $I$ := 0; $I$ < $EXPR$; $I$++ {\n\t$END$\n}",
      statement: true,
      variables: [I],
    },
    { key: "nn", description: "if expr != nil", body: "if $EXPR$ != nil {\n\t$END$\n}", statement: true },
    { key: "null", description: "if expr == nil", body: "if $EXPR$ == nil {\n\t$END$\n}", statement: true },
    { key: "notnil", description: "if expr != nil", body: "if $EXPR$ != nil {\n\t$END$\n}", statement: true },
    { key: "nil", description: "if expr == nil", body: "if $EXPR$ == nil {\n\t$END$\n}", statement: true },
    { key: "rr", ...returnError },
    { key: "reterr", ...returnError },
    {
      key: "varCheckError",
      description: "name, err := expr; if err != nil { return err }",
      body: "$NAME$$ERR$ := $EXPR$\nif err != nil {\n\t$RETURN$\n}$END$",
      statement: true,
      variables: [NAME],
      // `ctx.Err()` is an error itself: its variable is already `err`.
      values: (expression, at) => ({
        ERR: suggestVariableName(expression, "go") === "err" ? "" : ", err",
        RETURN: goReturn("err", at),
      }),
    },
    { key: "panic", description: "panic(expr)", body: "panic($EXPR$)$END$", statement: true },
    { key: "aappend", description: "expr = append(expr, )", body: "$EXPR$ = append($EXPR$, $END$)", statement: true },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    { key: "len", description: "len(expr)", body: "len($EXPR$)$END$" },
    { key: "cap", description: "cap(expr)", body: "cap($EXPR$)$END$" },
  ],
);

const zig = set(
  "zig",
  ["zig"],
  [
    { key: "if", description: "if (expr)", body: "if ($EXPR$) {\n\t$END$\n}", statement: true },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    {
      key: "const",
      description: "const name = expr;",
      body: "const $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
    },
    {
      key: "var",
      description: "var name = expr;",
      body: "var $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
    },
    { key: "return", description: "return expr;", body: "return $EXPR$;$END$", statement: true },
    { key: "try", description: "try expr;", body: "try $EXPR$;$END$", statement: true },
    { key: "defer", description: "defer expr;", body: "defer $EXPR$;$END$", statement: true },
    {
      key: "nn",
      description: "if (expr) |item|",
      body: "if ($EXPR$) |$ITEM$| {\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
    { key: "null", description: "if (expr == null)", body: "if ($EXPR$ == null) {\n\t$END$\n}", statement: true },
    { key: "switch", description: "switch (expr)", body: "switch ($EXPR$) {\n\t$END$\n}", statement: true },
    {
      key: "print",
      description: 'std.debug.print("{any}\\n", .{expr})',
      body: 'std.debug.print("{any}\\n", .{$EXPR$});$END$',
      statement: true,
    },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
  ],
);

const java = set(
  "java",
  ["java"],
  [
    { key: "if", description: "if (expr)", body: "if ($EXPR$) {\n\t$END$\n}", statement: true },
    { key: "else", description: "if (!expr)", body: "if (!$EXPR$) {\n\t$END$\n}", statement: true, wrapCompound: true },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    {
      key: "var",
      description: "T name = expr;",
      body: "var $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
      // The server declares the expression's type, as IDEA does by default.
      action: "refactor.extractVariable",
    },
    { key: "return", description: "return expr;", body: "return $EXPR$;$END$", statement: true },
    { key: "sout", description: "System.out.println(expr)", body: "System.out.println($EXPR$);$END$", statement: true },
    { key: "serr", description: "System.err.println(expr)", body: "System.err.println($EXPR$);$END$", statement: true },
    {
      key: "souf",
      description: 'System.out.printf("", expr)',
      body: 'System.out.printf("$END$", $EXPR$);',
      statement: true,
    },
    {
      key: "soutv",
      description: 'System.out.println("expr = " + expr)',
      body: 'System.out.println("$TEXT$ = " + $EXPR$);$END$',
      statement: true,
      wrapCompound: true,
      variables: [{ name: "TEXT", expression: "escapeString(expressionText())", skipIfDefined: true }],
    },
    {
      key: "for",
      description: "for (var item : expr)",
      body: "for (var $ITEM$ : $EXPR$) {\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
    {
      key: "fori",
      description: "for (int i = 0; i < expr; i++)",
      body: "for (int $I$ = 0; $I$ < $EXPR$; $I$++) {\n\t$END$\n}",
      statement: true,
      variables: [I],
    },
    {
      key: "forr",
      description: "for (int i = expr - 1; i >= 0; i--)",
      body: "for (int $I$ = $EXPR$ - 1; $I$ >= 0; $I$--) {\n\t$END$\n}",
      statement: true,
      wrapCompound: true,
      variables: [I],
    },
    { key: "nn", description: "if (expr != null)", body: "if ($EXPR$ != null) {\n\t$END$\n}", statement: true },
    { key: "notnull", description: "if (expr != null)", body: "if ($EXPR$ != null) {\n\t$END$\n}", statement: true },
    { key: "null", description: "if (expr == null)", body: "if ($EXPR$ == null) {\n\t$END$\n}", statement: true },
    { key: "while", description: "while (expr)", body: "while ($EXPR$) {\n\t$END$\n}", statement: true },
    { key: "switch", description: "switch (expr)", body: "switch ($EXPR$) {\n\t$END$\n}", statement: true },
    {
      key: "synchronized",
      description: "synchronized (expr)",
      body: "synchronized ($EXPR$) {\n\t$END$\n}",
      statement: true,
    },
    { key: "assert", description: "assert expr;", body: "assert $EXPR$;$END$", statement: true },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    { key: "cast", description: "((Type) expr)", body: "(($TYPE$) $EXPR$)$END$", wrapCompound: true },
    {
      key: "instanceof",
      description: "(expr instanceof Type ? ((Type) expr) : null)",
      body: "($EXPR$ instanceof $TYPE$ ? (($TYPE$) $EXPR$)$END$ : null)",
      wrapCompound: true,
    },
    { key: "lambda", description: "() -> expr", body: "() -> $EXPR$$END$" },
    { key: "opt", description: "Optional.ofNullable(expr)", body: "java.util.Optional.ofNullable($EXPR$)$END$" },
    {
      key: "reqnonnull",
      description: "Objects.requireNonNull(expr)",
      body: "java.util.Objects.requireNonNull($EXPR$)$END$",
    },
    {
      key: "try",
      description: "try { expr } catch",
      body: "try {\n\t$EXPR$;$END$\n} catch (Exception e) {\n\tthrow new RuntimeException(e);\n}",
      statement: true,
    },
    { key: "throw", description: "throw expr;", body: "throw $EXPR$;$END$", statement: true },
    {
      key: "twr",
      description: "try (var resource = expr)",
      body: "try (var $NAME$ = $EXPR$) {\n\t$END$\n}",
      statement: true,
      // Not a suggested name: for a plain variable that is the variable itself.
      variables: [{ name: "NAME", defaultValue: '"resource"' }],
    },
  ],
);

const kotlin = set(
  "kt",
  ["kotlin"],
  [
    { key: "if", description: "if (expr)", body: "if ($EXPR$) {\n\t$END$\n}", statement: true },
    { key: "else", description: "if (!expr)", body: "if (!$EXPR$) {\n\t$END$\n}", statement: true, wrapCompound: true },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    {
      key: "val",
      description: "val name = expr",
      body: "val $NAME$ = $EXPR$$END$",
      statement: true,
      variables: [NAME],
    },
    {
      key: "var",
      description: "var name = expr",
      body: "var $NAME$ = $EXPR$$END$",
      statement: true,
      variables: [NAME],
    },
    { key: "return", description: "return expr", body: "return $EXPR$$END$", statement: true },
    { key: "sout", description: "println(expr)", body: "println($EXPR$)$END$", statement: true },
    {
      key: "for",
      description: "for (item in expr)",
      body: "for ($ITEM$ in $EXPR$) {\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
    {
      key: "fori",
      description: "for (i in 0 until expr)",
      body: "for ($I$ in 0 until $EXPR$) {\n\t$END$\n}",
      statement: true,
      variables: [I],
    },
    { key: "nn", description: "if (expr != null)", body: "if ($EXPR$ != null) {\n\t$END$\n}", statement: true },
    { key: "null", description: "if (expr == null)", body: "if ($EXPR$ == null) {\n\t$END$\n}", statement: true },
    { key: "let", description: "expr?.let { }", body: "$EXPR$?.let {\n\t$END$\n}", wrapCompound: true },
    { key: "while", description: "while (expr)", body: "while ($EXPR$) {\n\t$END$\n}", statement: true },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    { key: "cast", description: "(expr as Type)", body: "($EXPR$ as $TYPE$)$END$" },
    {
      key: "try",
      description: "try { expr } catch",
      body: "try {\n\t$EXPR$$END$\n} catch (e: Exception) {\n\tthrow e\n}",
      statement: true,
    },
    { key: "when", description: "when (expr)", body: "when ($EXPR$) {\n\t$END$\n}", statement: true },
  ],
);

/** The collection's size: `Length` on arrays and strings, `Count` on lists, which can't be told from the text. */
const LENGTH: TemplateVariable = { name: "LENGTH", defaultValue: '"Length"' };

const csharp = set(
  "cs",
  ["csharp"],
  [
    { key: "if", description: "if (expr)", body: "if ($EXPR$)\n{\n\t$END$\n}", statement: true },
    {
      key: "else",
      description: "if (!expr)",
      body: "if (!$EXPR$)\n{\n\t$END$\n}",
      statement: true,
      wrapCompound: true,
    },
    { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
    { key: "null", description: "if (expr == null)", body: "if ($EXPR$ == null)\n{\n\t$END$\n}", statement: true },
    { key: "notnull", description: "if (expr != null)", body: "if ($EXPR$ != null)\n{\n\t$END$\n}", statement: true },
    { key: "nn", description: "if (expr != null)", body: "if ($EXPR$ != null)\n{\n\t$END$\n}", statement: true },
    {
      key: "var",
      description: "var name = expr;",
      body: "var $NAME$ = $EXPR$;$END$",
      statement: true,
      variables: [NAME],
    },
    { key: "to", description: "lvalue = expr;", body: "$TARGET$ = $EXPR$;$END$", statement: true },
    {
      key: "foreach",
      description: "foreach (var item in expr)",
      body: "foreach (var $ITEM$ in $EXPR$)\n{\n\t$END$\n}",
      statement: true,
      variables: [ITEM],
    },
    {
      key: "for",
      description: "for (var i = 0; i < expr.Length; i++)",
      body: "for (var $I$ = 0; $I$ < $EXPR$.$LENGTH$; $I$++)\n{\n\t$END$\n}",
      statement: true,
      wrapCompound: true,
      variables: [I, LENGTH],
    },
    {
      key: "forr",
      description: "for (var i = expr.Length - 1; i >= 0; i--)",
      body: "for (var $I$ = $EXPR$.$LENGTH$ - 1; $I$ >= 0; $I$--)\n{\n\t$END$\n}",
      statement: true,
      wrapCompound: true,
      variables: [I, LENGTH],
    },
    { key: "while", description: "while (expr)", body: "while ($EXPR$)\n{\n\t$END$\n}", statement: true },
    { key: "switch", description: "switch (expr)", body: "switch ($EXPR$)\n{\n\t$END$\n}", statement: true },
    { key: "lock", description: "lock (expr)", body: "lock ($EXPR$)\n{\n\t$END$\n}", statement: true },
    {
      key: "using",
      description: "using (var resource = expr)",
      body: "using (var $NAME$ = $EXPR$)\n{\n\t$END$\n}",
      statement: true,
      // Not a suggested name: for a plain variable that is the variable itself.
      variables: [{ name: "NAME", defaultValue: '"resource"' }],
    },
    { key: "return", description: "return expr;", body: "return $EXPR$;$END$", statement: true },
    { key: "yield", description: "yield return expr;", body: "yield return $EXPR$;$END$", statement: true },
    { key: "throw", description: "throw expr;", body: "throw $EXPR$;$END$", statement: true },
    { key: "await", description: "await expr", body: "await $EXPR$$END$", wrapCompound: true },
    { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
    { key: "cast", description: "((Type) expr)", body: "(($TYPE$) $EXPR$)$END$", wrapCompound: true },
    {
      key: "arg",
      description: "Method(expr)",
      body: "$METHOD$($EXPR$)$END$",
      variables: [{ name: "METHOD", defaultValue: '"Method"' }],
    },
    { key: "new", description: "new Type()", body: "new $EXPR$($END$)" },
    { key: "typeof", description: "typeof(expr)", body: "typeof($EXPR$)$END$" },
    {
      key: "parse",
      description: "int.Parse(expr)",
      body: "$TYPE$.Parse($EXPR$)$END$",
      variables: [{ name: "TYPE", defaultValue: '"int"' }],
    },
    {
      key: "tryparse",
      description: "int.TryParse(expr, out var value)",
      body: "$TYPE$.TryParse($EXPR$, out var $NAME$)$END$",
      variables: [
        { name: "TYPE", defaultValue: '"int"' },
        { name: "NAME", defaultValue: '"value"' },
      ],
    },
  ],
);

const C_ONLY_LANGS = C_LANGS.filter((l) => !CPP_LANGS.includes(l));

/** What C and C++ write the same way. */
const cStatements: Def[] = [
  { key: "if", description: "if (expr)", body: "if ($EXPR$) {\n\t$END$\n}", statement: true },
  { key: "else", description: "if (!expr)", body: "if (!$EXPR$) {\n\t$END$\n}", statement: true, wrapCompound: true },
  { key: "not", description: "!expr", body: "!$EXPR$$END$", wrapCompound: true },
  { key: "while", description: "while (expr)", body: "while ($EXPR$) {\n\t$END$\n}", statement: true },
  { key: "do", description: "do { } while (expr);", body: "do {\n\t$END$\n} while ($EXPR$);", statement: true },
  { key: "switch", description: "switch (expr)", body: "switch ($EXPR$) {\n\t$END$\n}", statement: true },
  {
    key: "fori",
    description: "for (int i = 0; i < expr; ++i)",
    body: "for (int $I$ = 0; $I$ < $EXPR$; ++$I$) {\n\t$END$\n}",
    statement: true,
    wrapCompound: true,
    variables: [I],
  },
  { key: "return", description: "return expr;", body: "return $EXPR$;$END$", statement: true },
  { key: "par", description: "(expr)", body: "($EXPR$)$END$" },
];

const nullChecks = (nil: string): Def[] => [
  {
    key: "null",
    description: `if (expr == ${nil})`,
    body: `if ($EXPR$ == ${nil}) {\n\t$END$\n}`,
    statement: true,
    wrapCompound: true,
  },
  {
    key: "nn",
    description: `if (expr != ${nil})`,
    body: `if ($EXPR$ != ${nil}) {\n\t$END$\n}`,
    statement: true,
    wrapCompound: true,
  },
];

const c = set("c", C_ONLY_LANGS, [
  ...cStatements,
  ...nullChecks("NULL"),
  {
    key: "var",
    description: "Type name = expr;",
    body: "$TYPE$ $NAME$ = $EXPR$;$END$",
    statement: true,
    variables: [{ name: "TYPE", defaultValue: '"int"' }, NAME],
  },
  { key: "cast", description: "((Type) expr)", body: "(($TYPE$) $EXPR$)$END$", wrapCompound: true },
]);

const cppCast = (key: string): Def => ({
  key,
  description: `${key}<Type>(expr)`,
  body: `${key}<$TYPE$>($EXPR$)$END$`,
});

const cpp = set("cpp", CPP_LANGS, [
  ...cStatements,
  ...nullChecks("nullptr"),
  {
    key: "var",
    description: "auto name = expr;",
    body: "auto $NAME$ = $EXPR$;$END$",
    statement: true,
    variables: [NAME],
  },
  {
    key: "foreach",
    description: "for (auto &&item : expr)",
    body: "for (auto &&$ITEM$ : $EXPR$) {\n\t$END$\n}",
    statement: true,
    variables: [ITEM],
  },
  {
    key: "beg",
    description: "expr.begin(), expr.end()",
    body: "$EXPR$.begin(), $EXPR$.end()$END$",
    wrapCompound: true,
  },
  {
    key: "cbeg",
    description: "expr.cbegin(), expr.cend()",
    body: "$EXPR$.cbegin(), $EXPR$.cend()$END$",
    wrapCompound: true,
  },
  ...["static_cast", "dynamic_cast", "const_cast", "reinterpret_cast"].map(cppCast),
  {
    key: "forward",
    description: "std::forward<decltype(expr)>(expr)",
    body: "std::forward<decltype($EXPR$)>($EXPR$)$END$",
  },
  { key: "new", description: "new Type()", body: "new $EXPR$($END$)" },
  { key: "make_unique", description: "std::make_unique<Type>()", body: "std::make_unique<$EXPR$>($END$)" },
  { key: "make_shared", description: "std::make_shared<Type>()", body: "std::make_shared<$EXPR$>($END$)" },
  { key: "co_await", description: "co_await expr", body: "co_await $EXPR$$END$", wrapCompound: true },
  { key: "co_yield", description: "co_yield expr", body: "co_yield $EXPR$$END$" },
  { key: "co_return", description: "co_return expr;", body: "co_return $EXPR$;$END$", statement: true },
]);

export const POSTFIX_TEMPLATES: readonly PostfixTemplate[] = [
  ...tsLike,
  ...rust,
  ...python,
  ...go,
  ...zig,
  ...java,
  ...kotlin,
  ...csharp,
  ...c,
  ...cpp,
];

export const POSTFIX_GROUPS: Array<{ id: string; title: string; langs: string[] }> = [
  { id: "ts", title: "JavaScript / TypeScript", langs: TS_LANGS },
  { id: "rust", title: "Rust", langs: ["rust"] },
  { id: "py", title: "Python", langs: ["python"] },
  { id: "go", title: "Go", langs: ["go"] },
  { id: "zig", title: "Zig", langs: ["zig"] },
  { id: "java", title: "Java", langs: ["java"] },
  { id: "kt", title: "Kotlin", langs: ["kotlin"] },
  { id: "cs", title: "C#", langs: ["csharp"] },
  { id: "c", title: "C", langs: C_ONLY_LANGS },
  { id: "cpp", title: "C++", langs: CPP_LANGS },
];

/** A postfix template the user added in Settings, for the languages of one group. */
export interface CustomPostfixTemplate {
  /** `custom.<group>.<unique>`. */
  id: string;
  group: string;
  key: string;
  description: string;
  body: string;
  variables?: TemplateVariable[];
  /** Only offered when the expression starts its line. */
  statement?: boolean;
}

export function customPostfixTemplate(t: CustomPostfixTemplate): PostfixTemplate {
  const langs = POSTFIX_GROUPS.find((g) => g.id === t.group)?.langs ?? [];
  return {
    id: t.id,
    key: t.key,
    description: t.description,
    langs,
    body: t.body,
    variables: t.variables,
    statement: t.statement,
  };
}

/** A usable key: what the expression scanner reads after the dot. */
export function isPostfixKey(key: string): boolean {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(key);
}

/** The templates for `language`: the user's first, so one of theirs wins a key it shares with a built-in. */
export function postfixTemplatesFor(
  language: string,
  disabled: ReadonlySet<string> = new Set(),
  custom: readonly CustomPostfixTemplate[] = [],
): PostfixTemplate[] {
  return [...custom.filter((t) => isPostfixKey(t.key)).map(customPostfixTemplate), ...POSTFIX_TEMPLATES].filter(
    (t) => t.langs.includes(language) && !disabled.has(t.id),
  );
}

// ---------------------------------------------------------------------------
// Expression detection

export interface PostfixTarget {
  /** Offset of the `.` before the key. */
  dot: number;
  /** End of the typed key (the caret). */
  end: number;
  key: string;
  /** Candidate expressions, innermost first; each ends at `dot`. */
  candidates: Array<{ from: number; text: string; statement: boolean }>;
}

const OPEN: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const IDENT = /[\p{L}\p{N}_$]/u;
const GENERIC_LANGS = new Set(["java", "kotlin", "rust", "csharp", "scala", "swift", ...CPP_LANGS, ...TS_LANGS]);
const POSTFIX_OPS: Record<string, string> = {
  rust: "?",
  kotlin: "!",
  typescript: "!",
  typescriptreact: "!",
  swift: "!?",
};

/** Index of the bracket opening the one that closes at `close - 1`, or -1. */
function matchOpen(text: string, close: number, digitSeparators = false): number {
  const stack: string[] = [];
  for (let i = close - 1; i >= 0; i--) {
    const c = text[i]!;
    if (digitSeparators && c === "'" && /[\da-f]'[\da-f]/i.test(text.slice(Math.max(0, i - 1), i + 2))) continue;
    if (c === '"' || c === "'" || c === "`") {
      const q = skipStringBack(text, i + 1);
      if (q < 0) return -1;
      i = q;
      continue;
    }
    if (c in OPEN) stack.push(OPEN[c]!);
    else if (c === "(" || c === "[" || c === "{") {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** Start of the string literal ending (with its quote) at `end`, or -1. */
function skipStringBack(text: string, end: number): number {
  const q = text[end - 1]!;
  for (let i = end - 2; i >= 0; i--) {
    if (text[i] === "\n" && q !== "`") return -1;
    if (text[i] !== q) continue;
    let bs = 0;
    for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) bs++;
    if (bs % 2 === 0) {
      // Rust raw/byte strings, Python prefixes (r"", f"", b"").
      let k = i;
      while (
        k > 0 &&
        /[rbfuRBFU#]/.test(text[k - 1]!) &&
        !(k > 1 && IDENT.test(charAround(text, k - 2)) && !/[rbfuRBFU]/.test(text[k - 2]!))
      )
        k--;
      return k;
    }
  }
  return -1;
}

/** What else a type argument contains: C# tuples, C++ pointers, function types and constant expressions. */
const TYPE_PUNCTUATION: Record<string, RegExp> = {
  csharp: /[()]/,
  ...Object.fromEntries(CPP_LANGS.map((l) => [l, /[()*+\-!/%|^'"]/])),
};

/** Start of a `<...>` generic argument list closing at `close - 1`, or -1. */
function matchGeneric(text: string, close: number, language: string): number {
  let depth = 0;
  for (let i = close - 1; i >= 0 && close - i < 200; i--) {
    const c = text[i]!;
    if (c === ">" && text[i - 1] === "-" && CPP_LANGS.includes(language)) i--;
    else if (c === ">") depth++;
    else if (c === "<") {
      depth--;
      if (depth === 0) return i;
    } else if (!/[\w\s,.?:&[\]$]/.test(c) && !TYPE_PUNCTUATION[language]?.test(c)) return -1;
  }
  return -1;
}

/** A number up to its end, with separators and an exponent: `1'000u`, `1e-5f`. */
const C_NUMBER = /(?:^|[^\p{L}\p{N}_$.'])(\d(?:[\w.]|'\w|[eEpP][+-])*)$/u;
/** `{ … }` that isn't part of an expression, or is cut from one: `else { … }`, `return {1, 2}`, `mutable { … }`. */
const C_BLOCK =
  /^(?:\s*\{|(?:if|else|for|do|while|switch|try|catch|return|co_return|co_yield|throw|case|mutable|noexcept|const)\b)/;
/** What the text before such a part ends with: `if (a) { … }`, `[](int a) -> int { … }`. */
const C_BLOCK_HEAD = /(?:\b(?:if|for|while|switch|catch|constexpr)|->)\s*$/;

/**
 * Start of the call/member chain ending at `end` (exclusive): identifiers,
 * calls, indexing, literals and `.`/`::`/`?.`/`->` links, plus a leading
 * `new` for constructor calls.
 */
export function scanExpressionStart(text: string, end: number, language: string): number {
  let i = end;
  const ops = POSTFIX_OPS[language] ?? "";
  const csharp = language === "csharp";
  const cFamily = C_LANGS.includes(language);
  let initializer = false;
  for (;;) {
    const start = i;
    // One primary (with trailing calls / indexing / postfix operators).
    for (;;) {
      const c = text[i - 1];
      if (c === undefined) break;
      if (c in OPEN) {
        const o = matchOpen(text, i, cFamily);
        if (o < 0) return start === end ? end : start;
        i = o;
        if ((csharp || cFamily) && text[o] === "{") {
          initializer = true;
          i = text.slice(0, i).trimEnd().length;
        }
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        const s = skipStringBack(text, i);
        if (s < 0) break;
        if (csharp) {
          // The end of a raw `"""…"""` or a verbatim `@"…""…"` string, not a whole literal.
          if (text[s - 1] === '"') return end;
          i = s;
          while (text[i - 1] === "$" || text[i - 1] === "@") i--;
          break;
        }
        i = s;
        // `L"…"`, `u8"…"`
        if (cFamily) i -= /[LuUR8]*$/.exec(text.slice(0, i))![0].length;
        break;
      }
      // C# `!(a)` negates and `a!` doesn't; `a?[0]` is one expression.
      if (csharp && (c === "!" || (c === "?" && text[i] === "["))) {
        if (!/[\p{L}\p{N}_)\]>"]/u.test(charAround(text, i - 2))) break;
        i--;
        continue;
      }
      // `foo?` / `foo!!` / `foo!` and Rust macro calls `vec![…]`.
      if (ops.includes(c) || (c === "!" && language === "rust" && IDENT.test(charAround(text, i - 2)))) {
        i--;
        continue;
      }
      // `List<int>.typeof`, `Foo<int>.new`: only C# and C++ templates take a type.
      if (c === ">" && GENERIC_LANGS.has(language) && (i !== end || csharp || cFamily)) {
        const g = matchGeneric(text, i, language);
        if (g > 0 && (IDENT.test(charAround(text, g - 1)) || text.slice(g - 2, g) === "::")) {
          i = g;
          continue;
        }
        break;
      }
      const number = cFamily && C_NUMBER.exec(text.slice(Math.max(0, i - 80), i));
      if (number) {
        i -= number[1]!.length;
        break;
      }
      if (IDENT.test(charAround(text, i - 1))) {
        while (i > 0 && IDENT.test(charAround(text, i - 1))) i--;
        if (csharp && text[i - 1] === "@") i--;
        // `"text"u8`, `"text"sv`
        if ((csharp || cFamily) && text[i - 1] === '"') continue;
        // Lifetimes / labels are not expressions; numbers are fine.
        break;
      }
      break;
    }
    if (i === start) break;
    if (csharp || cFamily) {
      // `.5`
      if (/\d/.test(text[i]!) && /(^|\D)\.$/.test(text.slice(Math.max(0, i - 2), i))) return end;
      // A chain wrapped after its dots, not a sentence in the comment above.
      const wrapped = (cFamily ? /(?:^|\n)(.*[^.])(\.|->|::)(\s+)$/ : /(?:^|\n)(.*[^.])(\.)(\s+)$/).exec(
        text.slice(0, i),
      );
      if (wrapped && !wrapped[1]!.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"/g, "").includes("//"))
        i -= wrapped[3]!.length;
    }
    // `parser.template Take<int>()`
    if (cFamily) i -= /(?:\btemplate\s+)?$/.exec(text.slice(0, i))![0].length;
    // A link to the previous part of the chain.
    const before = text.slice(Math.max(0, i - 2), i);
    if (before.endsWith("?.")) i -= 2;
    else if (before === "::" || before === "->") i -= 2;
    else if (before.endsWith(".") && !before.endsWith("..")) i -= 1;
    else break;
    // Not after a leading `::`: `return ::getpid()`.
    if (csharp || (cFamily && before !== "::")) i = text.slice(0, i).trimEnd().length;
    if (i <= 0) break;
  }
  if (i === end) return end;
  // The start of the C# chain wasn't recognized: a part of it is no expression.
  if (csharp && (/^\s*\??\./.test(text.slice(i, end)) || /\bstackalloc\s+$/.test(text.slice(0, i)))) return end;
  if (cFamily) {
    // Likewise in C++: after a comment inside the chain, or template arguments that weren't recognized.
    const rest = text.slice(i, end);
    if (/^\s*(?:\.|->)/.test(rest) || (text[i - 1] === ">" && /^(?:::|[([{])/.test(rest))) return end;
    // Objective-C `@"…"`, `@[…]`, `@selector(…)`
    if (text[i - 1] === "@") i--;
    // `unsigned int.make_unique`, `typename T::type.new`
    i -= /(?:\b(?:unsigned|signed|long|short|const|typename|struct)\s+)*$/.exec(text.slice(0, i))![0].length;
  }
  // Skip a leading link that has nothing before it.
  while (text[i] === "." || (text[i] === ":" && !cFamily)) i++;
  // `new Foo()` (Java, Kotlin has no `new`, TS/JS, C#).
  const m = /\bnew\s+$/.exec(text.slice(Math.max(0, i - 12), i));
  if (m && language !== "kotlin" && language !== "rust" && language !== "go" && language !== "python") i -= m[0].length;
  // `{ … }` belongs to an expression only as the initializer of `new`.
  if (initializer && csharp && !/^new\b/.test(text.slice(i, end))) return end;
  // In C++ also of a type (`Point{1, 2}`) or as the body of a lambda, but not of a statement.
  if (initializer && cFamily && (C_BLOCK.test(text.slice(i, end)) || C_BLOCK_HEAD.test(text.slice(0, i)))) return end;
  return i;
}

const STOP_NODE =
  /Statement|Block|Body|Program|Script|SourceFile|Module|Declaration|Definition|Item|Clause|List|Arg|Param|Template|Element|Document|Lambda|Arrow|Closure|Function|Macro|Attribute|Decorator|Annotation|Import|Export|Pattern|Spec|Case|Arm|Decl|⚠/;
const KEYWORD_START = /^(return|let|const|var|val|throw|yield|else|case|await|async|if|for|while|in|of|new\s*$)\b/;

function lineIsBlankBefore(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return state.sliceDoc(line.from, pos).trim() === "";
}

/**
 * Whether `text` is one C or C++ expression. With the `.key` after it, the parser may
 * take it for something else: `a == b.if` ends in a keyword, `a < b.if` starts a template.
 */
function isCExpression(state: EditorState, text: string): boolean {
  const code = `int x = (${text});`;
  const tree = state.facet(languageFacet)?.parser.parse(code);
  if (!tree) return false;
  let whole = false;
  let error = false;
  tree.iterate({
    enter: (n) => {
      if (n.type.isError) error = true;
      if (n.name === "ParenthesizedExpression" && n.from === 8 && n.to === code.length - 1) whole = true;
    },
  });
  return whole && !error;
}

/** `Node *p = …`, `Foo &r = …`, `vector<int> v = …`, which also read as an assignment to `Node * p`. */
const C_DECLARATION = /^[\w:]+(?:\s*[*&]+|<[^]*>\s*[*&]*)\s*(?:const\s+)?\w+\s*=(?!=)/;

/** Whether a C or C++ statement can start at `pos`, rather than the next line of an expression (`a &&⏎ b`). */
function startsCStatement(state: EditorState, pos: number): boolean {
  for (;;) {
    const from = Math.max(0, pos - 1000);
    const before = state.sliceDoc(from, pos).trimEnd();
    pos = from + before.length;
    const token = syntaxTree(state).resolveInner(pos, -1);
    if (before && /comment/i.test(token.name) && token.from < pos) {
      pos = token.from;
      continue;
    }
    // The head of an `if`, not a call.
    if (before.endsWith(")"))
      return /\b(?:if|for|while|switch|catch|constexpr)\s*$/.test(
        before.slice(0, Math.max(0, matchOpen(before, before.length, true))),
      );
    // A label, not `a ? b :`.
    if (before.endsWith(":")) return !/::$|\?[^;{}]*$/.test(before.replaceAll("'?'", ""));
    // A block, not a list of values.
    if (before.endsWith("{")) return !/(?:[=(,[]|\breturn|\benum\b[^;{}]*)\s*\{$/.test(before);
    return !before || /(?:[;}]|\b(?:else|do)|(?:^|\n)[ \t]*#.*)$/.test(before);
  }
}

/**
 * Finds the postfix key and candidate expressions before the caret: `foo.bar().if|`
 * → key `if`, expressions [`foo.bar()`]. Wider expressions (`a + b`) are
 * found through the syntax tree. Returns null when there is no `.key`.
 */
export function findPostfixTarget(state: EditorState, pos: number, language: string): PostfixTarget | null {
  const line = state.doc.lineAt(pos);
  const keyMatch = /[A-Za-z_]\w*$/.exec(state.sliceDoc(line.from, pos));
  const key = keyMatch?.[0] ?? "";
  const dot = pos - key.length - 1;
  if (dot <= line.from - 1 || state.sliceDoc(dot, dot + 1) !== ".") return null;
  if (state.sliceDoc(dot - 1, dot) === ".") return null;

  const windowFrom = Math.max(0, dot - 4000);
  const text = state.sliceDoc(windowFrom, dot);
  const start = windowFrom + scanExpressionStart(text, text.length, language);
  if (start >= dot) return null;
  const inner = state.sliceDoc(start, dot);
  if (/^\d[\d']*$/.test(inner)) return null; // `1.` is a number literal being typed
  const cFamily = C_LANGS.includes(language);
  if (cFamily && /^\s*#\s*(?:import|include)\b/.test(line.text)) return null;
  const isStatement = (from: number) => lineIsBlankBefore(state, from) && (!cFamily || startsCStatement(state, from));
  const candidates: PostfixTarget["candidates"] = [{ from: start, text: inner, statement: isStatement(start) }];
  if (language === "csharp" || cFamily) {
    // `$"{map["key"]}"`, `R"(a "b")"` was cut at a quote inside it, or the chain at a comment.
    const token = syntaxTree(state).resolveInner(start, -1);
    if (/string|comment/i.test(token.name) && token.from < start && token.to > start) return null;
    // The C# and Objective-C modes have no expression nodes to widen through.
    const prefix = /(?:!|\b(?:co_)?await\s+)+$/.exec(text.slice(0, start - windowFrom));
    if (prefix) {
      const from = start - prefix[0].length;
      candidates.push({ from, text: state.sliceDoc(from, dot), statement: isStatement(from) });
    }
  }

  // Widen through the syntax tree: ancestors ending at the key (or the dot).
  let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(dot, -1);
  while (n.parent && (n.from > start || n.to < dot)) n = n.parent;
  for (; n; n = n.parent) {
    if (STOP_NODE.test(n.name) || n.type.isError) break;
    if (n.to < dot || n.to > pos) break;
    if (n.from >= start) continue;
    const textN = state.sliceDoc(n.from, dot).trim();
    if (!textN || KEYWORD_START.test(textN) || textN.endsWith(".")) break;
    if (/[;{}]/.test(textN.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ""))) break;
    if (cFamily && C_DECLARATION.test(textN)) break;
    if (candidates.some((c) => c.text === textN)) continue;
    candidates.push({ from: n.from, text: textN, statement: isStatement(n.from) });
  }
  if (cFamily && !candidates.some((c) => c.statement)) {
    const from = line.from + /^\s*/.exec(line.text)![0].length;
    const text = state.sliceDoc(from, dot);
    if (from < dot && isStatement(from) && !C_DECLARATION.test(text) && isCExpression(state, text))
      candidates.push({ from, text, statement: true });
  }
  return { dot, end: pos, key, candidates };
}

/** `a + b` → needs parentheses for prefix templates. */
export function isCompound(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const close = expr.indexOf(c, i + 1);
      if (close < 0) return true;
      i = close;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      depth--;
      // `(Type)x`
      if (c === ")" && depth === 0 && /[\w"']/.test(expr[i + 1] ?? "")) return true;
    } else if (
      depth === 0 &&
      /[\s+\-*/%<>=&|^?:,]/.test(c) &&
      !(c === ":" && expr[i + 1] === ":") &&
      !(c === ":" && expr[i - 1] === ":") &&
      !(c === "-" && expr[i + 1] === ">") &&
      !(c === ">" && expr[i - 1] === "-") &&
      !(c === "?" && (expr[i + 1] === "." || expr[i + 1] === "["))
    )
      return true;
  }
  return false;
}

/**
 * Candidates a template may use (statement templates need a statement position). With its
 * action available, a template applies to any expression (IDEA's `.var` inside a call).
 */
export function candidatesFor(
  t: PostfixTemplate,
  target: PostfixTarget,
  withAction = false,
): PostfixTarget["candidates"] {
  return t.statement && !(withAction && t.action) ? target.candidates.filter((c) => c.statement) : target.candidates;
}
