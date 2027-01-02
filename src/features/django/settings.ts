/**
 * Django settings constants in Python code: after `settings.` (imported from `django.conf`, or through
 * `import django.conf` and aliases) the module-level constants assigned in the project's `settings.py`
 * files and `settings` packages complete, and Go to Declaration opens their assignment.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { topLevelBindings } from "@/editor/lsp/semantic/python/imports";
import { invalidateNavigationProviders, type NavigationMatch } from "@/editor/navigationProviders";
import { call, commands, type Range } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { masks } from "./pyscan";
import { templateText } from "./templateSnapshot";

export interface SettingDeclaration {
  name: string;
  path: string;
  /** The name in its assignment (0-based line, UTF-16 column). */
  range: Range;
}

const brackets = (line: string) => (line.match(/[([{]/g)?.length ?? 0) - (line.match(/[)\]}]/g)?.length ?? 0);

/** The module-level assignments of a settings file: top-level blocks included, def/class bodies left out. */
export function parseSettings(path: string, src: string): SettingDeclaration[] {
  const { bare } = masks(src);
  const out: SettingDeclaration[] = [];
  const lines = bare.split("\n");
  let skipIndent: number | null = null;
  let depth = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    const lead = /^\s*/.exec(line)![0];
    const indent = lead.length;
    const trimmed = line.slice(indent);
    if (!trimmed) continue;
    // The end of a docstring at column 0 does not end a def/class.
    if (/^(?:"""|''')\s*$/.test(line)) continue;
    // A value spanning several lines: its continuation lines are no assignments of their own.
    if (depth > 0) {
      depth = Math.max(0, depth + brackets(trimmed));
      continue;
    }
    if (skipIndent !== null && indent <= skipIndent) skipIndent = null;
    if (skipIndent === null && /^(?:async\s+)?(?:def|class)\b/.test(trimmed)) {
      skipIndent = indent;
      depth = Math.max(0, depth + brackets(trimmed));
      continue;
    }
    if (skipIndent !== null) {
      depth = Math.max(0, depth + brackets(trimmed));
      continue;
    }
    const m = /^(\s*)([A-Za-z_]\w*)\s*(?::\s*[^=\s][^=\n]*)?=(?!=)/.exec(line);
    if (m && !/^__.*__$/.test(m[2]!)) {
      const name = m[2]!;
      const col = m[1]!.length;
      out.push({
        name,
        path,
        range: { start: { line: lineIndex, col }, end: { line: lineIndex, col: col + name.length } },
      });
    }
    depth = Math.max(0, depth + brackets(trimmed));
  }
  return out;
}

const installed = (path: string) => /\/(?:site-packages|node_modules|\.venv|venv)(?:\/|$)/.test(path);

/** Project files of this name, installed packages left out. */
const named = async (name: string) =>
  (await call(commands.findFilesNamed(name))).map((p) => ipcPath(String(p))).filter((p) => !installed(p));

const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** The Python files of a package, at any depth. */
async function pythonFiles(dir: string): Promise<string[]> {
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  const found = entries.map((e) => {
    const path = `${dir}/${e.name}`;
    if (e.ignored || e.excluded || installed(path)) return [];
    if (e.kind === "dir") return pythonFiles(path);
    return path.endsWith(".py") ? [path] : [];
  });
  return (await Promise.all(found)).flat();
}

/** The project's settings.py files and the files of its settings packages. */
export async function settingsFiles(): Promise<string[]> {
  const [single, inits] = await Promise.all([named("settings.py"), named("__init__.py")]);
  const packages = inits.map(folder).filter((dir) => dir.endsWith("/settings"));
  const packageFiles = (await Promise.all(packages.sort((a, b) => b.length - a.length).map(pythonFiles))).flat();
  return [...new Set([...single, ...packageFiles])];
}

let cache: Promise<SettingDeclaration[]> | null = null;
/** Whether declarations were read since they were last forgotten: navigation answered from them. */
let used = false;

const comparePaths = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPath = (a: SettingDeclaration, b: SettingDeclaration) =>
  comparePaths(a.path, b.path) || a.range.start.line - b.range.start.line || a.range.start.col - b.range.start.col;

/** Every module-level setting of the project's settings.py files and settings packages. */
export function projectSettings(): Promise<SettingDeclaration[]> {
  used = true;
  const read = (cache ??= (async () => {
    const files = await settingsFiles();
    const parsed = await Promise.all(
      files.map(async (path) => parseSettings(path, await call(commands.fsReadText(path)).catch(() => ""))),
    );
    return parsed.flat().sort(byPath);
  })().catch(() => []));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((all) => !all.length && cache === read && (cache = null));
  return read;
}

/** Drops the settings read, and what navigation remembers of them (if it was answered from them). */
export function forgetSettings() {
  cache = null;
  if (!used) return;
  used = false;
  invalidateNavigationProviders();
}

/** Whether a change of `path` can change the settings: a settings.py, or a `settings` package folder or file. */
export const isSettings = (path: string) =>
  /(?:^|\/)settings\.py$/.test(path) ||
  /(?:^|\/)settings(?:\/[^/.]+)*$/.test(path) ||
  /(?:^|\/)settings\/.+\.py$/.test(path);

/**
 * A top-level import that can bind `django.conf.settings`: `from django.conf …`,
 * `from django import …` or an `import` of `django.conf`.
 */
const DJANGO_SETTINGS_IMPORT = /^(?:from\s+django\.conf\b|from\s+django\s+import\b|import\b.*\bdjango\.conf\b)/;

/** The triple-quoted string open at the end of `line`, from `open` at its start. */
function tripleQuoteAfter(line: string, open: string): string {
  let quote = open;
  for (let i = 0; i < line.length; i++) {
    if (quote) {
      if (line[i] === "\\") i++;
      else if (line.startsWith(quote, i)) {
        quote = "";
        i += 2;
      }
    } else {
      const c = line[i]!;
      if (c === "#") break;
      if (c === '"' || c === "'") {
        if (line.startsWith(c.repeat(3), i)) {
          quote = c.repeat(3);
          i += 2;
        } else {
          for (i++; i < line.length && line[i] !== c; i++) if (line[i] === "\\") i++;
        }
      }
    }
  }
  return quote;
}

/**
 * Whether the file can import `django.conf.settings` at its top level: an unindented
 * `from django.conf import …`, `from django import conf` or `import django.conf` line.
 * Lines inside comments and triple-quoted strings do not count.
 */
export function mentionsDjangoSettings(doc: Text): boolean {
  let quote = "";
  for (const line of doc.iterLines()) {
    if (quote) {
      if (line.includes('"') || line.includes("'")) quote = tripleQuoteAfter(line, quote);
      continue;
    }
    if (line && !/^[ \t#]/.test(line)) {
      for (const part of line.includes(";") ? line.split(";") : [line]) {
        if (DJANGO_SETTINGS_IMPORT.test(part.trimStart())) return true;
      }
    }
    if (line.includes('"') || line.includes("'")) quote = tripleQuoteAfter(line, "");
  }
  return false;
}

/**
 * What the file imports `django.conf.settings` as: `settings`, an alias, `django.conf.settings`,
 * `dc.settings`, `conf.settings`.
 */
export function settingsQualifiers(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const [local, binding] of topLevelBindings(lines)) {
    if (!("import" in binding)) continue;
    const imp = binding.import;
    const fromSettings = /^from django\.conf import settings(?: as (\w+))?$/.exec(imp);
    if (fromSettings) {
      out.add(fromSettings[1] ?? local);
      continue;
    }
    const fromConf = /^from django import conf(?: as (\w+))?$/.exec(imp);
    if (fromConf) {
      out.add(`${fromConf[1] ?? local}.settings`);
      continue;
    }
    const importConf = /^import django\.conf(?: as (\w+))?$/.exec(imp);
    if (importConf) out.add(`${importConf[1] ?? "django.conf"}.settings`);
  }
  return out;
}

const qualifiersByDoc = new WeakMap<Text, Set<string>>();

/** The file's `settings` qualifiers, read from its snapshot once and reused by probes and completion. */
function docQualifiers(doc: Text): Set<string> {
  let q = qualifiersByDoc.get(doc);
  if (!q) {
    const text = templateText(doc);
    // Necessary condition: every recognized import contains "django". False positives only cost the scan.
    q = text.includes("django") ? settingsQualifiers(doc.toJSON()) : new Set<string>();
    qualifiersByDoc.set(doc, q);
  }
  return q;
}

const SETTING_ACCESS = /([A-Za-z_][\w.]*)\.(\w*)$/;

/** Whether `offset` lies in a word on its line that is preceded by a `.` (`settings.DE|BUG`). */
function settingWordAt(doc: Text, offset: number): boolean {
  if (offset < 0 || offset > doc.length) return false;
  const line = doc.lineAt(offset);
  const text = line.text;
  const col = offset - line.from;
  let from = col;
  while (from > 0 && /\w/.test(text[from - 1]!)) from--;
  let to = col;
  while (to < text.length && /\w/.test(text[to]!)) to++;
  return from < to && from > 0 && text[from - 1] === ".";
}

/** `settings.DE` and its aliases before the caret, when it completes a settings attribute. */
export function settingAccessAt(
  text: string,
  offset: number,
): { qualifier: string; word: string; from: number } | null {
  const start = Math.max(0, offset - 500);
  const before = text.slice(start, offset);
  const m = SETTING_ACCESS.exec(before);
  if (!m) return null;
  const at = start + m.index;
  if (at > 0) {
    if (/[\w.]/.test(text[at - 1]!)) return null;
    let b = at - 1;
    while (b >= 0 && /\s/.test(text[b]!)) b--;
    if (b >= 0 && text[b] === ".") return null;
  }
  const qualifier = m[1]!;
  if (!settingsQualifiers(text.split("\n")).has(qualifier)) return null;
  if (masks(text.slice(0, offset)).bare.slice(at, offset) !== m[0]) return null;
  const word = m[2]!;
  return { qualifier, word, from: offset - word.length };
}

/** `settings.DE` and its aliases before the caret in a document snapshot, reusing its cached qualifiers. */
export function settingAccessIn(doc: Text, offset: number): { qualifier: string; word: string; from: number } | null {
  const start = Math.max(0, offset - 500);
  const before = doc.sliceString(start, offset);
  const m = SETTING_ACCESS.exec(before);
  if (!m) return null;
  if (!docQualifiers(doc).has(m[1]!)) return null;
  const prefix = doc.sliceString(0, offset);
  const at = start + m.index;
  if (at > 0) {
    if (/[\w.]/.test(prefix[at - 1]!)) return null;
    let b = at - 1;
    while (b >= 0 && /\s/.test(prefix[b]!)) b--;
    if (b >= 0 && prefix[b] === ".") return null;
  }
  if (masks(prefix).bare.slice(at, offset) !== m[0]) return null;
  return { qualifier: m[1]!, word: m[2]!, from: offset - m[2]!.length };
}

/** The setting name under `offset` (`settings.DEBUG`), when it is a module-level attribute of `settings`. */
export function settingReferenceAt(
  text: string,
  offset: number,
  qualifiers?: ReadonlySet<string>,
): { name: string; from: number; to: number } | null {
  if (offset < 0 || offset > text.length) return null;
  let from = offset;
  let to = offset;
  while (from > 0 && /\w/.test(text[from - 1]!)) from--;
  while (to < text.length && /\w/.test(text[to]!)) to++;
  if (from === to || from === 0 || text[from - 1] !== ".") return null;
  let qStart = from - 1;
  while (qStart > 0 && /[\w.]/.test(text[qStart - 1]!)) qStart--;
  let b = qStart - 1;
  while (b >= 0 && /\s/.test(text[b]!)) b--;
  if (b >= 0 && text[b] === ".") return null;
  const qualifier = text.slice(qStart, from - 1);
  if (!(qualifiers ?? settingsQualifiers(text.split("\n"))).has(qualifier)) return null;
  const { bare } = masks(text);
  if (bare.slice(from, to) !== text.slice(from, to) || bare.slice(qStart, from - 1) !== qualifier) return null;
  return { name: text.slice(from, to), from, to };
}

/** The setting name under `offset` in a document snapshot, reusing its cached qualifiers. */
export function settingReferenceIn(doc: Text, offset: number): { name: string; from: number; to: number } | null {
  if (!settingWordAt(doc, offset)) return null;
  return settingReferenceAt(templateText(doc), offset, docQualifiers(doc));
}

export async function settingsNavigation(text: string, offset: number): Promise<NavigationMatch | null> {
  const at = settingReferenceAt(text, offset);
  if (!at) return null;
  const declarations = (await projectSettings()).filter((d) => d.name === at.name);
  if (!declarations.length) return null;
  return {
    from: at.from,
    to: at.to,
    targets: declarations.map(({ path, range, name }) => ({ path, range, name })),
  };
}

export async function settingsNavigationIn(doc: Text, offset: number): Promise<NavigationMatch | null> {
  const at = settingReferenceIn(doc, offset);
  if (!at) return null;
  const declarations = (await projectSettings()).filter((d) => d.name === at.name);
  if (!declarations.length) return null;
  return {
    from: at.from,
    to: at.to,
    targets: declarations.map(({ path, range, name }) => ({ path, range, name })),
  };
}

function where(path: string): string {
  const root = useProject.getState().project?.root;
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

export async function settingsCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 500), ctx.pos);
  if (!SETTING_ACCESS.test(before)) return null;
  if (!mentionsDjangoSettings(ctx.state.doc)) return null;
  const access = settingAccessIn(ctx.state.doc, ctx.pos);
  if (!access) return null;
  const declarations = await projectSettings();
  if (ctx.aborted || !declarations.length) return null;
  const first = new Map<string, SettingDeclaration>();
  for (const declaration of declarations) if (!first.has(declaration.name)) first.set(declaration.name, declaration);
  const names = [...first.keys()].sort();
  return {
    from: access.from,
    validFor: /^\w*$/,
    options: names.map((name) => ({
      label: name,
      type: "constant",
      typeText: where(first.get(name)!.path),
      boost: 50,
    })),
  };
}

export function settingsCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "python" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: settingsCompletion }])
    : [];
}
