import { afterEach, describe, expect, it, vi } from "vitest";
import * as actions from "@/platform/actions";
import { IpcError, type RunConfig } from "@/platform/ipc";
import { DEFAULT_SSH_CONFIG, type SshConfigValid } from "@/platform/remoteSettings";
import {
  DEPLOY_TO_HOST_KIND,
  deployToHostType,
  parseDeployParams,
  serializeDeployParams,
  validateDeployParams,
} from "./model";
import { ensureDeployHostsReady, type PreflightDeps } from "./preflight";

const hosts: SshConfigValid[] = [
  { ...DEFAULT_SSH_CONFIG, id: "h1", name: "Staging", host: "10.0.0.1", user: "deploy", tag: "staging" },
  { ...DEFAULT_SSH_CONFIG, id: "h2", name: "Prod", host: "10.0.0.2", user: "deploy", tag: "prod" },
];

describe("Deploy to Host model", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses and serializes deployment params cleanly", () => {
    const encoded = serializeDeployParams({
      mode: "maven",
      file: "target/app.war",
      buildProjectDir: "api",
      buildArgs: "clean package -DskipTests",
      targetHosts: ["h1", "h2"],
      targetDir: "/opt/tomcat/webapps",
      afterDeploy: "sh /opt/scripts/restart.sh",
      logCommand: "tail -f /opt/tomcat/logs/catalina.out",
      autoOpenTerminal: true,
      showBeforeLaunch: true,
    });
    expect(parseDeployParams(encoded)).toEqual({
      mode: "maven",
      file: "target/app.war",
      buildProjectDir: "api",
      buildArgs: "clean package -DskipTests",
      targetHosts: ["h1", "h2"],
      targetDir: "/opt/tomcat/webapps",
      afterDeploy: "sh /opt/scripts/restart.sh",
      logCommand: "tail -f /opt/tomcat/logs/catalina.out",
      autoOpenTerminal: true,
      showBeforeLaunch: true,
    });
  });

  it("validates required fields by mode and checks missing hosts", () => {
    expect(
      validateDeployParams(parseDeployParams({ mode: "upload", file: "", targetHosts: "[]", targetDir: "" }), hosts),
    ).toEqual({
      file: "File is required",
      targetHosts: "Select at least one target host",
      targetDir: "Target directory is required",
    });

    expect(
      validateDeployParams(parseDeployParams({ mode: "maven", targetHosts: '["h1"]', targetDir: "/opt/app" }), hosts),
    ).toEqual({});

    expect(
      validateDeployParams(
        parseDeployParams({ mode: "gradle", targetHosts: '["deleted-host"]', targetDir: "/opt/app" }),
        hosts,
      ),
    ).toEqual({
      targetHosts: "Some target hosts no longer exist",
    });
  });

  it("opens SSH log terminals after a successful deploy when enabled", () => {
    const exec = vi.spyOn(actions, "executeAction").mockResolvedValue(true);
    const config: RunConfig = {
      id: "d1",
      name: "Deploy Prod",
      kind: DEPLOY_TO_HOST_KIND,
      command: "",
      args: [],
      cwd: null,
      env: {},
      detected: false,
      isTest: false,
      debugAdapter: null,
      params: serializeDeployParams({
        mode: "upload",
        file: "app.jar",
        buildProjectDir: "",
        buildArgs: "",
        targetHosts: ["h1", "h2"],
        targetDir: "/opt/app",
        afterDeploy: "",
        logCommand: "tail -f /opt/app/app.log",
        autoOpenTerminal: true,
        showBeforeLaunch: false,
      }),
    };

    deployToHostType.exited?.(config, 1);
    expect(exec).not.toHaveBeenCalled();

    deployToHostType.exited?.(config, 0);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenNthCalledWith(1, "ssh.startSession", {
      id: "h1",
      command: "tail -f /opt/app/app.log",
      title: "Deploy Prod (h1)",
    });
    expect(exec).toHaveBeenNthCalledWith(2, "ssh.startSession", {
      id: "h2",
      command: "tail -f /opt/app/app.log",
      title: "Deploy Prod (h2)",
    });
  });
});

describe("Deploy to Host SSH preflight", () => {
  const mkDeps = (errors: Array<Error | null>, patch: Partial<PreflightDeps> = {}): PreflightDeps => ({
    isTauri: () => true,
    configs: () => [{ ...DEFAULT_SSH_CONFIG, id: "h1", host: "10.0.0.1", auth: "password", saveSecret: true }],
    connect: vi.fn(async () => {
      const err = errors.shift();
      if (err) throw err;
      return "deploy@10.0.0.1:22";
    }),
    trustHost: vi.fn(async () => {}),
    setSecret: vi.fn(async () => {}),
    confirmTrust: vi.fn(async () => true),
    askSecret: vi.fn(async () => "secret-pw"),
    notifyError: vi.fn(),
    ...patch,
  });

  it("trusts an unknown host key and asks for password before retrying", async () => {
    const deps = mkDeps([
      new IpcError({ kind: "protocol", message: "Unknown SSH host key for 10.0.0.1:22 (SHA256:abc)" }),
      new IpcError({ kind: "permissionDenied", message: "SSH password required for deploy@10.0.0.1" }),
      null,
    ]);
    await expect(ensureDeployHostsReady(["h1"], deps)).resolves.toBe(true);
    expect(deps.trustHost).toHaveBeenCalledWith("h1");
    expect(deps.setSecret).toHaveBeenCalledWith("h1", "secret-pw", true);
    expect(deps.connect).toHaveBeenCalledTimes(3);
  });

  it("aborts when the user declines trust or password prompt", async () => {
    const deps = mkDeps(
      [new IpcError({ kind: "protocol", message: "Unknown SSH host key for 10.0.0.1:22 (SHA256:abc)" })],
      {
        confirmTrust: vi.fn(async () => false),
      },
    );
    await expect(ensureDeployHostsReady(["h1"], deps)).resolves.toBe(false);
    expect(deps.trustHost).not.toHaveBeenCalled();
  });
});
