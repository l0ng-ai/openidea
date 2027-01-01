import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_SETTINGS_KEYS } from "./clientSettings";
import { commands, call, type Settings } from "./ipc";
import { loadSettings, useProject } from "./project";
import {
  cancelRemoteConnect,
  connectRemote,
  disableRemote,
  enableRemote,
  isRemoteWindow,
  localGlobalSettings,
  provideRemoteRetryPrompt,
  remoteLocation,
  remoteRouting,
  routeNewProject,
  useRemote,
  useRemoteProgress,
} from "./remote";
import { invoke as routedInvoke } from "./tauriCore";

const handlers = vi.hoisted(() => new Map<string, () => void>());
vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  onIdeEvent: (event: string, handler: () => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  },
}));
import { trackRuntimeSettings } from "@/features/settings/runtime";

const local = {
  keymap: "my-map",
  keymapOverrides: { "editor.copy": ["Meta+J"] },
  customKeymaps: {
    "my-map": { name: "Mine", parent: "vscode-macos", overrides: { "editor.paste": ["Meta+K"] } },
  },
  quickLists: [{ id: "local-ql", name: "Local Tools", description: "", actions: ["file.save"] }],
  appearance: { theme: "dark" },
  editor: { fontSize: 19, tabSize: 8 },
  terminal: { fontSize: 18, shellPath: "/local" },
  agents: { conversationWidth: "wide", newTaskApprovals: "ask" },
};
const remote = {
  keymap: "intellij-linux",
  keymapOverrides: {},
  customKeymaps: {},
  quickLists: [{ id: "remote-ql", name: "Remote Tools", description: "", actions: [] }],
  appearance: { theme: "light" },
  editor: { fontSize: 13, tabSize: 2 },
  terminal: { fontSize: 13, shellPath: "/remote" },
  agents: { conversationWidth: "normal", newTaskApprovals: "bypass", mcpServers: { docs: { command: "npx" } } },
};
const served = new Set(["settings_get", "settings_set", "project_current", "project_rename", "workspace_update"]);
let invoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useProject.setState({ opening: true });
  invoke = vi.fn(async (cmd: string, _args?: unknown, _options?: unknown) =>
    cmd === "remote_invoke" ? JSON.stringify(remote) : local,
  );
  Object.assign(window, { __TAURI_INTERNALS__: { invoke, transformCallback: () => 1 } });
  enableRemote({
    target: { kind: "ssh", config: "test" },
    root: "/remote",
    host: "test",
    os: "linux",
    commands: [...served],
  });
});
afterEach(() => {
  disableRemote();
  useProject.setState({ project: null, opening: false, openingPath: null, settings: null });
  useRemoteProgress.setState({ progress: null, location: null });
});

describe("remote client settings", () => {
  it("routes window reports through the commands advertised by the remote host", async () => {
    enableRemote({
      target: { kind: "ssh", config: "test" },
      root: "/remote",
      host: "test",
      os: "linux",
      commands: ["mcp_set_open_editors", "mcp_set_focused_editor", "mcp_report_problems"],
    });
    invoke.mockResolvedValue("null");
    await call(commands.mcpSetOpenEditors(["/remote/a.txt"]));
    await call(commands.mcpSetFocusedEditor(null, true));
    const files = [{ path: "/remote/a.txt", items: [] }];
    await call(commands.mcpReportProblems(true, files));
    await call(commands.mcpReportProblems(false, files));
    const reports = invoke.mock.calls.map(([cmd, args]) => [
      cmd,
      (args as { cmd: string }).cmd,
      JSON.parse((args as { args: string }).args),
    ]);
    expect(reports).toEqual([
      ["remote_invoke", "mcp_set_open_editors", { paths: ["/remote/a.txt"] }],
      ["remote_invoke", "mcp_set_focused_editor", { editor: null, focused: true }],
      ["remote_invoke", "mcp_report_problems", { reset: true, files }],
      ["remote_invoke", "mcp_report_problems", { reset: false, files }],
    ]);
  });

  it.each([
    { gradle: { dir: "app", projects: [] }, expected: [{ dir: "app", projects: [] }] },
    {
      gradle: [
        { dir: "one", projects: [] },
        { dir: "two", projects: [] },
      ],
      expected: [
        { dir: "one", projects: [] },
        { dir: "two", projects: [] },
      ],
    },
    { gradle: null, expected: null },
  ])("accepts the released and current remote Gradle build models: $gradle", async ({ gradle, expected }) => {
    for (const command of ["build_model", "build_sync", "gradle_link_projects", "gradle_unlink_projects"]) {
      enableRemote({
        target: { kind: "wsl", distro: "Ubuntu" },
        root: "/remote",
        host: "Ubuntu",
        os: "linux",
        commands: [command],
      });
      invoke.mockResolvedValue(JSON.stringify({ gradle, maven: null }));
      // oxlint-disable-next-line no-await-in-loop -- each command reconfigures global remote routing, then asserts against it
      expect(await routedInvoke(command)).toEqual({ gradle: expected, maven: null });
    }
  });

  it("ends remote routing before a successful local open is published, even at the same path", async () => {
    invoke.mockResolvedValueOnce({ root: "/remote", settings: local });
    await call(commands.openProject("/remote"));
    expect(isRemoteWindow()).toBe(false);
    await loadSettings();
    expect(useProject.getState().settings).toEqual(local);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["open_project", "settings_get"]);
  });

  it("preserves remote routing when opening a local project fails", async () => {
    invoke.mockRejectedValueOnce({ kind: "notFound", message: "missing folder" });
    await expect(call(commands.openProject("/missing"))).rejects.toThrow("missing folder");
    expect(isRemoteWindow()).toBe(true);
    await loadSettings();
    expect(useProject.getState().settings?.editor?.tabSize).toBe(2);
  });

  it.each([...CLIENT_SETTINGS_KEYS, "customKeymaps.mine", "keymapOverrides.editor.copy", "appearance.theme"])(
    "keeps %s writes local in either scope",
    (key) => {
      for (const scope of ["global", "project"])
        expect(remoteRouting("settings_set", { scope, key, value: "null" }, served)).toBe("local");
    },
  );
  it.each([
    "editor.tabSize",
    "editor.formatOnSave",
    "editor.codeStyle.languages",
    "terminal.shellPath",
    "terminal.env",
    "tools.node",
    "languages.python.interpreter",
    "agents.newTaskApprovals",
    "agents.defaultAgent",
    "agents.networkRetryWindow",
    "agents.resumeInterrupted",
    "agents.showClaudeStatusLine",
    "agents.idleReleaseMinutes",
    "agents.defaults",
    "agents.mcpServers",
    "keymapExtra",
  ])("preserves routing for host setting %s", (key) => {
    expect(remoteRouting("settings_set", { scope: "project", key }, served)).toBe("remote");
    expect(remoteRouting("settings_set", { scope: "global", key }, served)).toBe("both");
  });
  it.each(["deployment.servers", "deployment.groups", "deployment.defaultServer", "deployment.defaultScope"])(
    "keeps the remote host's %s off the client",
    (key) => {
      expect(remoteRouting("settings_set", { scope: "global", key }, served)).toBe("remote");
    },
  );
  it("keeps a remote window's Docker choice on the host", async () => {
    const value = JSON.stringify({ engine: "podman", executable: "/opt/podman" });
    await call(commands.settingsSet("global", "docker", value));
    expect(invoke).not.toHaveBeenCalledWith("settings_set", expect.anything(), undefined);
    expect(invoke).toHaveBeenCalledWith(
      "remote_invoke",
      expect.objectContaining({ cmd: "settings_set", args: JSON.stringify({ scope: "global", key: "docker", value }) }),
      undefined,
    );
  });
  it("never writes the host's SSH configurations to this computer (#15775)", async () => {
    await call(commands.settingsSet("global", "ssh.configs", "[]"));
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "settings_set")).toEqual([]);
  });
  it("writes the backend idle timeout only on the remote host, regardless of MCP support", async () => {
    const args = { scope: "global", key: "remoteDevelopment.idleTimeoutMinutes", value: "45" };
    await call(commands.settingsSet("global", args.key, args.value));
    const writes = invoke.mock.calls.filter(
      ([cmd, params]) =>
        cmd === "settings_set" || (cmd === "remote_invoke" && (params as { cmd: string }).cmd === "settings_set"),
    );
    expect(writes.map(([cmd, params]) => [cmd, params])).toEqual([
      ["remote_invoke", expect.objectContaining({ cmd: "settings_set", args: JSON.stringify(args) })],
    ]);
  });
  it("routes mcpServer settings and MCP commands to the remote host without mutating local MCP settings", async () => {
    const withMcp = new Set([...served, "settings_get_global", "mcp_server_status", "mcp_ui_ready", "mcp_respond"]);
    enableRemote({
      target: { kind: "ssh", config: "test" },
      root: "/remote",
      host: "test",
      os: "linux",
      commands: [...withMcp],
    });
    expect(remoteRouting("settings_set", { scope: "global", key: "mcpServer.enabled", value: "true" }, withMcp)).toBe(
      "remote",
    );
    expect(
      remoteRouting("settings_set", { scope: "global", key: "mcpServer.address", value: '"0.0.0.0"' }, withMcp),
    ).toBe("remote");
    expect(remoteRouting("mcp_server_status", undefined, withMcp)).toBe("remote");
    expect(remoteRouting("mcp_ui_ready", { ready: true }, withMcp)).toBe("remote");
    expect(remoteRouting("mcp_respond", { id: 1, allow: true, error: null }, withMcp)).toBe("remote");

    expect(await commands.settingsGetGlobal()).toMatchObject({
      keymap: "my-map",
      editor: { fontSize: 19, tabSize: 2 },
    });
    expect(await localGlobalSettings()).toMatchObject({
      keymap: "my-map",
      editor: { fontSize: 19, tabSize: 8 },
    });
  });
  it("merges settings before publishing a newly connected project", async () => {
    disableRemote();
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_connect"
        ? {
            target: { kind: "ssh", config: "test" },
            root: "/remote",
            host: "test",
            commands: [...served],
            project: { root: "/remote", name: "remote", settings: remote },
          }
        : cmd === "remote_invoke"
          ? "null"
          : local,
    );
    await connectRemote({ kind: "ssh", config: "test" }, "/remote");
    expect(useProject.getState().settings).toMatchObject({
      keymap: "my-map",
      quickLists: local.quickLists,
      editor: { tabSize: 2, fontSize: 19 },
    });
  });
  it("does not disconnect a newer connect when an older one finishes", async () => {
    disableRemote();
    useRemoteProgress.setState({ progress: null, location: null });
    let releaseFirst: (value: unknown) => void = () => {};
    const first = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let connects = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "remote_connect") return cmd === "remote_invoke" ? "null" : local;
      connects += 1;
      const root = connects === 1 ? "/home/me/old" : "/home/me/new";
      const project = {
        target: { kind: "wsl", distro: "Ubuntu" },
        root,
        host: "Ubuntu",
        os: "linux",
        commands: [...served],
        project: { root, name: "app", displayName: "app", settings: remote },
      };
      return connects === 1 ? first.then(() => project) : project;
    });
    const older = connectRemote({ kind: "wsl", distro: "Ubuntu" }, "/home/me/old");
    const newer = connectRemote({ kind: "wsl", distro: "Ubuntu" }, "/home/me/new");
    await newer;
    releaseFirst(undefined);
    await expect(older).rejects.toMatchObject({ kind: "cancelled" });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_disconnect")).toHaveLength(0);
    expect(useRemote.getState().session?.root).toBe("/home/me/new");
  });
  it("attaches the latest of two connects to the same location when the older one is superseded", async () => {
    disableRemote();
    useRemoteProgress.setState({ progress: null, location: null });
    let supersedeFirst: () => void = () => {};
    let releaseSecond: () => void = () => {};
    const first = new Promise((_, reject) => {
      supersedeFirst = () => reject({ kind: "cancelled", message: "superseded" });
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let connects = 0;
    const project = {
      target: { kind: "ssh", config: "box" },
      root: "/srv/app",
      host: "box",
      os: "linux",
      commands: [...served],
      project: { root: "/srv/app", name: "app", displayName: "app", settings: remote },
    };
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "remote_connect") return cmd === "remote_invoke" ? "null" : local;
      connects += 1;
      return connects === 1 ? first : second.then(() => project);
    });
    const older = connectRemote({ kind: "ssh", config: "box" }, "/srv/app");
    const newer = connectRemote({ kind: "ssh", config: "box" }, "/srv/app");
    supersedeFirst();
    await expect(older).rejects.toMatchObject({ kind: "cancelled" });
    expect(useRemoteProgress.getState().location).not.toBeNull();
    releaseSecond();
    await expect(newer).resolves.toMatchObject({ root: "/srv/app" });
    expect(useRemote.getState().session?.root).toBe("/srv/app");
    expect(useRemoteProgress.getState()).toEqual({ progress: null, location: null });
    expect(useProject.getState()).toMatchObject({ opening: false, openingPath: null });
  });
  it("sets openingPath to the remote location while connecting and clears it on cancel", async () => {
    disableRemote();
    useRemoteProgress.setState({ progress: null, location: null });
    useProject.setState({ project: null, opening: false, openingPath: null });
    let release: (value: unknown) => void = () => {};
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "remote_connect") return cmd === "remote_invoke" ? "null" : local;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const target = { kind: "ssh" as const, config: "box" };
    const location = remoteLocation(target, "/srv/idea");
    const pending = connectRemote(target, "/srv/idea");
    expect(useProject.getState()).toMatchObject({ opening: true, openingPath: location });
    cancelRemoteConnect();
    expect(useProject.getState()).toMatchObject({ opening: false, openingPath: null });
    expect(useRemoteProgress.getState()).toEqual({ progress: null, location: null });
    release({
      target,
      root: "/srv/idea",
      host: "box",
      os: "linux",
      commands: [...served],
      project: { root: "/srv/idea", name: "idea", displayName: "idea", settings: remote },
    });
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
  });
  it("keeps the existing remote session alive when cancelling a This Window remote open", async () => {
    useRemoteProgress.setState({ progress: null, location: null });
    useProject.setState({
      project: { root: "/remote", name: "remote", displayName: "remote", settings: remote } as never,
      opening: false,
      openingPath: null,
    });
    let rejectConnect: (reason?: unknown) => void = () => {};
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "remote_connect") return cmd === "remote_invoke" ? "null" : local;
      return new Promise((_, reject) => {
        rejectConnect = reject;
      });
    });
    const pending = connectRemote({ kind: "ssh", config: "other" }, "/srv/other");
    cancelRemoteConnect();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_cancel_connect")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_disconnect")).toHaveLength(0);
    rejectConnect({ kind: "cancelled", message: "Remote connection cancelled" });
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    expect(useRemote.getState()).toMatchObject({ session: { root: "/remote", host: "test" }, lost: null });
    expect(useProject.getState()).toMatchObject({
      project: { root: "/remote" },
      opening: false,
      openingPath: null,
    });
  });
  it("drops a newly published replacement and marks the displaced session lost if cancel raced with publish", async () => {
    useRemoteProgress.setState({ progress: null, location: null });
    useProject.setState({
      project: { root: "/remote", name: "remote", displayName: "remote", settings: remote } as never,
      opening: false,
      openingPath: null,
    });
    let release: (value: unknown) => void = () => {};
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd !== "remote_connect") return cmd === "remote_invoke" ? "null" : local;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const target = { kind: "ssh" as const, config: "other" };
    const pending = connectRemote(target, "/srv/other");
    cancelRemoteConnect();
    release({
      target,
      root: "/srv/other",
      host: "other",
      os: "linux",
      commands: [...served],
      project: { root: "/srv/other", name: "other", displayName: "other", settings: remote },
    });
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_disconnect")).toHaveLength(1);
    expect(useRemote.getState()).toMatchObject({ session: { root: "/remote", host: "test" }, lost: "test" });
    expect(useProject.getState().project?.root).toBe("/remote");
  });
  it.each(["remote_connect", "project_current"])("retries the same project after %s times out", async (stage) => {
    disableRemote();
    const target = { kind: "ssh" as const, config: "box" };
    const root = "/srv/demo";
    const project = { root, name: "demo", settings: remote };
    let timeout = true;
    invoke.mockImplementation(async (cmd: string, args?: { cmd?: string }) => {
      if (timeout && (cmd === stage || (cmd === "remote_invoke" && args?.cmd === stage))) {
        timeout = false;
        throw { kind: "timedOut", message: "The host did not respond" };
      }
      if (cmd === "remote_connect") return { target, root, host: "box", os: "linux", commands: [...served], project };
      return cmd === "remote_invoke" ? "null" : local;
    });
    const prompt = vi.fn(async () => {
      expect(useRemote.getState().session).toBeNull();
      return true;
    });
    const dispose = provideRemoteRetryPrompt(prompt);
    try {
      await expect(connectRemote(target, root)).resolves.toMatchObject({ root });
      expect(prompt).toHaveBeenCalledOnce();
      expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_connect")).toHaveLength(2);
      expect(useProject.getState()).toMatchObject({ project: { root }, opening: false });
    } finally {
      dispose();
    }
  });
  it("does not attach a remote project if cancelled while attachRemote is awaiting", async () => {
    disableRemote();
    useRemoteProgress.setState({ progress: null, location: null });
    useProject.setState({ project: null, opening: false, openingPath: null });
    let releaseCurrent: (value: string) => void = () => {};
    const target = { kind: "ssh" as const, config: "box" };
    const project = { root: "/srv/idea", name: "idea", displayName: "idea", settings: remote };
    invoke.mockImplementation(async (cmd: string, args?: { cmd?: string }) => {
      if (cmd === "remote_connect") {
        return { target, root: "/srv/idea", host: "box", os: "linux", commands: [...served], project };
      }
      if (cmd === "remote_invoke" && args?.cmd === "project_current") {
        return new Promise<string>((resolve) => {
          releaseCurrent = resolve;
        });
      }
      return cmd === "remote_invoke" ? "null" : local;
    });
    const pending = connectRemote(target, "/srv/idea");
    await vi.waitFor(() =>
      expect(invoke.mock.calls.some(([cmd, args]) => cmd === "remote_invoke" && args?.cmd === "project_current")).toBe(
        true,
      ),
    );
    cancelRemoteConnect();
    releaseCurrent(JSON.stringify(project));
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
    expect(useProject.getState()).toMatchObject({ project: null, opening: false, openingPath: null });
    expect(useRemote.getState().session).toBeNull();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "remote_disconnect").length).toBeGreaterThanOrEqual(1);
  });
  it.each([
    { kind: "wsl", distro: "Debian" },
    { kind: "ssh", config: "dev" },
  ] as const)("runs only New Project commands on the selected $kind host", async (target) => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "remote_new_project_invoke" ? "[]" : null));
    routeNewProject(target);
    try {
      await commands.scaffoldCatalog();
      await commands.wslResolve("C:/work");
      routeNewProject(null);
      await commands.scaffoldCatalog();
    } finally {
      routeNewProject(null);
    }
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "remote_new_project_invoke",
      "wsl_resolve",
      "scaffold_catalog",
    ]);
    expect(invoke.mock.calls[0]?.[1]).toMatchObject({ target, cmd: "scaffold_catalog" });
  });
  it("overlays the project snapshot used by the settings window", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_invoke" ? JSON.stringify({ root: "/remote", settings: remote }) : local,
    );
    expect((await commands.projectCurrent())?.settings).toMatchObject({
      keymap: "my-map",
      editor: { tabSize: 2, fontSize: 19 },
    });
  });
  it("keeps client preferences when a workspace or project is changed on the host (#10809)", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_invoke" ? JSON.stringify({ root: "/remote", settings: remote }) : local,
    );
    const updated = await call(commands.workspaceUpdate("ws", ["/remote/a", "/remote/b"]));
    expect(updated.settings).toMatchObject({ appearance: { theme: "dark" }, keymap: "my-map" });
    const renamed = await call(commands.projectRename("renamed"));
    expect(renamed.settings).toMatchObject({ appearance: { theme: "dark" }, editor: { tabSize: 2, fontSize: 19 } });
  });
  it("keeps client preferences after a remote tooling write", async () => {
    expect(await call(commands.settingsSet("project", "editor.tabSize", "2"))).toMatchObject({
      keymap: "my-map",
      editor: { fontSize: 19, tabSize: 2 },
    });
    expect(invoke.mock.calls.some(([cmd]) => cmd === "settings_set")).toBe(false);
  });
  it("keeps local overrides through a settingsChanged runtime reload", async () => {
    vi.useFakeTimers();
    await loadSettings();
    const stop = trackRuntimeSettings();
    try {
      handlers.get("settingsChanged")!();
      await vi.advanceTimersByTimeAsync(40);
      expect(useProject.getState().settings?.keymapOverrides).toEqual(local.keymapOverrides);
      expect(useProject.getState().settings?.keymap).toBe("my-map");
    } finally {
      stop();
      vi.useRealTimers();
    }
  });
  it("reloads local preferences instead of retaining stale or remote overrides", async () => {
    await loadSettings();
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_invoke" ? JSON.stringify(remote) : { ...local, keymapOverrides: {} },
    );
    await loadSettings();
    expect(useProject.getState().settings?.keymapOverrides).toEqual({});
  });
  it("does not inherit remote UI values when a local field is absent", async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === "remote_invoke" ? JSON.stringify(remote) : {}));
    await loadSettings();
    expect(useProject.getState().settings?.keymap).toBeUndefined();
    expect(useProject.getState().settings?.editor?.tabSize).toBe(2);
  });
  it("leaves local windows unchanged", async () => {
    disableRemote();
    await loadSettings();
    expect(useProject.getState().settings).toEqual(local);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("preserves client keymaps and UI settings when loading remote settings", async () => {
    await loadSettings();
    const settings = useProject.getState().settings as Settings;
    expect(settings).toMatchObject({
      ...local,
      editor: { fontSize: 19, tabSize: 2 },
      terminal: { fontSize: 18, shellPath: "/remote" },
      agents: { conversationWidth: "wide", newTaskApprovals: "bypass", mcpServers: { docs: { command: "npx" } } },
    });
    expect(invoke).toHaveBeenCalledWith("settings_get_global", {}, undefined);
  });
  it("shows client preferences in the global settings dialog snapshot", async () => {
    expect(await commands.settingsGetGlobal()).toMatchObject({
      keymap: "my-map",
      editor: { fontSize: 19, tabSize: 8 },
    });
  });
  it("uses only the desktop external link switch in remote projects", async () => {
    const key = "debugger.allowExternalLinks";
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_invoke"
        ? JSON.stringify({ ...remote, debugger: { allowExternalLinks: true, builtInServerPort: 63343 } })
        : { ...local, debugger: { allowExternalLinks: false, builtInServerPort: 63342 } },
    );
    await loadSettings();
    expect(useProject.getState().settings?.debugger).toMatchObject({
      allowExternalLinks: false,
      builtInServerPort: 63343,
    });
    const settings = await call(commands.settingsSet("global", key, "false"));
    expect(invoke).toHaveBeenCalledWith("settings_set", { scope: "global", key, value: "false" }, undefined);
    expect(invoke).not.toHaveBeenCalledWith(
      "remote_invoke",
      expect.objectContaining({ cmd: "settings_set" }),
      undefined,
    );
    expect(settings.debugger.allowExternalLinks).toBe(false);
  });

  it("keeps Inheritors off for SSH projects without overwriting the host's editor preferences", async () => {
    const key = "editor.inlay.codeVisionInheritors";
    const inlay = { codeVision: true, codeVisionUsages: true, codeVisionAuthor: true, codeVisionInheritors: false };
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "remote_invoke" ? JSON.stringify(remote) : { ...local, editor: { ...local.editor, inlay } },
    );
    const settings = await call(commands.settingsSet("global", key, "false"));
    expect(invoke).toHaveBeenCalledWith("settings_set", { scope: "global", key, value: "false" }, undefined);
    expect(invoke).not.toHaveBeenCalledWith(
      "remote_invoke",
      expect.objectContaining({ cmd: "settings_set" }),
      undefined,
    );
    expect(settings).toMatchObject({ editor: { inlay, tabSize: 2 } });
    await loadSettings();
    expect(useProject.getState().settings?.editor?.inlay).toMatchObject(inlay);
  });

  it("writes a client preference only to local global settings and returns merged settings", async () => {
    const settings = await call(commands.settingsSet("project", "editor.fontSize", "19"));
    expect(invoke).toHaveBeenCalledWith(
      "settings_set",
      { scope: "global", key: "editor.fontSize", value: "19" },
      undefined,
    );
    expect(
      invoke.mock.calls.filter(
        ([cmd, args]) => cmd === "remote_invoke" && (args as { cmd?: string })?.cmd === "settings_set",
      ),
    ).toHaveLength(0);
    expect(settings).toMatchObject({ keymap: "my-map", editor: { fontSize: 19, tabSize: 2 } });
  });
});
