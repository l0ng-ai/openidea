import { markdownLanguage } from "@codemirror/lang-markdown";
import type { Text } from "@codemirror/state";
import { walkTokens, type Tokens } from "marked";
import { frontMatter, markdownTokens } from "./render";

/** A `[label]: address` that no link uses, or that repeats an earlier one. */
export interface LinkDefinitionProblem {
  kind: "unused" | "duplicate";
  /** The label, without its brackets. */
  from: number;
  to: number;
}

/** What the preview compares: spaces around a label count. */
const normalized = (label: string) => label.replace(/\s+/g, " ").toLowerCase();

/** The labels the preview knows a definition of, and those its links and images refer to. */
function labelsOf(text: string): { defined: Set<string>; referenced: Set<string> } {
  const defined = new Set<string>();
  const referenced = new Set<string>();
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
    referenced.add(normalized(raw.slice(open + 1, end)).trim());
  });
  return { defined, referenced };
}

export function linkDefinitionProblems(doc: Text): LinkDefinitionProblem[] {
  const text = doc.toString();
  const start = doc.line(Math.min((frontMatter(text)?.lines ?? 0) + 1, doc.lines)).from;
  const problems: LinkDefinitionProblem[] = [];
  const seen = new Set<string>();
  let labels: ReturnType<typeof labelsOf> | undefined;
  markdownLanguage.parser.parse(text.slice(start)).iterate({
    enter: ({ name, node }) => {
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
  return problems;
}
