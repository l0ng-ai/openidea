import { describe, expect, it, vi } from "vitest";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { IpcError, type LaunchConfig } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import { startFailureMessage } from "../startFailure";
import { startSession, useDebug } from "../state";

const ipc = vi.hoisted(() => ({ debugStart: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});

const PORT_IN_USE =
  "Port 9003 is already in use: another IDE or debug session may be listening on it. Stop it or choose another port.";

describe("debug start failures", () => {
  it.each([
    "launch failed: listen EADDRINUSE: address already in use :::9003",
    "launch failed: listen EADDRINUSE: address already in use 127.0.0.1:9003",
  ])("names the port another listener holds: %s", (message) => {
    expect(startFailureMessage(new IpcError({ kind: "invalidInput", message }))).toBe(PORT_IN_USE);
  });

  it("translates the missing Ruby debug gem instruction", async () => {
    const message =
      'the bundle of /app with spaces/Gemfile has no `debug` gem. Add `gem "debug"` to the Gemfile and run `bundle install`';
    try {
      await setLocale("en");
      expect(startFailureMessage(new Error(message))).toBe(message);
      await setLocale("zh");
      expect(startFailureMessage(new Error(message))).toBe(
        '/app with spaces/Gemfile 的 bundle 中没有 `debug` gem。请在 Gemfile 中添加 `gem "debug"`，然后运行 `bundle install`',
      );
    } finally {
      _resetI18nForTests();
    }
  });

  it("keeps other failures as they are", () => {
    expect(startFailureMessage(new Error("launch failed: Attach requests are not supported"))).toBe(
      "launch failed: Attach requests are not supported",
    );
    expect(startFailureMessage("debug adapter exited")).toBe("debug adapter exited");
  });

  it("are what the notification of a failed start says", async () => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    useDebug.setState({ sessions: {}, active: null, console: {} });
    const message = "launch failed: listen EADDRINUSE: address already in use :::9003";
    ipc.debugStart.mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message, data: null } });
    const listen: LaunchConfig = {
      name: "Listen for Xdebug",
      adapter: "php-debug",
      request: "launch",
      program: null,
      args: [],
      cwd: "/p",
      env: {},
      extraJson: JSON.stringify({ port: 9003 }),
    };
    expect(await startSession(listen)).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Cannot start debugger for Listen for Xdebug", body: PORT_IN_USE }),
    );
  });

  const go: LaunchConfig = {
    name: "api: go run .",
    adapter: "delve",
    request: "launch",
    program: "/p/api",
    args: [],
    cwd: "/p/api",
    env: {},
    extraJson: JSON.stringify({ mode: "debug" }),
  };

  it.each([
    ["go.mod requires Go 1.25.1, but the selected SDK is Go 1.24.0", { type: "tool", tool: "go", missing: false }],
    ["launch failed: Go version go1.18.1 is too old for this version of Delve (minimum supported version 1.21)", null],
  ])("offers Go settings and keeps both versions in %s", async (message, data) => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    useDebug.setState({ sessions: {}, active: null, console: {} });
    ipc.debugStart.mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message, data } });
    expect(await startSession(go)).toBeNull();
    expect(notify.mock.calls[0]![0]).toMatchObject({ body: message, actions: [{ label: "Go Settings…" }] });
  });

  it.each([
    ["attach", "Go version go1.18.1 is too old for this version of Delve (minimum supported version 1.21)"],
    ["launch", "launch failed: cannot find the program"],
  ])("keeps Go settings out of unrelated %s errors", async (request, message) => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    useDebug.setState({ sessions: {}, active: null, console: {} });
    ipc.debugStart.mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message, data: null } });
    expect(await startSession({ ...go, request })).toBeNull();
    expect(notify.mock.calls[0]![0].actions).toBeUndefined();
  });

  it("offers to reinstall a Delve that is too old for the Go toolchain", async () => {
    const notify = vi.fn();
    provideNotificationService({ notify });
    useDebug.setState({ sessions: {}, active: null, console: {} });
    const message =
      "launch failed: Failed to launch /p/api: Version of Delve is too old for Go version go1.27.0 " +
      "(maximum supported version 1.26, suppress this error with --check-go-version=false)";
    ipc.debugStart.mockResolvedValueOnce({ status: "error", error: { kind: "invalidInput", message, data: null } });
    expect(await startSession(go)).toBeNull();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Delve is too old for Go 1.27.0",
        body: `${message}. Reinstalling Delve runs go install github.com/go-delve/delve/cmd/dlv@latest.`,
        actions: [
          expect.objectContaining({ label: "Reinstall and Debug" }),
          expect.objectContaining({ label: "Go Settings…" }),
        ],
      }),
    );
  });
});
