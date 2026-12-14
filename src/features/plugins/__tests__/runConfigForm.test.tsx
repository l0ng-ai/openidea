import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PluginInfo } from "@/bindings";
import type { RunConfig } from "@/platform/ipc";
import { resetRuns, useRun } from "@/features/run/store";
import { EditConfigsOverlay } from "@/features/run/EditConfigsDialog";
import { typeForConfig } from "@/features/run/types";
import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import {
  registerMenuSlotItem,
  useRunConfigTypes,
  parsePluginJavaDebug,
  parsePluginLogFiles,
} from "@/workbench/contributions";
import { registerActions } from "@/platform/actions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePlugins } from "../store";
import { FRAME_TAG, frameDocument } from "../views/frame";
import {
  applyRunConfigPatch,
  pluginRunConfigKind,
  projectRunConfigType,
  sanitizeRunConfigErrors,
  type RunConfigTypeDecl,
} from "../views/runConfigForm";

function bridgeAt(search: string) {
  const script = /<script>([\s\S]*)<\/script>/.exec(frameDocument("", { dark: true, vars: {} }))![1]!;
  const sent: Array<Record<string, unknown>> = [];
  const parent = { postMessage: (m: Record<string, unknown>) => void sent.push(m) };
  const listeners: Record<string, (e: unknown) => void> = {};
  const frameWindow: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] = fn),
  };
  new Function("window", "document", "location", script)(
    frameWindow,
    { documentElement: document.createElement("html") },
    { search },
  );
  return {
    api: frameWindow.openidea as Record<string, unknown>,
    sent,
    message: (data: unknown, source: unknown = parent) => listeners.message?.({ data, source }),
  };
}

const baseConfig = (overrides: Partial<RunConfig> = {}): RunConfig => ({
  id: "user:1",
  name: "Tomcat Dev",
  kind: pluginRunConfigKind("acme.tomcat", "smart-tomcat"),
  command: "",
  args: [],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: "java-debug",
  ...overrides,
});

beforeEach(() => {
  resetRuns();
  useRunConfigTypes.setState({ types: new Map() });
});

afterEach(() => {
  setPluginsBackend(null);
  usePlugins.setState({ plugins: [] });
  useRunConfigTypes.setState({ types: new Map() });
  resetRuns();
});

describe("frame bridge: openidea.runConfig", () => {
  it("is exposed only on ?openidea=run-config pages and forwards calls and updates", () => {
    expect(bridgeAt("").api.runConfig).toBeUndefined();
    expect(bridgeAt("?openidea=dialog").api.runConfig).toBeUndefined();
    expect(bridgeAt("?openidea=overlay").api.runConfig).toBeUndefined();

    const { api, sent, message } = bridgeAt("?openidea=run-config");
    const runConfig = api.runConfig as {
      get(): Promise<unknown>;
      patch(p: unknown): Promise<unknown>;
      setErrors(e: unknown): Promise<unknown>;
      setHeight(h: number): Promise<unknown>;
      onChange(fn: (s: unknown) => void): void;
    };
    const seen: unknown[] = [];
    runConfig.onChange((snap) => seen.push(snap));

    void runConfig.get();
    void runConfig.patch({ params: { httpPort: "8081" } });
    void runConfig.setErrors({ httpPort: "Invalid port" });
    void runConfig.setHeight(480);

    expect(sent.map((m) => m.op)).toEqual([
      "runConfig.get",
      "runConfig.patch",
      "runConfig.setErrors",
      "runConfig.setHeight",
    ]);

    const snapshot = { id: "user:1", name: "Updated" };
    message({ tag: FRAME_TAG, runConfig: snapshot });
    expect(seen).toEqual([snapshot]);
  });
});

describe("runConfig patch & error sanitization", () => {
  it("merges params, deletes null params, and validates fields", () => {
    const initial = baseConfig({ params: { httpPort: "8080", obsolete: "1" }, env: { A: "1" } });
    const patched = applyRunConfigPatch(
      initial,
      {
        name: "App Server",
        command: "java",
        args: ["-jar", "bootstrap.jar"],
        cwd: "webapp",
        env: { JAVA_OPTS: "-Xmx512m" },
        params: { httpPort: "9090", obsolete: null, contextPath: "/app" },
        isTest: true,
        allowParallel: true,
        emulateTerminal: false,
        stopCommand: "catalina stop",
      },
      false,
    );
    expect(patched).toMatchObject({
      name: "App Server",
      command: "java",
      args: ["-jar", "bootstrap.jar"],
      cwd: "webapp",
      env: { JAVA_OPTS: "-Xmx512m" },
      params: { httpPort: "9090", contextPath: "/app" },
      isTest: true,
      allowParallel: true,
      emulateTerminal: false,
      stopCommand: "catalina stop",
    });

    // Template patches cannot rename the template.
    expect(applyRunConfigPatch(initial, { name: "Ignored" }, true).name).toBe("Tomcat Dev");

    expect(() => applyRunConfigPatch(initial, { env: { "BAD=KEY": "1" } }, false)).toThrow(/invalid env/);
    expect(() => applyRunConfigPatch(initial, { command: "java\nrm" }, false)).toThrow(/control/);
    expect(() => applyRunConfigPatch(initial, { params: { bad: "a\0b" } }, false)).toThrow(/control/);

    expect(sanitizeRunConfigErrors({ httpPort: "Required", empty: "  " })).toEqual({ httpPort: "Required" });
    expect(sanitizeRunConfigErrors(null)).toEqual({});
    expect(() => sanitizeRunConfigErrors(["bad"])).toThrow(/object/);
  });
});

describe("plugin runConfigTypes integration", () => {
  const embeddedDecl: RunConfigTypeDecl = {
    id: "smart-tomcat",
    label: "SmartTomcat",
    group: "Servers",
    icon: "icons/tomcat.svg",
    iconDark: "icons/tomcat_dark.svg",
    web: "web/form.html",
    layout: "embedded",
    height: 300,
    prepareCommand: "prepare",
    matchConfigPrefix: "srv:",
    defaults: { httpPort: "8080" },
  };

  it("loads SVG icons, renders embedded form, handles patch/errors/height, and runs prepareCommand", async () => {
    const runCommand = vi.fn(async (_p: string, _c: string, arg: string | null) => {
      const parsed = JSON.parse(arg ?? "{}") as { params?: Record<string, string> };
      return JSON.stringify({
        name: "MustBeIgnoredAtLaunch",
        command: "/usr/bin/java",
        args: [`-Dport=${parsed.params?.httpPort ?? "8080"}`, "org.apache.catalina.startup.Bootstrap"],
      });
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>`;
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      assets: async (_p, prefix) =>
        prefix === "runConfigIcon/smart-tomcat"
          ? [["runConfigIcon/smart-tomcat", svg]]
          : prefix === "runConfigIconDark/smart-tomcat"
            ? [["runConfigIconDark/smart-tomcat", svg]]
            : [],
      runCommand,
    });
    usePlugins.setState({ plugins: [{ id: "acme.tomcat", hasCode: true, capabilities: [] } as unknown as PluginInfo] });

    const dispose = projectRunConfigType("acme.tomcat", embeddedDecl);
    await waitFor(() => {
      expect(useRunConfigTypes.getState().types.get(pluginRunConfigKind("acme.tomcat", "smart-tomcat"))?.icon).toBe(
        "ext:runConfigIcon/acme.tomcat/smart-tomcat",
      );
    });

    // Dynamic `kind: "plugin"` config matches via matchConfigPrefix.
    const dynamicCfg = baseConfig({
      id: "plugin:acme.tomcat:srv:main",
      kind: "plugin",
      detected: true,
      params: { httpPort: "8080" },
    });
    const matched = typeForConfig(dynamicCfg);
    expect(matched?.id).toBe(pluginRunConfigKind("acme.tomcat", "smart-tomcat"));

    // PrepareLaunch invokes prepareCommand and keeps original name.
    const prepared = await matched!.prepareLaunch!(dynamicCfg);
    expect(runCommand).toHaveBeenCalledWith("acme.tomcat", "prepare", expect.any(String), null, []);
    expect(prepared.name).toBe("Tomcat Dev");
    expect(prepared.command).toBe("/usr/bin/java");
    expect(prepared.args).toEqual(["-Dport=8080", "org.apache.catalina.startup.Bootstrap"]);

    // Open EditConfigsOverlay with a user config of this type.
    const userCfg = baseConfig({ id: "user:tomcat-1", params: { httpPort: "8080" } });
    useRun.setState({ configs: [userCfg], editorOpen: true, editTarget: userCfg.id });
    render(<EditConfigsOverlay />);

    const frame = await waitFor(() => {
      const f = document.querySelector<HTMLIFrameElement>("iframe");
      expect(f).not.toBeNull();
      return f!;
    });
    expect(frame.getAttribute("src")).toBe("about:blank?openidea=run-config");
    // Embedded layout keeps common fields visible.
    expect(screen.getByLabelText("Working directory")).toBeInTheDocument();
    expect(screen.getByLabelText("Environment variables")).toBeInTheDocument();

    const posted: Array<{ reply?: number; value?: unknown; runConfig?: unknown }> = [];
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg as { reply?: number; value?: unknown; runConfig?: unknown });
    });

    const callFrame = (callId: number, op: string, args: Record<string, unknown> = {}) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { tag: FRAME_TAG, call: callId, op, args },
            source: frame.contentWindow,
          }),
        );
      });
    };

    callFrame(1, "runConfig.get");
    await waitFor(() => expect(posted.find((m) => m.reply === 1)?.value).toMatchObject({ name: "Tomcat Dev" }));

    callFrame(2, "runConfig.setHeight", { height: 520 });
    await waitFor(() => expect(frame.parentElement?.parentElement?.style.height).toBe("520px"));

    // Errors block saving once the form changed the configuration (#7708).
    callFrame(30, "runConfig.patch", { patch: { params: { httpPort: "8081" } } });
    callFrame(3, "runConfig.setErrors", { errors: { httpPort: "Port already in use" } });
    await waitFor(() => {
      expect(screen.getByText("Fix the highlighted fields")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();
    });

    callFrame(4, "runConfig.setErrors", { errors: {} });
    callFrame(5, "runConfig.patch", { patch: { params: { httpPort: "8082" }, command: "java" } });
    await waitFor(() => {
      expect(screen.queryByText("Fix the highlighted fields")).toBeNull();
      expect(screen.getByRole("button", { name: "OK" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    });

    // External edit (Name input) notifies the frame.
    posted.length = 0;
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tomcat Prod" } });
    await waitFor(() => {
      expect(posted.some((m) => (m.runConfig as { name?: string } | undefined)?.name === "Tomcat Prod")).toBe(true);
    });

    dispose();
    expect(useRunConfigTypes.getState().types.size).toBe(0);
  });

  it("supports full layout and ownsWorkingDirectory / ownsEnvironment", async () => {
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
    });
    usePlugins.setState({
      plugins: [{ id: "acme.tomcat", hasCode: false, capabilities: [] } as unknown as PluginInfo],
    });

    const dispose = projectRunConfigType("acme.tomcat", {
      id: "full-tomcat",
      label: "Full Tomcat",
      web: "web/full.html",
      layout: "full",
      ownsWorkingDirectory: true,
      ownsEnvironment: true,
    });
    const cfg = baseConfig({
      id: "user:full",
      kind: pluginRunConfigKind("acme.tomcat", "full-tomcat"),
      command: "java",
    });
    useRun.setState({ configs: [cfg], editorOpen: true, editTarget: cfg.id });
    render(<EditConfigsOverlay />);

    const frame = await waitFor(() => {
      const f = document.querySelector<HTMLIFrameElement>("iframe");
      expect(f).not.toBeNull();
      return f!;
    });
    expect(frame.getAttribute("src")).toBe("about:blank?openidea=run-config");
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.queryByLabelText("Working directory")).toBeNull();
    expect(screen.queryByLabelText("Environment variables")).toBeNull();
    expect(screen.queryByLabelText("Run on")).toBeNull();

    dispose();
  });

  it("supports API 1.21 mode, loopback javaDebug, logFiles, ownsBeforeLaunch, and runConsole.toolbar", async () => {
    // applyRunConfigPatch validates loopback javaDebug & logFiles.
    const base = baseConfig();
    expect(() => applyRunConfigPatch(base, { javaDebug: { host: "example.com", port: 8000 } }, true)).toThrow(
      /loopback/,
    );
    const patched = applyRunConfigPatch(
      base,
      {
        javaDebug: { host: "127.0.0.1", port: 5005, timeoutMs: 5000 },
        logFiles: [{ id: "catalina", title: "Catalina Log", path: "logs/catalina.out" }],
      },
      true,
    );
    expect(parsePluginJavaDebug(patched)).toEqual({ host: "127.0.0.1", port: 5005, timeoutMs: 5000 });
    expect(parsePluginLogFiles(patched)).toEqual([
      { id: "catalina", title: "Catalina Log", path: "logs/catalina.out" },
    ]);

    // prepareCommand receives mode: "debug".
    const runCommand = vi.fn(async (_pluginId: string, _command: string, _arg: string | null) =>
      JSON.stringify({ javaDebug: { host: "localhost", port: 8787 } }),
    );
    setPluginsBackend({
      ...createMemoryPluginsBackend([]),
      webPageUrl: async () => "about:blank",
      runCommand,
    });
    usePlugins.setState({
      plugins: [{ id: "acme.tomcat", hasCode: true, capabilities: [] } as unknown as PluginInfo],
    });
    const dispose = projectRunConfigType("acme.tomcat", {
      id: "tomcat-pro",
      label: "SmartTomcat Pro",
      web: "web/form.html",
      ownsBeforeLaunch: true,
      prepareCommand: "prepare",
    });
    const kind = pluginRunConfigKind("acme.tomcat", "tomcat-pro");
    const prepared = await useRunConfigTypes.getState().types.get(kind)!.prepareLaunch!(
      baseConfig({ kind, beforeLaunch: [] }),
      { mode: "debug" },
    );
    const sentSnap = JSON.parse(runCommand.mock.calls[0]![2] as string) as { mode?: string };
    expect(sentSnap.mode).toBe("debug");
    expect(parsePluginJavaDebug(prepared)).toEqual({ host: "localhost", port: 8787 });
    expect(prepared.params?.__pluginDebug).toBe("1");

    // ownsBeforeLaunch hides the built-in Before launch editor.
    const cfg = baseConfig({ id: "user:pro", kind, command: "java", beforeLaunch: [{ kind: "build" } as never] });
    useRun.setState({ configs: [cfg], editorOpen: true, editTarget: cfg.id });
    render(<EditConfigsOverlay />);
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    expect(screen.queryByText("Before launch")).toBeNull();

    // runConsole.toolbar ContributedToolbar filters by whenContext and uses defaultArg.
    const ran: unknown[] = [];
    const offAction = registerActions([
      {
        id: "plugin.acme.tomcat.redeploy",
        title: "Redeploy",
        icon: "rerun",
        run: ({ arg }) => {
          ran.push(arg);
        },
      },
    ]);
    const offSlot = registerMenuSlotItem("runConsole.toolbar", {
      action: "plugin.acme.tomcat.redeploy",
      label: "Redeploy",
      icon: "rerun",
      when: `runConfigKind == "${kind}" && runActive`,
    });
    const payload = JSON.stringify({ id: "42", configId: cfg.id, kind, running: true, debug: false });
    const { rerender } = render(
      <ContributedToolbar
        slot="runConsole.toolbar"
        whenContext={{ runConfigKind: kind, runConfigId: cfg.id, runActive: true, runDebug: false }}
        defaultArg={payload}
      />,
    );
    const btn = screen.getByRole("button", { name: "Redeploy" });
    fireEvent.click(btn);
    expect(ran).toEqual([payload]);

    rerender(
      <ContributedToolbar
        slot="runConsole.toolbar"
        whenContext={{ runConfigKind: "other", runConfigId: cfg.id, runActive: true, runDebug: false }}
        defaultArg={payload}
      />,
    );
    expect(screen.queryByRole("button", { name: "Redeploy" })).toBeNull();

    offSlot();
    offAction();
    dispose();
  });
});
