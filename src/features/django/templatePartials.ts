/**
 * Django 6 template partials: `{% partialdef name [inline] %}` definitions and `{% partial name %}`
 * uses in a template, name completion in `{% partial %}`, Go to Declaration to the same template's
 * definition, and the unresolved-partial inspection with its Create partial quick fix. Comments,
 * `{% comment %}` / `{% verbatim %}` content and quoted strings are skipped by the scanner.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
  type NavigationMatch,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { tx } from "@/platform/i18n";
import {
  DJANGO_UNRESOLVED_PARTIAL_INSPECTION,
  DJANGO_UNRESOLVED_PARTIAL_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { position } from "./pyscan";
import { templateText } from "./templateSnapshot";

export { templateFileOf } from "./templates";

/** Larger templates are not parsed after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const PARTIAL_NAME = /^[\w-]+$/;
const PARTIAL_TAG_HEAD = /^\{%-?\s*partial\s+([\w-]*)$/;
const VALID_FOR = /^[\w-]*$/;

export interface PartialDefinition {
  name: string;
  /** Offsets of the name in `{% partialdef name %}`. */
  nameFrom: number;
  nameTo: number;
  /** Offsets of the whole `{% partialdef … %}` tag. */
  tagFrom: number;
  tagTo: number;
  /** The `inline` keyword of `{% partialdef name inline %}`. */
  inline: boolean;
}

export interface PartialUse {
  name: string;
  /** Offsets of the name in `{% partial name %}`. */
  nameFrom: number;
  nameTo: number;
  /** Offsets of the whole `{% partial … %}` tag. */
  tagFrom: number;
  tagTo: number;
}

export interface ParsedPartials {
  definitions: PartialDefinition[];
  uses: PartialUse[];
}

export interface UnresolvedPartialName {
  name: string;
  /** Offsets of the name in `{% partial name %}`. */
  from: number;
  to: number;
}

interface TagToken {
  value: string;
  from: number;
  to: number;
}

interface ScannedTag {
  name: string;
  tokens: TagToken[];
  tagFrom: number;
  tagTo: number;
}

interface RawSpan {
  from: number;
  to: number;
}

interface ScannedTemplate extends ParsedPartials {
  /** `{# … #}` comments and `{% comment %}` / `{% verbatim %}` blocks. */
  raw: RawSpan[];
}

function tokenizeTag(text: string, from: number, to: number): TagToken[] {
  const tokens: TagToken[] = [];
  let i = from;
  while (i < to) {
    while (i < to && /\s/.test(text[i]!)) i++;
    if (i >= to) break;
    const start = i;
    while (i < to && !/\s/.test(text[i]!)) {
      const c = text[i]!;
      if (c === "'" || c === '"') {
        i++;
        while (i < to) {
          if (text[i] === "\\") i += 2;
          else if (text[i] === c) {
            i++;
            break;
          } else i++;
        }
        if (i > to) i = to;
      } else i++;
    }
    tokens.push({ value: text.slice(start, i), from: start, to: i });
  }
  return tokens;
}

/** The `{% … %}` tag starting at `start`, with whitespace control `{%-` / `-%}` and quoted strings respected. */
function readTag(text: string, start: number): ScannedTag | null {
  if (!text.startsWith("{%", start)) return null;
  let i = start + 2;
  if (text[i] === "-") i++;
  const contentFrom = i;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === "%" && text[i + 1] === "}") {
      const contentTo = text[i - 1] === "-" && i - 1 >= contentFrom ? i - 1 : i;
      const tokens = tokenizeTag(text, contentFrom, contentTo);
      return { name: tokens[0]?.value ?? "", tokens, tagFrom: start, tagTo: i + 2 };
    }
    i++;
  }
  return null;
}

function scanTemplate(text: string): ScannedTemplate {
  const definitions: PartialDefinition[] = [];
  const uses: PartialUse[] = [];
  const raw: RawSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const commentStart = text.indexOf("{#", i);
    const tagStart = text.indexOf("{%", i);
    if (commentStart < 0 && tagStart < 0) break;
    if (commentStart >= 0 && (tagStart < 0 || commentStart < tagStart)) {
      const close = text.indexOf("#}", commentStart + 2);
      const lineEnd = text.indexOf("\n", commentStart + 2);
      const end = close >= 0 && (lineEnd < 0 || close < lineEnd) ? close + 2 : lineEnd < 0 ? text.length : lineEnd;
      raw.push({ from: commentStart, to: end });
      i = end;
      continue;
    }
    const tag = readTag(text, tagStart);
    if (!tag) break;
    if (tag.name === "comment" || tag.name === "verbatim") {
      const endName = `end${tag.name}`;
      let j = tag.tagTo;
      let end = text.length;
      while (j < text.length) {
        const next = text.indexOf("{%", j);
        if (next < 0) break;
        const closing = readTag(text, next);
        if (!closing) break;
        if (closing.name === endName) {
          end = closing.tagTo;
          break;
        }
        j = closing.tagTo;
      }
      raw.push({ from: tag.tagFrom, to: end });
      i = end;
      continue;
    }
    if (tag.name === "partialdef") {
      const name = tag.tokens[1];
      if (name && PARTIAL_NAME.test(name.value)) {
        definitions.push({
          name: name.value,
          nameFrom: name.from,
          nameTo: name.to,
          tagFrom: tag.tagFrom,
          tagTo: tag.tagTo,
          inline: tag.tokens.slice(2).some((token) => token.value === "inline"),
        });
      }
    } else if (tag.name === "partial") {
      const name = tag.tokens[1];
      if (name && PARTIAL_NAME.test(name.value)) {
        uses.push({
          name: name.value,
          nameFrom: name.from,
          nameTo: name.to,
          tagFrom: tag.tagFrom,
          tagTo: tag.tagTo,
        });
      }
    }
    i = tag.tagTo;
  }
  return { definitions, uses, raw };
}

/** The `{% partialdef %}` definitions and `{% partial %}` uses of a Django template. */
export function parseDjangoPartials(text: string): ParsedPartials {
  const { definitions, uses } = scanTemplate(text);
  return { definitions, uses };
}

/** Uses of partial names that no `{% partialdef %}` in `text` defines, in source order. */
export function unresolvedPartialNames(text: string): UnresolvedPartialName[] {
  const { definitions, uses } = scanTemplate(text);
  const defined = new Set(definitions.map((definition) => definition.name));
  return uses
    .filter((use) => !defined.has(use.name))
    .map((use) => ({ name: use.name, from: use.nameFrom, to: use.nameTo }));
}

const inRawRegion = (raw: readonly RawSpan[], offset: number) =>
  raw.some((span) => offset >= span.from && offset <= span.to);

/** The `{% partial <prefix` tag still open at `offset`, with the name typed so far. */
function inProgressPartialTag(text: string, offset: number, raw: readonly RawSpan[]): { prefix: string } | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0 || start >= offset) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const match = PARTIAL_TAG_HEAD.exec(head);
  if (!match || inRawRegion(raw, offset)) return null;
  return { prefix: match[1]! };
}

/** Completion in `{% partial %}` of the template's own `{% partialdef %}` names. */
export function partialCompletion(): (ctx: CompletionContext) => CompletionResult | null {
  return (ctx) => {
    // Cheap gate before copying and scanning the document. Django's own template lexer matches tags
    // with a single-line regex (no DOTALL), so a `{%` on an earlier line can never be an open tag;
    // the `\s` in PARTIAL_TAG_HEAD only matched such invalid multi-line tags by accident. Tags in
    // `{# … #}` comments and `{% comment %}` / `{% verbatim %}` blocks are still rejected below
    // through `scan.raw`.
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = ctx.state.sliceDoc(line.from, ctx.pos);
    const start = before.lastIndexOf("{%");
    if (start < 0 || before.includes("%}", start) || !PARTIAL_TAG_HEAD.test(before.slice(start))) return null;
    const text = ctx.state.doc.toString();
    const scan = scanTemplate(text);
    const open = inProgressPartialTag(text, ctx.pos, scan.raw);
    if (!open) return null;
    const names = [...new Set(scan.definitions.map((definition) => definition.name))];
    if (!names.length) return null;
    return {
      from: ctx.pos - open.prefix.length,
      validFor: VALID_FOR,
      options: names.map((name) => ({ label: name, type: "property", boost: 50 })),
    };
  };
}

/** Go to Declaration from a `{% partial name %}` tag to the matching `{% partialdef name %}` in the same template. */
export function partialNavigation(
  language: string,
  path: string,
  text: string,
  offset: number,
): NavigationMatch | null {
  if (language !== "django-html" || offset < 0 || offset > text.length) return null;
  const scan = scanTemplate(text);
  const use = scan.uses.find((candidate) => offset >= candidate.tagFrom && offset < candidate.tagTo);
  if (!use) return null;
  const definition = scan.definitions.find((candidate) => candidate.name === use.name);
  if (!definition) return null;
  return {
    from: use.nameFrom,
    to: use.nameTo,
    targets: [
      {
        path,
        range: { start: position(text, definition.nameFrom), end: position(text, definition.nameTo) },
        name: definition.name,
      },
    ],
  };
}

export function djangoTemplatePartialExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "django-html" || ctx.virtual) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, DJANGO_UNRESOLVED_PARTIAL_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offProfile = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!destroyed) check();
      }, delay);
    };

    const publish = (doc: Text, found: UnresolvedPartialName[]) => {
      setFileDiagnostics(
        path,
        DJANGO_UNRESOLVED_PARTIAL_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx`Partial '${problem.name}' not found`,
          source: "Django",
          code: null,
        })),
      );
    };

    const check = () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[DJANGO_UNRESOLVED_PARTIAL_INSPECTION]?.enabled !== false;
      let found: UnresolvedPartialName[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = templateText(doc);
        if (text.includes("partial")) found = unresolvedPartialNames(text);
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as UnresolvedPartialName[],
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = [];
        schedule(DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        release();
      },
    };

    offProfile = subscribeInspectionProfile(() => schedule(0));
    check();
    return value;
  });

  /** The Create partial fix of each problem that `from`–`to` touches, once per partial name. */
  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly || inspectionProfile()[DJANGO_UNRESOLVED_PARTIAL_INSPECTION]?.enabled === false) return [];
    const doc = view.state.doc;
    const out: ContributedIntention[] = [];
    const seen = new Set<string>();
    for (const problem of view.plugin(plugin)?.found ?? []) {
      if (from > problem.to || to < problem.from || seen.has(problem.name)) continue;
      seen.add(problem.name);
      out.push({
        id: `django.createPartial:${problem.from}:${problem.name}`,
        label: tx`Create partial '${problem.name}'`,
        quickFix: true,
        emphasis: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const use = parseDjangoPartials(templateText(doc)).uses.find(
            (candidate) =>
              candidate.name === problem.name && candidate.nameFrom === problem.from && candidate.nameTo === problem.to,
          );
          if (!use) return;
          view.dispatch({
            changes: { from: use.tagTo, insert: `\n{% partialdef ${problem.name} %}{% endpartialdef %}` },
          });
        },
      });
    }
    return out;
  };

  const extensions: Extension[] = [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
  if (!ctx.readOnly) {
    extensions.unshift(EditorState.languageData.of(() => [{ openideaCompletion: partialCompletion() }]));
  }
  return extensions;
}
