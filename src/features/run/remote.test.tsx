import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  runStart: vi.fn(),
  runStop: vi.fn(() => Promise.resolve({ status: "ok" as const, data: null })),
  runSaveConfigs: vi.fn((_configs: unknown) => Promise.resolve({ status: "ok" as const, data: null })),
  runConfigs: vi.fn(() => Promise.resolve({ status: "ok" as const, data: [] as unknown[] })),
  runContainerXdebug: vi.fn(),
  sshTrustHost: vi.fn((_id: string) => Promise.resolve({ status: "ok" as const, data: null })),
  sshSetSecret: vi.fn((_id: string, _secret: string | null, _save: boolean) => Promise.resolve()),
}));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const promptSecret = vi.hoisted(() => vi.fn(async (_m: string, save: boolean) => ({ secret: "pw", save })));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@/workbench/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/messages")>()),
  confirm,
}));
vi.mock("./dialogs", () => ({
  confirmRerun: vi.fn(async () => true),
  confirmTerminate: vi.fn(),
  promptValue: vi.fn(),
  promptSecret,
  RunDialogsOverlay: () => null,
}));

import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { IpcError, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { withRunTarget } from "@/platform/runTargetSelection";
import { usePluginRunTargets } from "@/platform/pluginRunTargets";
import { DEFAULT_RUN_TARGET, type RunTargetValid } from "@/platform/remoteSettings";
import {
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type RunConfigTypeContribution,
  type ToolWindowService,
} from "@/workbench/contributions";
import { ConfigForm } from "./ConfigForm";
import { confirmRerun } from "./dialogs";
import { duplicateConfig, upsertConfig, userConfigs } from "./configs";
import { activate } from "./index";
import {
  containerExecutorBlocked,
  containerTarget,
  remoteDebugBlocked,
  remoteLabel,
  startRemedy,
  startWithRemedies,
  withTarget,
  type RemedyDeps,
} from "./remote";
import { onRunExited, resetRuns, saveUserConfigs, startRun, useRun } from "./store";
import { blankTemplate, BUILTIN_TYPES, newConfigOfType } from "./types";

const cfg = (id: string, extra: Partial<RunConfig> = {}): RunConfig => ({
  id,
  name: id,
  kind: "shell",
  command: "python3",
  args: ["main.py"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

const box: RunTargetValid = {
  ...DEFAULT_RUN_TARGET,
  id: "box",
  name: "Build box",
  sshConfig: "ssh1",
  projectRoot: "",
  syncBeforeRun: true,
  python: "",
  node: "",
  java: "",
  php: "",
};

const ok = { status: "ok" as const, data: { id: 3, configId: "app", name: "app", pid: 1, running: true, pty: false } };
const fail = (message: string, kind = "permissionDenied") => ({ status: "error" as const, error: { kind, message } });

const notify = vi.fn();

beforeEach(() => {
  usePluginRunTargets.setState({ targets: [] });
  resetRuns();
  for (const f of Object.values(ipc)) f.mockClear();
  confirm.mockClear();
  confirm.mockResolvedValue(true);
  promptSecret.mockClear();
  notify.mockClear();
  provideToolWindowService({ show: vi.fn(), isVisible: () => true } as unknown as ToolWindowService);
  provideNotificationService({ notify });
  useProject.setState({
    settings: {
      runTargets: [box],
      ssh: { configs: [{ id: "ssh1", name: "Box", host: "box", user: "me", auth: "password", saveSecret: true }] },
    } as never,
  });
});
afterEach(() => useProject.setState({ settings: null }));

describe("run targets", () => {
  it("label remote configurations with their target", () => {
    expect(remoteLabel(cfg("app", { target: "box" }))).toBe("app @ Build box");
    expect(remoteLabel(cfg("app", { target: "gone" }))).toBe("app @ gone");
    expect(remoteLabel(cfg("app"))).toBe("app");
  });

  it("round-trip through edits, copies, templates and saving", async () => {
    const remote = withTarget(cfg("app"), "box");
    expect(remote.target).toBe("box");
    expect("target" in withTarget(remote, "")).toBe(false);
    expect(duplicateConfig(remote, [remote]).target).toBe("box");
    const [edited] = upsertConfig([], { ...remote, detected: true });
    expect(edited!.target).toBe("box");

    const type: RunConfigTypeContribution = {
      id: "test-py",
      label: "Test Python",
      icon: "file-python",
      fields: [],
      commandLine: () => ({ command: "python3", args: [] }),
    };
    expect(newConfigOfType(type, [], { ...cfg("template:test-py"), target: "box" }).target).toBe("box");

    await saveUserConfigs(userConfigs([remote, cfg("local")]));
    const saved = ipc.runSaveConfigs.mock.calls[0]![0] as RunConfig[];
    expect(saved.map((c) => c.target)).toEqual(["box", undefined]);
  });

  it.each([
    { ports: ["8019:8069"], runOptions: "--no-deps" },
    { ports: [], runOptions: "" },
  ])("copies the template Compose override without sharing it: %j", (pair) => {
    const type = BUILTIN_TYPES.find((t) => t.id === "shell")!;
    const template = { ...blankTemplate(type), target: "stack", composeOverride: pair };
    const first = newConfigOfType(type, [], template);
    const second = newConfigOfType(type, [first], template);
    expect(first.composeOverride).toEqual(pair);
    first.composeOverride!.ports.push("8020:8069");
    first.composeOverride!.runOptions = "--service-ports";
    expect(template.composeOverride).not.toBe(first.composeOverride);
    expect(second.composeOverride).toEqual(pair);
    expect(pair.ports).not.toContain("8020:8069");
  });

  it("warns only about other process configurations publishing on the same effective Compose target", () => {
    const stack = { ...box, id: "stack", kind: "compose", ports: ["8019:8069"] };
    useProject.setState({ settings: { runTargets: [stack], run: { defaultTarget: stack.id } } as never });
    const blue = cfg("Blue", { target: stack.id });
    const all = [
      blue,
      cfg("Default"),
      cfg("Remote", { target: "elsewhere" }),
      cfg("Local", { target: "" }),
      cfg("template:shell"),
      cfg("Group", { kind: "compound" }),
      cfg("Empty", { composeOverride: { ports: [], runOptions: "" } }),
    ];
    const form = (template = false, peers = all) => (
      <ConfigForm
        config={blue}
        all={peers}
        type={undefined}
        errors={{}}
        onChange={vi.fn()}
        template={template}
        modifyRequest={0}
      />
    );
    const view = render(form());
    const warning = () => screen.queryByRole("status");
    expect(warning()).toHaveTextContent(/Default/);
    expect(warning()).not.toHaveTextContent(/Blue|Remote|Local|template|Group|Empty/);
    view.rerender(form(true));
    expect(warning()).not.toBeInTheDocument();
    view.rerender(form(false, [blue]));
    expect(warning()).not.toBeInTheDocument();
  });

  it("inherits the effective Compose pair live and detaches both values together", () => {
    const stack = { ...box, id: "stack", kind: "compose", ports: ["8019:8069"], runOptions: "--no-deps" };
    const others = [box, { ...box, id: "image", kind: "docker" }, { ...box, id: "distro", kind: "wsl" }];
    const settings = { runTargets: [...others, stack], run: { defaultTarget: "stack" } };
    useProject.setState({ settings: settings as never });
    const change = vi.fn();
    const form = (config: RunConfig) => (
      <ConfigForm config={config} all={[]} type={undefined} errors={{}} onChange={change} modifyRequest={0} />
    );
    const blue = cfg("Blue");
    const view = render(form(blue));
    const toggle = () => screen.getByRole("checkbox", { name: "Inherit ports and run options from target" });
    const ports = () => screen.getByRole("textbox", { name: "Published ports" });
    const options = () => screen.getByRole("textbox", { name: "Run options" });
    expect(toggle()).toBeChecked();
    expect(ports()).toHaveAttribute("readonly");
    expect(options()).toHaveAttribute("readonly");
    fireEvent.click(toggle());
    const green = { ...change.mock.lastCall![0], id: "Green" };
    expect(green.composeOverride).toEqual({ ports: stack.ports, runOptions: stack.runOptions });
    act(() =>
      useProject.setState({
        settings: {
          ...settings,
          runTargets: [...others, { ...stack, ports: ["9000:8069"], runOptions: "--label live=yes" }],
        } as never,
      }),
    );
    expect(ports()).toHaveValue("9000:8069");
    expect(options()).toHaveValue("--label live=yes");
    view.rerender(form(green));
    expect(ports()).toHaveValue("8019:8069");
    expect(options()).not.toHaveAttribute("readonly");
    fireEvent.change(ports(), { target: { value: "" } });
    view.rerender(form(change.mock.lastCall![0]));
    fireEvent.change(options(), { target: { value: "" } });
    expect(change.mock.lastCall![0].composeOverride).toEqual({ ports: [], runOptions: "" });
    fireEvent.click(toggle());
    expect(change.mock.lastCall![0]).not.toHaveProperty("composeOverride");
    for (const target of ["", "box", "image", "distro", "missing"]) {
      view.rerender(form({ ...green, target }));
      expect(screen.queryByRole("textbox", { name: "Published ports" })).not.toBeInTheDocument();
    }
  });

  it("are chosen under “Run on” in the configuration form", () => {
    const onChange = vi.fn();
    render(
      <ConfigForm config={cfg("app")} all={[]} type={undefined} errors={{}} onChange={onChange} modifyRequest={0} />,
    );
    const select = screen.getByRole("button", { name: "Run on" });
    expect(select.textContent).toContain("Default run target");
    fireEvent.click(select);
    const popup = document.querySelector("[data-autofocus]")!;
    fireEvent.keyDown(popup, { key: "ArrowDown" });
    fireEvent.keyDown(popup, { key: "ArrowDown" });
    fireEvent.keyDown(popup, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ target: "box" }));
  });
  it("includes plugin targets labelled with their owner in the target selector", () => {
    const id = "plugin-target:9:executionwrapper";
    usePluginRunTargets.setState({
      targets: [
        {
          id,
          pluginId: "execution",
          pluginName: "Fixture",
          prompt: false,
          target: {
            id: "wrapper",
            name: "Execution",
            program: "wrapper",
            args: [],
            workdirArgs: [],
            containerRoot: null,
            commands: [],
          },
        },
      ],
    });
    const onChange = vi.fn();
    render(
      <ConfigForm config={cfg("app")} all={[]} type={undefined} errors={{}} onChange={onChange} modifyRequest={0} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run on" }));
    const popup = document.querySelector("[data-autofocus]")!;
    expect(popup.textContent).toContain("Execution (Fixture)");
    fireEvent.keyDown(popup, { key: "End" });
    fireEvent.keyDown(popup, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ target: id }));
  });
});

describe("remote debugging", () => {
  let dispose: () => void;
  const startConfig = vi.fn();
  let unregister: () => void;
  beforeEach(() => {
    dispose = activate();
    unregister = registerActions([{ id: "debug.startConfig", title: "Debug…", run: ({ arg }) => startConfig(arg) }]);
    setContext("projectOpen", true);
    startConfig.mockClear();
  });
  afterEach(() => {
    unregister();
    dispose();
  });

  it("is refused with a notification instead of starting the debugger", async () => {
    const remote = cfg("app", { target: "box" });
    useRun.setState({ configs: [remote], loaded: true });
    await executeAction("run.debugConfig", remote.id);
    expect(startConfig).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Only Python, Node.js and Go can be debugged on SSH run targets",
        level: "warning",
      }),
    );
  });

  it("runs Python on an SSH host under debugpy and attaches through the forwarded port", async () => {
    const attach = vi.fn();
    const off = registerActions([{ id: "debug.attach", title: "Attach", run: ({ arg }) => attach(arg) }]);
    vi.useFakeTimers();
    try {
      const py = cfg("app", { target: "box", debugAdapter: "debugpy" });
      useRun.setState({ configs: [py], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", py.id);
      expect(ipc.runStart).toHaveBeenCalledWith(
        expect.objectContaining({ id: "app", params: { targetDebug: "true" } }),
        expect.anything(),
        expect.any(Number),
      );
      // Uploading the project and debugpy may take longer than a container start: no timeout.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(ipc.runStop).not.toHaveBeenCalled();
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      channel.onmessage({
        kind: "stderr",
        text: "debugpy is waiting for the debugger on port 50123, project folder /home/me/app\n",
      });
      await vi.waitFor(() =>
        expect(attach).toHaveBeenCalledWith(
          expect.objectContaining({ hostName: "127.0.0.1", port: 50123, remoteRoot: "/home/me/app", process: 3 }),
        ),
      );
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it("debugs Node.js on an SSH host through the forwarded port, waiting as long as the upload takes", async () => {
    const attach = vi.fn();
    const off = registerActions([{ id: "debug.attach", title: "Attach", run: ({ arg }) => attach(arg) }]);
    vi.useFakeTimers();
    try {
      const node = cfg("app", {
        target: "box",
        kind: "node",
        command: "node",
        args: ["--experimental-strip-types", "main.ts"],
        debugAdapter: "js-debug",
      });
      useRun.setState({ configs: [node], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", node.id);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(ipc.runStop).not.toHaveBeenCalled();
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      channel.onmessage({ kind: "system", text: "Starting Node.js for the debugger, project folder /home/me/app\n" });
      channel.onmessage({ kind: "stderr", text: "Debugger listening on ws://127.0.0.1:50123/0a1b\n" });
      await vi.waitFor(() =>
        expect(attach).toHaveBeenCalledWith(
          expect.objectContaining({ adapter: "js-debug", port: 50123, remoteRoot: "/home/me/app" }),
        ),
      );
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  it("stops an SSH debug run whose program never announces debugpy", async () => {
    const off = registerActions([{ id: "debug.attach", title: "Attach", run: () => undefined }]);
    vi.useFakeTimers();
    try {
      const py = cfg("app", { target: "box", debugAdapter: "debugpy" });
      useRun.setState({ configs: [py], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", py.id);
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      // Uploads take as long as they take; the wait starts with the program.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(ipc.runStop).not.toHaveBeenCalled();
      channel.onmessage({ kind: "stderr", text: "debugpy is starting\n" });
      await vi.advanceTimersByTimeAsync(121_000);
      expect(ipc.runStop).toHaveBeenCalledWith(3);
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Cannot start debugging on the SSH host",
          body: expect.stringContaining("SSH host's Python interpreter"),
        }),
      );
    } finally {
      vi.useRealTimers();
      off();
    }
  });

  describe("in containers", () => {
    const container: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "docker", id: "py", name: "Python", image: "x" };
    const attach = vi.fn();
    let unregisterAttach: () => void;
    beforeEach(() => {
      useProject.setState({ settings: { runTargets: [box, container], ssh: { configs: [] } } as never });
      unregisterAttach = registerActions([{ id: "debug.attach", title: "Attach", run: ({ arg }) => attach(arg) }]);
      attach.mockClear();
    });
    afterEach(() => unregisterAttach());

    it("stops a container that never announces debugpy", async () => {
      vi.useFakeTimers();
      try {
        const py = cfg("app", { target: "py", debugAdapter: "debugpy" });
        useRun.setState({ configs: [py], loaded: true });
        ipc.runStart.mockResolvedValueOnce(ok);
        await executeAction("run.debugConfig", py.id);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(ipc.runStop).toHaveBeenCalledWith(3);
        expect(attach).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Cannot start container debugging",
            body: expect.stringContaining("120 seconds"),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports an early container exit and cancels the readiness timeout", async () => {
      vi.useFakeTimers();
      try {
        const py = cfg("app", { target: "py", debugAdapter: "debugpy" });
        useRun.setState({ configs: [py], loaded: true });
        ipc.runStart.mockResolvedValueOnce(ok);
        await executeAction("run.debugConfig", py.id);
        onRunExited(3, 1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(attach).not.toHaveBeenCalled();
        expect(ipc.runStop).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            title: "Cannot start container debugging",
            body: expect.stringContaining("exited before debugpy"),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("cleans up the readiness wait when the user stops the run", async () => {
      vi.useFakeTimers();
      try {
        const py = cfg("app", { target: "py", debugAdapter: "debugpy" });
        useRun.setState({ configs: [py], loaded: true });
        ipc.runStart.mockResolvedValueOnce(ok);
        await executeAction("run.debugConfig", py.id);
        useRun.setState((s) => ({ sessions: s.sessions.map((s) => ({ ...s, stopped: true })) }));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(attach).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("records debugger-requested stops before a signalled container exit", async () => {
      vi.useFakeTimers();
      try {
        provideToolWindowService({ show: vi.fn(), isVisible: () => false } as unknown as ToolWindowService);
        const py = cfg("app", { target: "py", debugAdapter: "debugpy" });
        ipc.runStart.mockResolvedValueOnce(ok);
        await startRun(py);
        await executeAction("run.stopProcess", 3);
        expect(useRun.getState().sessions[0]?.stopped).toBe(true);
        expect(ipc.runStop).toHaveBeenCalledWith(3);
        onRunExited(3, 143);
        await vi.advanceTimersByTimeAsync(100);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("runs Python under debugpy and attaches once it listens", async () => {
      const py = cfg("app", { target: "py", debugAdapter: "debugpy" });
      useRun.setState({ configs: [py], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", py.id);
      expect(startConfig).not.toHaveBeenCalled();
      expect(ipc.runStart).toHaveBeenCalledWith(
        expect.objectContaining({ id: "app", params: { targetDebug: "true" } }),
        expect.anything(),
        expect.any(Number),
      );
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      channel.onmessage({
        kind: "stderr",
        text: "debugpy is waiting for the debugger on port 41234, project folder /app\n",
      });
      await vi.waitFor(() => expect(attach).toHaveBeenCalled());
      channel.onmessage({
        kind: "stderr",
        text: "debugpy is waiting for the debugger on port 41234, project folder /app\n",
      });
      expect(attach).toHaveBeenCalledTimes(1);
      expect(attach).toHaveBeenCalledWith(
        expect.objectContaining({
          adapter: "debugpy",
          hostName: "127.0.0.1",
          port: 41234,
          remoteRoot: "/app",
          process: 3,
        }),
      );
      expect(notify).not.toHaveBeenCalled();
    });

    it("starts Node.js with its inspector and attaches js-debug with the project folder mapped", async () => {
      const node = cfg("app", {
        target: "py",
        kind: "node",
        command: "node",
        args: ["main.js"],
        debugAdapter: "js-debug",
      });
      useRun.setState({ configs: [node], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", node.id);
      expect(startConfig).not.toHaveBeenCalled();
      expect(ipc.runStart).toHaveBeenCalledWith(
        expect.objectContaining({ id: "app", params: { targetDebug: "true" } }),
        expect.anything(),
        expect.any(Number),
      );
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      // Node's line alone, before the IDE's line naming the folder, is not enough.
      channel.onmessage({ kind: "stderr", text: "Debugger listening on ws://0.0.0.0:41234/0a1b\n" });
      channel.onmessage({ kind: "system", text: "Starting Node.js for the debugger, project folder /app\n" });
      expect(attach).not.toHaveBeenCalled();
      channel.onmessage({ kind: "stderr", text: "Debugger listening on ws://0.0.0.0:41234/0a1b\n" });
      await vi.waitFor(() =>
        expect(attach).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            adapter: "js-debug",
            hostName: "127.0.0.1",
            port: 41234,
            remoteRoot: "/app",
            process: 3,
          }),
        ),
      );
      expect(notify).not.toHaveBeenCalled();
    });

    it("stops a Node.js container that never opens its inspector", async () => {
      vi.useFakeTimers();
      try {
        const node = cfg("app", {
          target: "py",
          kind: "node",
          command: "node",
          args: ["main.js"],
          debugAdapter: "js-debug",
        });
        useRun.setState({ configs: [node], loaded: true });
        ipc.runStart.mockResolvedValueOnce(ok);
        await executeAction("run.debugConfig", node.id);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(ipc.runStop).toHaveBeenCalledWith(3);
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Cannot start container debugging",
            body: "The Node.js inspector did not become ready within 120 seconds. Check the Run console.",
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a Node.js container that exits before its inspector is ready", async () => {
      vi.useFakeTimers();
      try {
        const node = cfg("app", {
          target: "py",
          kind: "node",
          command: "node",
          args: ["main.js"],
          debugAdapter: "js-debug",
        });
        useRun.setState({ configs: [node], loaded: true });
        ipc.runStart.mockResolvedValueOnce(ok);
        await executeAction("run.debugConfig", node.id);
        onRunExited(3, 1);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(attach).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ body: expect.stringContaining("exited before the Node.js inspector") }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("debugs PHP with the debugger listening before the run starts, and stops it with the run", async () => {
      const php = cfg("app", {
        target: "py",
        kind: "php",
        command: "php",
        args: ["artisan"],
        debugAdapter: "php-debug",
      });
      useRun.setState({ configs: [php], loaded: true });
      ipc.runContainerXdebug.mockResolvedValueOnce({
        status: "ok",
        data: { port: 41777, mounts: [["/workspaces/proj", "/p"]] },
      });
      ipc.runStart.mockResolvedValueOnce(ok);
      let started: number | null | undefined;
      attach.mockImplementationOnce(async (arg: { startProcess: () => Promise<number | null> }) => {
        expect(ipc.runStart, "nothing runs until the debugger listens").not.toHaveBeenCalled();
        // The listening debugger is this run's own, not another instance to stop first.
        useDebugRunSessions.setState({
          serviceSessions: [{ id: 1, config: php, processId: null, status: "running", stop: vi.fn() }] as never,
        });
        started = await arg.startProcess();
      });
      await executeAction("run.debugConfig", php.id);
      expect(startConfig).not.toHaveBeenCalled();
      expect(ipc.runContainerXdebug).toHaveBeenCalledWith("py");
      expect(attach).toHaveBeenCalledWith(
        expect.objectContaining({ adapter: "php-debug", port: 41777, mounts: [["/workspaces/proj", "/p"]] }),
      );
      expect(ipc.runStart).toHaveBeenCalledWith(
        expect.objectContaining({ id: "app", params: { targetDebug: "true", targetDebugPort: "41777" } }),
        expect.anything(),
        expect.any(Number),
      );
      expect(started).toBe(3);
      expect(confirmRerun).not.toHaveBeenCalled();

      const stop = vi.fn();
      const other = vi.fn();
      useDebugRunSessions.setState({
        serviceSessions: [
          { id: 1, config: php, processId: 3, status: "running", stop },
          { id: 2, config: php, processId: 4, status: "running", stop: other },
        ] as never,
      });
      onRunExited(3, 0);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledWith({ stopProcess: false }));
      expect(other).not.toHaveBeenCalled();
      useDebugRunSessions.setState({ serviceSessions: [] });
      expect(notify).not.toHaveBeenCalled();
    });

    it("says why PHP debugging could not start, without running anything", async () => {
      const php = cfg("app", { target: "py", kind: "php", command: "php", debugAdapter: "php-debug" });
      useRun.setState({ configs: [php], loaded: true });
      ipc.runContainerXdebug.mockResolvedValueOnce(fail("no service app", "invalid"));
      await executeAction("run.debugConfig", php.id);
      expect(attach).not.toHaveBeenCalled();
      expect(ipc.runStart).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Cannot start container debugging", body: "no service app", level: "error" }),
      );
    });

    it("keeps PHP blocked on an SSH host: Xdebug could not connect back", async () => {
      const php = cfg("app", { target: "box", kind: "php", command: "php", debugAdapter: "php-debug" });
      useRun.setState({ configs: [php], loaded: true });
      await executeAction("run.debugConfig", php.id);
      expect(ipc.runContainerXdebug).not.toHaveBeenCalled();
      expect(ipc.runStart).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Only Python, Node.js and Go can be debugged on SSH run targets" }),
      );
    });

    it("keeps npm scripts blocked", async () => {
      const npm = cfg("app", {
        target: "py",
        kind: "npm",
        command: "npm",
        args: ["run", "dev"],
        debugAdapter: "js-debug",
      });
      useRun.setState({ configs: [npm], loaded: true });
      await executeAction("run.debugConfig", npm.id);
      expect(ipc.runStart).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Only Python, Node.js, Go and PHP can be debugged in containers" }),
      );
    });

    it("starts Go under Delve and attaches as Go Remote with the project folder mapped", async () => {
      const go = cfg("app", { target: "py", kind: "go", command: "go", args: ["run", "."], debugAdapter: "delve" });
      useRun.setState({ configs: [go], loaded: true });
      ipc.runStart.mockResolvedValueOnce(ok);
      await executeAction("run.debugConfig", go.id);
      expect(startConfig).not.toHaveBeenCalled();
      const channel = ipc.runStart.mock.calls.at(-1)![1] as { onmessage: (m: unknown) => void };
      channel.onmessage({ kind: "system", text: "Starting Delve for the debugger, project folder /app\n" });
      expect(attach).not.toHaveBeenCalled();
      channel.onmessage({ kind: "stdout", text: "API server listening at: [::]:41234\n" });
      await vi.waitFor(() =>
        expect(attach).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            adapter: "delve",
            hostName: "127.0.0.1",
            port: 41234,
            remoteRoot: "/app",
            process: 3,
          }),
        ),
      );
      expect(notify).not.toHaveBeenCalled();
    });

    it("refuses other debuggers", async () => {
      const rust = cfg("app", { target: "py", debugAdapter: "codelldb" });
      useRun.setState({ configs: [rust], loaded: true });
      await executeAction("run.debugConfig", rust.id);
      expect(ipc.runStart).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Only Python, Node.js, Go and PHP can be debugged in containers",
          level: "warning",
        }),
      );
    });
  });

  it("still debugs local configurations", async () => {
    const local = cfg("app", { debugAdapter: "debugpy" });
    useRun.setState({ configs: [local], loaded: true });
    expect(remoteDebugBlocked(local)).toBe(false);
    await executeAction("run.debugConfig", local.id);
    expect(startConfig).toHaveBeenCalledWith(local);
  });

  it("reruns the configuration as saved now, edited since the session started (#7750)", async () => {
    const started = cfg("app", { debugAdapter: "debugpy" });
    const edited = { ...started, args: ["main.py", "--verbose"] };
    useRun.setState({ configs: [edited], loaded: true });
    await executeAction("run.debugConfig", { config: started, saved: true });
    expect(startConfig).toHaveBeenCalledWith(edited);
    // One that was deleted since still reruns as it started.
    useRun.setState({ configs: [], loaded: true });
    await executeAction("run.debugConfig", { config: started, saved: true });
    expect(startConfig).toHaveBeenLastCalledWith(started);
  });
});

describe("coverage and profiling", () => {
  const container: RunTargetValid = {
    ...DEFAULT_RUN_TARGET,
    kind: "docker",
    id: "py",
    name: "Python",
    image: "python:3.12",
  };

  it("are refused in containers, with a notification", () => {
    expect(containerExecutorBlocked(cfg("app", { target: "py" }), [box, container])).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Coverage and profiling are not supported in containers", level: "warning" }),
    );
  });

  it("are refused on WSL, with a notification", () => {
    const wsl: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "wsl", id: "w", name: "Ubuntu", distro: "Ubuntu" };
    expect(containerExecutorBlocked(cfg("app", { target: "w" }), [box, wsl])).toBe(true);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Coverage and profiling are not supported on WSL", level: "warning" }),
    );
  });

  it("are left alone locally and over SSH", () => {
    expect(containerExecutorBlocked(cfg("app"), [box, container])).toBe(false);
    expect(containerExecutorBlocked(cfg("app", { target: "box" }), [box, container])).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("the container a run is in", () => {
  const web: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "compose", id: "web", name: "web", service: "web" };
  const settings = (interpreter: string) =>
    useProject.setState({ settings: { runTargets: [box, web], languages: { python: { interpreter } } } as never });

  it("is the configuration's own target, else a Python configuration's interpreter target", () => {
    settings("target:web");
    const targets = [box, web];
    expect(containerTarget(cfg("a", { kind: "pytest" }), targets)).toBe("web");
    expect(containerTarget(cfg("a", { command: "/usr/bin/python3.12" }), targets)).toBe("web");
    expect(containerTarget(cfg("a", { command: "npm" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { kind: "python", target: "" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { kind: "python", target: "box" }), targets)).toBeNull();
    settings(".venv/bin/python");
    expect(containerTarget(cfg("a", { kind: "python" }), targets)).toBeNull();
    expect(containerTarget(cfg("a", { target: "web" }), targets)).toBe("web");
  });

  it("uses the Python interpreter before Default for the form, Run and Debug", () => {
    useProject.setState({
      settings: {
        run: { defaultTarget: "box" },
        languages: { python: { interpreter: "target:web" } },
        runTargets: [box, web],
      } as never,
    });
    const python = cfg("app", { kind: "fastapi" });
    expect(withRunTarget(python).target).toBe("web");
    expect(withRunTarget({ ...python, target: "" }).target).toBe("");
    expect(containerTarget(python)).toBe("web");
  });

  it("is a WSL target too: its printed paths are looked up there", () => {
    const wsl: RunTargetValid = { ...DEFAULT_RUN_TARGET, kind: "wsl", id: "w", name: "w", distro: "Ubuntu" };
    settings(".venv/bin/python");
    expect(containerTarget(cfg("a", { target: "w" }), [box, wsl])).toBe("w");
  });
});

describe("SSH remedies when starting", () => {
  it("recognise host key and secret errors", () => {
    expect(startRemedy("Unknown SSH host key for box:22 (ssh-ed25519 SHA256:x)")).toBe("trustHost");
    expect(startRemedy("SSH password required for me@box:22")).toBe("sshSecret");
    expect(startRemedy("SSH key passphrase required for /k")).toBe("sshSecret");
    expect(startRemedy("No such file or directory")).toBeNull();
  });

  const deps = (over: Partial<RemedyDeps> = {}): RemedyDeps => ({
    confirmTrust: vi.fn(async () => true),
    askSecret: vi.fn(async (_m: string, save: boolean) => ({ secret: "pw", save })),
    trustHost: vi.fn(async () => null),
    setSecret: vi.fn(async () => undefined),
    targets: () => [box],
    sshConfigs: () => [],
    ...over,
  });
  const err = (message: string) => new IpcError({ kind: "permissionDenied", message });

  it("trust the host, then ask for the password, retrying after each", async () => {
    const d = deps();
    const start = vi
      .fn()
      .mockRejectedValueOnce(err("Unknown SSH host key for box:22"))
      .mockRejectedValueOnce(err("SSH password required for me@box:22"))
      .mockResolvedValueOnce("started");
    await expect(startWithRemedies({ target: "box" }, start, d)).resolves.toBe("started");
    expect(d.trustHost).toHaveBeenCalledWith("ssh1");
    expect(d.setSecret).toHaveBeenCalledWith("ssh1", "pw", false);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it("retry each remedy once and give up when declined", async () => {
    const twice = vi.fn().mockRejectedValue(err("SSH password required for me@box:22"));
    await expect(startWithRemedies({ target: "box" }, twice, deps())).rejects.toThrow("SSH password required");
    expect(twice).toHaveBeenCalledTimes(2);

    const declined = deps({ confirmTrust: vi.fn(async () => false) });
    const start = vi.fn().mockRejectedValue(err("Unknown SSH host key for box:22"));
    await expect(startWithRemedies({ target: "box" }, start, declined)).rejects.toThrow("Unknown SSH host key");
    expect(declined.trustHost).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("leave local runs alone", async () => {
    const d = deps();
    const start = vi.fn().mockRejectedValue(err("Unknown SSH host key for box:22"));
    await expect(startWithRemedies({}, start, d)).rejects.toThrow();
    expect(d.confirmTrust).not.toHaveBeenCalled();
  });

  it("startRun trusts the host and retries runStart", async () => {
    ipc.runStart.mockResolvedValueOnce(fail("Unknown SSH host key for box:22 (ssh-ed25519 SHA256:x)", "protocol"));
    ipc.runStart.mockResolvedValueOnce(fail("SSH password required for me@box:22"));
    ipc.runStart.mockResolvedValueOnce(ok);
    const session = await startRun(cfg("app", { target: "box" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ipc.sshTrustHost).toHaveBeenCalledWith("ssh1");
    // The SSH configuration saves secrets: the prompt starts with Save checked.
    expect(promptSecret).toHaveBeenCalledWith("SSH password required for me@box:22", true);
    expect(ipc.sshSetSecret).toHaveBeenCalledWith("ssh1", "pw", true);
    expect(ipc.runStart).toHaveBeenCalledTimes(3);
    expect((ipc.runStart.mock.calls[2]![0] as RunConfig).target).toBe("box");
    expect(session?.status).toBe("running");
  });

  it("startRun reports the error when the remedy is declined", async () => {
    confirm.mockResolvedValue(false);
    ipc.runStart.mockResolvedValue(fail("Unknown SSH host key for box:22", "protocol"));
    const session = await startRun(cfg("app", { target: "box" }));
    expect(ipc.runStart).toHaveBeenCalledTimes(1);
    expect(session?.status).toBe("failed");
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Error running 'app @ Build box'" }));
  });
});
