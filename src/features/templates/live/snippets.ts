/** Numbered snippet placeholders and VS Code variables translated into the existing linked live-template fields. */
import { parseSnippet, type SnippetNode } from "@/editor/lsp/snippet";
import type { ContributedSnippet } from "@/workbench/contributions";
import type { LiveTemplate, TemplateVariable } from "./model";

/** VS Code's snippet variables as template expressions; other names after a `$` are text. */
const VARIABLES = new Map([
  // Snippets don't wrap the selection.
  ["TM_SELECTED_TEXT", ""],
  ["TM_FILENAME", "fileName()"],
  ["TM_FILENAME_BASE", "fileNameWithoutExtension()"],
  ["TM_FILEPATH", "filePath()"],
  ["TM_DIRECTORY", 'regularExpression(filePath(), "(^|/)[^/]*$", "")'],
  ["CLIPBOARD", "clipboard()"],
  ["CURRENT_YEAR", 'date("yyyy")'],
  ["CURRENT_YEAR_SHORT", 'date("yy")'],
  ["CURRENT_MONTH", 'date("MM")'],
  ["CURRENT_MONTH_NAME", 'date("MMMM")'],
  ["CURRENT_MONTH_NAME_SHORT", 'date("MMM")'],
  ["CURRENT_DATE", 'date("dd")'],
  ["CURRENT_DAY_NAME", 'date("EEEE")'],
  ["CURRENT_DAY_NAME_SHORT", 'date("EEE")'],
  ["CURRENT_HOUR", 'date("HH")'],
  ["CURRENT_MINUTE", 'date("mm")'],
  ["CURRENT_SECOND", 'date("ss")'],
]);

/** Literal text, or a variable with what replaces it when it is empty. */
type Part = string | { expression: string; fallback: Part[] };

/** A string literal of the template expression language, which has no `\n` or `\t`. */
const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;

/** The default of each placeholder: the first one given, also inside another placeholder. */
function placeholderDefaults(nodes: SnippetNode[], out = new Map<number, SnippetNode[]>()) {
  for (const node of nodes) {
    if (node.t === "text") continue;
    if (node.t === "var") {
      placeholderDefaults(node.children ?? [], out);
      continue;
    }
    const value: SnippetNode[] | null = node.t === "choice" ? [{ t: "text", v: node.options[0] ?? "" }] : node.children;
    if (!value) continue;
    if (!out.has(node.n)) out.set(node.n, value);
    placeholderDefaults(value, out);
  }
  return out;
}

/** The expression that gives `parts` as one text. */
function expressionOf(parts: Part[]): string {
  const values = parts.map((p) => {
    if (typeof p === "string") return quote(p);
    return p.fallback.length ? `firstNonEmpty(${p.expression}, ${expressionOf(p.fallback)})` : p.expression;
  });
  return values.length === 1 ? values[0]! : `concat(${values.join(", ")})`;
}

/** A variable that is always empty gives way to its default, whose placeholders stay fields. */
const withoutEmpty = (nodes: SnippetNode[]): SnippetNode[] =>
  nodes.flatMap((n) => (n.t === "var" && !VARIABLES.get(n.name) ? withoutEmpty(n.children ?? []) : [n]));

export function snippetTemplates(s: ContributedSnippet): LiveTemplate[] {
  const nodes = withoutEmpty(parseSnippet(s.body, VARIABLES));
  const defaults = placeholderDefaults(nodes);
  /** Bounds defaults that repeat each other, which grow exponentially. */
  let left = 1_000_000;
  /** Fields cannot nest, so a placeholder inside a default contributes its text. */
  const partsOf = (children: SnippetNode[], within: number[]): Part[] => {
    const parts: Part[] = [];
    const add = (part: Part) => {
      const last = parts.at(-1);
      if (typeof part === "string" && typeof last === "string") parts[parts.length - 1] = last + part;
      else if (part) parts.push(part);
    };
    for (const c of children) {
      if (left <= 0) break;
      if (c.t === "text") {
        left -= c.v.length + 1;
        add(c.v);
      } else if (c.t === "var") {
        left--;
        const fallback = partsOf(c.children ?? [], within);
        const expression = VARIABLES.get(c.name);
        if (expression) add({ expression, fallback });
        else fallback.forEach(add);
      } else {
        left--;
        defaultOf(c.n, within).forEach(add);
      }
    }
    return parts;
  };
  const defaultOf = (n: number, within: number[] = []): Part[] =>
    within.includes(n) || within.length > 20 ? [] : partsOf(defaults.get(n) ?? [], [...within, n]);

  const fields = new Map<number, TemplateVariable>();
  /** Variables outside the fields, by what they insert. */
  const inserted = new Map<string, TemplateVariable>();
  let body = "";
  for (const node of nodes) {
    if (node.t === "text") {
      body += node.v.replaceAll("$", "$$$$");
      continue;
    }
    if (node.t === "var") {
      const expression = expressionOf(partsOf([node], []));
      const name =
        inserted.get(expression)?.name ?? (node.children?.length ? `${node.name}_${inserted.size}` : node.name);
      inserted.set(expression, { name, expression, skipIfDefined: true, verbatim: true });
      body += `$${name}$`;
      continue;
    }
    const value = defaultOf(node.n);
    if (node.n === 0 && !value.length) {
      body += "$END$";
      continue;
    }
    const name = `P${node.n}`;
    body += `$${name}$`;
    // A field holds one line: longer text follows it.
    const text = value.length === 1 && typeof value[0] === "string" ? value[0] : "";
    const multiline = /[\r\n]/.test(text);
    if (multiline) body += text.replaceAll("$", "$$$$");
    // The caret stays there, not after the whole snippet.
    if (node.n === 0) body += "$END$";
    if (value.some((p) => typeof p !== "string"))
      fields.set(node.n, { name, expression: expressionOf(value), verbatim: true });
    else fields.set(node.n, { name, defaultValue: text && !multiline ? quote(text) : undefined });
  }
  return s.prefixes.map((abbrev, i) => ({
    id: `${s.id}:${i}`,
    group: s.pluginName,
    pluginOrigin: s.pluginName,
    abbrev,
    description: s.description,
    body,
    contexts: [s.language],
    scope: "any",
    // `${0:text}` is the last field.
    variables: [
      ...[...fields].sort(([a], [b]) => (a || Infinity) - (b || Infinity)).map(([, v]) => v),
      ...inserted.values(),
    ],
  }));
}
