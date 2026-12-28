/**
 * Jinja2 macros: completing a template's `{% macro name(...) %}` definitions after
 * `{% from "path.html" import … %}` and `alias.` of `{% import "path.html" as alias %}`,
 * and going to the definition of an imported macro from `alias.macro` or a bare macro name.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import { editorsFor, type EditorDocContext, type NavigationMatch } from "@/editor/api";
import { isTemplateSource, resolveTemplate, templateFiles } from "@/editor/templateResolution";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";

interface JinjaToken {
  /** Offset of `{%` or `{{`. */
  start: number;
  /** The text between the delimiters. */
  contentStart: number;
  contentEnd: number;
}

interface JinjaScan {
  tags: JinjaToken[];
  expressions: JinjaToken[];
}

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

const RAW_OPEN = /^\s*[-+]?\s*raw\s*[-+]?\s*$/;
const IMPORT_TAG = /^\s*[-+]?\s*import\s+(['"])([^'"\r\n]*)\1\s+as\s+([A-Za-z_]\w*)/;
const FROM_TAG = /^\s*[-+]?\s*from\s+(['"])([^'"\r\n]*)\1\s+import\b([\s\S]*)$/;
const STATEMENT_TAG = /^\s*[-+]?\s*(?:import|from)\b/;

const isJinjaTemplate = (language: string) => isTemplateSource(language) && language !== "python";

function nextDelimiter(text: string, from: number): number {
  let best = -1;
  for (const open of ["{{", "{%", "{#"]) {
    const at = text.indexOf(open, from);
    if (at >= 0 && (best < 0 || at < best)) best = at;
  }
  return best;
}

/** Offset of `close` from `from`, skipping quoted strings; -1 when unclosed. */
function closeOf(text: string, from: number, close: string): number {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (text.startsWith(close, i)) {
      return i;
    }
  }
  return -1;
}

/** Whether a Jinja string literal is open between `from` and `at`. */
function inString(text: string, from: number, at: number): boolean {
  let quote: string | null = null;
  for (let i = from; i < at; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    }
  }
  return quote !== null;
}

/** The `{% %}` tags and `{{ }}` expressions of a template, skipping comments and `{% raw %}` blocks. */
function scanJinja(text: string): JinjaScan {
  const tags: JinjaToken[] = [];
  const expressions: JinjaToken[] = [];
  let i = 0;
  while (i < text.length) {
    const at = nextDelimiter(text, i);
    if (at < 0) break;
    const open = text.slice(at, at + 2);
    if (open === "{#") {
      const close = text.indexOf("#}", at + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    const close = closeOf(text, at + 2, open === "{{" ? "}}" : "%}");
    const contentEnd = close < 0 ? text.length : close;
    if (open === "{{") {
      expressions.push({ start: at, contentStart: at + 2, contentEnd });
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (RAW_OPEN.test(text.slice(at + 2, contentEnd))) {
      const endRaw = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;
      endRaw.lastIndex = close < 0 ? text.length : close + 2;
      const match = endRaw.exec(text);
      i = match ? match.index + match[0].length : text.length;
      continue;
    }
    tags.push({ start: at, contentStart: at + 2, contentEnd });
    i = close < 0 ? text.length : close + 2;
  }
  return { tags, expressions };
}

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

async function readTemplateTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const disk: string[] = [];
  for (const path of new Set(paths)) {
    const open = editorsFor(path)[0];
    if (open) out.set(path, open.view.state.doc.toString());
    else disk.push(path);
  }
  if (!disk.length) return out;
  const batch = await Promise.resolve()
    .then(() => call(commands.fsReadTexts(disk)))
    .catch(() => null);
  if (Array.isArray(batch)) {
    disk.forEach((path, i) => {
      const text = batch[i];
      if (typeof text === "string") out.set(path, text);
    });
    return out;
  }
  const single = await Promise.all(
    disk.map((path) =>
      Promise.resolve()
        .then(() => call(commands.fsReadText(path)))
        .catch(() => null),
    ),
  );
  disk.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") out.set(path, text);
  });
  return out;
}

async function macroNames(template: string, from: string): Promise<string[]> {
  const files = await templateFiles();
  const targets = resolveTemplate(template, ipcPath(from), files);
  if (!targets.length) return [];
  const texts = await readTemplateTexts(targets);
  const names = new Set<string>();
  for (const text of texts.values()) for (const definition of macroDefinitions(text)) names.add(definition.name);
  return [...names].sort();
}

/** Completion source for the macros of the templates imported in a Jinja2 template. */
export function macroCompletion(path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const text = ctx.state.doc.toString();
    const scan = scanJinja(text);
    const imports = readImports(text, scan);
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
  text: string,
  offset: number,
): Promise<NavigationMatch | null> {
  if (!isJinjaTemplate(language)) return null;
  const scan = scanJinja(text);
  const imports = readImports(text, scan);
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
    for (const definition of macroDefinitions(content)) {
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
