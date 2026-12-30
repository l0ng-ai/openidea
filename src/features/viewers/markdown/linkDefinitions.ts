import { markdownLanguage } from "@codemirror/lang-markdown";
import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { walkTokens, type Tokens } from "marked";
import { frontMatter, markdownTokens } from "./render";

/** A `[label]: address` that no link uses, or that repeats an earlier one, or a link's label without a definition. */
export interface LinkDefinitionProblem {
  kind: "unused" | "duplicate" | "unresolved";
  /** The label, without its brackets. */
  from: number;
  to: number;
}

/** What the preview compares: spaces around a label count. */
const normalized = (label: string) => label.replace(/\s+/g, " ").toLowerCase();

interface Labels {
  /** Those the preview knows a definition of. */
  defined: Set<string>;
  /** Those its links and images refer to. */
  linked: Set<string>;
  /** `linked`, and what stands in brackets in math. */
  referenced: Set<string>;
}

function labelsOf(text: string): Labels {
  const defined = new Set<string>();
  const referenced = new Set<string>();
  const linked = new Set<string>();
  const tokens = Array.from(markdownTokens(text), ({ token }) => token);
  walkTokens(tokens, (token) => {
    if (token.type === "def") defined.add((token as Tokens.Def).tag);
    const { type, raw } = token;
    // Elsewhere `\[[label]\]` is a link in literal brackets, not math.
    if (type === "inlineMath" || type === "blockMath")
      for (const [, label] of raw.matchAll(/\[((?:\\[^]|[^\\[\]])+)\]/g)) referenced.add(normalized(label!).trim());
    // `[text][label]`, `[label][]` or `[label]`: a link with an address ends in `)`, a bare URL has no brackets.
    if ((type !== "link" && type !== "image") || !/^!?\[/.test(raw) || !raw.endsWith("]")) return;
    const end = raw.length - (raw.endsWith("[]") && !raw.endsWith("\\[]") ? 3 : 1);
    let open = end;
    do open = raw.lastIndexOf("[", open - 1);
    while (raw[open - 1] === "\\");
    // GitHub, unlike the preview, ignores spaces around a label.
    const label = normalized(raw.slice(open + 1, end)).trim();
    referenced.add(label);
    linked.add(label);
  });
  return { defined, linked, referenced };
}

/** The preview's parser takes seconds on a paragraph, heading or table cell with many thousands of brackets. */
const MAX_BRACKETS = 1000;

/** The label an image or a `[text][label]` link refers to, without its brackets. A lone `[label]` may be plain text. */
function explicitLabel(node: SyntaxNode, text: string): { from: number; to: number } | null {
  const [open, close, inline] = node.getChildren("LinkMark");
  // `[a][b][c]` and `[a][b](c)` are a link after the text `[a]` when `b` has no definition.
  if (!open || !close || inline || /[[(]/.test(text.charAt(node.to))) return null;
  const label = node.getChild("LinkLabel");
  if (label && label.to - label.from > 2) return { from: label.from + 1, to: label.to - 1 };
  return node.name === "Image" ? { from: open.to, to: close.from } : null;
}

export function linkDefinitionProblems(doc: Text): LinkDefinitionProblem[] {
  const text = doc.toString();
  const start = doc.line(Math.min((frontMatter(text)?.lines ?? 0) + 1, doc.lines)).from;
  const body = text.slice(start);
  const problems: LinkDefinitionProblem[] = [];
  const seen = new Set<string>();
  /** Labels of links and images, by their place in `body`. */
  const uses: { from: number; to: number; label: string }[] = [];
  let tooLong = false;
  let labels: Labels | undefined;
  markdownLanguage.parser.parse(body).iterate({
    enter: ({ name, node }) => {
      if (/^(?:Paragraph|TableCell|(?:ATX|Setext)Heading\d)$/.test(name))
        tooLong ||= body.slice(node.from, node.to).split("[").length > MAX_BRACKETS;
      if (name === "Link" || name === "Image") {
        const span = explicitLabel(node, body);
        // In a quote the label's next line starts with `>`, in a table a pipe has a backslash.
        const label =
          span &&
          normalized(
            body
              .slice(span.from, span.to)
              .replace(/\n[\s>]*/g, " ")
              .replace(/\\\|/g, "|"),
          );
        // `[text][^1]` is text before a footnote.
        if (span && label && /^(?!\s*(?:\^|$))(?:\\[^]|[^\\[\]])+$/.test(label)) uses.push({ ...span, label });
        // The description of an image is plain text.
        return name === "Link";
      }
      if (name !== "LinkReference") return;
      const [bracketed, address] = [node.getChild("LinkLabel"), node.getChild("URL")];
      if (!bracketed || !address) return false;
      const from = start + bracketed.from + 1;
      const to = start + bracketed.to - 1;
      const label = normalized(text.slice(from, to));
      // `[^1]: …` is a footnote, `[//]: # (…)` and `[comment]: <> (…)` are comments.
      if (!label.trim() || label.startsWith("^")) return false;
      // The preview takes a no-break space before the address as text.
      if (/^(?:#$|<>$|\s)/.test(text.slice(start + address.from, start + address.to))) return false;
      labels ??= labelsOf(text);
      // To the preview, lines that follow text are text too.
      if (!labels.defined.has(label)) return false;
      if (seen.has(label)) problems.push({ kind: "duplicate", from, to });
      else if (!labels.referenced.has(label.trim())) problems.push({ kind: "unused", from, to });
      seen.add(label);
      return false;
    },
  });
  if (!uses.length || tooLong) return problems;
  labels ??= labelsOf(text);
  const known = new Set(Array.from(labels.defined, (label) => label.trim()));
  const missing = uses.filter(({ label }) => !known.has(label.trim())).sort((a, b) => a.from - b.from);
  if (!missing.length) return problems;
  // Math and the like is not a link to the preview even with a definition: give each label one of its own.
  const probe = (i: number) => `unresolved label ${i}`;
  let probed = missing.map((_, i) => `[${probe(i)}]: #\n`).join("") + "\n";
  let end = 0;
  missing.forEach(({ from, to }, i) => {
    probed += body.slice(end, from) + probe(i);
    end = to;
  });
  const { linked } = labelsOf(probed + body.slice(end));
  missing.forEach(({ from, to }, i) => {
    if (linked.has(probe(i))) problems.push({ kind: "unresolved", from: start + from, to: start + to });
  });
  return problems;
}
