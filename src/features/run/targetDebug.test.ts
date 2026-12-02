import { describe, expect, it } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { debugpyReady, inspectorPort, nodeDebugFolder, targetDebugLaunch } from "./targetDebug";

describe("debugging on run targets", () => {
  it("reads the port and the project folder from the bootstrap's line", () => {
    expect(
      debugpyReady("debugpy is waiting for the debugger on port 41234, project folder /workspaces/my app\r"),
    ).toEqual({
      port: 41234,
      remoteRoot: "/workspaces/my app",
    });
    expect(debugpyReady("waiting for the debugger on port 41234")).toBeNull();
  });

  it("reads the project folder from the IDE's line and the port from Node's", () => {
    expect(nodeDebugFolder("Starting Node.js for the debugger, project folder /workspaces/my app\r")).toBe(
      "/workspaces/my app",
    );
    expect(nodeDebugFolder("debugpy is starting")).toBeNull();
    expect(inspectorPort("Debugger listening on ws://0.0.0.0:41234/9f1c2e3a-0000\r")).toBe(41234);
    expect(inspectorPort("Debugger listening on ws://[::1]:9229/abc")).toBe(9229);
    expect(inspectorPort("For help, see: https://nodejs.org/en/docs/inspector")).toBeNull();
  });

  it("asks the backend for a debug run, keeping the configuration's parameters", () => {
    const config = { id: "a", params: { module: "app" } } as unknown as RunConfig;
    expect(targetDebugLaunch(config).params).toEqual({ module: "app", targetDebug: "true" });
    expect(config.params).toEqual({ module: "app" });
  });
});
