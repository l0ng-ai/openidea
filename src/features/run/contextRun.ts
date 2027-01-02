/**
 * Running the context (IDEA's "Run '<name>'" / "Debug '<name>'" / "Modify Run
 * Configuration…"): ⌃⇧R / ⌃⇧D, the editor, project view and editor tab
 * context menus and the run gutter all go through `produceContext`, then the
 * produced configuration is adopted as the selected temporary configuration.
 */
import { activeEditor } from "@/editor/api";
import { executeAction, getAction } from "@/platform/actions";
import { parseArgs } from "@/platform/commandLine";
import { getContext } from "@/platform/context";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { relativePath, useProject } from "@/platform/project";
import { effectiveContentRoots, validateProjectStructure } from "@/platform/languageSettings";
import { useBuildModel } from "@/platform/buildModel";
import { isVirtualUri } from "@/platform/virtualDocs";
import { showContextMenu, type MenuItem } from "@/ui";
import {
  maybeEditorService,
  notifications,
  projectViewContextLead,
  runExecutors,
  type ContextMenuId,
  type MenuGroupContext,
} from "@/workbench/contributions";
import {
  neededTools,
  OPTIMISTIC,
  produceContext,
  produceContextChoices,
  produceDirectory,
  produceFile,
  produceFuzz,
  scriptLanguage,
  type ContextInput,
  type Produced,
  hasRelativeImports,
} from "./producers";
import { runWithExecutor } from "./executors";
import { jdwpLaunch } from "./javaDebug";
import { scriptEntries, scriptMenuItems, type ScriptEntry } from "./npmGutter";
import { cargoTargetsForFile, loadCargoTargets } from "./cargoTargets";
import { goModulePath, loadGoModules } from "./goModules";
import { isPythonPackage, loadPythonPackages } from "./pythonPackages";
import { remoteDebugBlocked } from "./remote";
import { toolEnv } from "./runtimes";
import { adoptTemporary, debugSingleInstance, loadConfigs, modifyTemporary, startRun, useRun } from "./store";
import { detectRunTargets, zigTargets } from "./targets";
import { tx } from "@/platform/i18n";

const CONTENT_LIMIT = 400_000;

async function ensureConfigs() {
  if (!useRun.getState().loaded) await loadConfigs();
}

/** Attached projects, Project Structure content roots and external Gradle modules. */
export function projectContentRoots(): string[] {
  const { project, settings } = useProject.getState();
  const own = effectiveContentRoots(validateProjectStructure(settings?.projectStructure));
  // The build model keeps the folders of modules outside the project absolute.
  const gradle = (useBuildModel.getState().model?.gradle ?? [])
    .flatMap((g) => g.projects)
    .map((p) => p.dir)
    .filter((d) => isAbsolute(d));
  return [...new Set([...(project?.workspace?.projects ?? []), ...own, ...gradle])];
}

const isAbsolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);

/**
 * The project side of every run input (editor, gutter, menus, actions): built in one place
 * so no entry point runs a project file as a stray one.
 */
export function projectContext(): Pick<
  ContextInput,
  "root" | "configs" | "goModule" | "contentRoots" | "cargoTargets"
> {
  return {
    root: useProject.getState().project?.root ?? null,
    configs: useRun.getState().configs,
    goModule: goModulePath,
    cargoTargets: cargoTargetsForFile,
    contentRoots: projectContentRoots(),
  };
}

/** The focused editor's file, text and caret line. */
export function editorInput(): ContextInput | null {
  const path = maybeEditorService()?.activePath() ?? activeEditor()?.ctx.path ?? null;
  if (!path || isVirtualUri(path)) return null;
  const editor = activeEditor();
  const same = editor && editor.ctx.path === path;
  const state = same ? editor.view.state : null;
  return {
    ...projectContext(),
    path,
    content: state ? state.doc.sliceString(0, CONTENT_LIMIT) : undefined,
    line: state ? state.doc.lineAt(state.selection.main.head).number - 1 : undefined,
  };
}

/** Production with the runtimes looked up (launches, Modify Run Configuration…). */
export async function produceResolved(input: ContextInput, dir = false): Promise<Produced | null> {
  const configs = useRun.getState().configs;
  if (dir || /\.go$/.test(input.path)) await loadGoModules(input.root, configs);
  if (dir) return produceDirectory({ ...input, goModule: goModulePath });
  await loadCargoTargets(input.path);
  if (/\.py$/.test(input.path) && hasRelativeImports(input.content)) await loadPythonPackages(input.path);
  const fresh = { ...input, configs, goModule: goModulePath, pythonPackage: isPythonPackage };
  const named = produceContext(fresh, OPTIMISTIC);
  if (!named) return null;
  // Project configurations (tests, cargo, gradle…) need no runtime lookup.
  if (named.config && (named.config.kind === "cargo" || !named.config.id.startsWith("context:file:"))) return named;
  const lang = scriptLanguage(input.path, input.content);
  const env = await toolEnv(
    neededTools(fresh),
    input.path,
    fresh.root,
    lang === "python" || lang === "shebang",
    lang === "php" || lang === "shebang",
  );
  return produceContext(fresh, env);
}

/** A run point of a file as an agent sees it: its 1-based line and the configuration it starts. */
export interface RunPoint {
  line: number;
  elementText: string;
  config: RunConfig;
}

/** The run points of a file, or the one enclosing `line` (1-based), for the MCP server. */
export async function runPoints(path: string, content: string, line: number | null): Promise<RunPoint[]> {
  await ensureConfigs();
  const input: ContextInput = { ...projectContext(), path, content };
  if (line !== null) {
    const p = await produceResolved({ ...input, line: line - 1 });
    if (p?.missing) throw new Error([p.missing.title, p.missing.body].filter(Boolean).join(": "));
    return p?.config ? [{ line, elementText: p.name, config: p.config }] : [];
  }
  const points = new Map<number, RunPoint>();
  const rel = input.root ? relativePath(input.root, path) : path;
  for (const target of detectRunTargets(content, rel)) {
    if (points.has(target.line + 1)) continue;
    const config = produceContext({ ...input, line: target.line }, OPTIMISTIC)?.config;
    if (config) points.set(target.line + 1, { line: target.line + 1, elementText: target.name, config });
  }
  return [...points.values()];
}

function reportMissing(p: Produced) {
  if (!p.missing) return;
  notifications().notify({
    group: "run",
    level: "warning",
    title: p.missing.title,
    body: p.missing.body,
    key: "run-context-missing",
  });
}

/** Builds with `build` in the Run window; resolves whether it succeeded. */
async function buildFirst(build: RunConfig, show?: boolean): Promise<boolean> {
  const session = await startRun(build, undefined, undefined, { show });
  if (!session) return false;
  return new Promise((resolve) => {
    const check = () => {
      const s = useRun.getState().sessions.find((x) => x.id === session.id);
      if (!s) return true;
      if (s.status === "failed") return (resolve(false), true);
      if (s.status === "finished") return (resolve(s.exitCode === 0), true);
      return false;
    };
    if (check()) return;
    const unsub = useRun.subscribe(() => {
      if (check()) unsub();
    });
  });
}

/**
 * Like IDEA, Debug is offered only where a debugger can run it: a debug plan, a debug adapter, or a
 * Maven / Gradle configuration whose JVM gets a JDWP agent (a JUnit test run through Surefire).
 */
export function canDebugProduced(p: Produced): boolean {
  return !!(p.debug || p.config?.debugAdapter || p.missing || (p.config && jdwpLaunch(p.config)));
}

/** Runs or debugs a production (adopting it as the selected temporary configuration). */
export async function launchProduced(p: Produced, debug: boolean, show?: boolean): Promise<void> {
  if (p.missing || !p.config) {
    reportMissing(p);
    return;
  }
  const config = adoptTemporary(p.config);
  if (!debug) {
    await startRun(config);
    return;
  }
  if (remoteDebugBlocked(config)) return;
  const plan = p.debug;
  if (plan) {
    await debugSingleInstance(config, () => debugBinary(plan, config, show));
    return;
  }
  await executeAction("run.debugConfig", show === false ? { config, show: false } : config);
}

/**
 * A compiled single file's debug plan: builds the binary with debug info, then debugs it as
 * `origin` (the session's configuration). The caller stops `origin`'s other instances first.
 */
export async function debugBinary(
  plan: NonNullable<Produced["debug"]>,
  origin: RunConfig,
  show?: boolean,
): Promise<void> {
  if (!getAction("debug.startConfig")) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "Debugger is not available",
      key: "run-no-debugger",
    });
    return;
  }
  if (!(await buildFirst(plan.build, show))) return;
  await executeAction("debug.startConfig", { config: plan.config, origin, show });
}

/**
 * The debug plan of a configuration whose `command` the user edited: the steps before the last
 * `&&` build, the last one names the binary the debugger starts and its arguments. Null when that
 * step isn't just the built binary (`echo done`, `./run | tee log`, `DEBUG=1 ./run`) or runs in
 * another folder (`cd build && …`): the shell would start something the debugger can't.
 */
function editedDebugPlan(config: RunConfig, windows: boolean): NonNullable<Produced["debug"]> | null {
  const steps = config.command.split("&&").map((step) => step.trim());
  const last = steps.pop()!;
  if (!steps.length || steps.some((step) => !step || /^(cd|chdir|pushd)\b/i.test(step))) return null;
  // Shell syntax, which the debugger would pass on literally.
  if ((windows ? /[&|<>^%]/ : /[&|;<>$`*?~()\n]/).test(last)) return null;
  const [word, ...args] = parseArgs(last, windows);
  if (!word || /^\w+=/.test(word)) return null;
  const build = steps.join(" && ");
  // cmd also starts `run.exe` and `.\run` from the working directory; the debugger needs the path.
  const file = windows && !/\.\w+$/.test(word) ? `${word}.exe` : word;
  const inPath = /[\\/]/.test(word);
  if (!inPath && !(windows && parseArgs(build, windows).some((w) => w === word || w === file))) return null;
  const binary = inPath ? file : `.\\${file}`;
  return {
    build: {
      ...config,
      id: config.id.replace(/^context:file:/, "context:build:"),
      name: `Build ${config.name}`,
      command: build,
      isTest: false,
      debugAdapter: null,
    },
    config: { ...config, kind: "native", command: binary, args, isTest: false },
  };
}

/**
 * The debug plan of a compiled single-file configuration (kinds `rustc` / `cc` / `zig`)
 * picked from the Run widget: re-produced from the source file in its id.
 */
export async function compiledDebugPlan(config: RunConfig): Promise<Produced | null> {
  if (config.kind !== "rustc" && config.kind !== "cc" && config.kind !== "zig") return null;
  const m = /^context:file:(.+?)(?:#(.+))?$/.exec(config.id);
  if (!m) return null;
  const root = useProject.getState().project?.root ?? null;
  const path = m[1]!.startsWith("/") || !root ? m[1]! : `${root}/${m[1]}`;
  let content: string | undefined;
  try {
    content = isTauri() ? await call(commands.fsReadText(path)) : undefined;
  } catch {
    return null;
  }
  const input: ContextInput = { ...projectContext(), root, path, content };
  const env = await toolEnv(neededTools(input), path, root, false);
  if (m[2]) {
    // A test: find the target by name again (targets and the id carry the unescaped name).
    if (config.kind === "zig") {
      const test = zigTargets(content ?? "").find((t) => t.name === m[2]);
      return test ? produceContext({ ...input, line: test.line }, env) : null;
    }
    const lines = (content ?? "").split("\n");
    const line = lines.findIndex((l) =>
      new RegExp(`\\bfn\\s+${m[2]!.split("::").pop()}\\b|\\bmod\\s+${m[2]}\\b`).test(l),
    );
    return line >= 0 ? produceContext({ ...input, line }, env) : null;
  }
  const produced = produceFile(input, env);
  if (produced?.debug && config.command !== produced.config?.command) {
    const debug = editedDebugPlan(config, !!env.windows);
    if (debug) return { ...produced, debug };
  }
  return produced;
}

/** Reads the file when the context has no text yet (`#!` lines, `package main`, `fn main`…). */
async function withContent<T extends ContextInput & { dir?: boolean }>(input: T): Promise<T> {
  if (input.content !== undefined || input.dir || !isTauri() || isVirtualUri(input.path)) return input;
  try {
    return { ...input, content: (await call(commands.fsReadText(input.path))).slice(0, CONTENT_LIMIT) };
  } catch {
    return input;
  }
}

/** For a single pytest target, prefer the Run widget selection (including a rerun), then producer order. */
export function directPytestRun(choices: readonly Produced[]): Produced | undefined {
  if (choices.length < 2 || !choices.every((p) => p.scope === "element" && p.config?.kind === "pytest")) return;
  const { selectedId } = useRun.getState();
  return choices.find((p) => p.baseId === selectedId || p.config?.id === selectedId) ?? choices[0];
}

export async function runContextAction(debug: boolean, arg?: unknown): Promise<boolean> {
  const input = await contextInput(arg);
  if (!input) return false;
  const dir = input.dir ?? false;
  if (!dir) await loadCargoTargets(input.path);
  const choices = dir
    ? []
    : produceContextChoices({ ...input, configs: useRun.getState().configs, goModule: goModulePath }, OPTIMISTIC);
  if (choices.length > 1) {
    const direct = !debug && directPytestRun(choices);
    if (direct) await launchProduced(direct, false);
    else showContextMenu(chooserPoint(!!input.fromEditor), choiceItems(choices, debug));
    return true;
  }
  const p = await produceResolved(input, dir);
  if (!p) return false;
  await launchProduced(p, debug);
  return true;
}

/** Menu entries for each of several productions: "Run '<name>'" with the configuration it derives from. */
export function choiceItems(choices: readonly Produced[], debug: boolean): MenuItem[] {
  return [
    { kind: "header", label: debug ? "Choose configuration to debug" : "Choose configuration to run" },
    ...choices.map((p): MenuItem => ({
      label: debug ? tx`Debug '${p.name}'` : tx`Run '${p.name}'`,
      preserveLabelEnd: true,
      verbatim: true,
      icon: debug ? "debug" : "run",
      shortcut: p.detail,
      run: () => void launchProduced(p, debug),
    })),
  ];
}

/** Below the caret for the editor context, else the middle of the window. */
function chooserPoint(fromEditor: boolean): { x: number; y: number } {
  const editor = fromEditor ? activeEditor() : null;
  const caret = editor?.view.coordsAtPos(editor.view.state.selection.main.head);
  if (caret) return { x: caret.left, y: caret.bottom + 2 };
  return { x: Math.round(window.innerWidth / 2 - 120), y: Math.round(window.innerHeight / 3) };
}

/** Runs the context with a run executor (Run with Coverage, Profile…). False when there is nothing to run. */
export async function executeContext(executor: string, arg?: unknown): Promise<boolean> {
  const input = await contextInput(arg);
  if (!input) return false;
  const p = await produceResolved(input, input.dir ?? false);
  if (!p) return false;
  if (p.missing || !p.config) {
    reportMissing(p);
    return true;
  }
  await runWithExecutor(adoptTemporary(p.config), executor);
  return true;
}

/** "Run '<name>' with Coverage", "Profile '<name>'"… for a context the executors can run. */
export function executorItems(config: RunConfig | null | undefined, name: string, context: ContextArg): MenuItem[] {
  if (!config) return [];
  return runExecutors()
    .filter((e) => e.supports(config))
    .map((e) => ({
      kind: "action",
      action: "run.withExecutor",
      arg: { executor: e.id, context },
      label: e.label(name),
      icon: e.icon,
    }));
}

/** "Run '<FuzzXxx>' with Fuzzing" at a Go fuzz target: `go test -fuzz` until it is stopped or fails. */
export function fuzzItems(input: ContextInput, context: ContextArg): MenuItem[] {
  const p = produceFuzz(input, OPTIMISTIC);
  return p ? [{ label: tx`Run '${p.name}' with Fuzzing`, icon: "run", run: () => void fuzzContext(context) }] : [];
}

async function fuzzContext(arg: ContextArg): Promise<void> {
  const input = await contextInput(arg);
  if (!input) return;
  await loadGoModules(input.root, useRun.getState().configs);
  const p = produceFuzz({ ...input, configs: useRun.getState().configs, goModule: goModulePath }, OPTIMISTIC);
  if (p) await launchProduced(p, false);
}

export interface ContextArg {
  path: string;
  line?: number;
  dir?: boolean;
  content?: string;
}

async function contextInput(arg: unknown): Promise<(ContextInput & { dir?: boolean; fromEditor?: boolean }) | null> {
  // Capture the focused node before the first await. Explicit targets, including Current File, win.
  if (arg === undefined && getContext().projectViewFocus) {
    const lead = projectViewContextLead();
    if (!lead || isVirtualUri(lead.path)) return null;
    arg = lead;
  }
  await ensureConfigs();
  const target = contextArg(arg);
  if (target) return withContent(target);
  const editor = editorInput();
  return editor && { ...editor, fromEditor: true };
}

function contextArg(arg: unknown): (ContextInput & { dir?: boolean }) | null {
  if (!arg || typeof arg !== "object" || typeof (arg as ContextArg).path !== "string") return null;
  const a = arg as ContextArg;
  const editor = activeEditor();
  const state = editor && editor.ctx.path === a.path ? editor.view.state : null;
  return {
    ...projectContext(),
    path: a.path,
    dir: a.dir,
    content: a.content ?? state?.doc.sliceString(0, CONTENT_LIMIT) ?? peekContent(a.path),
    line: a.line,
  };
}

/** "Modify Run Configuration…": the would-be configuration in Edit Configurations. */
export async function modifyContext(arg?: unknown): Promise<void> {
  const input = await contextInput(arg);
  if (!input) return;
  const p = await produceResolved(input, input.dir ?? false);
  if (!p) return;
  if (!p.config) {
    reportMissing(p);
    return;
  }
  modifyTemporary(p.config);
}

// ---------------------------------------------------------------------------
// Context menus

/** File text read for the project view menu (files not open in an editor). */
const peeked = new Map<string, { at: number; text: string }>();
const PEEK_TTL = 10_000;

function peekContent(path: string): string | undefined {
  const hit = peeked.get(path);
  return hit && Date.now() - hit.at < PEEK_TTL ? hit.text : undefined;
}

/** Whether the file's runnability depends on its text (`package main`, `fn main`, `#!`…). */
function needsContent(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  // Python: a module with docstring examples runs its doctests.
  return /\.(go|rs|java|kt|c|cpp|cc|cxx|zig|gleam|py)$/.test(name) || !name.includes(".");
}

export async function prepareMenu(_menu: ContextMenuId, ctx: MenuGroupContext): Promise<void> {
  if (ctx.paths.length !== 1) return;
  const path = ctx.paths[0]!;
  if (ctx.dirs?.[0] || /\.go$/.test(path))
    await loadGoModules(useProject.getState().project?.root ?? null, useRun.getState().configs).catch(() => {});
  if (!ctx.dirs?.[0]) await loadCargoTargets(path);
  if (ctx.text !== undefined || ctx.dirs?.[0]) return;
  if (!needsContent(path) || peekContent(path) !== undefined || !isTauri() || isVirtualUri(path)) return;
  const text = await call(commands.fsReadText(path));
  peeked.set(path, { at: Date.now(), text: text.slice(0, CONTENT_LIMIT) });
}

/** Run / Debug for a `package.json` script line, through `scriptMenuItems`. */
function npmScriptItems(entry: ScriptEntry, path: string, content: string): MenuItem[] {
  const run = async (debug: boolean) => {
    const items = await scriptMenuItems(entry, path, content);
    const item = items[debug ? 1 : 0];
    if (item && "run" in item) item.run?.();
  };
  return [
    { label: tx`Run '${entry.name}'`, icon: "run", run: () => void run(false) },
    { label: tx`Debug '${entry.name}'`, icon: "debug", run: () => void run(true) },
  ];
}

/** The run group of a context menu: Run / Debug '<name>', Modify Run Configuration…. */
export function contextMenuItems(menu: ContextMenuId, ctx: MenuGroupContext): MenuItem[] {
  if (ctx.paths.length !== 1) return [];
  const path = ctx.paths[0]!;
  if (isVirtualUri(path)) return [];
  const root = useProject.getState().project?.root ?? null;
  if (!root) return [];
  const dir = !!ctx.dirs?.[0];
  const content = ctx.text ?? peekContent(path);
  const line = menu === "editor" ? ctx.line : undefined;
  // A `package.json` script line runs that script.
  if (!dir && /(^|\/)package\.json$/.test(path) && content !== undefined && line !== undefined) {
    const entry = scriptEntries(content.slice(0, CONTENT_LIMIT)).find((e) => e.line === line);
    if (entry) return npmScriptItems(entry, path, content);
  }
  const input: ContextInput = {
    ...projectContext(),
    root,
    path,
    content: content?.slice(0, CONTENT_LIMIT),
    line,
  };
  const p = dir ? produceDirectory(input) : produceContext(input, OPTIMISTIC);
  if (!p) return [];
  const arg: ContextArg = { path, line, dir, content: dir ? undefined : input.content };
  return [
    { kind: "action", action: "run.runContext", arg, label: tx`Run '${p.name}'`, icon: "run" },
    ...(canDebugProduced(p)
      ? ([
          { kind: "action", action: "run.debugContext", arg, label: tx`Debug '${p.name}'`, icon: "debug" },
        ] as MenuItem[])
      : []),
    {
      label: "More Run/Debug",
      submenu: [
        ...executorItems(p.config, p.name, arg),
        ...fuzzItems(input, arg),
        { kind: "action", action: "run.modifyContext", arg, label: "Modify Run Configuration…", icon: "edit" },
      ],
    },
  ];
}
