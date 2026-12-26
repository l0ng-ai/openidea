/**
 * Django template tags, filters and libraries: tag names after `{%` / `{%-`, filter names after `|`
 * in `{{ … }}` and tag expressions (and the first argument of `{% filter %}`), and library names in
 * `{% load %}`. Built-in tags and filters are always offered; a project `templatetags` library's or
 * a bundled Django library's names only when a `{% load %}` before the caret loads it. Comments and
 * `{% comment %}` / `{% verbatim %}` content are skipped by the template scan.
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { templateLibraries, type TemplateLibrary } from "./templatetags";
import {
  DJANGO_BUILTIN_FILTERS,
  DJANGO_BUILTIN_TAGS,
  parseTemplateUsage,
  type TemplateLoadUsage,
} from "./templateUsage";
import {
  parseTemplateVariables,
  type ParsedTemplateVariables,
  type TemplateElement,
  type TemplateToken,
} from "./templateVariables";

const VALID_FOR = /^\w*$/;

const DJANGO_BUNDLED_LIBRARIES = [
  { name: "cache", tags: ["cache"], filters: [] },
  {
    name: "humanize",
    tags: [],
    filters: ["apnumber", "intcomma", "intword", "naturalday", "naturaltime", "ordinal"],
  },
  {
    name: "i18n",
    tags: [
      "blocktrans",
      "blocktranslate",
      "get_available_languages",
      "get_current_language",
      "get_current_language_bidi",
      "get_language_info",
      "get_language_info_list",
      "language",
      "trans",
      "translate",
    ],
    filters: ["language_bidi", "language_name", "language_name_local", "language_name_translated"],
  },
  { name: "l10n", tags: ["localize"], filters: ["localize", "unlocalize"] },
  { name: "static", tags: ["get_media_prefix", "get_static_prefix", "static"], filters: [] },
  { name: "tz", tags: ["get_current_timezone", "localtime", "timezone"], filters: ["localtime", "timezone", "utc"] },
];

interface LoadedNames {
  /** Loaded tag name → library name. */
  tags: Map<string, string>;
  /** Loaded filter name → library name. */
  filters: Map<string, string>;
}

interface Site {
  from: number;
}

interface LoadSite extends Site {
  /** Load tokens already typed, besides the one at the caret. */
  typed: string[];
}

function isPunct(token: TemplateToken | undefined, value: string): boolean {
  return token?.kind === "punct" && token.value === value;
}

function matchesLibrary(token: string, name: string): boolean {
  return token === name || token.endsWith(`.${name}`);
}

/** Whether `pos` is inside a quoted string of the element (the closing quote counts as inside). */
function insideString(tokens: readonly TemplateToken[], pos: number): boolean {
  return tokens.some((token) => token.kind === "string" && token.from < pos && pos <= token.to);
}

function elementAt(parsed: ParsedTemplateVariables, pos: number): TemplateElement | null {
  for (const element of parsed.elements) {
    if (pos >= element.contentFrom && pos <= element.contentTo) return element;
  }
  return null;
}

/** The tag-name position at the start of a tag, when the caret is there. */
function tagSite(element: TemplateElement, pos: number): Site | null {
  if (element.kind !== "tag") return null;
  const first = element.tokens[0];
  let before = 0;
  for (const token of element.tokens) if (token.from < pos) before++;
  if (!before) return { from: pos };
  if (before > 1 || !first || first.kind !== "ident" || pos > first.to) return null;
  return { from: first.from };
}

/** The filter-name position after `|`, or at the first argument of `{% filter %}`. */
function filterSite(text: string, element: TemplateElement, pos: number): Site | null {
  const tokens = element.tokens;
  if (insideString(tokens, pos)) return null;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "ident" && token.from <= pos && pos <= token.to && isPunct(tokens[i - 1], "|")) {
      return { from: token.from };
    }
  }
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (token.to > pos) continue;
    if (isPunct(token, "|") && /^\s*$/.test(text.slice(token.to, pos))) return { from: pos };
    break;
  }
  if (element.kind !== "tag" || !element.name || element.name.value !== "filter") return null;
  const argument = tokens.find((token, index) => index > 0 && token.kind === "ident");
  if (argument && argument.from <= pos && pos <= argument.to) return { from: argument.from };
  if (pos > element.name.to && /^\s+$/.test(text.slice(element.name.to, pos))) return { from: pos };
  return null;
}

/** The library-name position in the arguments of `{% load … %}`. */
function loadSite(text: string, element: TemplateElement, pos: number): LoadSite | null {
  if (element.kind !== "tag" || !element.name || element.name.value !== "load") return null;
  const tokens = element.tokens;
  if (insideString(tokens, pos)) return null;
  let current = -1;
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "ident" && token.from <= pos && pos <= token.to) {
      current = i;
      break;
    }
  }
  let from = pos;
  if (current >= 0) {
    from = tokens[current]!.from;
  } else {
    if (pos <= element.name.to) return null;
    let previous: TemplateToken | undefined;
    for (const token of tokens) if (token.to <= pos) previous = token;
    if (!previous || !/^\s+$/.test(text.slice(previous.to, pos))) return null;
  }
  const typed: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (i === current || token.kind !== "ident" || typed.includes(token.value)) continue;
    typed.push(token.value);
  }
  return { from, typed };
}

/** A loaded library's short name when it names a project or bundled library, else the token typed. */
function displayLibraryName(token: string, libraries: readonly TemplateLibrary[]): string {
  const project = libraries.find((library) => matchesLibrary(token, library.name));
  if (project) return project.name;
  const bundled = DJANGO_BUNDLED_LIBRARIES.find((library) => matchesLibrary(token, library.name));
  return bundled?.name ?? token;
}

/** The tag and filter names that the `{% load %}` tags ending at or before `pos` load. */
async function loadedNamesBefore(text: string, pos: number, ctx: CompletionContext): Promise<LoadedNames | null> {
  const loaded: LoadedNames = { tags: new Map(), filters: new Map() };
  if (!/\{%-?\s*load\b/.test(text)) return loaded;
  const loads = parseTemplateUsage(text).events.filter(
    (event): event is TemplateLoadUsage => event.kind === "load" && event.to <= pos,
  );
  if (!loads.length) return loaded;
  const libraries = await templateLibraries().catch(() => []);
  if (ctx.aborted) return null;
  for (const event of loads) {
    if (event.library !== null) {
      const library = displayLibraryName(event.library, libraries);
      for (const name of event.tokens) {
        if (!loaded.tags.has(name)) loaded.tags.set(name, library);
        if (!loaded.filters.has(name)) loaded.filters.set(name, library);
      }
      continue;
    }
    for (const token of event.tokens) {
      for (const library of DJANGO_BUNDLED_LIBRARIES) {
        if (!matchesLibrary(token, library.name)) continue;
        for (const name of library.tags) if (!loaded.tags.has(name)) loaded.tags.set(name, library.name);
        for (const name of library.filters) if (!loaded.filters.has(name)) loaded.filters.set(name, library.name);
      }
      for (const library of libraries) {
        if (!matchesLibrary(token, library.name)) continue;
        for (const name of library.tags) if (!loaded.tags.has(name)) loaded.tags.set(name, library.name);
        for (const name of library.filters) if (!loaded.filters.has(name)) loaded.filters.set(name, library.name);
      }
    }
  }
  return loaded;
}

/** Optional right-aligned type column, read by `contributedSource` in the completion layer. */
type NamedOption = Completion & { typeText?: string };

/** Built-in names sorted with the loaded ones; a loaded name that collides with a built-in keeps the built-in. */
function namedOptions(
  builtins: ReadonlySet<string>,
  loaded: ReadonlyMap<string, string>,
  builtinType: string,
  builtinBoost: number,
): NamedOption[] {
  const names = new Map<string, string | null>();
  for (const name of builtins) names.set(name, null);
  for (const [name, library] of loaded) if (!names.has(name)) names.set(name, library);
  return [...names]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, library]): NamedOption =>
      library === null
        ? { label, type: builtinType, boost: builtinBoost }
        : { label, type: "function", typeText: library },
    );
}

/** Completion of Django template tag names, filter names and `{% load %}` library names. */
export async function templateTagFilterCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  if (ctx.aborted) return null;
  const text = ctx.state.doc.toString();
  const element = elementAt(parseTemplateVariables(text), ctx.pos);
  if (!element) return null;

  const tag = tagSite(element, ctx.pos);
  if (tag) {
    const loaded = await loadedNamesBefore(text, ctx.pos, ctx);
    if (!loaded) return null;
    return {
      from: tag.from,
      validFor: VALID_FOR,
      options: namedOptions(DJANGO_BUILTIN_TAGS, loaded.tags, "keyword", 50),
    };
  }

  const filter = filterSite(text, element, ctx.pos);
  if (filter) {
    const loaded = await loadedNamesBefore(text, ctx.pos, ctx);
    if (!loaded) return null;
    return {
      from: filter.from,
      validFor: VALID_FOR,
      options: namedOptions(DJANGO_BUILTIN_FILTERS, loaded.filters, "function", 50),
    };
  }

  const library = loadSite(text, element, ctx.pos);
  if (!library) return null;
  const libraries = await templateLibraries().catch(() => []);
  if (ctx.aborted) return null;
  const names = new Set(DJANGO_BUNDLED_LIBRARIES.map((entry) => entry.name));
  for (const entry of libraries) names.add(entry.name);
  for (const typed of library.typed) names.delete(typed);
  const options: Completion[] = [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((label) => ({ label, type: "module" }));
  return options.length ? { from: library.from, validFor: VALID_FOR, options } : null;
}

export function djangoTemplateTagFilterCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: templateTagFilterCompletion }])
    : [];
}
