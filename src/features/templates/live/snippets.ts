/** Numbered snippet placeholders translated into the existing linked live-template fields. */
import { parseSnippet, type SnippetNode } from "@/editor/lsp/snippet";
import type { ContributedSnippet } from "@/workbench/contributions";
import type { LiveTemplate, TemplateVariable } from "./model";

/** A string literal of the template expression language, which has no `\n` or `\t`. */
const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;

/** The default of each placeholder: the first one given, also inside another placeholder. */
function placeholderDefaults(nodes: SnippetNode[], out = new Map<number, SnippetNode[]>()) {
  for (const node of nodes) {
    if (node.t !== "tab" && node.t !== "choice") continue;
    const value: SnippetNode[] | null = node.t === "choice" ? [{ t: "text", v: node.options[0] ?? "" }] : node.children;
    if (!value) continue;
    if (!out.has(node.n)) out.set(node.n, value);
    placeholderDefaults(value, out);
  }
  return out;
}

export function snippetTemplates(s: ContributedSnippet): LiveTemplate[] {
  const nodes = parseSnippet(s.body, { variables: false });
  const defaults = placeholderDefaults(nodes);
  /** Bounds defaults that repeat each other, which grow exponentially. */
  let left = 1_000_000;
  /** Fields cannot nest, so a placeholder inside a default contributes its text. */
  const defaultText = (n: number, within: number[] = []): string => {
    if (within.includes(n) || within.length > 20 || left <= 0) return "";
    let text = "";
    for (const c of defaults.get(n) ?? []) {
      if (c.t === "var") continue;
      const part = c.t === "text" ? c.v : defaultText(c.n, [...within, n]);
      left -= part.length + 1;
      text += part;
    }
    return text;
  };

  const variables = new Map<number, TemplateVariable>();
  let body = "";
  for (const node of nodes) {
    if (node.t === "var") continue;
    if (node.t === "text") {
      body += node.v.replaceAll("$", "$$$$");
      continue;
    }
    const value = defaultText(node.n);
    if (node.n === 0 && !value) {
      body += "$END$";
      continue;
    }
    const name = `P${node.n}`;
    body += `$${name}$`;
    // A field holds one line: longer text follows it.
    const multiline = /[\r\n]/.test(value);
    if (multiline) body += value.replaceAll("$", "$$$$");
    // The caret stays there, not after the whole snippet.
    if (node.n === 0) body += "$END$";
    variables.set(node.n, { name, defaultValue: value && !multiline ? quote(value) : undefined });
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
    variables: [...variables].sort(([a], [b]) => (a || Infinity) - (b || Infinity)).map(([, v]) => v),
  }));
}
