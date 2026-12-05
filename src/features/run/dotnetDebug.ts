/**
 * Debugging .NET test configurations (`dotnet-test`) with netcoredbg:
 * - VSTest (`runner === "vstest"` or unset): sets `VSTEST_HOST_DEBUG=1` so each testhost process
 *   prints `Process Id: <pid>, Name: <name>` and waits for a debugger; netcoredbg attaches to each
 *   reported pid (supporting multi-TFM and solution test runs).
 * - Microsoft.Testing.Platform (`mtp` / `mtp-legacy`): `dotnet test --debug` captures the test
 *   host's stdout while it waits, so the project is built and its test assembly is started directly
 *   with `dotnet <targetPath> --debug`, which prints `Waiting for debugger to attach... Process Id:
 *   <pid>, Name: <name>`.
 * The TRX test tree and console output stay in the Run tab, as for Java and Xcode debug runs.
 */
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, type AttachableProcess, type RunConfig } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { buildTask } from "./buildTask";
import { parseArgs } from "./configs";
import { dotnetProjectFile, dotnetTestType, isDotnetProjectFile } from "./dotnetTypes";
import { startRun, useRun } from "./store";

const SGR = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex
/**
 * VSTest (`VSTEST_HOST_DEBUG=1`): `Process Id: 17915, Name: dotnet`
 * MTP (`--debug`): `Waiting for debugger to attach... Process Id: 19567, Name: dotnet`
 */
const HOST_PID = /(?:^|Waiting for debugger to attach\.\.\.\s*)Process Id:\s*(\d+),\s*Name:\s*\S+/;

export function dotnetTestHostPid(line: string): number | null {
  const m = HOST_PID.exec(line.replace(SGR, "").trim());
  if (!m) return null;
  const pid = Number(m[1]);
  return pid > 0 ? pid : null;
}

const DOTNET_TEST_VALUE_FLAGS = new Set([
  "--configuration",
  "-c",
  "--framework",
  "-f",
  "--runtime",
  "-r",
  "--verbosity",
  "-v",
]);
const DOTNET_TEST_INLINE_OPTION =
  /^(?:--(?:configuration|framework|runtime|verbosity)=|-[cfrv]=|--no-build$|--no-restore$|--nologo$|-p:|-property:|--property:)/;

function parseTestMethods(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string" && m.length > 0) : [];
  } catch {
    return [];
  }
}

/**
 * Arguments for launching a Microsoft.Testing.Platform test assembly directly (`dotnet <dll> …`),
 * keeping test-method filters and runner arguments while dropping `dotnet test` / MSBuild switches.
 */
export function mtpDebugArgs(params: Readonly<Record<string, string>>): string[] {
  let extra = parseArgs(params.programArgs || "");
  const boundary = extra.indexOf("--");
  if (boundary >= 0) {
    extra = extra.slice(boundary + 1);
  } else {
    const runner: string[] = [];
    for (let i = 0; i < extra.length; i++) {
      const arg = extra[i]!;
      if (DOTNET_TEST_VALUE_FLAGS.has(arg)) {
        i++;
      } else if (DOTNET_TEST_INLINE_OPTION.test(arg)) {
        // MSBuild / `dotnet test` option, not a test executable option.
      } else {
        runner.push(arg);
      }
    }
    extra = runner;
  }
  const methods = parseTestMethods(params.testMethods);
  if (methods.length) {
    const flags = new Set(["--filter", "--filter-method"]);
    extra = extra.filter(
      (a, i, all) =>
        !flags.has(a) &&
        !flags.has(all[i - 1] ?? "") &&
        !a.startsWith("--filter=") &&
        !a.startsWith("--filter-method="),
    );
    const selection =
      params.adapter === "xunit"
        ? methods.flatMap((m) => ["--filter-method", m.includes(".") ? m : `*.${m}`])
        : [
            "--filter",
            methods
              .map((m) => `${m.includes(".") ? "FullyQualifiedName" : "Name"}=${m.replace(/[\\()&|=!~]/g, "\\$&")}`)
              .join("|"),
          ];
    extra.push(...selection);
  }
  return ["--debug", ...extra.filter((a) => a !== "--debug")];
}

function notifyError(name: string, error: unknown): void {
  notifications().notify({
    group: "run",
    level: "error",
    title: `Cannot run '${name}'`,
    body: error instanceof Error ? error.message : String(error),
  });
}

function liveRunId(sessionId: string | null): number | null {
  if (!sessionId) return null;
  const s = useRun.getState().sessions.find((x) => x.id === sessionId);
  if (!s || s.stopped || s.runId == null) return null;
  if (s.status === "failed" || s.status === "finished" || s.status === "stopping") return null;
  return s.runId;
}

async function prepareDotnetTestDebug(config: RunConfig): Promise<RunConfig | null> {
  let prepared: RunConfig;
  try {
    prepared = await dotnetTestType.prepareLaunch!(config);
  } catch (error) {
    notifyError(config.name, error);
    return null;
  }
  const runner = prepared.params?.runner;
  if (runner !== "mtp" && runner !== "mtp-legacy") {
    return {
      ...prepared,
      // Keep VSTest's "Process Id: <pid>, Name: …" line in English across non-English OS locales.
      env: { ...prepared.env, DOTNET_CLI_UI_LANGUAGE: "en", VSTEST_HOST_DEBUG: "1" },
    };
  }
  const project = prepared.params?.project?.trim() ?? "";
  if (!isDotnetProjectFile(project)) {
    notifyError(
      config.name,
      new Error(tx("Debugging Microsoft.Testing.Platform tests requires a single .csproj, .fsproj or .vbproj.")),
    );
    return null;
  }
  const alreadyBuilt = config.beforeLaunch?.some((t) => t.kind === "dotnetBuild" || t.kind === "build") ?? false;
  const projectFile = dotnetProjectFile(prepared);
  if (projectFile && !alreadyBuilt) {
    const buildError = await buildTask("build.buildModule", { target: projectFile, activate: false, wait: true });
    if (buildError) {
      notifyError(config.name, new Error(buildError));
      return null;
    }
  }
  // Multi-TFM MTP projects need an explicit TFM for MSBuild's `-getProperty:TargetPath`.
  const defaultFramework =
    prepared.params?.framework || prepared.params?.frameworks?.split(";").filter(Boolean)[0] || "";
  const resolveTarget: RunConfig =
    defaultFramework && !prepared.params?.framework
      ? { ...prepared, params: { ...prepared.params, framework: defaultFramework } }
      : prepared;
  let resolved: RunConfig;
  try {
    resolved = await call(commands.runDotnetResolve(resolveTarget, true));
  } catch (error) {
    notifyError(config.name, error);
    return null;
  }
  const targetPath = resolved.params?.targetPath;
  if (!targetPath) {
    notifyError(config.name, new Error(tx("Could not resolve the test assembly path.")));
    return null;
  }
  const params: Record<string, string> = { ...prepared.params, ...resolved.params, runner: "mtp" };
  return {
    ...resolved,
    command: params.executable || resolved.command || "dotnet",
    args: [targetPath, ...mtpDebugArgs(params)],
    env: { ...resolved.env, DOTNET_CLI_UI_LANGUAGE: "en" },
    params,
  };
}

export async function debugDotnetTest(config: RunConfig, show?: boolean): Promise<void> {
  const launch = await prepareDotnetTestDebug(config);
  if (!launch) return;
  let sessionId: string | null = null;
  const waiting: number[] = [];
  const attached = new Set<number>();
  const retryArg = show === false ? { config, show: false } : config;
  const attach = (pid: number) => {
    const runId = liveRunId(sessionId);
    if (runId === null || attached.has(pid)) return;
    attached.add(pid);
    const attachable: AttachableProcess = {
      pid,
      name: config.name,
      commandLine: "",
      kind: "dotnet",
      adapter: "netcoredbg",
      host: null,
      port: null,
    };
    void executeAction("debug.attach", {
      attachable,
      process: runId,
      runConfig: config,
      show,
      retry: () => void executeAction("run.debugConfig", retryArg),
    });
  };
  const session = await startRun(config, undefined, undefined, {
    launch,
    typePrepared: true,
    show,
    onLine: (line) => {
      const pid = dotnetTestHostPid(line);
      if (pid === null) return;
      if (sessionId) attach(pid);
      else waiting.push(pid);
    },
  });
  if (!session || session.stopped || session.runId == null || session.status === "failed") return;
  sessionId = session.id;
  waiting.splice(0).forEach(attach);
}
