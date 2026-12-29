/**
 * Django template block names: completion in `{% block %}` from the blocks defined by the templates
 * the current template extends through its literal `{% extends "base.html" %}` chain (nearest base
 * template first, leaving out blocks the template already defines), and the open block's name in
 * `{% endblock %}`. Comments and `{% comment %}` / `{% verbatim %}` content are skipped.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { editorsFor, type EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { templateFiles } from "@/editor/templateResolution";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { parseDjangoTemplate, resolveDjangoTemplate, type ParsedTemplate } from "./templates";

/** How deep an `extends` chain is followed. */
const MAX_EXTENDS_DEPTH = 16;
/** Language-data key carrying the edited template's path to the completion source. */
const TEMPLATE_PATH_KEY = "openideaDjangoTemplatePath";
const VALID_FOR = /^[\w-]*$/;

const projectRoot = () => useProject.getState().project?.root ?? null;

function relativePath(path: string): string {
  const root = projectRoot();
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void) {
  visit(node);
  for (let child = node.firstChild; child; child = child.nextSibling) walk(child, visit);
}

/** Whether `offset` is inside a `{# … #}` comment or the raw content of `{% comment %}` / `{% verbatim %}`. */
function rawTemplateRegion(text: string, offset: number): boolean {
  let inside = false;
  walk(djangoTemplateParser.parse(text).topNode, (node) => {
    if (
      (node.name === "Comment" || node.name === "CommentBody" || node.name === "VerbatimBody") &&
      node.from <= offset &&
      offset <= node.to
    )
      inside = true;
  });
  return inside;
}

type BlockTagKind = "block" | "endblock";

interface InProgressBlockTag {
  kind: BlockTagKind;
  /** The name typed after the tag keyword. */
  prefix: string;
}

/** The `{% block name` or `{% endblock name` tag still open at `offset`, with the name typed so far. */
function inProgressBlockTag(text: string, offset: number): InProgressBlockTag | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const match = /^\{%\s*(block|endblock)\s+([\w-]*)$/.exec(head);
  if (!match || rawTemplateRegion(text, offset)) return null;
  return { kind: match[1] as BlockTagKind, prefix: match[2]! };
}

const TAG_HEAD = /^\s*([A-Za-z_]\w*)(?:\s+([\s\S]*))?$/;
const RAW_END_TAG = {
  comment: /\{%\s*endcomment\b[\s\S]*?%\}/,
  verbatim: /\{%\s*endverbatim\b[\s\S]*?%\}/,
};

/** The innermost `{% block name %}` open at `offset`, skipping comments and verbatim content. */
function openBlockAt(text: string, offset: number): string | null {
  const source = text.slice(0, offset);
  const stack: string[] = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith("{#", i)) {
      const close = source.indexOf("#}", i + 2);
      const line = source.indexOf("\n", i + 2);
      if (close >= 0 && (line < 0 || close < line)) {
        i = close + 2;
        continue;
      }
      // An unterminated `{#` runs to the end of its line.
      if (line < 0) break;
      i = line + 1;
      continue;
    }
    if (!source.startsWith("{%", i)) {
      i++;
      continue;
    }
    const close = source.indexOf("%}", i + 2);
    const next = source.indexOf("{%", i + 2);
    if (close < 0 || (next >= 0 && next < close)) {
      if (next < 0) break;
      i = next;
      continue;
    }
    const head = TAG_HEAD.exec(source.slice(i + 2, close));
    const name = head?.[1] ?? "";
    if (name === "comment" || name === "verbatim") {
      const end = RAW_END_TAG[name].exec(source.slice(close + 2));
      if (!end) break;
      i = close + 2 + end.index + end[0].length;
      continue;
    }
    const argument = head?.[2]?.trim() ?? "";
    if (name === "block") {
      const blockName = argument.split(/\s+/)[0];
      if (blockName) stack.push(blockName);
    } else if (name === "endblock") {
      stack.pop();
    }
    i = close + 2;
  }
  return stack.length ? stack[stack.length - 1]! : null;
}

interface CachedBase {
  /** The text the blocks were parsed from. */
  text: string;
  info: ParsedTemplate;
}
/** Base templates parsed before, keyed by path; reused while their text is unchanged. */
const bases = new Map<string, CachedBase>();
/** Texts read from disk, by path; never the unsaved text of an open editor. */
const diskTexts = new Map<string, string>();
/** Counts the clears: a read started before one may hold the text from before the change. */
let diskGeneration = 0;

/** Drops the cached base templates; called when template files change on disk. */
export function forgetTemplateBlocks() {
  diskGeneration++;
  bases.clear();
  diskTexts.clear();
}

function parsedBase(path: string, text: string): ParsedTemplate {
  const cached = bases.get(path);
  if (cached && cached.text === text) return cached.info;
  const info = parseDjangoTemplate(text);
  bases.set(path, { text, info });
  return info;
}

async function readTemplateTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const disk: string[] = [];
  for (const path of new Set(paths)) {
    const open = editorsFor(path)[0];
    if (open) {
      out.set(path, open.view.state.doc.toString());
      continue;
    }
    const cached = diskTexts.get(path);
    if (cached === undefined) disk.push(path);
    else out.set(path, cached);
  }
  if (!disk.length) return out;
  const generation = diskGeneration;
  const read = (path: string, text: string) => {
    out.set(path, text);
    if (generation === diskGeneration) diskTexts.set(path, text);
  };
  const batch = await call(commands.fsReadTexts(disk)).catch(() => null);
  if (Array.isArray(batch)) {
    disk.forEach((path, i) => {
      const text = batch[i];
      if (typeof text === "string") read(path, text);
    });
    return out;
  }
  const single = await Promise.all(disk.map((path) => call(commands.fsReadText(path)).catch(() => null)));
  disk.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") read(path, text);
  });
  return out;
}

interface BaseBlock {
  name: string;
  /** The base template defining it. */
  path: string;
}

/** Block names of the templates `info` extends, nearest base template first. */
async function baseBlocks(
  path: string,
  info: ParsedTemplate,
  files: readonly string[],
  root: string | null,
): Promise<BaseBlock[]> {
  const seen = new Set([path]);
  const out: BaseBlock[] = [];
  const taken = new Set<string>();
  let level: Array<{ path: string; info: ParsedTemplate }> = [{ path, info }];
  for (let depth = 0; depth < MAX_EXTENDS_DEPTH && level.length; depth++) {
    const candidates: string[] = [];
    for (const item of level) {
      if (!item.info.extends) continue;
      for (const parent of resolveDjangoTemplate(item.info.extends.name, item.path, files, root)) {
        if (seen.has(parent)) continue;
        seen.add(parent);
        candidates.push(parent);
      }
    }
    if (!candidates.length) break;
    // oxlint-disable-next-line no-await-in-loop -- the next level's base templates are only known after this one is read
    const texts = await readTemplateTexts(candidates);
    const next: Array<{ path: string; info: ParsedTemplate }> = [];
    for (const candidate of candidates) {
      const text = texts.get(candidate);
      if (text === undefined) continue;
      const baseInfo = parsedBase(candidate, text);
      for (const block of baseInfo.blocks) {
        if (taken.has(block.name)) continue;
        taken.add(block.name);
        out.push({ name: block.name, path: candidate });
      }
      if (baseInfo.extends) next.push({ path: candidate, info: baseInfo });
    }
    level = next;
  }
  return out;
}

/** Block names in `{% block %}` from the extends chain, and the open block's name in `{% endblock %}`. */
export async function djangoTemplateBlockCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = ctx.state.sliceDoc(line.from, ctx.pos);
  if (!before.includes("{%")) return null;
  const text = ctx.state.doc.toString();
  const tag = inProgressBlockTag(text, ctx.pos);
  if (!tag) return null;
  const from = ctx.pos - tag.prefix.length;
  if (tag.kind === "endblock") {
    const name = openBlockAt(text, ctx.pos);
    return name ? { from, validFor: VALID_FOR, options: [{ label: name, type: "property", boost: 50 }] } : null;
  }
  const info = parseDjangoTemplate(text);
  if (!info.extends) return null;
  const path = ipcPath(ctx.state.languageDataAt<string>(TEMPLATE_PATH_KEY, ctx.pos)[0] ?? "");
  const files = await templateFiles();
  if (ctx.aborted || !files.length) return null;
  const blocks = await baseBlocks(path, info, files, projectRoot()).catch(() => []);
  if (ctx.aborted || !blocks.length) return null;
  const defined = new Set(info.blocks.map((block) => block.name));
  const options = blocks
    .filter((block) => !defined.has(block.name))
    .map((block) => ({
      label: block.name,
      type: "property",
      typeText: relativePath(block.path),
      boost: 50,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  if (!options.length) return null;
  return { from, validFor: VALID_FOR, options };
}

export function djangoTemplateBlockCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [
        { openideaCompletion: djangoTemplateBlockCompletion, [TEMPLATE_PATH_KEY]: doc.path },
      ])
    : [];
}
