/**
 * Django template usage: `{% load %}` tags, custom tag uses, filter uses and the `{% extends %}`
 * tag, read from the template parser's tree in document order. Built-in tags are left out of
 * tag events (block tags of bundled libraries, such as `blocktrans` and `cache`, are not
 * built-ins and are included); built-in filters are included in filter events and left to the
 * inspection to skip.
 */
import type { SyntaxNode, Tree } from "@lezer/common";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";

const IDENTIFIER = /^[A-Za-z_]\w*$/;
const QUALIFIED = /^[A-Za-z_]\w*(?:\.\w+)*$/;

/** Django's built-in tags (`defaulttags`, `loader_tags` and the newer releases). */
export const DJANGO_BUILTIN_TAGS: ReadonlySet<string> = new Set([
  "autoescape",
  "block",
  "comment",
  "csp_nonce_attr",
  "csrf_token",
  "cycle",
  "debug",
  "extends",
  "filter",
  "firstof",
  "for",
  "if",
  "ifchanged",
  "include",
  "load",
  "lorem",
  "now",
  "partial",
  "partialdef",
  "querystring",
  "regroup",
  "resetcycle",
  "spaceless",
  "templatetag",
  "url",
  "verbatim",
  "widthratio",
  "with",
]);

/** Django's built-in filters (`defaultfilters`). */
export const DJANGO_BUILTIN_FILTERS: ReadonlySet<string> = new Set([
  "add",
  "addslashes",
  "capfirst",
  "center",
  "cut",
  "date",
  "default",
  "default_if_none",
  "dictsort",
  "dictsortreversed",
  "divisibleby",
  "escape",
  "escapejs",
  "escapeseq",
  "filesizeformat",
  "first",
  "floatformat",
  "force_escape",
  "get_digit",
  "iriencode",
  "join",
  "json_script",
  "last",
  "length",
  "length_is",
  "linebreaks",
  "linebreaksbr",
  "linenumbers",
  "ljust",
  "lower",
  "make_list",
  "phone2numeric",
  "pluralize",
  "pprint",
  "random",
  "rjust",
  "safe",
  "safeseq",
  "slice",
  "slugify",
  "stringformat",
  "striptags",
  "time",
  "timesince",
  "timeuntil",
  "title",
  "truncatechars",
  "truncatechars_html",
  "truncatewords",
  "truncatewords_html",
  "unordered_list",
  "upper",
  "urlencode",
  "urlize",
  "urlizetrunc",
  "wordcount",
  "wordwrap",
  "yesno",
]);

export interface TemplateLoadUsage {
  kind: "load";
  /** Names before `from` when loading selectively, else the whole libraries loaded. */
  tokens: string[];
  /** The library after `from`, or null when loading whole libraries. */
  library: string | null;
  /** Offsets of the whole `{% load %}` tag. */
  from: number;
  to: number;
}

export interface TemplateNameUsage {
  kind: "tag" | "filter";
  name: string;
  /** Offsets of the name in the template. */
  from: number;
  to: number;
}

export type TemplateUsageEvent = TemplateLoadUsage | TemplateNameUsage;

export interface TemplateUsage {
  events: TemplateUsageEvent[];
  /** The first `{% extends %}` tag, where a new load tag goes after. */
  extendsTag: { from: number; to: number } | null;
}

function loadUsage(text: string, node: SyntaxNode, tagName: SyntaxNode): TemplateLoadUsage | null {
  const end = node.getChild("TagEnd");
  const raw = text.slice(tagName.to, end ? end.from : node.to);
  const words = raw.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const from = words.indexOf("from");
  if (from >= 0) {
    const names = words.slice(0, from).filter((word) => IDENTIFIER.test(word));
    const library = words[from + 1];
    if (!names.length || !library || !QUALIFIED.test(library)) return null;
    return { kind: "load", tokens: names, library, from: node.from, to: node.to };
  }
  const tokens = words.filter((word) => QUALIFIED.test(word));
  if (!tokens.length) return null;
  return { kind: "load", tokens, library: null, from: node.from, to: node.to };
}

/** The filter names of `{% filter name|name:arg|… %}` from its raw argument text. */
function filterTagEvents(text: string, node: SyntaxNode, tagName: SyntaxNode, out: TemplateUsageEvent[]) {
  const end = node.getChild("TagEnd");
  const start = tagName.to;
  const raw = text.slice(start, end ? end.from : node.to);
  let segmentStart = 0;
  for (let i = 0; i <= raw.length; i++) {
    if (i < raw.length && raw[i] !== "|") continue;
    const segment = raw.slice(segmentStart, i);
    const colon = segment.indexOf(":");
    const head = colon >= 0 ? segment.slice(0, colon) : segment;
    const name = head.trim();
    if (IDENTIFIER.test(name)) {
      const from = start + segmentStart + (head.length - head.trimStart().length);
      out.push({ kind: "filter", name, from, to: from + name.length });
    }
    segmentStart = i + 1;
  }
}

/** The load, tag and filter uses of a Django template, in source order. */
export function parseTemplateUsage(text: string, tree: Tree = djangoTemplateParser.parse(text)): TemplateUsage {
  const events: TemplateUsageEvent[] = [];
  let extendsTag: { from: number; to: number } | null = null;

  const visit = (node: SyntaxNode) => {
    if (node.name === "FilterName") {
      events.push({ kind: "filter", name: text.slice(node.from, node.to), from: node.from, to: node.to });
      return;
    }
    const tagName = node.getChild("TagName");
    if (tagName && (node.name === "Tag" || node.name === "OpenTag")) {
      const name = text.slice(tagName.from, tagName.to);
      if (name === "filter") {
        filterTagEvents(text, node, tagName, events);
        return;
      }
      if (node.name === "Tag" && name === "load") {
        const load = loadUsage(text, node, tagName);
        if (load) events.push(load);
        return;
      }
      if (node.name === "Tag" && name === "extends" && !extendsTag) {
        extendsTag = { from: node.from, to: node.to };
      }
      if (name && !DJANGO_BUILTIN_TAGS.has(name)) {
        events.push({ kind: "tag", name, from: tagName.from, to: tagName.to });
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(tree.topNode);
  return { events, extendsTag };
}
