/**
 * Jinja2 macros: completing a template's `{% macro name(...) %}` definitions after
 * `{% from "path.html" import … %}` and `alias.` of `{% import "path.html" as alias %}`,
 * and going to the definition of an imported macro from `alias.macro` or a bare macro name.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import { editorsFor, type EditorDocContext, type NavigationMatch } from "@/editor/api";
import { isTemplateSource, resolveTemplate, templateFiles } from "@/editor/templateResolution";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { docScan, inString, scanJinja, type JinjaScan, type JinjaToken } from "./scan";

interface ModuleImport {
  alias: string;
  template: string;
  /** Offset of the `{% import %}` tag, to prefer the import in effect at a reference. */
  start: number;
}

interface MacroImport {
  local: string;
  macro: string;
  template: string;
  start: number;
}

interface JinjaImports {
  modules: ModuleImport[];
  macros: MacroImport[];
  /** `{% import %}` and `{% from %}` tags, whose names are bindings rather than macro uses. */
  statements: JinjaToken[];
}

interface MacroRequest {
  template: string;
  /** Where the macro name starts, at the typed prefix. */
  from: number;
}

interface MacroReference {
  /** Offset of the macro name in the document. */
  from: number;
  to: number;
  /** The macro defined in the imported template, before any `as` alias. */
  macro: string;
  template: string;
}

interface MacroDefinition {
  name: string;
  line: number;
  col: number;
}

const IMPORT_TAG = /^\s*[-+]?\s*import\s+(['"])([^'"\r\n]*)\1\s+as\s+([A-Za-z_]\w*)/;
const FROM_TAG = /^\s*[-+]?\s*from\s+(['"])([^'"\r\n]*)\1\s+import\b([\s\S]*)$/;
const STATEMENT_TAG = /^\s*[-+]?\s*(?:import|from)\b/;

const isJinjaTemplate = (language: string) => isTemplateSource(language) && language !== "python";

/** The imported macros of a `from` tag after its `import` keyword, with `as` aliases resolved. */
function fromItems(rest: string): Array<{ macro: string; local: string }> {
  let list = rest
    .trim()
    .replace(/\s*[-+]\s*$/, "")
    .trimEnd();
  for (;;) {
    const next = list
      .replace(/\s+(?:with|without)\s+context\s*$/i, "")
      .replace(/\s+ignore\s+missing\s*$/i, "")
      .replace(/\s*[-+]\s*$/, "")
      .trimEnd();
    if (next === list) break;
    list = next;
  }
  const items: Array<{ macro: string; local: string }> = [];
  for (const part of list.split(",")) {
    const item = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
    if (!item) continue;
    const macro = item[1]!;
    items.push({ macro, local: item[2] ?? macro });
  }
  return items;
}

function readImports(text: string, scan: JinjaScan): JinjaImports {
  const imports: JinjaImports = { modules: [], macros: [], statements: [] };
  for (const token of scan.tags) {
    const content = text.slice(token.contentStart, token.contentEnd);
    if (!STATEMENT_TAG.test(content)) continue;
    imports.statements.push(token);
    const module = IMPORT_TAG.exec(content);
    if (module) {
      imports.modules.push({ alias: module[3]!, template: module[2]!, start: token.start });
      continue;
    }
    const from = FROM_TAG.exec(content);
    if (!from) continue;
    for (const item of fromItems(from[3]!))
      imports.macros.push({ local: item.local, macro: item.macro, template: from[2]!, start: token.start });
  }
  return imports;
}

interface DocImports {
  text: string;
  scan: JinjaScan;
  imports: JinjaImports;
}

/**
 * Per-document scan and imports, keyed by the immutable CodeMirror `Text`: a new document after
 * every edit, so entries never go stale and old ones are collected with their document. It
 * shares the document scan with the variable completion source and parses the imports once.
 */
const importsByDoc = new WeakMap<Text, DocImports>();

function docImports(doc: Text): DocImports {
  let cached = importsByDoc.get(doc);
  if (!cached) {
    const { text, scan } = docScan(doc);
    cached = { text, scan, imports: readImports(text, scan) };
    importsByDoc.set(doc, cached);
  }
  return cached;
}

/** The last binding before `offset`, else the last one in the document. */
function latest<T extends { start: number }>(items: readonly T[], offset: number): T | null {
  let before: T | null = null;
  for (const item of items) if (item.start <= offset) before = item;
  return before ?? items.at(-1) ?? null;
}

function tagAt(scan: JinjaScan, offset: number): JinjaToken | null {
  for (const token of scan.tags) if (offset >= token.contentStart && offset <= token.contentEnd) return token;
  return null;
}

function regionAt(scan: JinjaScan, offset: number): { token: JinjaToken; kind: "tag" | "expr" } | null {
  for (const token of scan.tags)
    if (offset >= token.contentStart && offset <= token.contentEnd) return { token, kind: "tag" };
  for (const token of scan.expressions)
    if (offset >= token.contentStart && offset <= token.contentEnd) return { token, kind: "expr" };
  return null;
}

/** The identifier at `offset`, end included. */
function wordAt(text: string, offset: number): { from: number; to: number } | null {
  if (offset < 0 || offset > text.length) return null;
  let from = offset;
  let to = offset;
  while (from > 0 && /\w/.test(text[from - 1]!)) from--;
  while (to < text.length && /\w/.test(text[to]!)) to++;
  return from < to ? { from, to } : null;
}

/** A macro name being typed at the caret, in a `from` import list. */
function fromImportRequest(text: string, offset: number, scan: JinjaScan): MacroRequest | null {
  const tag = tagAt(scan, offset);
  if (!tag) return null;
  const head = text.slice(tag.contentStart, offset);
  const match = FROM_TAG.exec(head);
  if (!match) return null;
  const rest = match[3]!;
  const prefix = /(\w*)$/.exec(rest)?.[1] ?? "";
  const before = rest.slice(0, rest.length - prefix.length);
  if (inString(text, tag.contentStart, offset - prefix.length)) return null;
  const trimmed = before.trimEnd();
  if (trimmed !== "" && !trimmed.endsWith(",")) return null;
  return { template: match[2]!, from: offset - prefix.length };
}

/** A macro name being typed after `alias.` in a Jinja tag or expression. */
function aliasMemberRequest(text: string, offset: number, scan: JinjaScan, imports: JinjaImports): MacroRequest | null {
  const region = regionAt(scan, offset);
  if (!region) return null;
  if (region.kind === "tag" && imports.statements.includes(region.token)) return null;
  const head = text.slice(region.token.contentStart, offset);
  const match = /(?:^|[^\w.])([A-Za-z_]\w*)\.(\w*)$/.exec(head);
  if (!match) return null;
  const alias = match[1]!;
  const prefix = match[2]!;
  const aliasStart = offset - prefix.length - 1 - alias.length;
  if (inString(text, region.token.contentStart, aliasStart)) return null;
  const binding = latest(
    imports.modules.filter((item) => item.alias === alias),
    offset,
  );
  return binding ? { template: binding.template, from: offset - prefix.length } : null;
}

function lineCol(text: string, offset: number): { line: number; col: number } {
  const before = text.slice(0, offset);
  return { line: before.split("\n").length - 1, col: offset - (before.lastIndexOf("\n") + 1) };
}

/** The `{% macro name(...) %}` definitions of a template, skipping comments and raw blocks. */
function macroDefinitions(text: string): MacroDefinition[] {
  const out: MacroDefinition[] = [];
  for (const token of scanJinja(text).tags) {
    const content = text.slice(token.contentStart, token.contentEnd);
    const head = /^\s*[-+]?\s*macro\s+/.exec(content);
    if (!head) continue;
    const nameAt = token.contentStart + head[0].length;
    const name = /^([A-Za-z_]\w*)\s*\(/.exec(text.slice(nameAt, token.contentEnd));
    if (!name) continue;
    const macro = name[1]!;
    const at = lineCol(text, nameAt);
    out.push({ name: macro, line: at.line, col: at.col });
  }
  return out;
}

interface ParsedMacros {
  definitions: MacroDefinition[];
  /** Sorted unique macro names. */
  names: string[];
}

/** Parsed templates by their text, least recently used first. */
const macroCache = new Map<string, ParsedMacros>();
const MACRO_CACHE_SIZE = 32;

/**
 * A template's macro definitions and names, parsed from its text and cached by that text. An
 * edited template has different text and so a new entry; stale entries age out of the bounded
 * cache without invalidation.
 */
function parseMacros(text: string): ParsedMacros {
  const cached = macroCache.get(text);
  if (cached) {
    // Move it to the most recently used end.
    macroCache.delete(text);
    macroCache.set(text, cached);
    return cached;
  }
  const definitions = macroDefinitions(text);
  const parsed: ParsedMacros = {
    definitions,
    names: [...new Set(definitions.map((definition) => definition.name))].sort(),
  };
  if (macroCache.size >= MACRO_CACHE_SIZE) macroCache.delete(macroCache.keys().next().value!);
  macroCache.set(text, parsed);
  return parsed;
}

/** Template texts read from disk by path, least recently used first. */
const diskTexts = new Map<string, string>();
const DISK_TEXTS_SIZE = 64;
/** Counts the clears: a read started before one may hold the text from before the change. */
let diskGeneration = 0;

function cachedDiskText(path: string): string | undefined {
  const text = diskTexts.get(path);
  if (text === undefined) return undefined;
  // Move it to the most recently used end.
  diskTexts.delete(path);
  diskTexts.set(path, text);
  return text;
}

function rememberDiskText(path: string, text: string): void {
  diskTexts.delete(path);
  if (diskTexts.size >= DISK_TEXTS_SIZE) diskTexts.delete(diskTexts.keys().next().value!);
  diskTexts.set(path, text);
}

/** Drops the cached disk template texts and parsed macros. */
export function forgetMacroCache(): void {
  diskGeneration++;
  diskTexts.clear();
  macroCache.clear();
}

/** Exported for tests: the number of cached parsed templates and disk template texts. */
export function macroCacheSizes(): { parsed: number; diskTexts: number } {
  return { parsed: macroCache.size, diskTexts: diskTexts.size };
}

async function readDiskTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const batch = await Promise.resolve()
    .then(() => call(commands.fsReadTexts([...paths])))
    .catch(() => null);
  if (Array.isArray(batch)) {
    paths.forEach((path, i) => {
      const text = batch[i];
      if (typeof text === "string") out.set(path, text);
    });
    return out;
  }
  const single = await Promise.all(
    paths.map((path) =>
      Promise.resolve()
        .then(() => call(commands.fsReadText(path)))
        .catch(() => null),
    ),
  );
  paths.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") out.set(path, text);
  });
  return out;
}

async function readTemplateTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const disk: string[] = [];
  for (const path of new Set(paths)) {
    const open = editorsFor(path)[0];
    if (open) {
      // The open editor's document always wins over the disk cache, so unsaved edits show at once.
      out.set(path, docScan(open.view.state.doc).text);
      continue;
    }
    const cached = cachedDiskText(path);
    if (cached !== undefined) out.set(path, cached);
    else disk.push(path);
  }
  if (!disk.length) return out;
  const generation = diskGeneration;
  const read = await readDiskTexts(disk);
  for (const [path, text] of read) {
    if (generation === diskGeneration) rememberDiskText(path, text);
    out.set(path, text);
  }
  return out;
}

async function macroNames(template: string, from: string): Promise<string[]> {
  const files = await templateFiles();
  const targets = resolveTemplate(template, ipcPath(from), files);
  if (!targets.length) return [];
  const texts = await readTemplateTexts(targets);
  const names = new Set<string>();
  for (const text of texts.values()) for (const name of parseMacros(text).names) names.add(name);
  return [...names].sort();
}

/** Completion source for the macros of the templates imported in a Jinja2 template. */
export function macroCompletion(path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const { text, scan, imports } = docImports(ctx.state.doc);
    const request = fromImportRequest(text, ctx.pos, scan) ?? aliasMemberRequest(text, ctx.pos, scan, imports);
    if (!request) return null;
    const names = await macroNames(request.template, path);
    if (ctx.aborted || !names.length) return null;
    return {
      from: request.from,
      validFor: /^\w*$/,
      options: names.map((label) => ({ label, type: "function", boost: 50 })),
    };
  };
}

export function macroCompletionExtension(doc: EditorDocContext): Extension {
  if (!isJinjaTemplate(doc.language) || doc.virtual || doc.readOnly) return [];
  const source = macroCompletion(doc.path);
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}

/** The imported macro use (`alias.macro` or a bare imported name) at `offset`. */
function macroReferenceAt(text: string, offset: number, scan: JinjaScan, imports: JinjaImports): MacroReference | null {
  if (offset < 0 || offset > text.length) return null;
  const region = regionAt(scan, offset);
  if (!region) return null;
  if (region.kind === "tag" && imports.statements.includes(region.token)) return null;
  const word = wordAt(text, offset);
  if (!word || word.from < region.token.contentStart || word.to > region.token.contentEnd) return null;
  if (inString(text, region.token.contentStart, word.from)) return null;
  const before = word.from > 0 ? text[word.from - 1]! : "";
  const after = word.to < text.length ? text[word.to]! : "";
  if (before === ".") {
    if (after === ".") return null;
    let aliasStart = word.from - 1;
    while (aliasStart > 0 && /\w/.test(text[aliasStart - 1]!)) aliasStart--;
    if (aliasStart === word.from - 1) return null;
    if (aliasStart > 0 && text[aliasStart - 1] === ".") return null;
    const alias = text.slice(aliasStart, word.from - 1);
    if (inString(text, region.token.contentStart, aliasStart)) return null;
    const binding = latest(
      imports.modules.filter((item) => item.alias === alias),
      offset,
    );
    if (!binding) return null;
    return { from: word.from, to: word.to, macro: text.slice(word.from, word.to), template: binding.template };
  }
  if (after === ".") {
    if (word.from > 0 && text[word.from - 1] === ".") return null;
    const macroStart = word.to + 1;
    let macroEnd = macroStart;
    while (macroEnd < text.length && /\w/.test(text[macroEnd]!)) macroEnd++;
    if (macroEnd === macroStart || macroEnd > region.token.contentEnd || text[macroEnd] === ".") return null;
    const alias = text.slice(word.from, word.to);
    const binding = latest(
      imports.modules.filter((item) => item.alias === alias),
      offset,
    );
    if (!binding) return null;
    return { from: macroStart, to: macroEnd, macro: text.slice(macroStart, macroEnd), template: binding.template };
  }
  const binding = latest(
    imports.macros.filter((item) => item.local === text.slice(word.from, word.to)),
    offset,
  );
  return binding ? { from: word.from, to: word.to, macro: binding.macro, template: binding.template } : null;
}

/** Go to Declaration on an imported macro (`alias.macro` or a bare imported macro name). */
export async function macroNavigation(
  language: string,
  path: string,
  doc: Text,
  offset: number,
): Promise<NavigationMatch | null> {
  if (!isJinjaTemplate(language)) return null;
  const { text, scan, imports } = docImports(doc);
  const ref = macroReferenceAt(text, offset, scan, imports);
  if (!ref) return null;
  const files = await templateFiles();
  const targets = resolveTemplate(ref.template, ipcPath(path), files);
  if (!targets.length) return null;
  const texts = await readTemplateTexts(targets);
  const matches: NavigationMatch["targets"] = [];
  for (const target of targets) {
    const content = texts.get(target);
    if (content === undefined) continue;
    for (const definition of parseMacros(content).definitions) {
      if (definition.name !== ref.macro) continue;
      matches.push({
        path: target,
        range: {
          start: { line: definition.line, col: definition.col },
          end: { line: definition.line, col: definition.col + definition.name.length },
        },
        name: definition.name,
      });
    }
  }
  return matches.length ? { from: ref.from, to: ref.to, targets: matches } : null;
}
