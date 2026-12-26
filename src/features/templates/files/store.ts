/**
 * File and Code Templates: the built-ins plus the user's customisations, kept
 * per scheme as IDEA does. `Default` lives in the user's storage; `Project`
 * is a copy for the open project (keyed by its root), seeded from Default on
 * first use.
 */
import { useContributedFileTemplates } from "@/workbench/contributions";
export { addContributedFileTemplate } from "@/workbench/contributions";
import { registerJavaDocTemplateSource } from "@/platform/javaDocTemplates";
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { loadJson, saveJson } from "../storage";
import { knownUser } from "../userName";
import { BUILTIN_CODE_TEMPLATES, BUILTIN_FILE_TEMPLATES, BUILTIN_INCLUDES } from "./builtins";
import { fragmentResolver, type FileTemplate, type IncludeResolver, type TemplateFragment } from "./model";

export const FILE_TEMPLATES_KEY = "openidea.fileTemplates.v1";
const BUILTIN_IDS = new Set(BUILTIN_FILE_TEMPLATES.map((t) => t.id));
const BUILTIN_INCLUDE_NAMES = new Set(BUILTIN_INCLUDES.map((f) => f.name));

export type TemplateScheme = "default" | "project";

interface Customizations {
  version?: number;
  templates: Record<string, FileTemplate>;
  deleted: string[];
  /** Includes by name: edited built-ins and the user's own. */
  includes: Record<string, TemplateFragment>;
  deletedIncludes: string[];
  /** Edited code template bodies by name. */
  code: Record<string, string>;
}

const EMPTY: Customizations = { templates: {}, deleted: [], includes: {}, deletedIncludes: [], code: {} };

/** Templates plugins contribute (`fileTemplates`): treated like built-ins (customised, reset, hidden). */
const contributed = () => useContributedFileTemplates.getState().templates;

const isBase = (id: string) => BUILTIN_IDS.has(id) || contributed().some((t) => t.id === id);

export function mergeFileTemplates(c: Pick<Customizations, "templates" | "deleted">): FileTemplate[] {
  const deleted = new Set(c.deleted);
  const base = [...BUILTIN_FILE_TEMPLATES, ...contributed()];
  const out = base
    .filter((t) => !deleted.has(t.id))
    .map((t) => {
      const custom = c.templates[t.id];
      return custom ? { ...t, ...custom } : t;
    });
  for (const t of Object.values(c.templates)) if (!isBase(t.id) && !deleted.has(t.id)) out.push(t);
  return out;
}

export function mergeIncludes(c: Pick<Customizations, "includes" | "deletedIncludes">): TemplateFragment[] {
  const deleted = new Set(c.deletedIncludes);
  const out = BUILTIN_INCLUDES.filter((f) => !deleted.has(f.name)).map((f) => c.includes[f.name] ?? f);
  for (const f of Object.values(c.includes))
    if (!BUILTIN_INCLUDE_NAMES.has(f.name) && !deleted.has(f.name)) out.push(f);
  return out;
}

export function mergeCodeTemplates(c: Pick<Customizations, "code">): TemplateFragment[] {
  return BUILTIN_CODE_TEMPLATES.map((f) => (f.name in c.code ? { ...f, body: c.code[f.name]! } : f));
}

const projectRoot = () => useProject.getState().project?.root ?? null;
const schemeKey = (root: string) => `${FILE_TEMPLATES_KEY}.scheme:${root}`;
const projectKey = (root: string) => `${FILE_TEMPLATES_KEY}.project:${root}`;

function readScheme(root: string | null): TemplateScheme {
  return root && loadJson<{ scheme: TemplateScheme }>(schemeKey(root), { scheme: "default" }).scheme === "project"
    ? "project"
    : "default";
}

const storageKey = (scheme: TemplateScheme, root: string | null) =>
  scheme === "project" && root ? projectKey(root) : FILE_TEMPLATES_KEY;

interface FileTemplatesState {
  scheme: TemplateScheme;
  root: string | null;
  custom: Customizations;
  templates: FileTemplate[];
  includes: TemplateFragment[];
  codeTemplates: TemplateFragment[];
}

function readCustomizations(scheme: TemplateScheme, root: string | null): Customizations {
  const custom = { ...EMPTY, ...loadJson<Partial<Customizations>>(storageKey(scheme, root), {}) };
  if ((custom.version ?? 1) >= 2) return custom;

  // Older schemes saved the entire kinds array. Add Exception once, so removing it later sticks.
  const java = custom.templates.java;
  if (java?.kinds) {
    const defaults = BUILTIN_FILE_TEMPLATES.find((t) => t.id === "java")!.kinds;
    const kinds = java.kinds.map((k) => ({ ...defaults.find((d) => d.id === k.id), ...k }));
    if (!kinds.some((k) => k.id === "exception")) {
      const test = kinds.findIndex((k) => k.id === "test");
      // The first kind is the default in New Java Class.
      kinds.splice(
        test > 0 ? test : kinds.length,
        0,
        defaults.find((k) => k.id === "exception")!,
      );
    }
    custom.templates = { ...custom.templates, java: { ...java, kinds } };
  }
  return { ...custom, version: 2 };
}

function snapshot(root: string | null): FileTemplatesState {
  const scheme = readScheme(root);
  const custom = readCustomizations(scheme, root);
  return {
    scheme,
    root,
    custom,
    templates: mergeFileTemplates(custom),
    includes: mergeIncludes(custom),
    codeTemplates: mergeCodeTemplates(custom),
  };
}

export const useFileTemplates = create<FileTemplatesState>(() => snapshot(projectRoot()));
registerJavaDocTemplateSource({
  templates: () => useFileTemplates.getState().codeTemplates,
  user: () => knownUser() ?? "",
});
useContributedFileTemplates.subscribe(() => {
  useFileTemplates.setState((s) => ({ templates: mergeFileTemplates(s.custom) }));
});

function commit(custom: Customizations, scheme = useFileTemplates.getState().scheme) {
  const { root } = useFileTemplates.getState();
  saveJson(storageKey(scheme, root), custom);
  // Saving explicitly to another scheme must not replace the scheme currently shown in Settings.
  if (scheme !== useFileTemplates.getState().scheme) return;
  useFileTemplates.setState({
    custom,
    templates: mergeFileTemplates(custom),
    includes: mergeIncludes(custom),
    codeTemplates: mergeCodeTemplates(custom),
  });
}

const custom = () => useFileTemplates.getState().custom;

/** Settings keeps every template. Creation commands and the chooser follow the open project. */
export function availableFileTemplates(templates: FileTemplate[], unity = !!useProject.getState().project?.unity) {
  return templates.filter((t) => t.enabled !== false && (unity || (t.id !== "asmdef" && t.id !== "asmref")));
}

export const fileTemplates = () => useFileTemplates.getState().templates;
export const isBuiltinFileTemplate = (id: string) => isBase(id);

/** `#parse` lookup over the current scheme's includes, then its code templates. */
export function templateIncludes(): IncludeResolver {
  const s = useFileTemplates.getState();
  return fragmentResolver(s.includes, s.codeTemplates);
}

export function saveFileTemplate(t: FileTemplate, scheme = useFileTemplates.getState().scheme) {
  const current = useFileTemplates.getState();
  const c = scheme === current.scheme ? current.custom : readCustomizations(scheme, current.root);
  commit({ ...c, templates: { ...c.templates, [t.id]: t }, deleted: c.deleted.filter((d) => d !== t.id) }, scheme);
}

export function removeFileTemplate(id: string) {
  const c = custom();
  const templates = { ...c.templates };
  delete templates[id];
  commit({ ...c, templates, deleted: isBase(id) ? [...new Set([...c.deleted, id])] : c.deleted });
}

export function resetFileTemplate(id: string) {
  const c = custom();
  const templates = { ...c.templates };
  delete templates[id];
  commit({ ...c, templates, deleted: c.deleted.filter((d) => d !== id) });
}

export function isModifiedFileTemplate(id: string): boolean {
  return isBase(id) && id in custom().templates;
}

/** Saves an include; `previous` is its name before a rename. */
export function saveInclude(f: TemplateFragment, previous = f.name) {
  const c = custom();
  const includes = { ...c.includes };
  let deleted = c.deletedIncludes.filter((d) => d !== f.name);
  if (previous !== f.name) {
    delete includes[previous];
    if (BUILTIN_INCLUDE_NAMES.has(previous)) deleted = [...new Set([...deleted, previous])];
  }
  commit({ ...c, includes: { ...includes, [f.name]: f }, deletedIncludes: deleted });
}

export function removeInclude(name: string) {
  const c = custom();
  const includes = { ...c.includes };
  delete includes[name];
  const deletedIncludes = BUILTIN_INCLUDE_NAMES.has(name)
    ? [...new Set([...c.deletedIncludes, name])]
    : c.deletedIncludes;
  commit({ ...c, includes, deletedIncludes });
}

export function resetInclude(name: string) {
  const c = custom();
  const includes = { ...c.includes };
  delete includes[name];
  commit({ ...c, includes, deletedIncludes: c.deletedIncludes.filter((d) => d !== name) });
}

export const isBuiltinInclude = (name: string) => BUILTIN_INCLUDE_NAMES.has(name);
export const isModifiedInclude = (name: string) => BUILTIN_INCLUDE_NAMES.has(name) && name in custom().includes;

export function saveCodeTemplate(name: string, body: string) {
  const c = custom();
  commit({ ...c, code: { ...c.code, [name]: body } });
}

export function resetCodeTemplate(name: string) {
  const c = custom();
  const code = { ...c.code };
  delete code[name];
  commit({ ...c, code });
}

export const isModifiedCodeTemplate = (name: string) => name in custom().code;

/**
 * Switches the open project between the Default and Project schemes. A
 * project scheme used for the first time starts as a copy of Default.
 */
export function setTemplateScheme(scheme: TemplateScheme) {
  const root = useFileTemplates.getState().root;
  if (!root) return;
  if (scheme === "project" && globalThis.localStorage?.getItem(projectKey(root)) == null)
    saveJson(projectKey(root), loadJson<Partial<Customizations>>(FILE_TEMPLATES_KEY, {}));
  saveJson(schemeKey(root), { scheme });
  useFileTemplates.setState(snapshot(root));
}

/** Re-reads customisations (changed by another window, or another project opened). */
export function reloadFileTemplates() {
  useFileTemplates.setState(snapshot(projectRoot()));
}

/** Follows the open project (its scheme and Project templates). */
export function watchTemplateProject(): () => void {
  return useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root || !!s.project?.unity !== !!prev.project?.unity) reloadFileTemplates();
  });
}
