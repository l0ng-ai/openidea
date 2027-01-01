import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RunConfig } from "@/platform/ipc";
import { resetRuns, startRun, useRun, type RunSession } from "./store";
import { SessionPanel } from "./RunView";
import { onTomcatOutputLine, onTomcatSessionExit, refreshTomcatDeployments, useTomcatSessions } from "./tomcatSession";

const ipcMocks = vi.hoisted(() => ({
  runStart: vi.fn(async () => ({ status: "ok" as const, data: { id: 101, pty: false } })),
  runStop: vi.fn(async () => ({ status: "ok" as const, data: null })),
  runTomcatHome: vi.fn(async () => ({
    status: "ok" as const,
    data: { version: "Apache Tomcat/10.1.61", libraries: [] },
  })),
  runTomcatBuild: vi.fn(async () => ({ status: "ok" as const, data: null })),
  runTomcatDeployments: vi.fn(async () => ({
    status: "ok" as const,
    data: [
      {
        index: 0,
        name: "demo-app",
        deployment: "artifact",
        contextPath: "/demo",
        descriptorName: "demo",
      },
    ],
  })),
  runTomcatDeploymentAction: vi.fn(async (_config: RunConfig, index: number, _action: string) => ({
    status: "ok" as const,
    data: {
      index,
      name: "demo-app",
      deployment: "artifact",
      contextPath: "/demo",
      descriptorName: "demo",
    },
  })),
  runTomcatLog: vi.fn(async (_config: RunConfig, logKind: string, _file: string | null, offset: number) => ({
    status: "ok" as const,
    data:
      offset === 0
        ? {
            file: `/tmp/tomcat/logs/${logKind}.2026-12-02.log`,
            text: `02-Dec-2026 INFO [${logKind}] initialized\n`,
            nextOffset: 42,
            reset: true,
          }
        : {
            file: `/tmp/tomcat/logs/${logKind}.2026-12-02.log`,
            text: "",
            nextOffset: 42,
            reset: false,
          },
  })),
}));

const openUrlMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = null;
  },
}));

vi.mock("@/platform/ipc", async (orig) => ({
  ...(await orig<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipcMocks,
}));

vi.mock("./navigate", async (orig) => ({
  ...(await orig<typeof import("./navigate")>()),
  openUrl: openUrlMock,
}));

function tomcatConfig(extra: Partial<RunConfig> = {}): RunConfig {
  return {
    id: "tomcat-1",
    name: "Tomcat 10",
    kind: "tomcat",
    command: "catalina",
    args: ["run"],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: "java-debug",
    params: {
      tomcatHome: "/opt/tomcat",
      deployment: "artifact",
      artifact: "maven:pom.xml",
      artifactName: "demo-app",
      contextPath: "/demo",
      httpPort: "8080",
      buildArtifact: "false",
      openBrowser: "false",
    },
    ...extra,
  };
}

function javaMainConfig(): RunConfig {
  return {
    id: "main-1",
    name: "Main",
    kind: "java",
    command: "java",
    args: ["Main"],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: "java-debug",
  };
}

beforeEach(() => {
  resetRuns();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("TomcatSessionPanel", () => {
  it("renders dedicated Server, Deployment, Localhost Log, and Catalina Log tabs for Tomcat unlike main()", async () => {
    const tcSession = await startRun(tomcatConfig());
    expect(tcSession).not.toBeNull();
    const { rerender } = render(<SessionPanel session={tcSession!} />);

    expect(screen.getByRole("tab", { name: "Server" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Deployment" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Tomcat Localhost Log" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Tomcat Catalina Log" })).toBeTruthy();
    expect(screen.getByText("http://localhost:8080/demo/")).toBeTruthy();

    const mainSession: RunSession = {
      id: "main-s1",
      config: javaMainConfig(),
      runId: null,
      status: "finished",
      exitCode: 0,
      startedAt: 0,
      endedAt: 1,
      stdinClosed: false,
    };
    useRun.setState((s) => ({ sessions: [...s.sessions, mainSession] }));
    rerender(<SessionPanel session={mainSession} />);
    expect(screen.queryByRole("tab", { name: "Deployment" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Tomcat Catalina Log" })).toBeNull();
  });

  it("parses Tomcat deployment and startup output lines into status and deployment log", async () => {
    const cfg = tomcatConfig();
    const session = (await startRun(cfg))!;

    act(() => {
      onTomcatOutputLine(
        session.id,
        cfg,
        "02-Dec-2026 INFO [main] Deploying deployment descriptor [/tmp/base/conf/Catalina/localhost/demo.xml]",
      );
    });
    expect(useTomcatSessions.getState().sessions[session.id]?.deployments[0]?.status).toBe("deploying");

    act(() => {
      onTomcatOutputLine(
        session.id,
        cfg,
        "02-Dec-2026 INFO [main] Deployment of deployment descriptor [/tmp/base/conf/Catalina/localhost/demo.xml] has finished in [125] ms",
      );
      onTomcatOutputLine(session.id, cfg, "02-Dec-2026 INFO [main] Server startup in [420] ms");
    });

    const state = useTomcatSessions.getState().sessions[session.id]!;
    expect(state.serverReady).toBe(true);
    expect(state.startupMs).toBe(420);
    expect(state.deployments[0]?.status).toBe("deployed");
    expect(state.deployments[0]?.durationMs).toBe(125);
    expect(state.log.some((e) => e.text.includes("125 ms"))).toBe(true);
    expect(state.log.some((e) => e.text.includes("420 ms"))).toBe(true);

    act(() => {
      onTomcatSessionExit(session.id, 0, true);
    });
    expect(useTomcatSessions.getState().sessions[session.id]?.log.some((e) => e.text === "Server stopped")).toBe(true);
  });

  it("parses localized Tomcat deployment lifecycle lines (zh_CN, ja, ko, fr)", async () => {
    // Distinct config ids: each startRun below creates its own session.
    const cfgFor = (id: string) => ({ ...tomcatConfig(), id });

    // zh_CN: `hostConfig.deployDescriptor` → `deployDescriptor.finished` (Tomcat 8.5–11.0).
    const zhCfg = cfgFor("tomcat-zh");
    const zh = (await startRun(zhCfg))!;
    act(() => {
      onTomcatOutputLine(
        zh.id,
        zhCfg,
        "16-Dec-2026 信息 [main] org.apache.catalina.startup.HostConfig.deployDescriptor 正在部署部署描述符[/tmp/base/conf/Catalina/localhost/demo.xml]。",
      );
      onTomcatOutputLine(
        zh.id,
        zhCfg,
        "16-Dec-2026 信息 [main] org.apache.catalina.startup.HostConfig.deployDescriptor 部署描述符[/tmp/base/conf/Catalina/localhost/demo.xml]的部署已在[460,954]ms内完成",
      );
    });
    expect(useTomcatSessions.getState().sessions[zh.id]?.deployments[0]?.status).toBe("deployed");
    expect(useTomcatSessions.getState().sessions[zh.id]?.deployments[0]?.durationMs).toBe(460954);

    // ja: finished wording differs from zh; ko: `을(를)` particle; fr: apostrophes.
    const jaCfg = cfgFor("tomcat-ja");
    const ja = (await startRun(jaCfg))!;
    act(() => {
      onTomcatOutputLine(
        ja.id,
        jaCfg,
        "情報 [main] org.apache.catalina.startup.HostConfig.deployDescriptor 配備記述子 [/tmp/base/demo.xml] の展開が [125] ミリ秒で完了しました",
      );
    });
    expect(useTomcatSessions.getState().sessions[ja.id]?.deployments[0]?.status).toBe("deployed");
    expect(useTomcatSessions.getState().sessions[ja.id]?.deployments[0]?.durationMs).toBe(125);

    const koCfg = cfgFor("tomcat-ko");
    const ko = (await startRun(koCfg))!;
    act(() => {
      onTomcatOutputLine(
        ko.id,
        koCfg,
        "정보 [main] org.apache.catalina.startup.HostConfig.deployDescriptor 배치 descriptor [/tmp/base/demo.xml]의 배치가 [210] 밀리초 내에 완료되었습니다.",
      );
    });
    expect(useTomcatSessions.getState().sessions[ko.id]?.deployments[0]?.status).toBe("deployed");
    expect(useTomcatSessions.getState().sessions[ko.id]?.deployments[0]?.durationMs).toBe(210);

    const frCfg = cfgFor("tomcat-fr");
    const fr = (await startRun(frCfg))!;
    act(() => {
      onTomcatOutputLine(
        fr.id,
        frCfg,
        "INFO [main] org.apache.catalina.startup.HostConfig.deployDescriptor Le traitement du descripteur de déploiement [/tmp/base/demo.xml] a pris [87] ms",
      );
    });
    expect(useTomcatSessions.getState().sessions[fr.id]?.deployments[0]?.status).toBe("deployed");
    expect(useTomcatSessions.getState().sessions[fr.id]?.deployments[0]?.durationMs).toBe(87);

    // Localized deploying / error / startup-failed / undeploying lines, zh_CN.
    const l10nCfg = cfgFor("tomcat-l10n");
    const localized = (await startRun(l10nCfg))!;
    act(() => {
      onTomcatOutputLine(
        localized.id,
        l10nCfg,
        "信息 [main] org.apache.catalina.startup.HostConfig.deployDescriptor 正在部署部署描述符[/tmp/base/demo.xml]。",
      );
    });
    expect(useTomcatSessions.getState().sessions[localized.id]?.deployments[0]?.status).toBe("deploying");
    act(() => {
      onTomcatOutputLine(
        localized.id,
        l10nCfg,
        "严重 [main] org.apache.catalina.core.ContainerBase.[Catalina].[localhost].[/demo] 部署描述符[/tmp/base/demo.xml]时出错",
      );
    });
    expect(useTomcatSessions.getState().sessions[localized.id]?.deployments[0]?.status).toBe("failed");
    expect(useTomcatSessions.getState().sessions[localized.id]?.deployments[0]?.error).toContain("时出错");
    act(() => {
      onTomcatOutputLine(localized.id, l10nCfg, "严重 [main] 由于之前的错误，Context[/demo]启动失败");
    });
    expect(useTomcatSessions.getState().sessions[localized.id]?.deployments[0]?.status).toBe("failed");
    act(() => {
      onTomcatOutputLine(
        localized.id,
        l10nCfg,
        "信息 [main] org.apache.catalina.startup.HostConfig.undeploy 正在取消部署上下文[/demo]",
      );
    });
    expect(useTomcatSessions.getState().sessions[localized.id]?.deployments[0]?.status).toBe("undeployed");
  });

  it("supports Deployment actions (Undeploy, Deploy, Open in Browser) and Log tailing", async () => {
    const cfg = tomcatConfig();
    const session = (await startRun(cfg))!;
    render(<SessionPanel session={session} />);

    fireEvent.click(screen.getByRole("tab", { name: "Deployment" }));
    await waitFor(() => expect(ipcMocks.runTomcatDeployments).toHaveBeenCalled());
    expect(screen.getByText("demo-app")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    act(() => {
      onTomcatOutputLine(
        session.id,
        cfg,
        "INFO Deployment of deployment descriptor [/tmp/base/demo.xml] has finished in [10] ms",
      );
      onTomcatOutputLine(session.id, cfg, "INFO Server startup in [20] milliseconds");
    });
    expect(screen.getByText("Deployed (10 ms)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Undeploy" }));
    await waitFor(() => expect(ipcMocks.runTomcatDeploymentAction).toHaveBeenCalledWith(cfg, 0, "undeploy"));
    expect(await screen.findByText("Undeploying…")).toBeTruthy();
    act(() => onTomcatOutputLine(session.id, cfg, "INFO Undeploying context [/demo]"));
    expect(await screen.findByText("Undeployed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Deploy" }));
    await waitFor(() => expect(ipcMocks.runTomcatDeploymentAction).toHaveBeenCalledWith(cfg, 0, "deploy"));
    expect(await screen.findByText("Deploying…")).toBeTruthy();
    act(() =>
      onTomcatOutputLine(
        session.id,
        cfg,
        "INFO Deployment of deployment descriptor [/tmp/base/demo.xml] has finished in [10] ms",
      ),
    );
    expect(await screen.findByText("Deployed (10 ms)")).toBeTruthy();

    const browserButtons = screen.getAllByRole("button", { name: "Open in Browser" });
    fireEvent.click(browserButtons[0]!);
    expect(openUrlMock).toHaveBeenCalledWith("http://localhost:8080/demo/");

    fireEvent.click(screen.getByRole("tab", { name: "Tomcat Catalina Log" }));
    await waitFor(() => expect(ipcMocks.runTomcatLog).toHaveBeenCalledWith(cfg, "catalina", null, 0));
    expect(await screen.findByText("catalina.2026-12-02.log")).toBeTruthy();
    expect(screen.getByText(/\[catalina\] initialized/)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Tomcat Localhost Log" }));
    await waitFor(() => expect(ipcMocks.runTomcatLog).toHaveBeenCalledWith(cfg, "localhost", null, 0));
    expect(await screen.findByText("localhost.2026-12-02.log")).toBeTruthy();
  });

  it("passes the Tomcat configuration's selected browser from session panel Open in Browser buttons", async () => {
    const base = tomcatConfig();
    const cfg = tomcatConfig({ params: { ...base.params, browser: "firefox" } });
    const session = (await startRun(cfg))!;
    render(<SessionPanel session={session} />);
    const browserButtons = screen.getAllByRole("button", { name: "Open in Browser" });
    fireEvent.click(browserButtons[0]!);
    expect(openUrlMock).toHaveBeenCalledWith("http://localhost:8080/demo/", { browser: "firefox" });
  });

  it("detects Tomcat 9/10+ 'milliseconds' startup line", async () => {
    const cfg = tomcatConfig();
    const session = (await startRun(cfg))!;

    act(() => {
      onTomcatOutputLine(
        session.id,
        cfg,
        "02-Dec-2026 17:42:11.384 INFO [main] org.apache.catalina.startup.Catalina.start Server startup in [412] milliseconds",
      );
    });

    const state = useTomcatSessions.getState().sessions[session.id]!;
    expect(state.serverReady).toBe(true);
    expect(state.startupMs).toBe(412);
  });

  it("keeps a failed deployment through localized readiness and descriptor refresh", async () => {
    const cfg = tomcatConfig();
    const session = (await startRun(cfg))!;
    onTomcatOutputLine(
      session.id,
      cfg,
      "SEVERE org.apache.catalina.core.StandardContext.startInternal Context [/demo] startup failed due to previous errors",
    );
    onTomcatOutputLine(
      session.id,
      cfg,
      "INFO Deployment of deployment descriptor [/tmp/base/demo.xml] has finished in [10] ms",
    );
    onTomcatOutputLine(
      session.id,
      cfg,
      "信息 [main] org.apache.catalina.startup.Catalina.start 服务器在[412]毫秒内启动",
    );
    await refreshTomcatDeployments(session.id, cfg);

    const state = useTomcatSessions.getState().sessions[session.id]!;
    expect(state.serverReady).toBe(true);
    expect(state.deployments[0]).toMatchObject({ status: "failed", error: expect.stringContaining("SEVERE") });
  });
});
