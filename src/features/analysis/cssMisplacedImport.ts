/**
 * JetBrains' "Misplaced @import" inspection (`CssInvalidImport`): an `@import` after other rules, which
 * browsers ignore without a word. Alt+Enter moves it up to where it works. Only CSS is checked: Sass
 * and Less take `@import` anywhere.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { tx } from "@/platform/i18n";
import { CSS_MISPLACED_IMPORT_INSPECTION, CSS_MISPLACED_IMPORT_PRODUCER } from "@/platform/inspections";
import { iterateStyles, MAX_LENGTH, removeStatement, styleInspection } from "./styleInspection";

/** The at-rules with a block that browsers know. After one they don't, such as `@tailwind`, `@import` still works. */
const KNOWN_AT_RULE =
  /^(?:container|counter-style|font-(?:face|feature-values|palette-values)|function|(?:-webkit-)?keyframes|layer|media|page|position-try|property|scope|starting-style|supports|view-transition)$/;

/** Comments, strings, addresses and escapes, whose brackets and semicolons don't count, then anything else. */
const TOKEN =
  /\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|url\(\s*(?!["'\s])[^)]*\)?|\\[^]|[^\s;{}()[\]"'\\/u]+|\s+|[^]/gi;

/** Placeholders and conditions of a template, or front matter, which has to stay first. */
const TEMPLATE = /^---|\{[{%]|<[?%]/;

/** Tailwind replaces every `@import` of a style sheet, wherever it is. */
const TAILWIND = /^(?:url\(\s*)?["']?tailwindcss\b/i;

interface Range {
  from: number;
  to: number;
}

export interface MisplacedImportFinding extends Range {
  /** Where the imports of its style sheet belong: after `after`, or before `before` when nothing has to come first. */
  after: number | null;
  before: number;
  /** All the misplaced imports of the style sheet. */
  imports: Range[];
  /** Whether moving them changes nothing else. */
  canMove: boolean;
}

interface Statement extends Range {
  /** The lowercase name of an at-rule, "" for other rules. */
  name: string;
  /** The text up to the block or the semicolon, without the name and comments. */
  prelude: string;
  block: boolean;
}

/** The top-level rules of a style sheet, split as browsers do. An unfinished one at the end is left out. */
function* statements(text: string): Generator<Statement> {
  let from = -1;
  let depth = 0;
  let block = false;
  let prelude = "";
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (token.startsWith("/*") || (from < 0 && !token.trim())) continue;
    if (from < 0) {
      from = index;
      block = false;
      prelude = "";
    }
    if (token === "{" && !depth) block = true;
    if (/^[{([]$/.test(token)) depth++;
    else if (/^[})\]]$/.test(token) && depth) depth--;
    const ends = !depth && (block ? token === "}" : token === ";" && prelude.startsWith("@"));
    if (!block && !ends) prelude += token;
    if (!ends) continue;
    const [head = "", name = ""] = /^@([\w-]+)\s*/.exec(prelude) ?? [];
    yield { from, to: index + 1, name: name.toLowerCase(), prelude: prelude.slice(head.length).trim(), block };
    from = -1;
  }
}

/** Whether `rule` is one that browsers keep, so that they ignore an `@import` after it. */
function isRule({ name, prelude, block }: Statement): boolean {
  if (name) return name === "namespace" ? !block : block && KNOWN_AT_RULE.test(name);
  // Not a selector: nothing before `{{ placeholder }}` of a template, or a stray `;` that spoils what follows it.
  return !!prelude && !/[@;}]/.test(prelude.replace(/"[^"]*"|'[^']*'/g, ""));
}

/** Whether `sheet` is the content of a `<style>` in another language, such as `<style lang="scss">`. */
function isPreprocessed(state: EditorState, sheet: SyntaxNode): boolean {
  const tag = sheet.parent?.getChild("OpenTag");
  const [, language] = (tag && /\slang\s*=\s*["']?([\w-]+)/i.exec(state.sliceDoc(tag.from, tag.to))) ?? [];
  return !!language && !/^(?:css|postcss)$/i.test(language);
}

function misplacedIn(text: string, start: number): MisplacedImportFinding[] {
  const imports: Range[] = [];
  let after: number | null = null;
  let imported = false;
  let blocked = false;
  for (const statement of statements(text)) {
    const { name, prelude, block } = statement;
    if (name === "layer" && !block && !prelude) continue;
    const range = { from: start + statement.from, to: start + statement.to };
    // Only Tailwind reads `@reference`.
    if (name === "reference") return [];
    if (name === "import") {
      if (TAILWIND.test(prelude)) return [];
      if (block || !/^(?:["']|url\()/i.test(prelude)) continue;
      if (blocked) imports.push(range);
      else {
        after = range.to;
        imported = true;
      }
    } else if ((name === "charset" || name === "layer") && !block && !imported && !blocked) {
      // `@layer a;` may come before the imports, not between them.
      after = range.to;
    } else blocked ||= name === "layer" || isRule(statement);
  }
  const before = start + text.search(/\S|$/);
  // Moved above an `@layer`, an import could change the order of the layers.
  const passed = text.slice((after ?? start) - start, (imports.at(-1)?.from ?? start) - start);
  const canMove = !TEMPLATE.test(text) && !/@layer\b/i.test(passed);
  return imports.map((range) => ({ ...range, after, before, imports, canMove }));
}

/** The `@import` rules that browsers ignore in the CSS of `state`, in source order. */
export function misplacedImportFindings(state: EditorState, language: string): MisplacedImportFinding[] {
  if (state.doc.length > MAX_LENGTH || /^(?:scss|sass|less)$/.test(language)) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const findings: MisplacedImportFinding[] = [];
  iterateStyles(tree, ({ name, node }) => {
    if (name === "StyleSheet" && !isPreprocessed(state, node)) {
      findings.push(...misplacedIn(state.sliceDoc(node.from, node.to), node.from));
    }
  });
  return findings;
}

/** Moves all of them, since the first one alone could end up after the others. */
function moveToTop(state: EditorState, { after, before, imports }: MisplacedImportFinding): ChangeSpec {
  const { doc } = state;
  const line = doc.lineAt(after ?? before);
  const indent = /^[^\S\n]*/.exec(line.text)![0];
  const texts = imports.map(({ from, to }) => state.sliceDoc(from, to));
  let insert: ChangeSpec;
  if (after === null) insert = { from: before, insert: texts.map((text) => `${text}\n${indent}`).join("") };
  else {
    // A comment at the end of the line belongs to what is before it.
    const comment = /^[^\S\n]*\/\*(?:(?!\*\/).)*\*\/(?=\s*$)/.exec(doc.sliceString(after, line.to));
    insert = { from: after + (comment?.[0].length ?? 0), insert: texts.map((text) => `\n${indent}${text}`).join("") };
  }
  return [insert, ...imports.map((range) => removeStatement(state, range))];
}

/** Reports `@import` rules without effect as local diagnostics, with a quick fix that moves them up. */
export const cssMisplacedImportExtension = styleInspection<MisplacedImportFinding>({
  id: CSS_MISPLACED_IMPORT_INSPECTION,
  producer: CSS_MISPLACED_IMPORT_PRODUCER,
  find: misplacedImportFindings,
  message: () => tx`Misplaced '@import': browsers ignore it after other rules`,
  quickFix: {
    id: "css.misplacedImport",
    label: () => tx`Move '@import' to the top`,
    canFix: ({ canMove }) => canMove,
    changes: moveToTop,
  },
});
