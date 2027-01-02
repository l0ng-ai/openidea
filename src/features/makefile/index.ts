/**
 * Makefiles, which have no language server: Go to Declaration (⌘-click, ⌘B) follows a prerequisite to
 * its rule, a variable to its assignments and an `include` to the file; targets and variables complete.
 * Files named by `include` count too.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, Text, type Extension } from "@codemirror/state";
import {
  editorsFor,
  offsetsToRange,
  onEditorEvent,
  registerEditorContribution,
  registerNavigationProvider,
  type EditorDocContext,
} from "@/editor/api";
import { readManyFileLines } from "@/editor/lsp/files";
import { docOf } from "@/editor/lsp/lsp";
import { invalidateNavigationProviders, type NavigationMatch } from "@/editor/navigationProviders";
import { join } from "@/platform/gradleCatalogs";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { opensOtherShare } from "@/platform/paths";
import { dirname, useProject } from "@/platform/project";
import { parseMakefile, referenceAt, type Makefile, type Name } from "./parse";

const MAX_INCLUDED = 50;
const MAX_INCLUDED_BYTES = 1024 * 1024;
/** An unclosed `$(` (not the shell's `$$(`) or an `ifdef` before the name being typed. */
const VARIABLE_PREFIX =
  /(?:(?:^|[^$])(?:\$\$)*\$[({]\s*(?:(?:call|origin|flavor|value)\s+)?|^\s*(?:else\s+)?ifn?def\s+)([^\s:#=(){}$,]*)$/;

interface Source {
  path: string;
  text: Text;
  makefile: Makefile;
}

const parsed = new WeakMap<Text, Makefile>();

function sourceOf(path: string, text: Text): Source {
  let makefile = parsed.get(text);
  if (!makefile) parsed.set(text, (makefile = parseMakefile(text.toString())));
  return { path, text, makefile };
}

/** The path an `include` names. Make reads it from the folder it runs in, taken to be the open file's. */
function includedPath(from: string, name: string): string | null {
  const path = join(dirname(from), name);
  return opensOtherShare(path, name, from) ? null : path;
}

/** The included files looked at, null for one not read, with the text they were parsed from. */
const included = new Map<string, (Source & { lines: string }) | null>();

/** Whether to read `path` unasked: a device has no size, and a generated file may be huge. */
async function isReadable(path: string): Promise<boolean> {
  if (editorsFor(path).length) return true;
  const probe = await call(commands.fsProbe(path)).catch(() => null);
  return !!probe && !probe.binary && probe.size > 0 && probe.size <= MAX_INCLUDED_BYTES;
}

/** Before the first wait: a change while the file is read counts too. */
function watch(path: string) {
  if (!included.has(path)) included.set(path, null);
}

async function readIncluded(paths: string[]): Promise<Source[]> {
  paths.forEach(watch);
  const readable = await Promise.all(paths.map(isReadable));
  const files = await readManyFileLines(paths.filter((_, i) => readable[i]));
  return paths.flatMap((path) => {
    const lines = files.get(path);
    const text = lines?.join("\n");
    let source = included.get(path) ?? null;
    if (!lines || text === undefined) source = null;
    else if (source?.lines !== text) source = { ...sourceOf(path, Text.of(lines)), lines: text };
    included.set(path, source);
    return source ? [source] : [];
  });
}

/** The makefile and the ones it includes, itself first. */
async function withIncluded(path: string, text: Text): Promise<Source[]> {
  const sources = [sourceOf(path, text)];
  const seen = new Set([path]);
  for (let level = sources; level.length;) {
    const paths = level
      .flatMap((s) => s.makefile.references.filter((r) => r.kind === "include"))
      .map((r) => includedPath(path, r.name))
      .filter((p): p is string => p !== null && !seen.has(p) && seen.size <= MAX_INCLUDED && !!seen.add(p));
    // oxlint-disable-next-line no-await-in-loop -- an included file names the next ones
    level = await readIncluded(paths);
    sources.push(...level);
  }
  return sources;
}

export async function makefileNavigation(path: string, text: Text, offset: number): Promise<NavigationMatch | null> {
  const reference = referenceAt(sourceOf(path, text).makefile, offset);
  if (!reference) return null;
  const { from, to, name, kind } = reference;
  if (kind === "include") {
    const file = includedPath(path, name);
    if (!file) return null;
    watch(file);
    if (!(await call(commands.fsProbe(file)).catch(() => null))) return null;
    const start = { line: 0, col: 0 };
    return { from, to, targets: [{ path: file, range: { start, end: start } }] };
  }
  const targets = (await withIncluded(path, text)).flatMap((source) =>
    source.makefile[kind === "target" ? "targets" : "variables"]
      .filter((definition) => definition.name === name)
      .map((definition) => ({
        path: source.path,
        range: offsetsToRange(source.text, definition.from, definition.to),
        name: source.text.lineAt(definition.from).text.trim(),
      })),
  );
  return targets.length ? { from, to, targets } : null;
}

export function makefileCompletion(path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const { doc } = ctx.state;
    const line = doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);
    if (/^ *#/.test(before)) return null;
    const variable = VARIABLE_PREFIX.exec(before);
    const rule = variable
      ? undefined
      : sourceOf(path, doc).makefile.prerequisites.find((p) => p.from <= ctx.pos && ctx.pos <= p.to);
    if (!variable && !rule) return null;
    const word = variable ? variable[1]! : /[^\s:|]*$/.exec(before)![0];
    const from = ctx.pos - word.length;
    if (word.includes("$") || (!word && !ctx.explicit)) return null;

    const sources = await withIncluded(path, doc);
    const own = new Set(rule?.targets);
    const named = (names: Name[]) => names.map((n) => n.name).filter((name) => !own.has(name));
    const names = new Set(sources.flatMap((s) => named(variable ? s.makefile.variables : s.makefile.targets)));
    if (ctx.aborted || !names.size) return null;
    const rest = (variable ? /^[^\s:#=(){}$,]*/ : /^[^\s:|;#$]*/).exec(line.text.slice(before.length))![0];
    return {
      from,
      to: ctx.pos + rest.length,
      validFor: variable ? /^[^\s:#=(){}$,]*$/ : /^[^\s:|;#$]*$/,
      options: [...names].map((label) => ({
        label,
        type: variable ? "variable" : "function",
        typeText: variable ? "variable" : "target",
      })),
    };
  };
}

export function makefileCompletionExtension(doc: EditorDocContext): Extension {
  if (doc.language !== "makefile" || doc.virtual || doc.readOnly || doc.large) return [];
  const source = makefileCompletion(doc.path);
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}

/** Navigation answers are kept while the open file stays the same: an included one has changed. */
function changed(paths: readonly string[]) {
  if (paths.some((path) => included.has(path))) invalidateNavigationProviders();
}

/** One may have changed: the events that name no file, and an ignored file modified by another program has none. */
function mayHaveChanged() {
  if (included.size) invalidateNavigationProviders();
}

export function activate(): () => void {
  window.addEventListener("focus", mayHaveChanged);
  const disposers = [
    () => window.removeEventListener("focus", mayHaveChanged),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!doc || doc.virtual || doc.large || doc.language !== "makefile") return null;
      return makefileNavigation(doc.path, view.state.doc, offset);
    }),
    registerEditorContribution({ id: "makefile.completion", extensions: makefileCompletionExtension }),
    onIdeEvent("fsChanged", (e) => changed([...e.created, ...e.modified, ...e.removed])),
    onIdeEvent("excludedDirsChanged", mayHaveChanged),
    onIdeEvent("docPatched", mayHaveChanged),
    // Unsaved edits count until the file is closed, and a save may have no watcher event.
    onEditorEvent((e) => {
      if (e.type === "docChanged" || e.type === "docSaved" || e.type === "docClosed") changed([e.path]);
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) included.clear();
    }),
  ];
  return () => disposers.reverse().forEach((dispose) => dispose());
}
