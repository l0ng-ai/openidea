import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearContext, setContext } from "@/platform/context";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { handleRuntimeEvent } from "../runtimeUi";
import { projectUrlHandler, type UrlHandlerDecl } from "../urlHandlers";

const openUrl = vi.fn(async (_url: string) => {});
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true };
});
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

import { openExternalUrl } from "@/platform/openUrl";

const project = (decl: UrlHandlerDecl, pluginId = "acme.slack") =>
  projectUrlHandler({
    pluginId,
    point: "urlHandlers",
    key: `${decl.command}:${decl.hosts.join(",")}`,
    decl,
  });

describe("plugin urlHandlers projection", () => {
  beforeEach(() => {
    openUrl.mockClear();
    clearContext("plugin.acme.slack.ready");
  });

  afterEach(() => {
    setPluginsBackend(null);
    clearContext("plugin.acme.slack.ready");
  });

  it("routes matching URLs to the plugin command while projected and stops once disposed", async () => {
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
    const dispose = project({
      hosts: ["slack.com", "*.slack.com"],
      pathPrefixes: ["/archives/", "/docs/"],
      command: "open-url",
    });

    await openExternalUrl("https://acme.slack.com/archives/C01/p1700000000000100");
    expect(runCommand).toHaveBeenCalledWith(
      "acme.slack",
      "open-url",
      "https://acme.slack.com/archives/C01/p1700000000000100",
      null,
      [],
    );
    expect(openUrl).not.toHaveBeenCalled();

    // Disposing (e.g. plugin disabled or uninstalled) restores browser handling immediately.
    dispose();
    await openExternalUrl("https://acme.slack.com/docs/E01/F01");
    expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01");
  });

  it("falls back to the browser when the plugin returns unhandled, fails, or when is false", async () => {
    const runCommand = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("unhandled")
      .mockRejectedValueOnce(new Error("plugin error"));
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });

    const dispose = project({
      hosts: ["*.slack.com"],
      pathPrefixes: ["/archives/", "/docs/"],
      command: "open-url",
      when: "plugin.acme.slack.ready",
    });
    try {
      // `when` is false -> handler skipped, browser opens directly.
      await openExternalUrl("https://acme.slack.com/docs/E01/F01");
      expect(runCommand).not.toHaveBeenCalled();
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F01");
      openUrl.mockClear();

      setContext("plugin.acme.slack.ready", true);

      // Plugin declines with "unhandled" -> falls back to browser.
      await openExternalUrl("https://acme.slack.com/docs/E01/F02");
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/docs/E01/F02");
      openUrl.mockClear();

      // Plugin throws -> falls back to browser without crashing.
      await openExternalUrl("https://acme.slack.com/archives/C01");
      expect(runCommand).toHaveBeenCalledTimes(2);
      expect(openUrl).toHaveBeenCalledWith("https://acme.slack.com/archives/C01");
    } finally {
      dispose();
    }
  });

  it("bypasses URL handlers when a plugin itself requests host::open_url", async () => {
    const runCommand = vi.fn(async () => null);
    setPluginsBackend({ ...createMemoryPluginsBackend([]), runCommand });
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
