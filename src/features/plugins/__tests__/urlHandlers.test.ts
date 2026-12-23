import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo } from "@/bindings";
import { clearContext, setContext } from "@/platform/context";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";
import { usePlugins } from "../store";
import { projectUrlHandler, type UrlHandlerDecl } from "../urlHandlers";

const openUrl = vi.fn(async (_url: string) => {});
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true };
});
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { URL_HANDLER_TIMEOUT_MS, openExternalUrl } from "@/platform/openUrl";

const project = (decl: UrlHandlerDecl, pluginId = "acme.slack") =>
  projectUrlHandler({
    pluginId,
    point: "urlHandlers",
    key: `${decl.command}:${decl.hosts.join(",")}`,
    decl,
  });

const seedPlugin = (
  hosts: Array<{ host: string; granted: boolean }>,
  { id = "acme.slack", enabled = true }: { id?: string; enabled?: boolean } = {},
) => {
  usePlugins.setState({
    plugins: [
      {
        id,
        enabled,
        capabilities: hosts.map(({ host, granted }) => ({
          id: `url.handle:${host}`,
          risk: "medium",
          description: `Open ${host} links you click inside the IDE instead of the browser`,
          optional: true,
          granted,
        })),
      } as unknown as PluginInfo,
    ],
  });
};

describe("plugin urlHandlers projection", () => {
  beforeEach(() => {
    openUrl.mockClear();
    clearContext("plugin.acme.slack.ready");
    usePlugins.setState({ plugins: [] });
  });

  afterEach(() => {
    setPluginsBackend(null);
    clearContext("plugin.acme.slack.ready");
    usePlugins.setState({ plugins: [] });
  });

  it("requires a granted url.handle:<host> capability and stops once revoked or disposed", async () => {
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    seedPlugin([
      { host: "slack.com", granted: false },
      { host: "*.slack.com", granted: true },
    ]);
    const dispose = project({
      hosts: ["slack.com", "*.slack.com"],
      pathPrefixes: ["/archives/", "/docs/"],
      command: "open-url",
    });

    // Granted wildcard host routes opted-in content clicks to the plugin command.
    await openExternalUrl("https://acme.slack.com/archives/C01/p1700000000000100", { allowHandlers: true });
    expect(runCommand).toHaveBeenCalledWith(
      "acme.slack",
      "open-url",
      "https://acme.slack.com/archives/C01/p1700000000000100",
      null,
      [],
      undefined,
      undefined,
      expect.any(AbortSignal),
    );
    expect(openUrl).not.toHaveBeenCalled();

    // Ungranted apex host (`slack.com`) is NOT intercepted and opens in the browser.
    await openExternalUrl("https://slack.com/docs/E01/F01", { allowHandlers: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://slack.com/docs/E01/F01");
    openUrl.mockClear();

    // Default openExternalUrl (sign-in / system links) never calls the plugin even when granted.
    await openExternalUrl("https://acme.slack.com/archives/C01/p1700000000000100");
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/archives/C01/p1700000000000100");
    openUrl.mockClear();

    // Revoking `url.handle:*.slack.com` in Settings stops interception immediately.
    seedPlugin([{ host: "*.slack.com", granted: false }]);
    await openExternalUrl("https://acme.slack.com/docs/E01/F01", { allowHandlers: true });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01");
    openUrl.mockClear();

    // Disposing (e.g. plugin disabled or uninstalled) restores browser handling immediately.
    seedPlugin([{ host: "*.slack.com", granted: true }]);
    dispose();
    await openExternalUrl("https://acme.slack.com/docs/E01/F01", { allowHandlers: true });
    expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01");
  });

  it("falls back to the browser when the plugin returns unhandled, fails, times out, or when is false", async () => {
    const runCommand = vi
      .fn<(...args: unknown[]) => Promise<string | null>>()
      .mockResolvedValueOnce("unhandled")
      .mockRejectedValueOnce(new Error("plugin error"));
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    seedPlugin([{ host: "*.slack.com", granted: true }]);

    const dispose = project({
      hosts: ["*.slack.com"],
      pathPrefixes: ["/archives/", "/docs/"],
      command: "open-url",
      when: "plugin.acme.slack.ready",
    });
    try {
      // `when` is false -> handler skipped, browser opens directly.
      await openExternalUrl("https://acme.slack.com/docs/E01/F01", { allowHandlers: true });
      expect(runCommand).not.toHaveBeenCalled();
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01");
      openUrl.mockClear();

      setContext("plugin.acme.slack.ready", true);

      // Plugin declines with "unhandled" -> falls back to browser.
      await openExternalUrl("https://acme.slack.com/docs/E01/F02", { allowHandlers: true });
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F02");
      openUrl.mockClear();

      // Plugin throws -> falls back to browser without crashing.
      await openExternalUrl("https://acme.slack.com/archives/C01", { allowHandlers: true });
      expect(runCommand).toHaveBeenCalledTimes(2);
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/archives/C01");
      openUrl.mockClear();

      // Wait for the background `refreshPlugins()` triggered by the thrown command, then re-seed the granted host.
      await Promise.resolve();
      seedPlugin([{ host: "*.slack.com", granted: true }]);

      // Hanging plugin command is aborted on timeout and falls back to browser.
      vi.useFakeTimers();
      let signalPassed: AbortSignal | undefined;
      runCommand.mockImplementationOnce(
        (_p, _c, _a, _e, _paths, _scope, _chain, signal) =>
          new Promise<string | null>(() => {
            signalPassed = signal as AbortSignal | undefined;
          }),
      );
      const pending = openExternalUrl("https://acme.slack.com/docs/E01/F99", { allowHandlers: true });
      await vi.advanceTimersByTimeAsync(URL_HANDLER_TIMEOUT_MS);
      await pending;
      expect(signalPassed?.aborted).toBe(true);
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F99");
      vi.useRealTimers();
    } finally {
      dispose();
    }
  });

  it("bypasses URL handlers when a plugin itself requests host::open_url", async () => {
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    seedPlugin([{ host: "*.slack.com", granted: true }]);
    const dispose = project({
      hosts: ["*.slack.com"],
      pathPrefixes: ["/docs/"],
      command: "open-url",
    });
    try {
      handleRuntimeEvent({ type: "openUrl", pluginId: "acme.slack", url: "https://acme.slack.com/docs/E01/F01" });
      await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01"));
      expect(runCommand).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});
