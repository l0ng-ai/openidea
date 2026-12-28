/**
 * Template names in Jinja2 `extends` / `include` / `import` / `from` tags and in Flask's,
 * FastAPI's and Django's rendering calls (and Django's `inclusion_tag`, `template_name` and admin
 * templates): completion and go to definition. Python names resolve in the project's `templates`
 * folder first, as Django's project templates loader does; tag names resolve against the file's
 * own `templates` folder, then the closest ones.
 */
import { EditorState, type Extension } from "@codemirror/state";
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import {
  invalidateNavigationProviders,
  libraryRootPaths,
  type EditorDocContext,
  type NavigationMatch,
} from "@/editor/api";
import { call, commands, emitLocalIdeEvent, IpcError } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { editorService } from "@/workbench/contributions";

/** How far back a tag or call may begin before its string. */
const LOOKBACK = 400;
/** More files than this under `templates` folders are not offered. */
const LIMIT = 5000;

/** What may stand between a tag's keyword and a template name: a list, or a conditional's `else`. */
const TAG =
  /\{%[-+]?\s*(?:(?:extends|include)(?:\s*|\s*[[(](?:\s*(["'])[^"'\n]*\1\s*,)*\s*|\s(?:(?!%\})[\s\S])*?\belse\s+)|(?:import|from)\s*)$/;

/** Python template name calls and `template_name` attributes, as `pythonTemplateRefs` reads them. */
const PY_CALLS = String.raw`(?:render_to_string|render_template|stream_template|get_or_select_template|get_template|select_template)`;
const PY_LIST = String.raw`(?:[\[(]\s*(?:(?:"[^"\n]*"|'[^'\n]*')\s*,)*\s*)?`;
const PY_KEYWORD = String.raw`(?:template_name_or_list|template_name|template|name)\s*=\s*`;
const PY_ARGS = String.raw`(?:[^()]|\([^()]*\))*?`;
const PY_FIRST_ARG = String.raw`(?:[^,()]|\([^()]*\))+`;
const PY_RENDER_CALL = String.raw`(?:^|[^\w.]|\bshortcuts\.)render\s*\(`;
const PY_RESPONSE_CALL = String.raw`\bTemplateResponse\s*\(`;
const PY_CALL_OPEN = String.raw`(?:${PY_RENDER_CALL}|${PY_RESPONSE_CALL}|\b${PY_CALLS}\s*\()`;
const CALL = [
  new RegExp(String.raw`\b${PY_CALLS}\s*\(\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RENDER_CALL}\s*${PY_FIRST_ARG}\s*,\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RESPONSE_CALL}\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RESPONSE_CALL}\s*${PY_FIRST_ARG}\s*,\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_CALL_OPEN}\s*(?:${PY_ARGS}[\s,]\s*)?${PY_KEYWORD}${PY_LIST}$`),
];
const INCLUSION_TAG = new RegExp(String.raw`\binclusion_tag\s*\(\s*(?:filename\s*=\s*)?${PY_LIST}$`);
/** Django's attributes and parameters that hold a template name: its views', forms' and admin's. */
const DJANGO_NAME =
  "(?:(?:(?:html_)?email_|subject_)?template_name|(?:add_form|change_form|change_list|change_user_password|delete_confirmation|delete_selected_confirmation|object_history|popup_response|index|app_index|login|logout|password_change|password_change_done)_template)";
/** Its annotation. Commas only inside brackets: a comma outside them starts the next parameter. */
const TYPE = `[\\w .|"']+(?:\\[[^\\n=:()]*\\][\\w .|"']*)?`;
/** A name given a value, with an annotation only where a declaration can stand. */
const ASSIGNED = new RegExp(`(?:\\b${DJANGO_NAME}|(?:^|[\\n(,])\\s*${DJANGO_NAME}\\s*:${TYPE})\\s*=\\s*$`);

export const isTemplateSource = (language: string) =>
  language === "jinja" || language === "jinja-html" || language === "python";

/** Whether `name` is a relative template name that may be created under `templates/`. */
export function isTemplateName(name: string): boolean {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").includes("..");
}

/** The project's `templates/<name>` path, or null for a name that may not be created there. */
export function createTemplatePath(root: string, name: string): string | null {
  if (!isTemplateName(name)) return null;
  const base = ipcPath(root).replace(/\/+$/, "");
  return base ? `${base}/templates/${name}` : null;
}

/** Creates `<root>/templates/<name>` empty and opens it. */
export async function createTemplate(root: string, name: string): Promise<string> {
  const path = createTemplatePath(root, name);
  if (!path) throw new Error(`Invalid template name: ${name}`);
  const dir = path.slice(0, path.lastIndexOf("/"));
  try {
    await call(commands.fsCreateDir(dir));
  } catch (e) {
    if (!(e instanceof IpcError && e.kind === "alreadyExists")) throw e;
  }
  await call(commands.fsCreateFile(path));
  emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
  await editorService().openFile(path, { focus: true });
  return path;
}

/** How many files of installed packages are read for one template name. */
const PACKAGE_MATCHES = 50;
const INSTALLED = /[\\/](?:site|dist)-packages[\\/]?$/;

/**
 * The names among `names` that a file outside the project's `templates` folders may answer: an
 * installed package's template (`admin/base_site.html`), or a file of the project in a folder that
 * `TEMPLATES` names. All of them while the project's packages are not known.
 */
export async function templatesElsewhere(names: ReadonlySet<string>): Promise<Set<string>> {
  const packages = libraryRootPaths().filter((path) => INSTALLED.test(path));
  if (!packages.length) return new Set(names);
  const found = new Set<string>();
  await Promise.all(
    [...names].map(async (name) => {
      const [own, installed] = await Promise.all([
        call(commands.findFilesNamed(name.slice(name.lastIndexOf("/") + 1))),
        call(commands.findLibraryFiles(packages, `templates/${name}`, PACKAGE_MATCHES)),
      ]).catch(() => [null, null]);
      if (
        !own ||
        !installed ||
        own.some((path) => ipcPath(String(path)).endsWith(`/${name}`)) ||
        installed.some((match) => ipcPath(String(match.path)).endsWith(`/templates/${name}`))
      )
        found.add(name);
    }),
  );
  return found;
}

/** Whether a string opening right after `before` names a template. */
const namesTemplate = (language: string, before: string) => {
  const text = before.slice(-LOOKBACK);
  return language === "python"
    ? CALL.some((pattern) => pattern.test(text)) || INCLUSION_TAG.test(text) || ASSIGNED.test(text)
    : TAG.test(text);
};

/** The template name string around `offset` of `text`. */
export function templateNameAt(
  language: string,
  text: string,
  offset: number,
): { name: string; from: number; to: number } | null {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  for (const m of text.slice(start, end < 0 ? text.length : end).matchAll(/(["'])([^"'\n]*)\1/g)) {
    const from = start + m.index + 1;
    const to = from + m[2]!.length;
    if (offset >= from && offset <= to && namesTemplate(language, text.slice(0, from - 1)))
      return { name: m[2]!, from, to };
  }
  return null;
}

const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** The name a loader of its `templates` folder knows the file at `path` by. */
export function templateName(path: string): string | null {
  const at = path.lastIndexOf("/templates/");
  return at < 0 ? null : path.slice(at + "/templates/".length);
}

/**
 * The files `name` means in the file at `from`: the one in its own `templates` folder, else
 * those of the closest folders (a blueprint's template extending the application's).
 */
export function resolveTemplate(name: string, from: string, files: readonly string[]): string[] {
  if (!name || name.startsWith("/") || name.split("/").includes("..")) return [];
  const found = files.filter((f) => f.endsWith(`/templates/${name}`));
  const at = from.lastIndexOf("/templates/");
  const own = at < 0 ? null : `${from.slice(0, at)}/templates/${name}`;
  if (own && found.includes(own)) return [own];
  const dirs = folder(from).split("/");
  const shared = (path: string) => {
    const other = path.split("/");
    let i = 0;
    while (i < dirs.length && dirs[i] === other[i]) i++;
    return i;
  };
  const best = Math.max(0, ...found.map(shared));
  return found.filter((f) => shared(f) === best);
}

/**
 * The name in the project's own `templates` folder when it holds it, else the file's own or
 * closest `templates` folder (Django's project templates come before the apps').
 */
export function resolveTemplateInProject(
  name: string,
  from: string,
  files: readonly string[],
  root: string | null,
): string[] {
  const base = resolveTemplate(name, ipcPath(from), files);
  if (!base.length) return base;
  const baseRoot = root ? ipcPath(root).replace(/\/+$/, "") : "";
  const project = baseRoot ? `${baseRoot}/templates/${name}` : null;
  return project && files.includes(project) ? [project] : base;
}

let cache: Promise<string[]> | null = null;
/** Whether names were read since they were last forgotten: navigation answered from them. */
let used = false;

/** Every file under a `templates` folder of the project, installed packages left out. */
export function templateFiles(): Promise<string[]> {
  used = true;
  const read = (cache ??= call(commands.findFiles("templates/", LIMIT)).then(
    (matches) =>
      matches
        .map((m) => ipcPath(String(m.path)))
        .filter((p) => p.includes("/templates/") && !/\/(?:site-packages|node_modules|\.venv|venv)\//.test(p)),
    () => [],
  ));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((files) => !files.length && cache === read && (cache = null));
  return read;
}

/** Drops the names; navigation is asked again only if it was answered from them. */
export function forgetTemplates() {
  cache = null;
  if (!used) return;
  used = false;
  invalidateNavigationProviders();
}

export async function templateNavigation(
  language: string,
  path: string,
  text: string,
  offset: number,
): Promise<NavigationMatch | null> {
  const at = templateNameAt(language, text, offset);
  if (!at) return null;
  const files = await templateFiles();
  const targets = (
    language === "python"
      ? resolveTemplateInProject(at.name, path, files, useProject.getState().project?.root ?? null)
      : resolveTemplate(at.name, ipcPath(path), files)
  ).map((target) => ({
    path: target,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
    name: target,
  }));
  return targets.length ? { from: at.from, to: at.to, targets } : null;
}

export function templateCompletion(language: string, path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - LOOKBACK), ctx.pos);
    const m = /(["'])([^"'\n]*)$/.exec(before);
    if (!m || !namesTemplate(language, before.slice(0, m.index))) return null;
    const files = await templateFiles();
    const self = ipcPath(path);
    const names = new Set(files.filter((f) => f !== self).map((f) => templateName(f)!));
    if (ctx.aborted || !names.size) return null;
    return {
      from: ctx.pos - m[2]!.length,
      validFor: /^[^"'\n]*$/,
      // Above what the language server offers in the string.
      options: [...names].sort().map((label) => ({ label, type: "file", boost: 50 })),
    };
  };
}

export function templateCompletionExtension(doc: EditorDocContext): Extension {
  if (!isTemplateSource(doc.language) || doc.virtual || doc.readOnly) return [];
  const source = templateCompletion(doc.language, doc.path);
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}
