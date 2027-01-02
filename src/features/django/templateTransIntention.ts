/**
 * Django template "Wrap with 'trans' tag" intention (PyCharm's `WrapTransTagIntention`): wraps
 * the selected template text in `{% trans "…" %}` or `{% blocktrans %}…{% endblocktrans %}` and
 * adds `{% load i18n %}` when the template has no top-level i18n load. Without a project index
 * the choice is syntactic, approximating PyCharm's PSI element count:
 * - a selection inside a single text run on one line (an already quoted string is kept, plain
 *   text gets double quotes) becomes `{% trans "…" %}`;
 * - a selection spanning several template nodes (text with one or more `{{ … }}` variables, or
 *   several runs) or several lines becomes `{% blocktrans %}…{% endblocktrans %}`, because a
 *   Django tag cannot span lines and text mixed with variables is what `blocktrans` is for.
 * `blocktrans` only looks up plain names, so other expressions are bound to one in its `with`.
 * Surrounding whitespace is left outside the wrapped range (PyCharm skips one trailing
 * whitespace element; OpenIDEA trims both ends so indentation and trailing newlines stay put).
 * Selections cut into a template tag, variable, comment, `comment`/`verbatim`/`blocktrans` block
 * or HTML tag markup are rejected, as are selections containing a Django tag (`{% … %}`).
 */
import type { Extension, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { intentionProviders, type ContributedIntention, type EditorDocContext } from "@/editor/api";
import { djangoLanguage } from "@/editor/core/cm/django";
import { tx } from "@/platform/i18n";
import { matchesLibrary } from "./templatetags";
import { loadInsertion } from "./templateLoadInspections";
import { parseTemplateUsage, type TemplateUsage } from "./templateUsage";

/** Template-layer `{% … %}` nodes; any intersection with the selection rejects it. */
const TEMPLATE_TAG_NODES = new Set(["Tag", "OpenTag", "MidTag", "EndTag", "CommentTag", "VerbatimTag"]);
/** HTML nodes whose text is the markup of a tag rather than its content. */
const HTML_TAG_NODES = new Set([
  "OpenTag",
  "CloseTag",
  "SelfClosingTag",
  "MismatchedCloseTag",
  "IncompleteTag",
  "IncompleteCloseTag",
]);
const WHITESPACE = /\s/;
/** What Django takes for a variable; over several lines it is text. */
const VARIABLE = /\{\{(.*?)\}\}/g;
/** A variable without attributes or filters. */
const PLAIN_NAME = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const LINE_BREAK = /[\r\n]/;

export interface TransWrapEdit {
  /** The trimmed selection replaced by `insert`. */
  from: number;
  to: number;
  insert: string;
  /** The `{% load i18n %}` insertion, or null when the template already loads i18n at top level. */
  load: { from: number; insert: string } | null;
}

/**
 * `value` as a template string: itself when quoted already, null when a string in a tag can't hold it
 * as it is written: both kinds of quotes, a backslash (an escape there) or the `%}` that ends the tag.
 */
function stringLiteral(value: string): string | null {
  if (value.includes("\\") || value.includes("%}")) return null;
  const quote = value.charAt(0);
  if (value.length > 1 && /["']/.test(quote) && value.indexOf(quote, 1) === value.length - 1) return value;
  if (!value.includes('"')) return `"${value}"`;
  return value.includes("'") ? null : `'${value}'`;
}

function isBlockTransElement(text: string, node: SyntaxNode): boolean {
  if (node.name !== "Element") return false;
  const open = node.firstChild;
  if (!open || open.name !== "OpenTag") return false;
  const name = open.getChild("TagName");
  const tag = name ? text.slice(name.from, name.to) : "";
  return tag === "blocktrans" || tag === "blocktranslate";
}

/** The expression between `{{` and `}}` without the spaces around it and its `|`, which would split a tag's argument. */
const expressionOf = (inside: string) =>
  inside.trim().replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\s*\|\s*/g, (_, string?: string) => string ?? "|");

/**
 * `selected` in `blocktrans` tags. Inside them Django looks `{{ … }}` up as one name, so `{{ user.name }}` and
 * `{{ name|upper }}` would render as nothing: these are bound to a name in the opening tag. Null for an
 * expression that a tag can't hold.
 */
function blockTrans(selected: string): string | null {
  const expressions = Array.from(selected.matchAll(VARIABLE), (match) => expressionOf(match[1]!));
  if (expressions.some((expression) => !expression || expression.includes("%}"))) return null;
  const taken = new Set(expressions.filter((expression) => PLAIN_NAME.test(expression)));
  const bound = new Map<string, string>();
  for (const expression of expressions) {
    if (PLAIN_NAME.test(expression) || bound.has(expression)) continue;
    // The last attribute: `name` for `user.name|upper`, `items` for `items.0`.
    const base = /^[\w.]*?([A-Za-z]\w*)(?:\.\d+)*(?:\||$)/.exec(expression)?.[1] ?? "value";
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}${n}`;
    taken.add(name);
    bound.set(expression, name);
  }
  const body = selected.replace(VARIABLE, (variable, inside: string) => {
    const name = bound.get(expressionOf(inside));
    return name ? `{{ ${name} }}` : variable;
  });
  const bindings = Array.from(bound, ([expression, name]) => ` ${name}=${expression}`).join("");
  return `{% blocktrans${bindings && ` with${bindings}`} %}${body}{% endblocktrans %}`;
}

interface ContentKind {
  kind: "text" | "interpolation";
}

/**
 * The content nodes of the template layer that the selection `from`..`to` covers, or null when
 * the selection cuts into a template construct or reaches into a raw comment, verbatim or
 * blocktrans region. A `{{ … }}` is allowed only when the selection covers it completely; a
 * selection that is just one variable is rejected rather than wrapped as a variable message.
 */
function selectionContent(text: string, tree: Tree, from: number, to: number): ContentKind[] | null {
  const content: ContentKind[] = [];
  let invalid = false;
  const visit = (node: SyntaxNode) => {
    if (invalid || node.to <= from || node.from >= to) return;
    if (node.name === "CommentElement" || node.name === "VerbatimElement" || isBlockTransElement(text, node)) {
      invalid = true;
      return;
    }
    if (TEMPLATE_TAG_NODES.has(node.name) || node.name === "Comment") {
      invalid = true;
      return;
    }
    if (node.name === "Interpolation") {
      if (from <= node.from && node.to <= to) content.push({ kind: "interpolation" });
      else invalid = true;
      return;
    }
    if (node.name === "Text") {
      content.push({ kind: "text" });
      return;
    }
    for (let child = node.firstChild; child && !invalid; child = child.nextSibling) visit(child);
  };
  visit(tree.topNode);
  if (invalid || !content.length) return null;
  if (content.length === 1 && content[0]?.kind === "interpolation") return null;
  return content;
}

/** Whether `pos` resolves to an HTML tag's markup (tag name, brackets, attributes) rather than text. */
function insideHtmlTagMarkup(tree: Tree, pos: number): boolean {
  const inner = tree.resolveInner(pos, 1);
  let html = false;
  for (let node: SyntaxNode | null = inner; node; node = node.parent) {
    if (node.name === "Document") {
      html = true;
      break;
    }
    if (node.name === "Template") break;
  }
  if (!html) return false;
  for (let node: SyntaxNode | null = inner; node && node.name !== "Document"; node = node.parent) {
    if (HTML_TAG_NODES.has(node.name)) return true;
  }
  return false;
}

/** Whether a top-level `{% load %}` before `pos` loads `tag` of the `i18n` library, whole, selective or dotted. */
function loadsI18nTag(text: string, tree: Tree, usage: TemplateUsage, tag: string, pos: number): boolean {
  const topLevel = new Set<string>();
  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Tag") continue;
    const name = child.getChild("TagName");
    if (name && text.slice(name.from, name.to) === "load") topLevel.add(`${child.from}:${child.to}`);
  }
  return usage.events.some((event) => {
    if (event.kind !== "load" || event.to > pos || !topLevel.has(`${event.from}:${event.to}`)) return false;
    if (event.library !== null) return matchesLibrary(event.library, "i18n") && event.tokens.includes(tag);
    return event.tokens.some((token) => matchesLibrary(token, "i18n"));
  });
}

/**
 * The edit wrapping the selection `from`..`to` of a Django template in translation tags, or null
 * when the selection can't be wrapped. `eol` is the document's line break, used by the load
 * insertion.
 */
export function wrapTransEdit(doc: Text, eol: string, from: number, to: number): TransWrapEdit | null {
  if (from < 0 || to > doc.length || from >= to) return null;
  const text = doc.toString();
  let start = from;
  let end = to;
  while (start < end && WHITESPACE.test(text.charAt(start))) start++;
  while (end > start && WHITESPACE.test(text.charAt(end - 1))) end--;
  if (start >= end) return null;

  const tree = djangoLanguage.parser.parse(text);
  if (insideHtmlTagMarkup(tree, start) || insideHtmlTagMarkup(tree, end - 1)) return null;
  const content = selectionContent(text, tree, start, end);
  if (!content) return null;

  const selected = text.slice(start, end);
  const only = content.length === 1 ? content[0] : null;
  const literal = only?.kind === "text" && !LINE_BREAK.test(selected) ? stringLiteral(selected) : null;
  const insert = literal ? `{% trans ${literal} %}` : blockTrans(selected);
  if (!insert) return null;

  const usage = parseTemplateUsage(text);
  const load = loadsI18nTag(text, tree, usage, literal ? "trans" : "blocktrans", start)
    ? null
    : loadInsertion(doc, eol, "i18n");
  return { from: start, to: end, insert, load };
}

/** Document changes for an edit, keeping the load insertion before the wrapped text at the same offset. */
function transChanges(edit: TransWrapEdit): Array<{ from: number; to: number; insert: string }> {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let insert = edit.insert;
  if (edit.load && edit.load.from < edit.from) {
    changes.push({ from: edit.load.from, to: edit.load.from, insert: edit.load.insert });
  } else if (edit.load && edit.load.from === edit.from) {
    insert = edit.load.insert + insert;
  }
  changes.push({ from: edit.from, to: edit.to, insert });
  if (edit.load && edit.load.from > edit.from) {
    changes.push({ from: edit.load.from, to: edit.load.from, insert: edit.load.insert });
  }
  return changes;
}

export function templateTransIntentionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual || ctx.readOnly || ctx.large) return [];
  return intentionProviders.of((view) => {
    if (view.state.readOnly) return [];
    const state = view.state;
    const selection = state.selection.main;
    if (selection.empty) return [];
    const doc = state.doc;
    const edit = wrapTransEdit(doc, state.lineBreak, selection.from, selection.to);
    if (!edit) return [];
    const intention: ContributedIntention = {
      id: `django.wrapTrans:${selection.from}:${selection.to}`,
      label: tx`Wrap with 'trans' tag`,
      run: () => {
        // The document or selection may have changed while the popup was open.
        if (view.state.readOnly || view.state.doc !== doc || !view.state.selection.main.eq(selection)) return;
        const current = view.state;
        const fresh = wrapTransEdit(current.doc, current.lineBreak, selection.from, selection.to);
        if (!fresh) return;
        view.dispatch({ changes: transChanges(fresh), userEvent: "input" });
      },
    };
    return [intention];
  });
}
