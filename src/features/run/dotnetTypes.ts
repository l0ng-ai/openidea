import { call, commands, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { hostOs } from "@/platform/remote";
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { formatArgs, parseArgs } from "./configs";
import { commandName } from "./commandName";
import { prepareDotnetTest } from "@/platform/dotnet";

function profile(p: Readonly<Record<string, string>>): {
  commandName?: string;
  applicationUrl?: string;
  environmentVariables?: Record<string, string>;
} {
  try {
    return JSON.parse(p.profiles || "{}")[p.launchProfile || ""] ?? {};
  } catch {
    return {};
  }
}

export function dotnetCommand(p: Readonly<Record<string, string>>, test = false) {
  return {
    command: p.executable || "dotnet",
    args: [
      // Without `--non-interactive`, an edit hot reload can't apply stops to ask before restarting.
      ...(!test && p.watch ? ["watch", "--non-interactive"] : []),
      ...(test ? ["test", p.project || ""] : ["run", "--project", p.project || ""]),
      ...(p.framework ? ["--framework", p.framework] : []),
      ...(p.configuration ? ["--configuration", p.configuration] : []),
      ...(!test ? (p.launchProfile ? ["--launch-profile", p.launchProfile] : ["--no-launch-profile"]) : []),
      ...(p.programArgs?.trim() ? ["--", ...parseArgs(p.programArgs)] : []),
    ],
  };
}

/**
 * The form fields of a `dotnet run` command line ([`dotnetCommand`] reversed), or `null` when it
 * uses anything the form can't show. Lets a new configuration, and one typed as a command, open
 * as the form with its project field.
 */
function dotnetRunParams(c: RunConfig): Record<string, string> | null {
  if (!/^dotnet(\.exe)?$/i.test(commandName(c.command))) return null;
  const watch = c.args[0] === "watch";
  const [verb, ...rest] = watch ? c.args.slice(c.args[1] === "--non-interactive" ? 2 : 1) : c.args;
  if (verb !== "run") return null;
  const p: Record<string, string> = c.command === "dotnet" ? {} : { executable: c.command };
  if (watch) p.watch = "true";
  const flags: Record<string, string> = {
    "--project": "project",
    "--framework": "framework",
    "--configuration": "configuration",
    "--launch-profile": "launchProfile",
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") {
      p.programArgs = formatArgs(rest.slice(i + 1));
      break;
    }
    if (arg === "--no-launch-profile") continue;
    const key = flags[arg];
    const value = rest[i + 1];
    if (!key || value === undefined) return null;
    p[key] = value;
    i++;
  }
  return { project: "", ...p };
}

/** The configuration's project file as a path the Build tool window builds (its own project, not the profile's cwd). */
export function dotnetProjectFile(config: RunConfig): string | null {
  const project = config.params?.project?.trim();
  if (!project) return null;
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(project)) return project;
  const root = useProject.getState().project?.root;
  return root ? `${root}/${project}` : null;
}

/** An MSBuild project file of C#, F# or Visual Basic (not its `.csproj.user`). */
export const isDotnetProjectFile = (path: string) => /\.(?:cs|fs|vb)proj$/i.test(path);

/**
 * "Run '<name>'" on a project file in the project view (Rider's project node): `dotnet run
 * --project` without launch profiles — those are the launchSettings.json gutter's entries.
 * Debugged by netcoredbg like the saved configurations of the type.
 */
export function dotnetProjectProduction(project: string): RunConfig {
  return {
    id: `context:dotnet:${project}`,
    name: project.replace(/^.*\//, "").replace(/\.(?:cs|fs|vb)proj$/i, ""),
    kind: "dotnet",
    command: "dotnet",
    args: dotnetCommand({ project }).args,
    cwd: null,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: "netcoredbg",
    beforeLaunch: [{ kind: "dotnetBuild", target: "" }],
    params: { project },
  };
}

export const dotnetProjectType: RunConfigTypeContribution = {
  id: "dotnet",
  label: ".NET Project",
  icon: "file-csharp",
  description: "Run a .NET project with a launch profile",
  debugAdapter: "netcoredbg",
  fields: [
    {
      key: "project",
      label: ".NET project",
      mono: true,
      required: true,
      suggestions: (configs) => [
        ...new Set(
          configs.filter((c) => c.kind === "dotnet" || c.kind === "dotnet-test").map((c) => c.params?.project || ""),
        ),
      ],
    },
    {
      key: "framework",
      label: "Target framework",
      mono: true,
      suggestions: (_configs, p) => (p.frameworks || "").split(";").filter(Boolean),
    },
    {
      key: "launchProfile",
      label: "Launch profile",
      mono: true,
      hint: "Empty disables launch profiles",
      suggestions: (_configs, p) => {
        try {
          return Object.keys(JSON.parse(p.profiles || "{}"));
        } catch {
          return [];
        }
      },
    },
    {
      key: "programArgs",
      label: "Program arguments",
      control: "arguments",
      mono: true,
      hint: "Empty uses the launch profile's arguments",
    },
    {
      key: "watch",
      label: "Run with dotnet watch",
      control: "checkbox",
      hint: "Applies saved changes with hot reload or restarts the app. Debug runs without it",
      visible: (p) => profile(p).commandName !== "Executable",
    },
    {
      key: "applicationUrl",
      label: "Application URL",
      control: "output",
      value: (p) => profile(p).applicationUrl || "",
    },
    {
      key: "profileEnvironment",
      label: "Profile environment variables",
      control: "output",
      value: (p) =>
        Object.entries(profile(p).environmentVariables ?? {})
          .map(([k, v]) => `${k}=${v}`)
          .join("; "),
      hint: "Environment variables below override the profile",
    },
  ],
  commandLine: (p) => dotnetCommand(p),
  paramsFrom: dotnetRunParams,
  async prepareLaunch(config) {
    const resolved = await call(commands.runDotnetResolve(config, false));
    const p = resolved.params ?? {};
    // Materialize the profile so explicit environment/cwd edits also apply on older SDKs.
    const args = p.programArgs?.trim()
      ? parseArgs(p.programArgs)
      : parseArgs(p.profileArgs || "", !!p.profileExecutable && hostOs() === "windows");
    if (p.profileExecutable) return { ...resolved, command: p.profileExecutable, args };
    return {
      ...resolved,
      // With a piped stdin, dotnet watch outlives Stop's interrupt once an ASP.NET Core app has
      // shut down; on a terminal it ends with the app.
      ...(p.watch && !resolved.stdinFile ? { emulateTerminal: true } : {}),
      args: [
        ...dotnetCommand({ ...p, launchProfile: "", programArgs: "" }).args,
        ...(args.length ? ["--", ...args] : []),
      ],
    };
  },
};

export const dotnetTestType: RunConfigTypeContribution = {
  id: "dotnet-test",
  label: "dotnet test",
  icon: "file-csharp",
  description: "Run .NET tests",
  debugAdapter: "netcoredbg",
  fields: [...dotnetProjectType.fields.slice(0, 2), { key: "programArgs", label: "Test arguments", mono: true }],
  commandLine(p) {
    const line = dotnetCommand({ ...p, programArgs: "" }, true);
    if (p.runner === "mtp") line.args.splice(1, 0, "--project");
    if (p.runner === "mtp-legacy")
      line.args.push("-p:TestingPlatformCaptureOutput=false", "-p:TestingPlatformDotnetTestSupport=true");
    let extra = parseArgs(p.programArgs || "");
    if (p.runner === "mtp-legacy") {
      const boundary = extra.indexOf("--");
      if (boundary >= 0) {
        line.args.push(...extra.slice(0, boundary));
        extra = extra.slice(boundary + 1);
      } else {
        const runner: string[] = [];
        const options = new Set(["--configuration", "-c", "--framework", "-f", "--runtime", "-r", "--verbosity", "-v"]);
        for (let i = 0; i < extra.length; i++) {
          const arg = extra[i]!;
          if (options.has(arg)) line.args.push(arg, extra[++i] ?? "");
          else if (/^(?:--no-build$|--no-restore$|-p:|-property:|--property:)/.test(arg)) line.args.push(arg);
          else runner.push(arg);
        }
        extra = runner;
      }
    }
    if (p.testMethods) {
      const methods = JSON.parse(p.testMethods) as string[];
      const flags = new Set(["--filter", "--filter-method"]);
      extra = extra.filter((a, i, all) => !flags.has(a) && !flags.has(all[i - 1] ?? "") && !a.startsWith("--filter="));
      const selection =
        p.runner !== "vstest" && p.runner && p.adapter === "xunit"
          ? methods.flatMap((m) => ["--filter-method", m.includes(".") ? m : `*.${m}`])
          : [
              "--filter",
              methods
                .map((m) => `${m.includes(".") ? "FullyQualifiedName" : "Name"}=${m.replace(/[\\()&|=!~]/g, "\\$&")}`)
                .join("|"),
            ];
      const boundary = extra.indexOf("--");
      extra.splice(boundary < 0 ? extra.length : boundary, 0, ...selection);
    }
    // Run with Coverage: VSTest options go before `--` (RunSettings), testing-platform ones at the end.
    if (p.coverageArgs) {
      const boundary = !p.runner || p.runner === "vstest" ? extra.indexOf("--") : -1;
      extra.splice(boundary < 0 ? extra.length : boundary, 0, ...(JSON.parse(p.coverageArgs) as string[]));
    }
    return {
      ...line,
      args: [...line.args, ...(p.runner === "mtp-legacy" && extra[0] !== "--" ? ["--"] : []), ...extra],
    };
  },
  async prepareLaunch(config) {
    const resolved = await prepareDotnetTest(await call(commands.runDotnetResolve(config, false)));
    return { ...resolved, ...dotnetTestType.commandLine(resolved.params ?? {}) };
  },
};
