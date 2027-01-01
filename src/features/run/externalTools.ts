/**
 * Settings › Tools › External Tools: every enabled tool is an action
 * (`externalTools.<id>`, category = its group) that expands IDEA macros
 * (`$FilePath$`, `$ProjectFileDir$`…) and runs in the Run tool window.
 */
import { activeEditor } from "@/editor/api";
import { executeActionQuietly, registerActions, type Action } from "@/platform/actions";
import { parseArgs } from "@/platform/commandLine";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { onWorkflowSettingsChange, workflowSettings, type ExternalToolValid } from "@/platform/workflowSettings";
import { isVirtualUri } from "@/platform/virtualDocs";
import type { MenuItem } from "@/ui";
import {
  notifications,
  projectViewContextLead,
  registerMenuGroup,
  type MenuGroupContext,
} from "@/workbench/contributions";
import { MACRO_RE, resolveToolMacros } from "./toolMacros";
import { startRun, useRun } from "./store";

export interface MacroContext {
  projectRoot: string;
  projectName: string;
  filePath: string | null;
  /** The file macros' file is a folder (selected in the Project view): `$FileDir$` is the folder itself. */
  fileIsDir?: boolean;
  line: number | null;
  column: number | null;
  selectedText: string;
  values?: Record<string, string>;
  selection?: Record<string, string>;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1) : "";
}

/** Value of one macro, or `undefined` for unknown macros (left as typed). */
export function macroValue(name: string, ctx: MacroContext): string | undefined {
  if (name.startsWith("UnixSeparators("))
    return expandMacros(name.slice(name.indexOf("(") + 1, -1), ctx).replaceAll("\\", "/");
  if (ctx.values && Object.hasOwn(ctx.values, name)) return ctx.values[name];
  if (ctx.selection && Object.hasOwn(ctx.selection, name)) return ctx.selection[name];
  const file = ctx.filePath;
  const dir = !file ? "" : ctx.fileIsDir ? file : file.slice(0, Math.max(file.lastIndexOf("/"), 0)) || "/";
  const base = file ? file.slice(file.lastIndexOf("/") + 1) : "";
  const rel = (p: string) =>
    p === ctx.projectRoot ? "" : p.startsWith(ctx.projectRoot + "/") ? p.slice(ctx.projectRoot.length + 1) : p;
  switch (name) {
    case "FilePath":
      return file ?? "";
    case "FileDir":
      return dir;
    case "FileName":
      return base;
    case "FileNameWithoutExtension": {
      const ext = extOf(base);
      return ext ? base.slice(0, -ext.length - 1) : base;
    }
    case "FileExt":
      return extOf(base);
    case "FileRelativePath":
      return file ? rel(file) : "";
    case "FileDirRelativeToProjectRoot":
      return file ? rel(dir) : "";
    case "ProjectFileDir":
      return ctx.projectRoot;
    case "ProjectName":
      return ctx.projectName;
    case "LineNumber":
      return ctx.line === null ? "" : String(ctx.line);
    case "ColumnNumber":
      return ctx.column === null ? "" : String(ctx.column);
    case "SelectedText":
      return ctx.selectedText;
    default:
      return undefined;
  }
}

/** Expands macros in `text`; `$Prompt$` takes `prompt`. */
export function expandMacros(text: string, ctx: MacroContext, prompt = ""): string {
  return text.replace(MACRO_RE, (all, name: string) => macroValue(name, ctx) ?? (name === "Prompt" ? prompt : all));
}

type ExternalToolTarget = { path: string; dir: boolean };

/**
 * The file macros resolve against, as IDEA's data context: an explicit context-menu target when
 * given, else the Project view's file while the tree is the user's context (it hands the context
 * back on editor focus or a tab switch), else the editor's file. A folder is the file, as in IDEA.
 */
function contextFile(editorPath: string | null, target?: ExternalToolTarget): { path: string | null; dir: boolean } {
  const picked = target ?? projectViewContextLead();
  if (picked && !isVirtualUri(picked.path)) return { path: picked.path, dir: picked.dir };
  return { path: editorPath, dir: false };
}

function currentContext(target?: ExternalToolTarget): MacroContext | null {
  const project = useProject.getState().project;
  if (!project) return null;
  const ed = activeEditor();
  const { path: filePath, dir: fileIsDir } = contextFile(ed?.ctx.path ?? null, target);
  let line: number | null = null;
  let column: number | null = null;
  let selectedText = "";
  const selection: Record<string, string> = {
    SelectionStartLine: "",
    SelectionEndLine: "",
    SelectionStartColumn: "",
    SelectionEndColumn: "",
  };
  // The caret macros describe the editor, so only when it shows the file the macros use.
  if (!fileIsDir && ed && ed.ctx.path === filePath) {
    const state = ed.view.state;
    const sel = state.selection.main;
    const l = state.doc.lineAt(sel.head);
    line = l.number;
    column = sel.head - l.from + 1;
    selectedText = state.sliceDoc(sel.from, sel.to);
    if (!sel.empty)
      for (const [edge, pos] of [
        ["Start", sel.from],
        ["End", sel.to],
      ] as const) {
        const row = state.doc.lineAt(pos);
        selection["Selection" + edge + "Line"] = String(row.number);
        selection["Selection" + edge + "Column"] = String(pos - row.from + 1);
      }
  }
  return {
    projectRoot: project.root,
    projectName: project.name,
    filePath,
    fileIsDir,
    line,
    column,
    selectedText,
    selection,
  };
}

/** The run configuration a tool expands to (no `$Prompt$` handling). */
export function toolRunConfig(tool: ExternalToolValid, ctx: MacroContext, prompt = ""): RunConfig {
  const program = expandMacros(tool.program.trim(), ctx, prompt);
  // Keep spaces and quotes in parameterized macros out of the argument tokenizer.
  const tokens: string[] = [];
  const input = tool.arguments.replace(MACRO_RE, (m) => "\0" + (tokens.push(m) - 1) + "\0");
  const args = parseArgs(input).map((a) =>
    a.replace(/\0(\d+)\0/g, (_, i) => expandMacros(tokens[Number(i)]!, ctx, prompt)),
  );
  const cwd = expandMacros(tool.workingDirectory.trim(), ctx, prompt) || ctx.projectRoot;
  return {
    id: `external:${tool.id}`,
    name: tool.name,
    kind: "external",
    command: program,
    args,
    cwd,
    env: {},
    ...(Object.keys(ctx.values ?? {}).some((k) => k === "Password" || k.startsWith("Password:"))
      ? { params: { sensitiveArguments: "true" } }
      : {}),
    detected: false,
    isTest: false,
    debugAdapter: null,
  };
}

/** The configuration running `tool` now (macros expanded, `$Prompt$` asked); null when cancelled or not possible. */
export async function externalToolConfig(
  tool: ExternalToolValid,
  target?: ExternalToolTarget,
): Promise<RunConfig | null> {
  const ctx = currentContext(target);
  if (!ctx) return null;
  if (!tool.program.trim()) {
    notifications().notify({ level: "warning", title: `External tool '${tool.name}' has no program` });
    return null;
  }
  const fields = [tool.program, tool.arguments, tool.workingDirectory];
  if (
    !ctx.filePath &&
    fields.some((field) =>
      Array.from(field.matchAll(MACRO_RE)).some(
        ([, key]) => key === "FILE" || (key?.startsWith("File") && key !== "FilePrompt"),
      ),
    )
  ) {
    notifications().notify({ level: "warning", title: `'${tool.name}' needs an open file` });
    return null;
  }
  try {
    if (!(await resolveToolMacros(ctx, fields, tool.name))) return null;
  } catch (error) {
    notifications().notify({ level: "error", title: tool.name, body: String(error) });
    return null;
  }
  return toolRunConfig(tool, ctx);
}

/** The output filters of the external tool `config` runs, on its own or as a before launch task. */
export function toolOutputFilters(config: RunConfig, tools: readonly ExternalToolValid[]): string[] | undefined {
  if (config.kind !== "external") return undefined;
  return tools.find(({ id }) => config.id === `external:${id}` || config.id.startsWith(`external:${id}:before:`))
    ?.outputFilters;
}

export async function runExternalTool(tool: ExternalToolValid, target?: ExternalToolTarget) {
  const config = await externalToolConfig(tool, target);
  if (!config) return;
  const session = await startRun(config, undefined, undefined, { show: tool.openConsole });
  if (!session || !tool.synchronizeAfter) return;
  // "Synchronize files after execution": reload the project from disk once the tool exits.
  let done = false;
  const check = () => {
    if (done) return;
    const cur = useRun.getState().sessions.find((x) => x.id === session.id);
    if (cur && cur.startedAt === session.startedAt && cur.status !== "finished" && cur.status !== "failed") return;
    done = true;
    unsub();
    if (cur?.startedAt === session.startedAt) void executeActionQuietly("project.refresh");
  };
  const unsub = useRun.subscribe(check);
  check();
}

function actionTarget(arg: unknown): ExternalToolTarget | undefined {
  if (!arg || typeof arg !== "object") return undefined;
  const { path, dir } = arg as { path?: unknown; dir?: unknown };
  return typeof path === "string" && path ? { path, dir: dir === true } : undefined;
}

function toolActions(tools: readonly ExternalToolValid[]): Action[] {
  return tools
    .filter((t) => t.enabled)
    .map((t) => ({
      id: `externalTools.${t.id}`,
      title: t.name,
      category: t.group || "External Tools",
      icon: "run",
      when: "projectOpen",
      keywords: ["external tool", "tools", ...(t.description ? [t.description] : [])],
      run: ({ arg }) => runExternalTool(t, actionTarget(arg)),
    }));
}

/** The file a menu's tools run on: of several selected ones, the Project view's current node. */
function menuTarget({ paths, dirs }: MenuGroupContext): ExternalToolTarget | undefined {
  const at = Math.max(0, paths.indexOf(projectViewContextLead()?.path ?? ""));
  const path = paths[at];
  return path ? { path, dir: !!dirs?.[at] } : undefined;
}

/**
 * The editor and Project view context menus' External Tools: one submenu per tool group (the
 * default group is "External Tools"), each running its tool against the menu's file.
 */
export function externalToolMenuItems(tools: readonly ExternalToolValid[], ctx?: MenuGroupContext): MenuItem[] {
  const arg = ctx && menuTarget(ctx);
  const groups = new Map<string, MenuItem[]>();
  for (const t of tools) {
    if (!t.enabled) continue;
    const group = t.group || "External Tools";
    const items = groups.get(group) ?? [];
    items.push({ kind: "action", action: `externalTools.${t.id}`, ...(arg ? { arg } : {}) });
    groups.set(group, items);
  }
  // A custom group name is the user's own text; the default one is translated.
  return [...groups].map(([label, submenu]) => ({ label, submenu, verbatim: label !== "External Tools" }));
}

/** Keeps one action per enabled tool registered, and lists them in the context menus. */
export function registerExternalTools(): () => void {
  const disposeMenu = registerMenuGroup({
    id: "externalTools",
    menus: ["editor", "projectView"],
    order: 85,
    items: (_menu, ctx) => externalToolMenuItems(workflowSettings().externalTools, ctx),
  });
  let dispose = registerActions(toolActions(workflowSettings().externalTools));
  const unsub = onWorkflowSettingsChange(
    (s) => s.externalTools,
    (tools) => {
      dispose();
      dispose = registerActions(toolActions(tools));
    },
  );
  return () => {
    unsub();
    dispose();
    disposeMenu();
  };
}
