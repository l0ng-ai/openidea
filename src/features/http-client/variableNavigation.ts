/**
 * Navigate › Declaration (⌘-click, ⌘B) on `{{name}}` in a `.http` file: the definition a run in the
 * selected environment reads — its key in the nearest `http-client.private.env.json` or
 * `http-client.env.json`, else the last `@name = …` line of the same file. With no environment selected,
 * or none of these, the key `name` in each environment and the `@name = …` line.
 */
import type { Text } from "@codemirror/state";
import { invalidateNavigationProviders, onEditorEvent, registerNavigationProvider } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { call, commands, onIdeEvent, type Location } from "@/platform/ipc";
import { HTTP_LANGUAGE } from "./editor";
import {
  effectiveEnvironment,
  effectiveEnvironmentSource,
  ensureEnvironmentsLoaded,
  isEnvironmentFile,
  useHttpClient,
} from "./store";

/** The `{{name}}` reference whose name covers document `offset`, as document offsets. */
export function variableAt(doc: Text, offset: number): { name: string; from: number; to: number } | null {
  const line = doc.lineAt(offset);
  for (const m of line.text.matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)) {
    const name = m[1]!;
    const from = line.from + m.index + m[0].indexOf(name, 2);
    const to = from + name.length;
    // Dynamic variables (`$uuid`, `$random.integer`…) have no definition.
    if (offset >= from && offset < to) return name.startsWith("$") ? null : { name, from, to };
  }
  return null;
}

/** `@name = value` lines of the request file defining `name`. */
export function fileVariableDefinitions(doc: Text, path: string, name: string): Location[] {
  const out: Location[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const m = /^(\s*@)([^\s=]+)\s*=/.exec(text);
    if (m?.[2] !== name) continue;
    const col = m[1]!.length;
    out.push({ path, range: { start: { line: n - 1, col }, end: { line: n - 1, col: col + name.length } } });
  }
  return out;
}

export function registerVariableNavigation(): () => void {
  // Results are cached per document: the ones found for another environment or an older
  // environment file no longer apply.
  const offEnvironment = useHttpClient.subscribe((s, prev) => {
    if (
      s.envByFile !== prev.envByFile ||
      s.envSourceByFile !== prev.envSourceByFile ||
      s.environmentSources !== prev.environmentSources
    ) {
      invalidateNavigationProviders();
    }
  });
  const offFiles = onIdeEvent("fsChanged", (e) => {
    if ([...e.created, ...e.modified, ...e.removed].some(isEnvironmentFile)) invalidateNavigationProviders();
  });
  // A save may have no watcher event.
  const offSaves = onEditorEvent((e) => {
    if (e.type === "docSaved" && isEnvironmentFile(e.path)) invalidateNavigationProviders();
  });
  const offProvider = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || doc.language !== HTTP_LANGUAGE) return null;
    const text = view.state.doc;
    const at = variableAt(text, offset);
    if (!at) return null;
    const inFile = fileVariableDefinitions(text, doc.path, at.name);
    const match = (targets: Location[]) => ({ from: at.from, to: at.to, targets });
    try {
      const state = useHttpClient.getState();
      if (state.envSourceByFile[doc.path] && !state.environmentSources[doc.path] && !state.environments[doc.path]) {
        await ensureEnvironmentsLoaded(doc.path);
      }
      const envDir = effectiveEnvironmentSource(doc.path);
      const env = effectiveEnvironment(doc.path, undefined, envDir);
      if (env) {
        const used = await call(commands.httpVariableDefinitions(doc.path, at.name, env, envDir));
        if (used.length) return match(used);
        if (inFile.length) return match(inFile.slice(-1));
      }
      return match([...(await call(commands.httpVariableDefinitions(doc.path, at.name, null, envDir))), ...inFile]);
    } catch {
      // No project or unreadable environment files: the file's own definitions still count.
      return match(inFile);
    }
  });
  return () => {
    offEnvironment();
    offFiles();
    offSaves();
    offProvider();
  };
}
