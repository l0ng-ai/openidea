// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, RunConfig } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  sshConnect: vi.fn(async () => ({ status: "ok" as const, data: "deploy@10.0.0.1:22" })),
  runStart: vi.fn(async (_config: RunConfig) => ({ status: "ok" as const, data: { id: 17, pty: false } })),
  runStop: vi.fn(async () => ({ status: "ok" as const, data: null })),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import {
  provideNotificationService,
  provideToolWindowService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { activate } from "../index";
import { resetRuns, startRun, useRun } from "../store";
import { DEPLOY_TO_HOST_KIND, serializeDeployParams } from "./model";

const deployConfig = (): RunConfig => ({
  id: "user:deploy-1",
  name: "Deploy QA",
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
    file: "target/app.war",
    buildProjectDir: "",
    buildArgs: "",
    targetHosts: ["h1"],
    targetDir: "/opt/app",
    afterDeploy: "",
    logCommand: "",
    autoOpenTerminal: false,
    showBeforeLaunch: true,
  }),
});

describe("Deploy to Host showBeforeLaunch confirmation flow", () => {
  let dispose: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    useProject.setState({
      project: { root: "/repo", trusted: true } as ProjectInfo,
      settings: {
        ssh: {
          configs: [{ ...DEFAULT_SSH_CONFIG, id: "h1", name: "QA", host: "10.0.0.1", user: "deploy" }],
        },
        deployment: { commands: [] },
      } as never,
    });
    setContext("projectOpen", true);
    provideNotificationService({ notify: vi.fn() });
    provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
    dispose = activate();
  });

  afterEach(() => {
    dispose();
    resetRuns();
    useProject.setState({ project: null, settings: null });
    setContext("projectOpen", false);
  });

  it("opens Edit Configurations when unconfirmed and launches when run.runConfig receives { id, confirmed: true }", async () => {
    const cfg = deployConfig();
    useRun.setState({ loaded: true, configs: [cfg], editorOpen: false, editTarget: null });

    const unconfirmed = await startRun(cfg);
    expect(unconfirmed).toBeNull();
    expect(useRun.getState().editorOpen).toBe(true);
    expect(useRun.getState().editTarget).toBe(cfg.id);
    expect(ipc.runStart).not.toHaveBeenCalled();

    useRun.setState({ editorOpen: false, editTarget: null });
    await executeAction("run.runConfig", { id: cfg.id, confirmed: true });

    expect(ipc.sshConnect).toHaveBeenCalledWith("h1");
    expect(ipc.runStart).toHaveBeenCalledTimes(1);
    expect(ipc.runStart.mock.calls[0]?.[0].id).toBe(cfg.id);
    expect(useRun.getState().editorOpen).toBe(false);
  });
});
