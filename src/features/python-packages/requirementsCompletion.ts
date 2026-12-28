/**
 * Package-name completion in pip requirements files, from the distributions installed in
 * the file's Python interpreter. The list is fetched lazily and cached per interpreter;
 * nothing is looked up on PyPI.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { call, commands, nextRequestId, type PythonPackage } from "@/platform/ipc";
import { dirname, projectFolder, useProject } from "@/platform/project";
import { isRequirementsFile } from "@/platform/pythonManifests";

const PACKAGE_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PACKAGE_CHAR = /[A-Za-z0-9._-]/;
const AFTER_PACKAGE = new Set(" \t[<>=!~@;(");
const VALID_FOR = /^[A-Za-z0-9._-]*$/;
const CACHE_MS = 60_000;

interface CacheEntry<T> {
  at: number;
  value: Promise<T | null>;
}

const interpreters = new Map<string, CacheEntry<string>>();
const packages = new Map<string, CacheEntry<PythonPackage[]>>();

function cached<T>(map: Map<string, CacheEntry<T>>, key: string, load: () => Promise<T | null>): Promise<T | null> {
  const now = Date.now();
  const hit = map.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const entry: CacheEntry<T> = { at: now, value: Promise.resolve<T | null>(null) };
  entry.value = load().catch(() => {
    if (map.get(key) === entry) map.delete(key);
    return null;
  });
  map.set(key, entry);
  return entry.value;
}

function projectRoot(path: string): string {
  const state = useProject.getState();
  return projectFolder(state.project, path)?.root ?? state.project?.root ?? "";
}

function effectivePython(path: string): Promise<string | null> {
  const state = useProject.getState();
  const near = dirname(path);
  const setting = state.settings?.languages?.python?.interpreter ?? "";
  const key = `${projectRoot(path)}\n${near}\n${setting}`;
  return cached(interpreters, key, async () => (await call(commands.sdkPythonEffective(near))) || null);
}

async function installedPackages(path: string): Promise<PythonPackage[] | null> {
  const python = await effectivePython(path);
  if (!python) return null;
  return cached(packages, python, () => call(commands.sdkPythonPackages(python, false, nextRequestId())));
}

export interface CompletionTarget {
  from: number;
  to: number;
}

/** Where a package name may be completed on the line at `pos`, or `null` outside that position. */
export function packageNameCompletionTarget(state: EditorState, pos: number): CompletionTarget | null {
  const line = state.doc.lineAt(pos);
  if (line.number > 1) {
    const previous = state.doc.line(line.number - 1).text;
    if (previous.endsWith("\\") && !previous.trimStart().startsWith("#")) return null;
  }
  const before = line.text.slice(0, pos - line.from);
  const lead = /^[ \t]*/.exec(before)![0].length;
  const after = line.text.slice(pos - line.from);
  if (after && PACKAGE_CHAR.test(after[0]!)) return null;
  if (lead === before.length) {
    return /^[ \t]*$/.test(after) ? { from: pos, to: pos } : null;
  }
  if (!PACKAGE_PREFIX.test(before.slice(lead))) return null;
  if (after && !AFTER_PACKAGE.has(after[0]!)) return null;
  return { from: line.from + lead, to: pos };
}

function completion(path: string) {
  return async (cm: CompletionContext): Promise<CompletionResult | null> => {
    const target = packageNameCompletionTarget(cm.state, cm.pos);
    if (!target) return null;
    const text = cm.state.doc;
    const view = cm.view;
    const list = await installedPackages(path).catch(() => null);
    if (!list?.length || cm.aborted || (view && view.state.doc !== text)) return null;
    return {
      from: target.from,
      to: target.to,
      validFor: VALID_FOR,
      options: list.map((pkg) => {
        const version = pkg.version?.trim();
        return { label: pkg.name, type: "module", ...(version ? { detail: version } : {}) };
      }),
    };
  };
}

export function requirementsCompletionExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || !isRequirementsFile(doc.path, projectRoot(doc.path))) return [];
  const source = completion(doc.path);
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}

/** Test hook: drops the cached interpreters and package lists. */
export function forgetRequirementPackages() {
  interpreters.clear();
  packages.clear();
}
