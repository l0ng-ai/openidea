/**
 * Django templates: reading `extends`, `include`, `block` and `url` tags, Python view template
 * references, views that render a template, template name completion in `{% extends %}` and
 * `{% include %}`, URL name completion and navigation in `{% url %}`, and block navigation between
 * a template and the templates it extends or overrides. Templates resolve in the project's and
 * apps' `templates` folders through the shared `templateFiles` cache.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { editorsFor, openEditorPaths, type EditorDocContext, type NavigationMatch } from "@/editor/api";
import { invalidateNavigationProviders } from "@/editor/navigationProviders";
import { isTemplateName, resolveTemplateInProject, templateFiles, templateName } from "@/editor/templateResolution";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId, type Location, type SearchQuery } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";
import { callArgs, masks, position, type PyArg } from "./pyscan";
import { templateText, templateTree } from "./templateSnapshot";
import { projectUrlIndex, projectUrlNames } from "./urls";

/** How deep an `extends` chain is followed. */
const MAX_EXTENDS_DEPTH = 16;
/** Templates considered while looking for child templates of one template. */
const MAX_TEMPLATES = 200;
/** Search matches read for one template name; the backend counts them for the whole project. */
const MAX_SEARCH_MATCHES = 100_000;
const EXCLUDED_PATH = /\/(?:site-packages|node_modules|\.venv|venv)\//;

const TEMPLATE_CALL =
  /\b(render_to_string|render_template|stream_template|get_or_select_template|get_template|select_template|TemplateResponse|render)\s*\(/g;
const TEMPLATE_CALL_TOKEN =
  /\b(?:render_to_string|render_template|stream_template|get_or_select_template|get_template|select_template|TemplateResponse|render)\s*\(/;
const TEMPLATE_NAME_ASSIGN = /\btemplate_name\b\s*(?::[^=\n]+)?=(?!=)\s*/g;
const TEMPLATE_NAME_TOKEN = /\btemplate_name\b\s*(?::[^=\n]+)?=(?!=)/;
const QUOTED = /([rRuU]?)(["'])([^"'\\\n]*)\2/g;
const TEMPLATE_KEYWORDS = ["template_name", "template_name_or_list", "template", "name"];

export interface TemplateReference {
  name: string;
  /** Offsets of the name inside its quotes. */
  from: number;
  to: number;
  /** 0-based line and UTF-16 column of `from`. */
  line: number;
  col: number;
}

export interface PythonTemplateReference extends TemplateReference {
  kind: "render" | "template_name";
}

export interface BlockDefinition {
  name: string;
  /** Line of the `{% block %}` tag, where its gutter icon sits. */
  line: number;
  /** Offsets of the block name in `{% block name %}`. */
  nameFrom: number;
  nameTo: number;
  /** 0-based line and UTF-16 column of the block name. */
  nameLine: number;
  nameCol: number;
}

export interface TemplateUrlArgument {
  /** Keyword name of `key=value`, else null. */
  key: string | null;
  /** The value's source text. */
  value: string;
  /** Offsets of the whole argument (`key=value` or the value). */
  from: number;
  to: number;
  /** Quoted string content, when the value is a plain string literal. */
  string: string | null;
  kind: "string" | "number" | "variable";
}

export interface TemplateUrlTag {
  /** The quoted URL name argument, when the first argument is a string; empty inside `{% url '' %}`. */
  name: TemplateReference | null;
  /** Positional arguments after the URL name. */
  args: TemplateUrlArgument[];
  /** Keyword arguments (`key=value`) after the URL name. */
  kwargs: TemplateUrlArgument[];
  /** `as variable`, when the tag has one. */
  as: { name: string; from: number; to: number } | null;
  /** Offsets of the `{% url … %}` tag. */
  from: number;
  to: number;
  /** Whether the arguments contain a token that is not a plain value. */
  malformed: boolean;
}

export interface ParsedTemplate {
  extends: TemplateReference | null;
  includes: TemplateReference[];
  blocks: BlockDefinition[];
  /** The quoted first argument of each `{% url %}` tag; empty inside `{% url '' %}`. */
  urls: TemplateReference[];
  /** Every `{% url %}` tag with its full argument list. */
  urlTags: TemplateUrlTag[];
}

export type TemplateTarget = Location & { name?: string };

export interface BlockNavigation {
  direction: "base" | "override";
  targets: TemplateTarget[];
}

export type TemplateMarkSource = "main" | "views";
export type TemplateMarkKind = "template" | "view" | "block";

export interface TemplateMarkSpec {
  source: TemplateMarkSource;
  kind: TemplateMarkKind;
  title: string;
  chooserTitle: string;
  symbol: string;
  targets: TemplateTarget[];
}

export interface LineMark {
  /** 0-based line of the document. */
  line: number;
  mark: TemplateMarkSpec;
}

const projectRoot = () => useProject.getState().project?.root ?? null;

const nodeText = (node: SyntaxNode, text: string) => text.slice(node.from, node.to);

function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void) {
  visit(node);
  for (let child = node.firstChild; child; child = child.nextSibling) walk(child, visit);
}

function templateString(node: SyntaxNode, text: string, allowEmpty = false): TemplateReference | null {
  if (node.name !== "String") return null;
  const raw = text.slice(node.from, node.to);
  const quote = raw[0];
  if (quote !== '"' && quote !== "'") return null;
  const closed = raw.length > 1 && raw.endsWith(quote);
  const name = raw.slice(1, closed ? -1 : undefined);
  if (!name && !allowEmpty) return null;
  const from = node.from + 1;
  const at = position(text, from);
  return { name, from, to: from + name.length, line: at.line, col: at.col };
}

/** The first argument of `{% extends %}`, `{% include %}` or `{% url %}`, when it is a string. */
function firstArgumentString(tag: SyntaxNode, text: string, allowEmpty = false): TemplateReference | null {
  const tagName = tag.getChild("TagName");
  if (!tagName) return null;
  for (let arg = tagName.nextSibling; arg; arg = arg.nextSibling) {
    if (arg.name === "TagStart" || arg.name === "TagEnd") continue;
    if (arg.name === "with" || arg.name === "only" || arg.name === "as") return null;
    return templateString(arg, text, allowEmpty);
  }
  return null;
}

function firstVariable(node: SyntaxNode): SyntaxNode | null {
  if (node.name === "VariableName") return node;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const found = firstVariable(child);
    if (found) return found;
  }
  return null;
}

function firstTagArgument(tag: SyntaxNode): SyntaxNode | null {
  const tagName = tag.getChild("TagName");
  if (!tagName) return null;
  for (let arg = tagName.nextSibling; arg; arg = arg.nextSibling) {
    if (arg.name !== "TagStart" && arg.name !== "TagEnd") return arg;
  }
  return null;
}

const URL_ARGUMENT_NODES = new Set(["VariableName", "MemberExpression", "FilterExpression", "BooleanLiteral", "None"]);

function templateUrlArgument(
  key: string | null,
  node: SyntaxNode,
  text: string,
  from: number,
): TemplateUrlArgument | null {
  const raw = text.slice(node.from, node.to);
  if (node.name === "String") {
    const quote = raw[0];
    if ((quote === "'" || quote === '"') && raw.length > 1 && raw.endsWith(quote)) {
      const value = raw.slice(1, -1).replace(/\\(["'\\])/g, "$1");
      return { key, value: raw, from, to: node.to, string: value, kind: "string" };
    }
    return null;
  }
  if (node.name === "Number") return { key, value: raw, from, to: node.to, string: null, kind: "number" };
  if (URL_ARGUMENT_NODES.has(node.name)) return { key, value: raw, from, to: node.to, string: null, kind: "variable" };
  return null;
}

/** A `{% url %}` tag with its arguments: positional and `key=value`, after the quoted URL name. */
function parseTemplateUrlTag(tag: SyntaxNode, text: string): TemplateUrlTag {
  const tagName = tag.getChild("TagName");
  const nodes: SyntaxNode[] = [];
  for (let node = tagName?.nextSibling ?? null; node; node = node.nextSibling) {
    if (node.name !== "TagEnd") nodes.push(node);
  }
  const range = { from: tag.from, to: tag.to };
  if (!nodes.length || nodes[0]!.name !== "String") {
    return { name: null, args: [], kwargs: [], as: null, ...range, malformed: nodes.some((n) => n.type.isError) };
  }
  const name = templateString(nodes[0]!, text, true);
  const args: TemplateUrlArgument[] = [];
  const kwargs: TemplateUrlArgument[] = [];
  let as: TemplateUrlTag["as"] = null;
  let malformed = false;
  for (let i = 1; i < nodes.length;) {
    const node = nodes[i]!;
    if (node.type.isError) {
      malformed = true;
      i++;
      continue;
    }
    if (node.name === "as") {
      const target = nodes[i + 1];
      if (target && target.name === "VariableName") {
        as = { name: nodeText(target, text), from: target.from, to: target.to };
        i += 2;
        if (i < nodes.length) malformed = true;
      } else {
        malformed = true;
        i++;
      }
      break;
    }
    const next = nodes[i + 1];
    if (next && (next.name === "AssignOp" || next.name === "=")) {
      const valueNode = nodes[i + 2];
      const arg =
        valueNode && node.name === "VariableName"
          ? templateUrlArgument(nodeText(node, text), valueNode, text, node.from)
          : null;
      if (!arg) {
        malformed = true;
        i += 2;
        continue;
      }
      kwargs.push(arg);
      i += 3;
      continue;
    }
    const arg = templateUrlArgument(null, node, text, node.from);
    if (arg) args.push(arg);
    else malformed = true;
    i++;
  }
  return { name, args, kwargs, as, ...range, malformed };
}

/** The `extends`, `include`, `block` and `url` tags of a Django template, without parsing raw blocks. */
export function parseDjangoTemplate(text: string, tree?: Tree): ParsedTemplate {
  // The parser has no whitespace-control tokens; blanking `-` in `{%-` and `-%}` keeps every offset.
  const control = text.includes("{%-") || text.includes("-%}");
  const source = control ? text.replaceAll("{%-", "{% ").replaceAll("-%}", " %}") : text;
  const parsed = tree && !control ? tree : djangoTemplateParser.parse(source);
  let seenExtends = false;
  let extendsRef: TemplateReference | null = null;
  const includes: TemplateReference[] = [];
  const blocks: BlockDefinition[] = [];
  const urls: TemplateReference[] = [];
  const urlTags: TemplateUrlTag[] = [];
  walk(parsed.topNode, (node) => {
    if (node.name === "Tag") {
      const tagName = node.getChild("TagName");
      const name = tagName ? nodeText(tagName, text) : null;
      if (name === "extends") {
        if (!seenExtends) {
          seenExtends = true;
          extendsRef = firstArgumentString(node, text);
        }
      } else if (name === "include") {
        const ref = firstArgumentString(node, text);
        if (ref) includes.push(ref);
      } else if (name === "url") {
        const tag = parseTemplateUrlTag(node, text);
        urlTags.push(tag);
        if (tag.name) urls.push(tag.name);
      }
    } else if (node.name === "OpenTag") {
      const tagName = node.getChild("TagName");
      if (!tagName || nodeText(tagName, text) !== "block") return;
      const arg = firstTagArgument(node);
      if (!arg) return;
      const nameNode = firstVariable(arg) ?? arg;
      const blockName = nodeText(nameNode, text);
      if (!blockName) return;
      const at = position(text, nameNode.from);
      blocks.push({
        name: blockName,
        line: position(text, node.from).line,
        nameFrom: nameNode.from,
        nameTo: nameNode.to,
        nameLine: at.line,
        nameCol: at.col,
      });
    }
  });
  return { extends: extendsRef, includes, blocks, urls, urlTags };
}

interface LiteralValue {
  name: string;
  from: number;
  to: number;
}

function literalsIn(source: string, start: number, end: number): LiteralValue[] {
  const out: LiteralValue[] = [];
  const slice = source.slice(start, end);
  for (const m of slice.matchAll(QUOTED)) {
    const content = m[3]!;
    if (!content) continue;
    const from = start + m.index + m[1]!.length + 1;
    out.push({ name: content, from, to: from + content.length });
  }
  return out;
}

/** The string or list/tuple of strings beginning at `start` of a masked Python source, else none. */
function literalAt(source: string, bare: string, start: number): LiteralValue[] {
  let i = start;
  while (i < bare.length && /\s/.test(bare[i]!)) i++;
  let j = i;
  if (/[rRuU]/.test(bare[j] ?? "") && (bare[j + 1] === '"' || bare[j + 1] === "'")) j++;
  const open = bare[j];
  if (open === '"' || open === "'") {
    const quote = bare.startsWith(open.repeat(3), j) ? open.repeat(3) : open;
    const close = bare.indexOf(quote, j + quote.length);
    if (close < 0) return [];
    const name = source.slice(j + quote.length, close);
    return name ? [{ name, from: j + quote.length, to: close }] : [];
  }
  if (open !== "[" && open !== "(") return [];
  const close = open === "[" ? "]" : ")";
  let depth = 0;
  for (let k = j; k < bare.length; k++) {
    if (bare[k] === open) depth++;
    else if (bare[k] === close && --depth === 0) return literalsIn(source, j + 1, k);
  }
  return [];
}

function startsWithLiteral(arg: PyArg): boolean {
  const value = arg.value.trimStart();
  return /^[rRuU]?["']/.test(value) || value.startsWith("[") || value.startsWith("(");
}

function literalArg(arg: PyArg, source: string, bare: string): LiteralValue[] {
  return startsWithLiteral(arg) ? literalAt(source, bare, arg.from) : [];
}

function templateCallValues(code: string, bare: string, name: string, args: PyArg[]): LiteralValue[] {
  if (name === "TemplateResponse") {
    for (const arg of args) {
      if (arg.key && !TEMPLATE_KEYWORDS.includes(arg.key)) continue;
      const values = literalArg(arg, code, bare);
      if (values.length) return values;
    }
    return [];
  }
  const keyword = args.find((arg) => arg.key && TEMPLATE_KEYWORDS.includes(arg.key));
  if (keyword) return literalArg(keyword, code, bare);
  const positional = args.filter((arg) => !arg.key);
  const arg = name === "render" ? positional[1] : positional[0];
  return arg ? literalArg(arg, code, bare) : [];
}

/** Whether the Python source has a render call or `template_name` assignment to read. */
export const mayNameTemplate = (text: string) => TEMPLATE_CALL_TOKEN.test(text) || TEMPLATE_NAME_TOKEN.test(text);

/** Template name strings in a Python file: render calls, response calls and `template_name`. */
export function pythonTemplateRefs(text: string): PythonTemplateReference[] {
  if (!mayNameTemplate(text)) return [];
  const { code, bare } = masks(text);
  const refs: PythonTemplateReference[] = [];
  const seen = new Set<string>();
  const add = (value: LiteralValue, kind: PythonTemplateReference["kind"]) => {
    if (!value.name) return;
    const key = `${value.from}:${value.to}:${value.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    const at = position(text, value.from);
    refs.push({ ...value, line: at.line, col: at.col, kind });
  };
  for (const m of bare.matchAll(TEMPLATE_CALL)) {
    const name = m[1]!;
    if (name === "render") {
      const before = bare.slice(Math.max(0, m.index - 32), m.index);
      if (/[\w.]$/.test(before) && !/\bshortcuts\.$/.test(before)) continue;
    }
    const open = m.index + m[0].lastIndexOf("(");
    for (const value of templateCallValues(code, bare, name, callArgs(code, bare, open))) add(value, "render");
  }
  for (const m of bare.matchAll(TEMPLATE_NAME_ASSIGN)) {
    for (const value of literalAt(code, bare, m.index + m[0].length)) add(value, "template_name");
  }
  return refs.sort((a, b) => a.from - b.from);
}

/** The `def` or `class` nearest above `offset`, for a view chooser row. */
export function pythonOwnerName(text: string, offset: number): string | null {
  const re = /^[ \t]*(?:async[ \t]+)?(?:def|class)[ \t]+(\w+)/gm;
  let owner: string | null = null;
  for (const m of text.matchAll(re)) {
    if ((m.index ?? 0) >= offset) break;
    owner = m[1]!;
  }
  return owner;
}

/** A template name without its `#partial` suffix (`file.html#partial` names `file.html`). */
export function templateFileOf(name: string): string {
  const hash = name.indexOf("#");
  return hash > 0 ? name.slice(0, hash) : name;
}

/**
 * Django template files `name` means from `from`: the project `templates` folder first when it
 * holds the name, then the app's own or closest `templates` folder.
 */
export function resolveDjangoTemplate(
  name: string,
  from: string,
  files: readonly string[],
  root: string | null = projectRoot(),
): string[] {
  return resolveTemplateInProject(templateFileOf(name), from, files, root);
}

function templateTargetsFor(
  name: string,
  from: string,
  files: readonly string[],
  root: string | null,
): TemplateTarget[] {
  return resolveDjangoTemplate(name, from, files, root).map((path) => ({
    path,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
    name: path,
  }));
}

const sameTarget = (a: TemplateTarget, b: TemplateTarget) =>
  a.path === b.path && a.range.start.line === b.range.start.line && a.range.start.col === b.range.start.col;

const sortTargets = (targets: TemplateTarget[]) =>
  targets.sort(
    (a, b) =>
      a.path.localeCompare(b.path) || a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col,
  );

export function pythonTemplateMarks(
  path: string,
  text: string,
  files: readonly string[],
  root: string | null = projectRoot(),
): LineMark[] {
  if (!files.length) return [];
  const groups = new Map<number, { names: Set<string>; targets: TemplateTarget[] }>();
  for (const ref of pythonTemplateRefs(text)) {
    const targets = templateTargetsFor(ref.name, path, files, root);
    if (!targets.length) continue;
    let group = groups.get(ref.line);
    if (!group) {
      group = { names: new Set<string>(), targets: [] };
      groups.set(ref.line, group);
    }
    group.names.add(ref.name);
    for (const target of targets)
      if (!group.targets.some((seen) => sameTarget(seen, target))) group.targets.push(target);
  }
  return [...groups.entries()].map(([line, { names, targets }]) => {
    const name = [...names].join(", ");
    return {
      line,
      mark: {
        source: "main",
        kind: "template",
        title: tx`Open Template ${name}`,
        chooserTitle: tx`Choose Template ${name}`,
        symbol: name,
        targets,
      },
    };
  });
}

export function templateTagMarks(
  path: string,
  text: string,
  files: readonly string[],
  root: string | null = projectRoot(),
  info: ParsedTemplate = parseDjangoTemplate(text),
): LineMark[] {
  const out: LineMark[] = [];
  const add = (ref: TemplateReference) => {
    const targets = templateTargetsFor(ref.name, path, files, root);
    if (!targets.length) return;
    out.push({
      line: ref.line,
      mark: {
        source: "main",
        kind: "template",
        title: tx`Open Template ${ref.name}`,
        chooserTitle: tx`Choose Template ${ref.name}`,
        symbol: ref.name,
        targets,
      },
    });
  };
  if (info.extends) add(info.extends);
  for (const include of info.includes) add(include);
  return out;
}

function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || path;
}

export function viewLineMark(path: string, targets: TemplateTarget[]): LineMark | null {
  if (!targets.length) return null;
  const normalized = ipcPath(path);
  const name = templateName(normalized) ?? fileName(normalized);
  return {
    line: 0,
    mark: {
      source: "views",
      kind: "view",
      title: tx("Go to View"),
      chooserTitle: tx`Choose View for ${name}`,
      symbol: name,
      targets,
    },
  };
}

export function blockLineMark(block: BlockDefinition, navigation: BlockNavigation): LineMark {
  const base = navigation.direction === "base";
  return {
    line: block.line,
    mark: {
      source: "main",
      kind: "block",
      title: base ? tx`Go to base block ${block.name}` : tx`Go to block override of ${block.name}`,
      chooserTitle: base ? tx`Choose Base Block for ${block.name}` : tx`Choose Block Override for ${block.name}`,
      symbol: block.name,
      targets: navigation.targets,
    },
  };
}

interface FileSearch {
  files: string[];
  /** False when the search failed, was cancelled, or stopped at its match limit. */
  complete: boolean;
}

async function searchFiles(pattern: string, include: string[] = []): Promise<FileSearch> {
  if (!pattern) return { files: [], complete: true };
  const paths: string[] = [];
  const query: SearchQuery = {
    pattern,
    isRegex: false,
    caseSensitive: true,
    wholeWord: false,
    include,
    exclude: [],
    scope: { kind: "project" },
    maxMatches: MAX_SEARCH_MATCHES,
    skipLargeFiles: true,
  };
  const summary = await streamSearch(nextRequestId(), query, (file) => paths.push(ipcPath(String(file.path)))).catch(
    () => null,
  );
  return {
    files: [...new Set(paths)].filter((path) => !EXCLUDED_PATH.test(path)),
    complete: summary !== null && !summary.limitHit && !summary.cancelled,
  };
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
  const batch = await call(commands.fsReadTexts(disk)).catch(() => null);
  if (Array.isArray(batch)) {
    disk.forEach((path, i) => {
      const text = batch[i];
      if (typeof text === "string") out.set(path, text);
    });
    return out;
  }
  const single = await Promise.all(disk.map((path) => call(commands.fsReadText(path)).catch(() => null)));
  disk.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") out.set(path, text);
  });
  return out;
}

const viewsCache = new Map<string, Promise<TemplateTarget[]>>();
const descendantsCache = new Map<string, Promise<DescendantTemplate[]>>();
let dataUsed = false;

/** Drops views and override answers; navigation is asked again only if a search answered it. */
export function forgetTemplateData() {
  viewsCache.clear();
  dropDescendants();
}

/**
 * Drops override answers after an in-memory template content edit. View targets depend on Python
 * sources and the template file list, not on template text, so the views cache stays.
 */
export function forgetTemplateContent() {
  dropDescendants();
}

function dropDescendants() {
  descendantsCache.clear();
  if (!dataUsed) return;
  dataUsed = false;
  invalidateNavigationProviders();
}

interface ViewSearch {
  targets: TemplateTarget[];
  complete: boolean;
}

/** Python lines (`render`, `render_to_string`, `TemplateResponse`, `template_name`) rendering `path`. */
export function templateViewTargets(path: string): Promise<TemplateTarget[]> {
  const targetPath = ipcPath(path);
  dataUsed = true;
  const cached = viewsCache.get(targetPath);
  if (cached) return cached;
  const read = computeViewTargets(targetPath).catch(() => ({ targets: [], complete: false }));
  const targets = read.then((result) => result.targets);
  viewsCache.set(targetPath, targets);
  void read.then(({ targets: found, complete }) => {
    if ((!found.length || !complete) && viewsCache.get(targetPath) === targets) viewsCache.delete(targetPath);
  });
  return targets;
}

async function computeViewTargets(targetPath: string): Promise<ViewSearch> {
  const files = await templateFiles();
  if (!files.length) return { targets: [], complete: true };
  const name = templateName(targetPath);
  if (!name) return { targets: [], complete: true };
  const root = projectRoot();
  const search = await searchFiles(name, ["*.py"]);
  const open = openEditorPaths()
    .map((path) => ipcPath(path))
    .filter((path) => path.endsWith(".py"));
  const texts = await readTemplateTexts([...new Set([...search.files, ...open])]);
  const targets: TemplateTarget[] = [];
  const seen = new Set<string>();
  for (const [file, text] of texts) {
    for (const ref of pythonTemplateRefs(text)) {
      if (!resolveDjangoTemplate(ref.name, file, files, root).includes(targetPath)) continue;
      const target: TemplateTarget = {
        path: file,
        range: { start: { line: ref.line, col: ref.col }, end: { line: ref.line, col: ref.col + ref.name.length } },
        name: pythonOwnerName(text, ref.from) ?? ref.name,
      };
      const key = `${file}\0${target.range.start.line}\0${target.range.start.col}\0${target.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
  }
  return { targets: sortTargets(targets), complete: search.complete };
}

interface DescendantTemplate {
  path: string;
  info: ParsedTemplate;
}

interface DescendantSearch {
  found: DescendantTemplate[];
  complete: boolean;
}

function descendantTemplates(
  path: string,
  files: readonly string[],
  root: string | null,
): Promise<DescendantTemplate[]> {
  const key = `${root ?? ""}\0${path}`;
  const cached = descendantsCache.get(key);
  if (cached) return cached;
  dataUsed = true;
  const read = descendantsOf(path, files, root).catch(() => ({ found: [], complete: false }));
  const found = read.then((result) => result.found);
  descendantsCache.set(key, found);
  void read.then((result) => {
    if ((!result.found.length || !result.complete) && descendantsCache.get(key) === found) descendantsCache.delete(key);
  });
  return found;
}

async function descendantsOf(path: string, files: readonly string[], root: string | null): Promise<DescendantSearch> {
  const fileSet = new Set(files);
  const seen = new Set([path]);
  const out: DescendantTemplate[] = [];
  let complete = true;
  const searches = new Map<string, Promise<FileSearch>>();
  const candidatesFor = (name: string) => {
    let search = searches.get(name);
    if (!search) {
      search = searchFiles(name);
      searches.set(name, search);
    }
    return search;
  };
  const visit = async (current: string, depth: number): Promise<void> => {
    if (depth >= MAX_EXTENDS_DEPTH || seen.size >= MAX_TEMPLATES) return;
    const name = templateName(current);
    if (!name) return;
    const search = await candidatesFor(name);
    if (!search.complete) complete = false;
    const candidates = search.files.filter((candidate) => fileSet.has(candidate) && !seen.has(candidate));
    if (!candidates.length) return;
    const texts = await readTemplateTexts(candidates);
    const children: string[] = [];
    for (const [candidate, text] of texts) {
      if (seen.has(candidate)) continue;
      const info = parseDjangoTemplate(text);
      if (!info.extends) continue;
      if (!resolveDjangoTemplate(info.extends.name, candidate, files, root).includes(current)) continue;
      seen.add(candidate);
      out.push({ path: candidate, info });
      children.push(candidate);
      if (seen.size >= MAX_TEMPLATES) break;
    }
    await Promise.all(children.map((child) => visit(child, depth + 1)));
  };
  await visit(path, 0);
  return { found: out, complete };
}

function blockTarget(path: string, block: BlockDefinition): TemplateTarget {
  return {
    path,
    range: {
      start: { line: block.nameLine, col: block.nameCol },
      end: { line: block.nameLine, col: block.nameCol + block.name.length },
    },
    name: block.name,
  };
}

function baseBlockTargets(
  path: string,
  info: ParsedTemplate,
  blockName: string,
  files: readonly string[],
  root: string | null,
): Promise<TemplateTarget[]> {
  if (!info.extends) return Promise.resolve([]);
  return ancestorsOf([{ path, info }], new Set([path]), 0, blockName, files, root);
}

async function ancestorsOf(
  level: Array<{ path: string; info: ParsedTemplate }>,
  seen: Set<string>,
  depth: number,
  blockName: string,
  files: readonly string[],
  root: string | null,
): Promise<TemplateTarget[]> {
  if (!level.length || depth >= MAX_EXTENDS_DEPTH) return [];
  const candidates = new Set<string>();
  for (const { path, info } of level) {
    if (!info.extends) continue;
    for (const parent of resolveDjangoTemplate(info.extends.name, path, files, root))
      if (!seen.has(parent)) candidates.add(parent);
  }
  if (!candidates.size) return [];
  const texts = await readTemplateTexts([...candidates]);
  const next: Array<{ path: string; info: ParsedTemplate }> = [];
  const found: TemplateTarget[] = [];
  for (const [parentPath, text] of texts) {
    seen.add(parentPath);
    const parentInfo = parseDjangoTemplate(text);
    const block = parentInfo.blocks.find((candidate) => candidate.name === blockName);
    if (block) found.push(blockTarget(parentPath, block));
    if (parentInfo.extends) next.push({ path: parentPath, info: parentInfo });
  }
  if (found.length) return sortTargets(found);
  return ancestorsOf(next, seen, depth + 1, blockName, files, root);
}

async function overrideBlockTargets(
  path: string,
  blockName: string,
  files: readonly string[],
  root: string | null,
): Promise<TemplateTarget[]> {
  const descendants = await descendantTemplates(path, files, root);
  const targets: TemplateTarget[] = [];
  for (const { path: childPath, info } of descendants) {
    const block = info.blocks.find((candidate) => candidate.name === blockName);
    if (block) targets.push(blockTarget(childPath, block));
  }
  return sortTargets(targets);
}

/**
 * Where a block goes: the matching block of the nearest base template that defines it, else
 * the blocks overriding it in templates that extend this one.
 */
export async function blockTargetsFor(
  path: string,
  text: string,
  blockName: string,
  options: { files?: readonly string[]; root?: string | null; info?: ParsedTemplate } = {},
): Promise<BlockNavigation | null> {
  const from = ipcPath(path);
  const files = options.files ?? (await templateFiles());
  const root = options.root !== undefined ? options.root : projectRoot();
  const info = options.info ?? parseDjangoTemplate(text);
  const base = await baseBlockTargets(from, info, blockName, files, root);
  if (base.length) return { direction: "base", targets: base };
  const overrides = await overrideBlockTargets(from, blockName, files, root);
  return overrides.length ? { direction: "override", targets: overrides } : null;
}

const within = (ref: TemplateReference, offset: number) => offset >= ref.from && offset <= ref.to;

const urlTagAt = (info: ParsedTemplate, offset: number) => info.urls.find((ref) => within(ref, offset)) ?? null;

const URL_TAG_HEAD = /^\{%-?\s*url(?![\w])/;
const TEMPLATE_NAME_TAG_HEAD = /^\{%-?\s*(?:extends|include)(?![\w])/;

/**
 * Cheap gate before copying and parsing the document: the last `{%` on the caret's line must be
 * unclosed and start a tag whose name matches `head`. Django's own template lexer matches tags
 * with a single-line regex (no DOTALL), so a `{%` on an earlier line cannot open this tag; the
 * grammar's `\s` only matched such invalid multi-line tags by accident. Comments and raw blocks
 * are still rejected after the gate by `rawTemplateRegion`.
 */
function tagHeadAt(ctx: CompletionContext, head: RegExp): boolean {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = ctx.state.sliceDoc(line.from, ctx.pos);
  const start = before.lastIndexOf("{%");
  return start >= 0 && !before.includes("%}", start) && head.test(before.slice(start));
}

/** Whether `offset` is inside a `{# … #}` comment or the raw content of `{% comment %}` / `{% verbatim %}`. */
function rawTemplateRegion(text: string, offset: number, tree?: Tree): boolean {
  let inside = false;
  walk((tree ?? djangoTemplateParser.parse(text)).topNode, (node) => {
    if (
      (node.name === "Comment" || node.name === "CommentBody" || node.name === "VerbatimBody") &&
      node.from <= offset &&
      offset <= node.to
    )
      inside = true;
  });
  return inside;
}

/** A quoted `{% url %}` name still being typed, before the tag or its quote closes. */
function inProgressUrlRef(text: string, offset: number, tree?: Tree): TemplateReference | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const match = /^\{%\s*url(?![\w])\s*(['"])([^'"\\\r\n]*)$/.exec(head);
  if (!match || rawTemplateRegion(text, offset, tree)) return null;
  const name = match[2]!;
  const from = offset - name.length;
  const at = position(text, from);
  return { name, from, to: offset, line: at.line, col: at.col };
}

function relativePath(path: string): string {
  const root = projectRoot();
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** URL names of the project in the first quoted argument of `{% url %}`. */
export async function djangoTemplateUrlCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  if (ctx.aborted || !tagHeadAt(ctx, URL_TAG_HEAD)) return null;
  const text = templateText(ctx.state.doc);
  const tree = templateTree(ctx.state.doc);
  const parsed = urlTagAt(parseDjangoTemplate(text, tree), ctx.pos);
  // A quote the parser left open can swallow the tag's `%}` or later lines; read the tag up to the caret.
  const ref =
    parsed && !parsed.name.includes("%}") && !/[\r\n]/.test(parsed.name)
      ? parsed
      : inProgressUrlRef(text, ctx.pos, tree);
  if (!ref) return null;
  const names = await projectUrlNames();
  if (ctx.aborted || !names.length) return null;
  return {
    from: ref.from,
    to: ref.to,
    validFor: /^[\w:.-]*$/,
    options: names.map((u) => ({
      label: u.name,
      type: "constant",
      typeText: relativePath(u.path),
      boost: 50,
    })),
  };
}

export function djangoTemplateUrlCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: djangoTemplateUrlCompletion }])
    : [];
}

interface UrlArgumentCompletion {
  name: string;
  from: number;
  prefix: string;
  used: Set<string>;
  positional: number;
}

/** The `{% url %}` tag around `offset` when the caret is in its arguments, after the quoted URL name. */
function urlArgumentCompletionAt(text: string, offset: number, tree?: Tree): UrlArgumentCompletion | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const open = /^\{%-?\s*url(?![\w])\s+/.exec(head);
  if (!open || rawTemplateRegion(text, offset, tree)) return null;
  let i = open[0].length;
  const quote = head[i];
  if (quote !== "'" && quote !== '"') return null;
  let name = "";
  let closed = false;
  for (i++; i < head.length; i++) {
    const c = head[i]!;
    if (c === "\\") {
      if (i + 1 >= head.length) return null;
      name += head[i + 1]!;
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") return null;
    if (c === quote) {
      closed = true;
      i++;
      break;
    }
    name += c;
  }
  if (!closed || !name) return null;
  const rest = head.slice(i);
  const tokens: Array<{ from: number; to: number; text: string; quoted: boolean }> = [];
  let tokenFrom = -1;
  let tokenText = "";
  let tokenQuoted = false;
  let quoted: string | null = null;
  for (let j = 0; j < rest.length; j++) {
    const d = rest[j]!;
    if (quoted) {
      if (d === "\\" && j + 1 < rest.length) {
        tokenText += d + rest[j + 1]!;
        j++;
        continue;
      }
      if (d === "\n" || d === "\r") return null;
      tokenText += d;
      if (d === quoted) quoted = null;
      continue;
    }
    if (/\s/.test(d)) {
      if (tokenFrom >= 0) {
        tokens.push({ from: i + tokenFrom, to: i + j, text: tokenText, quoted: tokenQuoted });
        tokenFrom = -1;
        tokenText = "";
        tokenQuoted = false;
      }
      continue;
    }
    if (d === "\n" || d === "\r") return null;
    if (tokenFrom < 0) {
      tokenFrom = j;
      tokenQuoted = d === "'" || d === '"';
    }
    if (d === "'" || d === '"') quoted = d;
    tokenText += d;
  }
  if (quoted) return null;
  let prefix = "";
  let from = offset;
  if (tokenFrom >= 0) {
    if (tokenQuoted || tokenText.includes("=") || tokenText === "as" || !/^\w*$/.test(tokenText)) return null;
    prefix = tokenText;
    from = i + tokenFrom;
  }
  if (tokens.some((token) => !token.quoted && (token.text === "as" || token.text.endsWith("=")))) return null;
  const used = new Set<string>();
  let positional = 0;
  for (const token of tokens) {
    const key = /^([A-Za-z_]\w*)=/.exec(token.text)?.[1];
    if (key) used.add(key);
    else positional++;
  }
  return { name, from, prefix, used, positional };
}

/** Route parameter names of the quoted `{% url %}` name as `name=` keyword arguments after it. */
export async function djangoTemplateUrlArgumentCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  if (ctx.aborted || !tagHeadAt(ctx, URL_TAG_HEAD)) return null;
  const text = templateText(ctx.state.doc);
  const at = urlArgumentCompletionAt(text, ctx.pos, templateTree(ctx.state.doc));
  if (!at) return null;
  const index = await projectUrlIndex();
  if (ctx.aborted || !index.names.length) return null;
  const names = new Set<string>();
  for (const url of index.names) {
    if (url.name !== at.name || !url.params) continue;
    for (const [index, arg] of url.params.args.entries()) {
      if (!arg.name || index < at.positional || at.used.has(arg.name)) continue;
      if (arg.name.startsWith(at.prefix)) names.add(arg.name);
    }
  }
  const options = [...names].sort();
  if (!options.length) return null;
  return {
    from: at.from,
    to: ctx.pos,
    validFor: /^\w*$/,
    options: options.map((name) => ({ label: `${name}=`, type: "property", boost: 10 })),
  };
}

export function djangoTemplateUrlArgumentCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: djangoTemplateUrlArgumentCompletion }])
    : [];
}

/** Whether text before `offset` has an `extends` tag, outside comments and raw blocks. */
function hasExtendsTagBefore(text: string, offset: number, tree?: Tree): boolean {
  let found = false;
  walk((tree ?? djangoTemplateParser.parse(text)).topNode, (node) => {
    if (found || node.name !== "Tag" || node.from >= offset) return;
    const tagName = node.getChild("TagName");
    if (tagName && nodeText(tagName, text) === "extends") found = true;
  });
  return found;
}

/** A quoted `{% extends %}` or `{% include %}` name still being typed, before the tag or its quote closes. */
function inProgressTemplateRef(text: string, offset: number, tree?: Tree): TemplateReference | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const match = /^\{%\s*(extends|include)(?![\w])\s*(['"])([^'"\\\r\n]*)$/.exec(head);
  if (!match || rawTemplateRegion(text, offset, tree)) return null;
  if (match[1] === "extends" && hasExtendsTagBefore(text, start, tree)) return null;
  const name = match[3]!;
  const from = offset - name.length;
  const at = position(text, from);
  return { name, from, to: offset, line: at.line, col: at.col };
}

/** The `extends` or `include` template name under `offset`, including one still being typed. */
export function templateNameRefAt(text: string, offset: number, tree?: Tree): TemplateReference | null {
  if (!text.includes("extends") && !text.includes("include")) return null;
  const info = parseDjangoTemplate(text, tree);
  const parsed = [info.extends, ...info.includes].find((ref) => ref !== null && within(ref, offset)) ?? null;
  const ref =
    parsed && !parsed.name.includes("%}") && !/[\r\n]/.test(parsed.name)
      ? parsed
      : inProgressTemplateRef(text, offset, tree);
  if (!ref) return null;
  if (ref.name && !isTemplateName(ref.name)) return null;
  return ref;
}

/** Template names in the first quoted argument of `{% extends %}` and `{% include %}`. */
export function djangoTemplateNameCompletion(path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    if (ctx.aborted || !tagHeadAt(ctx, TEMPLATE_NAME_TAG_HEAD)) return null;
    const text = templateText(ctx.state.doc);
    const ref = templateNameRefAt(text, ctx.pos, templateTree(ctx.state.doc));
    if (!ref) return null;
    const files = await templateFiles();
    if (ctx.aborted) return null;
    const self = ipcPath(path);
    const names = new Set(
      files
        .filter((file) => file !== self)
        .map((file) => templateName(file))
        .filter((name): name is string => typeof name === "string" && name !== "" && isTemplateName(name)),
    );
    if (!names.size) return null;
    return {
      from: ref.from,
      to: ref.to,
      validFor: /^[^"'\n]*$/,
      options: [...names].sort().map((label) => ({ label, type: "file", boost: 50 })),
    };
  };
}

export function djangoTemplateNameCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: djangoTemplateNameCompletion(doc.path) }])
    : [];
}

async function templateUrlTargets(ref: TemplateReference): Promise<NavigationMatch | null> {
  if (!ref.name) return null;
  const names = (await projectUrlNames().catch(() => [])).filter((u) => u.name === ref.name);
  if (!names.length) return null;
  return {
    from: ref.from,
    to: ref.to,
    targets: names.map(({ path, range, name }) => ({ path, range, name })),
  };
}

/** Go to Declaration on `extends` / `include` names, `{% url %}` URL names and `{% block %}` names. */
export async function djangoTemplateNavigation(
  path: string,
  text: string,
  offset: number,
): Promise<NavigationMatch | null> {
  const info = parseDjangoTemplate(text);
  const url = urlTagAt(info, offset);
  if (url) return templateUrlTargets(url);
  const from = ipcPath(path);
  const files = await templateFiles();
  const root = projectRoot();
  let tag = info.includes.find((ref) => within(ref, offset));
  if (!tag && info.extends && within(info.extends, offset)) tag = info.extends;
  if (tag) {
    const targets = templateTargetsFor(tag.name, from, files, root);
    return targets.length ? { from: tag.from, to: tag.to, targets } : null;
  }
  const block = info.blocks.find((candidate) => offset >= candidate.nameFrom && offset <= candidate.nameTo);
  if (!block) return null;
  const navigation = await blockTargetsFor(from, text, block.name, { files, root, info });
  return navigation ? { from: block.nameFrom, to: block.nameTo, targets: navigation.targets } : null;
}
