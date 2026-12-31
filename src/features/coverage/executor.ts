/**
 * The "Run with Coverage" executor: the backend rewrites the configuration for
 * the runtime's coverage tool; after the run the report becomes a suite.
 */
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri, type CoverageReportSpec, type InstallCommand, type RunConfig } from "@/platform/ipc";
import {
  notifications,
  toolWindowService,
  type ExecutorLaunch,
  type RunExecutorContribution,
} from "@/workbench/contributions";
import { coversJavaApplication, coverageSupports, formatPercent } from "./model";
import { addSuite, captureCoverageProject } from "./store";
import { tx } from "@/platform/i18n";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A one-off configuration that runs an install command in the Run tool window. */
export function installConfig(tool: string, install: InstallCommand): RunConfig {
  return {
    id: `install:${tool}`,
    name: `Install ${tool}`,
    kind: "shell",
    command: install.command,
    args: install.args,
    cwd: install.cwd,
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
}

/** "<tool> is not installed" with an Install button running the install command. */
export function notifyMissingTool(
  group: string,
  missing: { tool: string; message: string; install: InstallCommand | null; homepage?: string | null },
) {
  const { tool, install } = missing;
  const line = install ? [install.command, ...install.args].join(" ") : null;
  const actions = [];
  if (install)
    actions.push({ label: "Install", run: () => void executeAction("run.runConfig", installConfig(tool, install)) });
  if (missing.homepage) {
    const url = missing.homepage;
    actions.push({
      label: "Download…",
      run: () => void import("@tauri-apps/plugin-opener").then((o) => o.openUrl(url)).catch(() => undefined),
    });
  }
  notifications().notify({
    group,
    level: "warning",
    key: `${group}-missing-${tool}`,
    title: `${tool} is not installed`,
    body: line
      ? tx`${missing.message} Install it with: ${line}`
      : missing.homepage
        ? `${missing.message} ${missing.homepage}`
        : missing.message,
    sticky: true,
    userInitiated: true,
    actions,
  });
}

/** Reads the report of an ended run and shows it, unless the project was closed meanwhile. */
function collect(config: RunConfig, report: CoverageReportSpec, project: { isCurrent(): boolean }) {
  if (!project.isCurrent()) return;
  void (async () => {
    try {
      const data = await call(commands.coverageCollect(report));
      if (!project.isCurrent()) return;
      const suite = addSuite(config.name, data);
      const totals = data.files.reduce((a, f) => [a[0]! + f.linesCovered, a[1]! + f.linesTotal], [0, 0]);
      try {
        toolWindowService().show("coverage");
      } catch {
        /* no workbench (tests) */
      }
      notifications().notify({
        group: "run",
        level: "info",
        key: "coverage-done",
        title: `Coverage of '${suite.name}': ${formatPercent(totals[0]!, totals[1]!)} lines`,
      });
    } catch (e) {
      if (!project.isCurrent()) return;
      notifications().notify({
        group: "run",
        level: "error",
        key: "coverage-done",
        title: `No coverage data for '${config.name}'`,
        body: errorText(e),
      });
    }
  })();
}

async function prepare(config: RunConfig): Promise<ExecutorLaunch | null> {
  if (!isTauri()) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "Coverage needs the desktop app",
      userInitiated: true,
    });
    return null;
  }
  const project = captureCoverageProject();
  if (!project) return null;
  if (coversJavaApplication(config)) {
    let report: CoverageReportSpec | null = null;
    return {
      launch: config,
      resolved: async (launch) => {
        const plan = await call(commands.coveragePrepare(launch));
        if (plan.status !== "ready") throw new Error(plan.status === "unsupported" ? plan.reason : plan.message);
        report = plan.report;
        return plan.launch;
      },
      // An application usually runs until it is stopped; the agent writes its data then too.
      finished: () => {
        if (report) collect(config, report, project);
      },
    };
  }
  const plan = await call(commands.coveragePrepare(config)).catch((e: unknown) => {
    if (project.isCurrent()) throw e;
    return null;
  });
  if (!plan || !project.isCurrent()) return null;
  if (plan.status === "unsupported") {
    notifications().notify({
      group: "run",
      level: "info",
      key: "coverage-unsupported",
      title: `Cannot run '${config.name}' with coverage`,
      body: plan.reason,
      userInitiated: true,
    });
    return null;
  }
  if (plan.status === "missingTool") {
    notifyMissingTool("run", plan);
    return null;
  }
  const report = plan.report;
  return {
    launch: plan.launch,
    finished: ({ stopped }) => {
      if (!stopped) collect(config, report, project);
    },
  };
}

export const coverageExecutor: RunExecutorContribution = {
  id: "coverage",
  label: (name) => tx`Run '${name}' with Coverage`,
  icon: "run-coverage",
  action: "run.coverage",
  order: 10,
  supports: coverageSupports,
  prepare,
};
