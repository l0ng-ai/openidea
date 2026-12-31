/**
 * Gutter ▶ icon on the first block of a Terraform or OpenTofu file, like IDEA's Terraform plugin:
 * Init, Validate, Plan, Apply and Destroy for the file's folder (its root module).
 */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { formatArgs, parseArgs } from "@/platform/commandLine";
import { tx } from "@/platform/i18n";
import { call, commands, type RunConfig } from "@/platform/ipc";
import { dirname, relativeDir, samePath, useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";
import { expandCwd } from "./cwdMacros";
import { joinPath } from "./links";
import { entryGutter, type ScriptEntry } from "./npmGutter";
import { loadConfigs, useRun } from "./store";

const FILE = /\.(?:tf|tofu)$/;
const COMMANDS = ["init", "validate", "plan", "apply", "destroy"];

type Tool = "terraform" | "tofu";

/** What precedes the first block: whitespace and comments. */
const LEADING = /^(?:\s|(?:#|\/\/)[^\n]*|\/\*[\s\S]*?\*\/)+/;
const BLOCK = /^[\p{L}_][\p{L}\p{N}_-]*(?:[ \t]*"(?:[^"\\\n]|\\.)*"|[ \t]+[\p{L}_][\p{L}\p{N}_-]*)*[ \t]*\{/u;

/** The line of the first block; none in a file without blocks. */
export function terraformEntries(text: string): ScriptEntry[] {
  const lead = LEADING.exec(text)?.[0] ?? "";
  if (!BLOCK.test(text.slice(lead.length))) return [];
  return [{ name: "Terraform", line: lead.split("\n").length - 1 }];
}

/** The tool the files of `dir` tell: OpenTofu's own files, else whose `init` wrote the lock file; null for neither. */
async function moduleState(dir: string): Promise<{ tool: Tool | null; initialized: boolean }> {
  const files = await call(commands.fsReadDir(dir));
  const initialized = files.some((f) => f.name === ".terraform");
  if (files.some((f) => /\.tofu(?:\.json)?$/.test(f.name))) return { tool: "tofu", initialized };
  const lock = files.find((f) => f.name === ".terraform.lock.hcl");
  const text = lock ? await call(commands.fsReadText(lock.path)).catch(() => "") : "";
  return { tool: (/^#.*"(terraform|tofu) init"/m.exec(text)?.[1] as Tool | undefined) ?? null, initialized };
}

/**
 * The tool, its `-chdir` folder and the arguments of a `terraform` / `tofu` configuration, also of one
 * with the whole line as its command.
 */
function commandOf({ command, args }: RunConfig): { tool: string; chdir: string; args: string[] } | null {
  const [program = "", ...rest] = args.length ? [command, ...args] : parseArgs(command, true);
  const tool = /(?:^|[\\/])(terraform|tofu)(?:\.exe)?$/i.exec(program)?.[1]?.toLowerCase();
  const chdir = /^-chdir=(.*)/.exec(rest[0] ?? "")?.[1];
  return tool ? { tool, chdir: chdir ?? "", args: chdir === undefined ? rest : rest.slice(1) } : null;
}

/** Whether `config` runs in `dir`, however its working directory is written. */
function runsIn(config: RunConfig, chdir: string, root: string, dir: string): boolean {
  const cwd = expandCwd(config.cwd ?? "", { root, module: config.module, home: null });
  return "cwd" in cwd && samePath(joinPath(joinPath(root, cwd.cwd), chdir), joinPath(root, dir));
}

/** For a folder that doesn't tell its tool: OpenTofu when the project's saved configurations use only that. */
function projectTool(configs: readonly RunConfig[]): Tool {
  const used = new Set(configs.map((c) => commandOf(c)?.tool));
  return used.has("tofu") && !used.has("terraform") ? "tofu" : "terraform";
}

/**
 * The commands for the module in `dir`: the user's configuration for a command when there is one,
 * else a temporary one. `others` are the module's remaining configurations, such as a plan with a
 * `-var-file`.
 */
export function terraformConfigs(
  configs: readonly RunConfig[],
  temporary: readonly string[],
  root: string,
  dir: string,
  tool: Tool,
): { standard: RunConfig[]; others: RunConfig[] } {
  const rel = relativeDir(root, `${dir}/main.tf`);
  const own = configs.flatMap((config) => {
    const line = commandOf(config);
    return line && runsIn(config, line.chdir, root, dir) ? [{ config, ...line }] : [];
  });
  const standard = COMMANDS.map((command): RunConfig => {
    const plain = own.filter((c) => c.tool === tool && c.args.length === 1 && c.args[0] === command);
    const found = plain.find((c) => !temporary.includes(c.config.id)) ?? plain[0];
    if (found) return found.config;
    // A configuration edited to do something else keeps its id, and running that id would run it.
    const base = `context:${tool}:${rel}:${command}`;
    let id = base;
    for (let n = 2; configs.some((c) => c.id === id); n++) id = `${base}:${n}`;
    return {
      id,
      name: `${rel && `${rel}: `}${tool} ${command}`,
      kind: "shell",
      command: tool,
      args: [command],
      cwd: rel || null,
      env: {},
      detected: true,
      isTest: false,
      debugAdapter: null,
      // Apply and Destroy ask for confirmation.
      emulateTerminal: true,
    };
  });
  return { standard, others: own.map((c) => c.config).filter((c) => !standard.includes(c)) };
}

async function moduleMenu(_entry: ScriptEntry, path: string): Promise<MenuItem[]> {
  const root = useProject.getState().project?.root;
  if (!root) return [];
  const dir = dirname(path);
  const [folder] = await Promise.all([
    moduleState(dir).catch(() => ({ tool: null, initialized: true })),
    // Without the detected configurations, the temporary ones still run.
    loadConfigs().catch(() => {}),
  ]);
  if (useProject.getState().project?.root !== root) return [];
  const { configs, temporary } = useRun.getState();
  const tool = folder.tool ?? projectTool(configs.filter((c) => !temporary.includes(c.id)));
  const { standard, others } = terraformConfigs(configs, temporary, root, dir, tool);
  const row = (config: RunConfig, name = config.name): MenuItem => ({
    label: tx`Run '${name}'`,
    preserveLabelEnd: true,
    icon: "run",
    run: () => {
      const saved = configs.includes(config) && !temporary.includes(config.id);
      void executeAction("run.runConfig", saved ? config.id : { config, temporary: true });
    },
  });
  // One edited after it ran from here still has the name of the command it was made for.
  const names = new Set(standard.map((c) => c.name));
  return [
    ...(folder.initialized
      ? []
      : [{ kind: "header" as const, label: tx`Not initialized yet: '${tool} init' may be needed` }]),
    ...standard.map((c) => row(c)),
    ...(others.length
      ? [
          { kind: "separator" as const },
          ...others.map((c) => row(c, names.has(c.name) ? formatArgs([c.command, ...c.args]) : c.name)),
        ]
      : []),
  ];
}

export function terraformGutter(ctx: EditorDocContext): Extension {
  return entryGutter(ctx, FILE, terraformEntries, moduleMenu, () => tx`Run Terraform`);
}
