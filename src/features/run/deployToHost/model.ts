/**
 * Pure model, parameter serialization, validation, sample commands, and RunConfigTypeContribution
 * for the "Deploy to Host" run configuration.
 */
import { lazy } from "react";
import { executeAction } from "@/platform/actions";
import type { RunConfig } from "@/platform/ipc";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { sshLabel } from "@/platform/remoteSettings";
import type { RunConfigTypeContribution } from "@/workbench/contributions";

export const DEPLOY_TO_HOST_KIND = "deploy-to-host";

export type DeployMode = "upload" | "maven" | "gradle";

export interface DeployToHostParams {
  mode: DeployMode;
  file: string;
  buildProjectDir: string;
  buildArgs: string;
  targetHosts: string[];
  targetDir: string;
  afterDeploy: string;
  logCommand: string;
  autoOpenTerminal: boolean;
  showBeforeLaunch: boolean;
}

export interface SampleDeployCommand {
  id: string;
  name: string;
  command: string;
}

export const SAMPLE_DEPLOY_COMMANDS: readonly SampleDeployCommand[] = [
  { id: "restart-sh", name: "Restart script", command: "sh /opt/scripts/restart.sh" },
  { id: "systemd-restart", name: "Systemd service restart", command: "sudo systemctl restart myapp" },
  {
    id: "spring-boot",
    name: "Spring Boot JAR restart",
    command: "pkill -f app.jar || true; nohup java -jar /opt/app/app.jar > /opt/app/app.log 2>&1 &",
  },
  {
    id: "tomcat-restart",
    name: "Tomcat restart",
    command: "/opt/tomcat/bin/shutdown.sh || true; /opt/tomcat/bin/startup.sh",
  },
];

export function defaultBuildArgs(mode: DeployMode): string {
  if (mode === "maven") return "clean package -DskipTests";
  if (mode === "gradle") return "build -x test";
  return "";
}

function parseMode(raw: string | undefined): DeployMode {
  if (raw === "maven" || raw === "Maven Build") return "maven";
  if (raw === "gradle" || raw === "Gradle Build") return "gradle";
  return "upload";
}

export function parseTargetHosts(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return [];
  let items: string[];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      items = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      items = [];
    }
  } else {
    items = trimmed.split(",");
  }
  const out: string[] = [];
  for (const item of items) {
    const id = item.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

export function parseDeployParams(params: Readonly<Record<string, string>> | undefined): DeployToHostParams {
  const p = params ?? {};
  const mode = parseMode(p.mode);
  return {
    mode,
    file: p.file ?? "",
    buildProjectDir: p.buildProjectDir ?? "",
    buildArgs: p.buildArgs ?? defaultBuildArgs(mode),
    targetHosts: parseTargetHosts(p.targetHosts),
    targetDir: p.targetDir ?? "",
    afterDeploy: p.afterDeploy ?? "",
    logCommand: p.logCommand ?? "",
    autoOpenTerminal: p.autoOpenTerminal === "true",
    showBeforeLaunch: p.showBeforeLaunch === "true",
  };
}

export function serializeDeployParams(p: DeployToHostParams): Record<string, string> {
  const out: Record<string, string> = {
    mode: p.mode,
    targetHosts: JSON.stringify(p.targetHosts),
  };
  if (p.file) out.file = p.file;
  if (p.buildProjectDir) out.buildProjectDir = p.buildProjectDir;
  if (p.buildArgs) out.buildArgs = p.buildArgs;
  if (p.targetDir) out.targetDir = p.targetDir;
  if (p.afterDeploy) out.afterDeploy = p.afterDeploy;
  if (p.logCommand) out.logCommand = p.logCommand;
  if (p.autoOpenTerminal) out.autoOpenTerminal = "true";
  if (p.showBeforeLaunch) out.showBeforeLaunch = "true";
  return out;
}

export function validateDeployParams(
  params: DeployToHostParams,
  sshConfigs: readonly SshConfigValid[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (params.mode === "upload" && !params.file.trim()) {
    errors.file = "File is required";
  }
  if (params.targetHosts.length === 0) {
    errors.targetHosts = "Select at least one target host";
  } else if (params.targetHosts.some((id) => !sshConfigs.some((c) => c.id === id))) {
    errors.targetHosts = "Some target hosts no longer exist";
  }
  if (!params.targetDir.trim()) {
    errors.targetDir = "Target directory is required";
  }
  return errors;
}

export function hostDisplayName(host: SshConfigValid): string {
  const name = host.name.trim();
  const endpoint = sshLabel(host);
  if (name && endpoint && name !== endpoint) return `${name} (${endpoint})`;
  return name || endpoint || host.id;
}

const LazyDeployToHostSettings = lazy(() =>
  import("./DeployToHostSettings").then((m) => ({ default: m.DeployToHostSettings })),
);

export const deployToHostType: RunConfigTypeContribution = {
  id: DEPLOY_TO_HOST_KIND,
  label: "Deploy to Host",
  icon: "remote",
  description: "Build and deploy artifacts to remote SSH hosts",
  group: "Servers",
  defaults: {
    mode: "upload",
    buildArgs: "",
    targetHosts: "[]",
    targetDir: "",
    afterDeploy: "",
    logCommand: "",
    autoOpenTerminal: "",
    showBeforeLaunch: "",
  },
  fields: [],
  customForm: LazyDeployToHostSettings,
  customFormLayout: "full",
  commandOptional: true,
  terminal: false,
  commandLine: () => ({ command: "", args: [] }),
  exited(config: RunConfig, code: number | null) {
    if (code !== 0) return;
    const parsed = parseDeployParams(config.params);
    if (!parsed.autoOpenTerminal || parsed.targetHosts.length === 0) return;
    const command = parsed.logCommand.trim() || undefined;
    for (const hostId of parsed.targetHosts) {
      void executeAction("ssh.startSession", {
        id: hostId,
        command,
        title: command ? `${config.name} (${hostId})` : undefined,
      });
    }
  },
};
