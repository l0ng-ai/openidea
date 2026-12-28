/**
 * Jinja2 template inspection: `{% extends %}`, `{% include %}`, `{% import %}` and `{% from %}`
 * names that resolve to no template in the file's own or closest `templates` folder, with a quick
 * fix that creates the missing template in the project's `templates` folder. A name that an
 * installed package or another folder of the project may answer is not reported.
 */
import type { Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  offsetsToRange,
  onLibraryRootsChanged,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  createTemplate as createTemplateFile,
  forgetTemplates,
  isTemplateFilesChange,
  isTemplateName,
  isTemplateRootSource,
  resolveTemplate,
  templateFiles,
  templateNameAt,
  templatesElsewhere,
} from "@/editor/templateResolution";
import { tx } from "@/platform/i18n";
import { onIndexListChanged } from "@/platform/indexState";
import {
  JINJA_MISSING_TEMPLATE_INSPECTION,
  JINJA_MISSING_TEMPLATE_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { onIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";

/** Larger templates are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const DELAY_MS = 300;
const TAG_NAMES = new Set(["extends", "include", "import", "from"]);
/** What may follow a literal template name in the tag: a list separator or a keyword, not an operator. */
const CONTINUE_AFTER = /^(?:,|\]|\)|(?:if|else|ignore|with|without|as|import|only|recursive)\b)/;

const projectRoot = () => useProject.getState().project?.root ?? null;

export interface TemplateReference {
  name: string;
  /** Offsets of the name inside its quotes. */
  from: number;
  to: number;
}

interface Literal {
  /** Offsets of the opening and closing quotes. */
  open: number;
  close: number;
  value: string;
}

/** The next `{%`, `{{` or `{#` at or after `from`, or -1. */
function nextTagStart(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] !== "{") continue;
    const next = text[i + 1];
    if (next === "%" || next === "{" || next === "#") return i;
  }
  return -1;
}

/** The index of the `%}` closing the tag at `from`, outside quoted strings, or -1. */
function tagEndIndex(text: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "%" && text[i + 1] === "}") return i;
  }
  return -1;
}

/** The index just after the `}}` closing the expression at `from`, outside quoted strings, or -1. */
function expressionEnd(text: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "}" && text[i + 1] === "}") return i + 2;
  }
  return -1;
}

/** The index just after the `end<keyword>` tag closing the block at `from`, or -1. */
function blockEnd(text: string, from: number, keyword: string): number {
  const pattern = new RegExp(String.raw`\{%[-+]?\s*end${keyword}\s*[-+]?%\}`, "g");
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  return match ? match.index + match[0].length : -1;
}

/** Quoted string literals in `text` between `start` and `end`, single-line like Jinja template names. */
function stringLiterals(text: string, start: number, end: number): Literal[] {
  const out: Literal[] = [];
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch !== '"' && ch !== "'") {
      i++;
      continue;
    }
    const open = i;
    let j = open + 1;
    while (j < end && text[j] !== ch && text[j] !== "\n") {
      if (text[j] === "\\") j++;
      j++;
    }
    if (j >= end || text[j] !== ch) break;
    out.push({ open, close: j, value: text.slice(open + 1, j) });
    i = j + 1;
  }
  return out;
}

function maskedText(text: string, start: number, end: number, literals: readonly Literal[]): string {
  let out = "";
  let at = start;
  for (const literal of literals) {
    out += text.slice(at, literal.open) + " ".repeat(literal.close - literal.open + 1);
    at = literal.close + 1;
  }
  return out + text.slice(at, end);
}

/**
 * The literal template names of `extends`, `include`, `import` and `from` tags, in source order,
 * with the offsets of the name inside its quotes. Comments, raw/verbatim/comment blocks, dynamic
 * or concatenated expressions, invalid names and includes with `ignore missing` are skipped.
 */
export function jinjaTemplateReferences(text: string): TemplateReference[] {
  const out: TemplateReference[] = [];
  let i = 0;
  while (i < text.length) {
    const tagStart = nextTagStart(text, i);
    if (tagStart < 0) break;
    const marker = text.slice(tagStart, tagStart + 2);
    if (marker === "{#") {
      const close = text.indexOf("#}", tagStart + 2);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    if (marker === "{{") {
      const close = expressionEnd(text, tagStart + 2);
      if (close < 0) break;
      i = close;
      continue;
    }
    const innerEnd = tagEndIndex(text, tagStart + 2);
    if (innerEnd < 0) break;
    const innerStart = tagStart + 2;
    i = innerEnd + 2;
    const head = /^[-+]?\s*([A-Za-z_]\w*)/.exec(text.slice(innerStart, innerEnd));
    if (!head) continue;
    const keyword = head[1]!;
    if (keyword === "raw" || keyword === "verbatim" || keyword === "comment") {
      const close = blockEnd(text, i, keyword);
      if (close < 0) break;
      i = close;
      continue;
    }
    if (!TAG_NAMES.has(keyword)) continue;
    const bodyStart = innerStart + head[0].length;
    // `-%}` / `+%}` is whitespace control, not part of the tag body.
    const bodyEnd =
      innerEnd > bodyStart && (text[innerEnd - 1] === "-" || text[innerEnd - 1] === "+") ? innerEnd - 1 : innerEnd;
    const literals = stringLiterals(text, bodyStart, bodyEnd);
    if (/\bignore\s+missing\b/.test(maskedText(text, bodyStart, bodyEnd, literals))) continue;
    for (const literal of literals) {
      if (!literal.value) continue;
      const at = literal.open + 1;
      const ref = templateNameAt("jinja", text, at);
      if (!ref || ref.from !== at || ref.to !== literal.close || ref.name !== literal.value) continue;
      const after = text.slice(literal.close + 1, bodyEnd).trimStart();
      if (after && !CONTINUE_AFTER.test(after)) continue;
      if (!isTemplateName(ref.name)) continue;
      out.push(ref);
    }
  }
  return out;
}

/** References in `text` that `files` does not resolve, in source order. */
export function missingJinjaTemplates(
  path: string,
  text: string,
  files: readonly string[],
  roots?: readonly string[],
): TemplateReference[] {
  if (!files.length) return [];
  const from = ipcPath(path);
  const out: TemplateReference[] = [];
  for (const ref of jinjaTemplateReferences(text)) {
    if (resolveTemplate(ref.name, from, files, roots).length) continue;
    out.push(ref);
  }
  return out;
}

async function createTemplate(root: string, name: string): Promise<void> {
  try {
    await createTemplateFile(root, name);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx`Cannot create template '${name}'`,
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

export function jinjaTemplateInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.virtual || (ctx.language !== "jinja" && ctx.language !== "jinja-html")) return [];
  const path = ctx.path;
  const plugin = ViewPlugin.define((view) => {
    const release = holdFileDiagnostics(path, JINJA_MISSING_TEMPLATE_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let generation = 0;
    let offFs = () => {};
    let offIndex = () => {};
    let offRoots = () => {};
    let offProfile = () => {};
    let offLibraries = () => {};

    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void check(), delay);
    };

    const publish = (doc: Text, found: TemplateReference[]) => {
      setFileDiagnostics(
        path,
        JINJA_MISSING_TEMPLATE_PRODUCER,
        found.map((problem) => ({
          range: offsetsToRange(doc, problem.from, problem.to),
          severity: "warning",
          message: tx`Template '${problem.name}' not found`,
          source: "Jinja2",
          code: null,
        })),
      );
    };

    const check = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const enabled = inspectionProfile()[JINJA_MISSING_TEMPLATE_INSPECTION]?.enabled !== false;
      let found: TemplateReference[] = [];
      if (enabled && doc.length <= MAX_LENGTH) {
        const text = doc.toString();
        const mayName = ["extends", "include", "import", "from"].some((name) => text.includes(name));
        if (mayName) {
          const files = await templateFiles();
          if (destroyed || current !== generation || view.state.doc !== doc) return;
          // The index may still be building: report nothing rather than every template as missing.
          if (files.length) found = missingJinjaTemplates(path, text, files);
          if (found.length) {
            const elsewhere = await templatesElsewhere(new Set(found.map((problem) => problem.name)));
            found = found.filter((problem) => !elsewhere.has(problem.name));
          }
        }
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      value.found = found;
      publish(doc, found);
    };

    const value = {
      /** What the last check found; none from an edit until the next one. */
      found: [] as TemplateReference[],
      update: (u: { docChanged: boolean }) => {
        if (!u.docChanged) return;
        value.found = [];
        schedule(DELAY_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offFs();
        offIndex();
        offRoots();
        offProfile();
        offLibraries();
        release();
      },
    };

    offFs = onIdeEvent("fsChanged", (event) => {
      const changed = [...event.created, ...event.modified, ...event.removed].map(String);
      if (!changed.some((p) => isTemplateFilesChange(p))) return;
      if (
        [...event.created, ...event.removed].some((p) => isTemplateFilesChange(String(p))) ||
        event.modified.some((p) => isTemplateRootSource(String(p)))
      )
        forgetTemplates();
      schedule(DELAY_MS);
    });
    offIndex = onIndexListChanged(() => {
      forgetTemplates();
      schedule(0);
    });
    offRoots = onIdeEvent("projectRootsChanged", () => {
      forgetTemplates();
      schedule(0);
    });
    offProfile = subscribeInspectionProfile(() => schedule(0));
    offLibraries = onLibraryRootsChanged(() => schedule(0));
    void check();
    return value;
  });

  /** The fix of each problem that `from`–`to` touches, once per missing template. */
  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly || inspectionProfile()[JINJA_MISSING_TEMPLATE_INSPECTION]?.enabled === false) return [];
    const root = projectRoot();
    if (!root) return [];
    const doc = view.state.doc;
    const out: ContributedIntention[] = [];
    const seen = new Set<string>();
    for (const problem of view.plugin(plugin)?.found ?? []) {
      if (from > problem.to || to < problem.from || seen.has(problem.name)) continue;
      seen.add(problem.name);
      out.push({
        id: `jinja.createTemplate:${problem.from}:${problem.name}`,
        label: tx`Create template '${problem.name}'`,
        quickFix: true,
        emphasis: true,
        run: async () => {
          // The document may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const current = projectRoot();
          if (current) await createTemplate(current, problem.name);
        },
      });
    }
    return out;
  };

  return [
    plugin,
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
