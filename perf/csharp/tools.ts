import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir, arch, cpus, platform, release, totalmem } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { runCommand } from "../lib/process.ts";

const EXE = process.platform === "win32" ? ".exe" : "";

export interface RoslynTool {
  command: string;
  version: string;
}

export interface OpenideaServerTool {
  command: string;
  version: string;
}

export function findOnPath(command: string, path = process.env.PATH ?? ""): string | null {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = join(directory, extension ? `${command}${extension.toLowerCase()}` : command);
      if (existsSync(candidate)) return resolve(candidate);
    }
  }
  return null;
}

export function resolveDotnet(): string {
  const candidates = [
    process.env.DOTNET ? resolve(process.env.DOTNET) : null,
    process.env.DOTNET_ROOT ? join(process.env.DOTNET_ROOT, `dotnet${EXE}`) : null,
    join(homedir(), ".dotnet", `dotnet${EXE}`),
    join("/usr/local/share/dotnet", `dotnet${EXE}`),
    join("/usr/share/dotnet", `dotnet${EXE}`),
  ].filter((path): path is string => !!path);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  const onPath = findOnPath("dotnet");
  if (onPath) return onPath;
  throw new Error("cannot find the .NET SDK; install .NET 10 or put dotnet on PATH");
}

export function dotnetRoot(dotnet: string): string {
  return dirname(realpathSync(dotnet));
}

export function dotnetEnv(dotnet: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DOTNET_ROOT: dotnetRoot(dotnet),
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_NOLOGO: "1",
    ...extra,
  };
}

export function dotnetVersion(dotnet: string): string {
  try {
    return execFileSync(dotnet, ["--version"], { encoding: "utf8", timeout: 20_000, env: dotnetEnv(dotnet) }).trim();
  } catch {
    return "unknown";
  }
}

function versionFromStore(path: string): string | null {
  const resolved = (() => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  })();
  const match = /[\\/]\.store[\\/]roslyn-language-server[\\/]([^\\/]+)/.exec(resolved);
  return match?.[1] ?? null;
}

function toolVersion(toolDir: string, dotnet: string, env: NodeJS.ProcessEnv): string {
  try {
    const output = execFileSync(dotnet, ["tool", "list", "--tool-path", toolDir], {
      encoding: "utf8",
      timeout: 20_000,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of output.split("\n")) {
      const columns = line.trim().split(/\s+/);
      if (columns[0]?.toLowerCase() === "roslyn-language-server" && columns[1]) return columns[1];
    }
  } catch {
    // Fall through to the .store directory name.
  }
  const binary = join(toolDir, `roslyn-language-server${EXE}`);
  return (existsSync(binary) && versionFromStore(binary)) || "unknown";
}

function versionForCommand(command: string, dotnet: string): string {
  const fromStore = versionFromStore(command);
  if (fromStore) return fromStore;
  const fromToolDir = toolVersion(dirname(command), dotnet, dotnetEnv(dotnet));
  return fromToolDir === "unknown" ? "unknown" : fromToolDir;
}

export function resolveRoslyn(options: {
  explicit?: string;
  outDir: string;
  dotnet: string;
  noBuild?: boolean;
}): RoslynTool {
  const { explicit, outDir, dotnet } = options;
  if (explicit) {
    const command = resolve(explicit);
    if (!existsSync(command)) throw new Error(`--roslyn does not exist: ${command}`);
    return { command, version: versionForCommand(command, dotnet) };
  }
  const fromEnv = process.env.ROSLYN_LANGUAGE_SERVER;
  if (fromEnv) {
    const command = resolve(fromEnv);
    if (!existsSync(command)) throw new Error(`ROSLYN_LANGUAGE_SERVER does not exist: ${command}`);
    return { command, version: versionForCommand(command, dotnet) };
  }
  const onPath = findOnPath("roslyn-language-server");
  if (onPath) return { command: onPath, version: versionForCommand(onPath, dotnet) };

  const toolDir = join(outDir, "tools", "roslyn-language-server");
  const command = join(toolDir, `roslyn-language-server${EXE}`);
  const env = dotnetEnv(dotnet);
  if (!existsSync(command)) {
    if (options.noBuild) {
      throw new Error("roslyn-language-server is not installed; omit --no-build or pass --roslyn <path>");
    }
    execFileSync(dotnet, ["tool", "install", "--tool-path", toolDir, "roslyn-language-server", "--prerelease"], {
      stdio: "inherit",
      timeout: 10 * 60_000,
      env,
    });
  }
  if (!existsSync(command)) throw new Error(`roslyn-language-server did not install at ${command}`);
  return { command, version: toolVersion(toolDir, dotnet, env) };
}

export async function resolveOpenideaServer(options: {
  root: string;
  explicit?: string;
  noBuild: boolean;
}): Promise<OpenideaServerTool> {
  const fromOption = options.explicit ?? process.env.OPENIDEA_SERVER;
  const command = fromOption ? resolve(fromOption) : join(options.root, "target", "release", `openidea-server${EXE}`);
  if (!existsSync(command)) {
    if (fromOption || options.noBuild) throw new Error(`openidea-server not found at ${command}`);
    console.log("Building openidea-server (cargo build --release)…");
    await runCommand("cargo", ["build", "--release", "-p", "ide-host", "--bin", "openidea-server"], {
      cwd: options.root,
      timeoutMs: 60 * 60_000,
      label: "cargo build openidea-server",
    });
  }
  if (!existsSync(command)) throw new Error(`openidea-server not found at ${command}`);
  let version = "unknown";
  try {
    version =
      execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim().split("\n")[0] ?? "unknown";
  } catch {
    // Keep unknown when a custom binary has no --version.
  }
  return { command, version };
}

export function machineInfo() {
  return {
    os: `${platform()} ${release()} ${arch()}`,
    cpu: cpus()[0]?.model.trim() ?? "unknown",
    cores: cpus().length,
    memoryGb: Math.round((totalmem() / 2 ** 30) * 10) / 10,
  };
}

export function relativePath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

export function gitInfo(root: string): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
    const dirty =
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
      }).trim() !== "";
    return { commit, dirty };
  } catch {
    return { commit: "unknown", dirty: false };
  }
}
