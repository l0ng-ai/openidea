/**
 * Language surrounders for Surround With (⌥⌘T): the fixed `if` / `while` /
 * `try` … wrappers IDEA lists above the `$SELECTION$` live templates. Bodies
 * use the live template syntax. Statement surrounders wrap whole lines;
 * expression surrounders wrap a selection within a line.
 */
import { TS_LANGS } from "./builtins";
import type { JsonSurroundTarget } from "./jsonSurround";
import type { LiveTemplate, TemplateVariable } from "./model";

export interface Surrounder {
  id: string;
  description: string;
  body: string;
  variables?: TemplateVariable[];
  kind: "statement" | "expression";
  /** Valid only outside any block (Ruby's `BEGIN`). */
  topLevel?: boolean;
}

type Def = Omit<Surrounder, "id" | "kind"> & { kind?: Surrounder["kind"] };

const v = (name: string, defaultValue?: string): TemplateVariable => ({ name, defaultValue });

function set(key: string, defs: Def[]): Surrounder[] {
  return defs.map((d, i) => ({ ...d, kind: d.kind ?? "statement", id: `${key}.${i}` }));
}

const braceBlock = (head: string) => `${head} {\n\t$SELECTION$\n}$END$`;
const region = (comment: string): Def => ({
  description: `${comment}region...${comment}endregion Comments`,
  body: `${comment}region $DESC$\n$SELECTION$\n${comment}endregion$END$`,
  variables: [v("DESC", '"Description"')],
});
const spacedRegion = (comment: string): Def => ({
  description: `${comment} region...${comment} endregion Comments`,
  body: `${comment} region $DESC$\n$SELECTION$\n${comment} endregion$END$`,
  variables: [v("DESC", '"Description"')],
});
const parens: Def = { description: "(expr)", body: "($SELECTION$)$END$", kind: "expression" };
const notParens: Def = { description: "!(expr)", body: "!($SELECTION$)$END$", kind: "expression" };

const java = set("java", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$);$END$" },
  { description: "for", body: braceBlock("for ($INIT$; $COND$; $UPDATE$)") },
  {
    description: "try / catch",
    body: "try {\n\t$SELECTION$\n} catch ($EXC$ e) {\n\t$END$\n}",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "try / finally", body: "try {\n\t$SELECTION$\n} finally {\n\t$END$\n}" },
  {
    description: "try / catch / finally",
    body: "try {\n\t$SELECTION$\n} catch ($EXC$ e) {\n\t$END$\n} finally {\n}",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "synchronized", body: braceBlock("synchronized ($LOCK$)"), variables: [v("LOCK", '"this"')] },
  {
    description: "Runnable",
    body: "Runnable $NAME$ = new Runnable() {\n\tpublic void run() {\n\t\t$SELECTION$\n\t}\n};$END$",
    variables: [v("NAME", '"runnable"')],
  },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  region("//"),
  parens,
  { description: "((Type)expr)", body: "(($TYPE$) $SELECTION$)$END$", kind: "expression" },
  notParens,
]);

const kotlin = set("kotlin", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$)$END$" },
  { description: "for", body: braceBlock("for ($ITEM$ in $ITER$)") },
  {
    description: "try / catch",
    body: "try {\n\t$SELECTION$\n} catch (e: $EXC$) {\n\t$END$\n}",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "try / finally", body: "try {\n\t$SELECTION$\n} finally {\n\t$END$\n}" },
  {
    description: "try / catch / finally",
    body: "try {\n\t$SELECTION$\n} catch (e: $EXC$) {\n\t$END$\n} finally {\n}",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "{ } (function literal)", body: "{\n\t$SELECTION$\n}$END$" },
  { description: "run { }", body: braceBlock("run") },
  region("//"),
  parens,
  notParens,
]);

const js = set("js", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$);$END$" },
  { description: "for", body: braceBlock("for (let $I$ = 0; $I$ < $N$; $I$++)"), variables: [v("I", '"i"')] },
  { description: "for...in", body: braceBlock("for (const $KEY$ in $OBJ$)"), variables: [v("KEY", '"key"')] },
  { description: "for...of", body: braceBlock("for (const $ITEM$ of $ITER$)"), variables: [v("ITEM", '"item"')] },
  { description: "try / catch", body: "try {\n\t$SELECTION$\n} catch (e) {\n\t$END$\n}" },
  { description: "try / finally", body: "try {\n\t$SELECTION$\n} finally {\n\t$END$\n}" },
  { description: "try / catch / finally", body: "try {\n\t$SELECTION$\n} catch (e) {\n\t$END$\n} finally {\n}" },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  { description: "function", body: braceBlock("function $NAME$()") },
  region("//"),
  parens,
  notParens,
]);

const python = set("python", [
  { description: "if", body: "if $COND$:\n\t$SELECTION$\n$END$" },
  { description: "if / else", body: "if $COND$:\n\t$SELECTION$\nelse:\n\t$END$" },
  { description: "while", body: "while $COND$:\n\t$SELECTION$\n$END$" },
  { description: "for", body: "for $ITEM$ in $ITER$:\n\t$SELECTION$\n$END$" },
  {
    description: "try / except",
    body: "try:\n\t$SELECTION$\nexcept $EXC$:\n\t$END$",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "try / finally", body: "try:\n\t$SELECTION$\nfinally:\n\t$END$" },
  {
    description: "try / except / finally",
    body: "try:\n\t$SELECTION$\nexcept $EXC$:\n\t$END$\nfinally:\n\tpass",
    variables: [v("EXC", '"Exception"')],
  },
  { description: "with", body: "with $EXPR$:\n\t$SELECTION$\n$END$" },
  { description: "def", body: "def $NAME$():\n\t$SELECTION$\n$END$" },
  spacedRegion("#"),
  parens,
  { description: "not (expr)", body: "not ($SELECTION$)$END$", kind: "expression" },
]);

const ruby = set("ruby", [
  { description: "if", body: "if $COND$\n\t$SELECTION$\nend$END$" },
  { description: "while", body: "while $COND$\n\t$SELECTION$\nend$END$" },
  { description: "unless", body: "unless $COND$\n\t$SELECTION$\nend$END$" },
  { description: "begin / end", body: "begin\n\t$SELECTION$\nend$END$" },
  { description: "BEGIN { }", body: braceBlock("BEGIN"), topLevel: true },
  { description: "END { }", body: braceBlock("END") },
  spacedRegion("#"),
  parens,
]);

const go = set("go", [
  { description: "if", body: braceBlock("if $COND$") },
  { description: "if / else", body: "if $COND$ {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "for", body: braceBlock("for $COND$") },
  { description: "func", body: "func() {\n\t$SELECTION$\n}()$END$" },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  spacedRegion("//"),
  parens,
  notParens,
]);

const zig = set("zig", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "for", body: braceBlock("for ($ITER$) |$ITEM$|"), variables: [v("ITEM", '"item"')] },
  { description: "defer", body: braceBlock("defer") },
  { description: "test", body: braceBlock('test "$NAME$"'), variables: [v("NAME", '"name"')] },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  region("//"),
  parens,
  notParens,
]);

const rust = set("rust", [
  { description: "if", body: braceBlock("if $COND$") },
  { description: "if / else", body: "if $COND$ {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "if let", body: braceBlock("if let $PAT$ = $EXPR$") },
  { description: "while", body: braceBlock("while $COND$") },
  { description: "loop", body: braceBlock("loop") },
  { description: "for", body: braceBlock("for $ITEM$ in $ITER$") },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  { description: "unsafe { }", body: braceBlock("unsafe") },
  spacedRegion("//"),
  parens,
  notParens,
]);

/** `repeat` keeps the parentheses: a field directly before `$END$` stays selected when `⇥` leaves it. */
const swift = set("swift", [
  { description: "if", body: braceBlock("if $COND$") },
  { description: "if / else", body: "if $COND$ {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while $COND$") },
  { description: "repeat / while", body: "repeat {\n\t$SELECTION$\n} while ($COND$)$END$" },
  { description: "do { }", body: braceBlock("do") },
  parens,
  notParens,
]);

/** The C-family languages without a dedicated set. */
const cLike = set("c", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$);$END$" },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  parens,
  notParens,
]);

/** PHP's `$` is written `$$` in a template body. */
const php = set("php", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$);$END$" },
  { description: "for", body: braceBlock("for ($$$I$ = 0; $$$I$ < $N$; $$$I$++)"), variables: [v("I", '"i"')] },
  {
    description: "foreach",
    body: braceBlock("foreach ($ITERABLE$ as $$$VALUE$)"),
    variables: [v("ITERABLE"), v("VALUE", '"value"')],
  },
  {
    description: "try / catch",
    body: "try {\n\t$SELECTION$\n} catch ($EXC$ $$e) {\n\t$END$\n}",
    variables: [v("EXC", '"\\\\Exception"')],
  },
  { description: "function", body: braceBlock("function $NAME$()") },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  region("//"),
  parens,
  notParens,
]);

/** A POSIX shell has no empty blocks: the caret goes where `else` needs a command. */
const shell = set("shell", [
  { description: "if", body: "if $COND$; then\n\t$SELECTION$\nfi$END$" },
  { description: "if / else", body: "if $COND$; then\n\t$SELECTION$\nelse\n\t$END$\nfi" },
  { description: "while", body: "while $COND$; do\n\t$SELECTION$\ndone$END$" },
  { description: "until", body: "until $COND$; do\n\t$SELECTION$\ndone$END$" },
  {
    description: "for",
    body: "for $ITEM$ in $ITEMS$; do\n\t$SELECTION$\ndone$END$",
    variables: [v("ITEM", '"item"')],
  },
  { description: "function", body: braceBlock("$NAME$()") },
  { description: "{ }", body: "{\n\t$SELECTION$\n}$END$" },
  { description: "( )", body: "(\n\t$SELECTION$\n)$END$" },
  spacedRegion("#"),
  { description: "$(command)", body: "$$($SELECTION$)$END$", kind: "expression" },
]);

const lua = set("lua", [
  { description: "if", body: "if $COND$ then\n\t$SELECTION$\nend$END$" },
  { description: "if / else", body: "if $COND$ then\n\t$SELECTION$\nelse\n\t$END$\nend" },
  { description: "while", body: "while $COND$ do\n\t$SELECTION$\nend$END$" },
  { description: "repeat / until", body: "repeat\n\t$SELECTION$\nuntil $COND$$END$" },
  { description: "for", body: "for $I$ = 1, $N$ do\n\t$SELECTION$\nend$END$", variables: [v("I", '"i"')] },
  {
    description: "for...in",
    body: "for $KEY$, $VALUE$ in pairs($TABLE$) do\n\t$SELECTION$\nend$END$",
    variables: [v("KEY", '"key"'), v("VALUE", '"value"')],
  },
  { description: "function", body: "local function $NAME$()\n\t$SELECTION$\nend$END$" },
  { description: "do / end", body: "do\n\t$SELECTION$\nend$END$" },
  spacedRegion("--"),
  parens,
  { description: "not (expr)", body: "not ($SELECTION$)$END$", kind: "expression" },
]);

/** As in PHP, `$$` is a `$`. */
const powershell = set("powershell", [
  { description: "if", body: braceBlock("if ($COND$)") },
  { description: "if / else", body: "if ($COND$) {\n\t$SELECTION$\n} else {\n\t$END$\n}" },
  { description: "while", body: braceBlock("while ($COND$)") },
  { description: "do / while", body: "do {\n\t$SELECTION$\n} while ($COND$)$END$" },
  { description: "do / until", body: "do {\n\t$SELECTION$\n} until ($COND$)$END$" },
  { description: "for", body: braceBlock("for ($$$I$ = 0; $$$I$ -lt $N$; $$$I$++)"), variables: [v("I", '"i"')] },
  { description: "foreach", body: braceBlock("foreach ($$$ITEM$ in $ITEMS$)"), variables: [v("ITEM", '"item"')] },
  { description: "try / catch", body: "try {\n\t$SELECTION$\n} catch {\n\t$END$\n}" },
  { description: "try / finally", body: "try {\n\t$SELECTION$\n} finally {\n\t$END$\n}" },
  { description: "try / catch / finally", body: "try {\n\t$SELECTION$\n} catch {\n\t$END$\n} finally {\n}" },
  { description: "function", body: braceBlock("function $NAME$") },
  region("#"),
  parens,
  { description: "-not (expr)", body: "-not ($SELECTION$)$END$", kind: "expression" },
]);

/** Django and Jinja2 template tags (`django-html`, `jinja-html`, `jinja`). */
const templateTags = set("template", [
  {
    description: "if",
    body: "{% if $COND$ %}\n\t$SELECTION$\n{% endif %}$END$",
    variables: [v("COND", '"condition"')],
  },
  {
    description: "for",
    body: "{% for $ITEM$ in $ITEMS$ %}\n\t$SELECTION$\n{% endfor %}$END$",
    variables: [v("ITEM", '"item"'), v("ITEMS", '"items"')],
  },
  {
    description: "with",
    body: "{% with $NAME$=$VALUE$ %}\n\t$SELECTION$\n{% endwith %}$END$",
    variables: [v("NAME", '"name"'), v("VALUE", '"value"')],
  },
  {
    description: "block",
    body: "{% block $NAME$ %}\n\t$SELECTION$\n{% endblock %}$END$",
    variables: [v("NAME", '"block"')],
  },
  { description: "{{ }}", body: "{{ $SELECTION$ }}$END$", kind: "expression" },
]);

const property = [v("NAME", '"property"')];
const [jsonValueObject, jsonPropertiesObject, jsonArray, jsonQuotes] = set("json", [
  { description: "Object Literal", body: '{\n\t"$NAME$": $SELECTION$\n}$END$', variables: property },
  { description: "Object Literal", body: '"$NAME$": {\n\t$SELECTION$\n}$END$', variables: property },
  { description: "Array Literal", body: "[\n\t$SELECTION$\n]$END$" },
  { description: "Quotes", body: "$SELECTION$$END$" },
]) as [Surrounder, Surrounder, Surrounder, Surrounder];

/** IDEA's JSON surrounders for what is selected. */
export function jsonSurrounders(kind: JsonSurroundTarget["kind"]): Surrounder[] {
  if (kind === "properties") return [jsonPropertiesObject];
  return kind === "value" ? [jsonValueObject, jsonArray, jsonQuotes] : [jsonArray, jsonQuotes];
}

/** The text a surrounder puts in place of `$SELECTION$`: JSON's Quotes makes a string of it. */
export const surroundedText = (s: Pick<Surrounder, "id">, selection: string) =>
  s.id === jsonQuotes.id ? JSON.stringify(selection) : selection;

const BY_LANGUAGE: Record<string, readonly Surrounder[]> = {
  java,
  kotlin,
  python,
  ruby,
  go,
  zig,
  rust,
  swift,
  php,
  shellscript: shell,
  lua,
  powershell,
  ...Object.fromEntries(TS_LANGS.map((l) => [l, js])),
  ...Object.fromEntries(["c", "cpp", "csharp", "scala", "dart", "objective-c"].map((l) => [l, cLike])),
  ...Object.fromEntries(["django-html", "jinja-html", "jinja"].map((l) => [l, templateTags])),
};

export interface SurroundSelection {
  /** The text covers whole lines (or is the statement / line at a caret). */
  lines: boolean;
  /** The text is a non-empty part of a single line. */
  inline: boolean;
  /** The text's first line is indented, so it is likely inside a block. */
  indented?: boolean;
}

export function surroundersFor(language: string, sel: SurroundSelection): Surrounder[] {
  const all = BY_LANGUAGE[language] ?? [];
  const statements =
    sel.lines || !sel.inline ? all.filter((s) => s.kind === "statement" && !(s.topLevel && sel.indented)) : [];
  const expressions = sel.inline ? all.filter((s) => s.kind === "expression") : [];
  return [...statements, ...expressions];
}

/** One entry of the Surround With popup. */
export interface SurroundEntry {
  kind: "surrounder" | "template";
  id: string;
  mnemonic: string | null;
  /** For templates: the abbreviation character the mnemonic underlines. */
  mnemonicIndex: number | null;
}

/**
 * IDEA's mnemonics: surrounders get 1–9, 0, then A–Z in order; each template
 * the first character of its abbreviation not taken yet (none if all are).
 */
export function surroundEntries(
  surrounders: readonly Surrounder[],
  templates: readonly LiveTemplate[],
): SurroundEntry[] {
  const used = new Set<string>();
  const out: SurroundEntry[] = surrounders.map((s, i) => {
    const mnemonic = i < 9 ? String(i + 1) : i === 9 ? "0" : String.fromCharCode(65 + i - 10);
    used.add(mnemonic.toUpperCase());
    return { kind: "surrounder", id: s.id, mnemonic, mnemonicIndex: null };
  });
  for (const t of templates) {
    let index: number | null = null;
    for (let i = 0; i < t.abbrev.length; i++) {
      const c = t.abbrev[i]!.toUpperCase();
      if (!used.has(c)) {
        used.add(c);
        index = i;
        break;
      }
    }
    out.push({ kind: "template", id: t.id, mnemonic: index === null ? null : t.abbrev[index]!, mnemonicIndex: index });
  }
  return out;
}
