import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ipc from "@/platform/ipc";
import type { LaunchConfig, RunConfig } from "@/platform/ipc";
import { registerRunConfigType } from "@/workbench/contributions";
import { validateConfig } from "@/features/run/configs";
import { isDebugOnly, missingParams, newConfigOfType, terminalApplies, withParams } from "@/features/run/types";

const stateMock = vi.hoisted(() => ({
  launch: null as LaunchConfig | null,
  startPreparedSession: vi.fn(
    async (
      _config: RunConfig,
      prepare: (signal: AbortSignal, report: (text: string) => void) => Promise<LaunchConfig>,
    ) => {
      stateMock.launch = await prepare(new AbortController().signal, () => {});
      return 77;
    },
  ),
  useDebug: {
    getState: () => ({ sessions: { 77: { status: "running" } } }),
    subscribe: vi.fn(() => () => {}),
  },
}));

vi.mock("../state", () => ({
  startPreparedSession: stateMock.startPreparedSession,
  useDebug: stateMock.useDebug,
}));

import {
  ATTACH_ANDROID_WEBVIEW,
  ATTACH_CDP,
  attachJsFields,
  attachTargetOf,
  cdpEndpointProblem,
} from "../attachJsModel";
import { attachJsLaunchConfig, attachJsType, filterJsTargets, isAttachJsConfig, startAttachJs } from "../attachJs";

function configOf(params: Record<string, string> = {}): RunConfig {
  const c = newConfigOfType(attachJsType, []);
  return withParams({ ...c, name: "Attach" }, { ...c.params, ...params }, attachJsType);
}

let dispose = () => {};
beforeEach(() => {
  dispose = registerRunConfigType(attachJsType);
  stateMock.launch = null;
  stateMock.startPreparedSession.mockClear();
});
afterEach(() => {
  dispose();
  vi.restoreAllMocks();
});

describe("Attach JavaScript Debugger configuration", () => {
  it("is debug-only, attaches without launching and is valid by default", () => {
    const c = configOf();
    expect(isAttachJsConfig(c)).toBe(true);
    expect(isDebugOnly(c)).toBe(true);
    expect(c.debugAdapter).toBe("js-debug");
    expect(c.command).toBe("");
    expect(terminalApplies(c, attachJsType)).toBe(false);
    expect(validateConfig(c, [c])).toEqual({});
    expect(missingParams(c, attachJsType)).toEqual({});
    expect(attachJsFields.some((f) => f.key === "endpoint" && f.required)).toBe(true);
  });

  it("requires a CDP endpoint only for the CDP tab", () => {
    expect(missingParams(configOf({ target: ATTACH_CDP, endpoint: "" }), attachJsType).endpoint).toBeDefined();
    expect(missingParams(configOf({ target: ATTACH_ANDROID_WEBVIEW, endpoint: "" }), attachJsType)).toEqual({});
    expect(attachTargetOf({ target: ATTACH_ANDROID_WEBVIEW })).toBe(ATTACH_ANDROID_WEBVIEW);
    expect(attachTargetOf({})).toBe(ATTACH_CDP);
  });

  it("accepts host:port, http(s) and ws(s) CDP endpoints", () => {
    for (const good of [
      "127.0.0.1:9222",
      "localhost:9222",
      "[::1]:9222",
      "http://localhost:9222",
      "https://debug.test:9443",
      "ws://127.0.0.1:9222/devtools/page/ABC",
      "wss://debug.test/devtools/page/ABC",
    ]) {
      expect(cdpEndpointProblem(good), good).toBeNull();
    }
    for (const bad of ["", "localhost", "ftp://localhost:9222", "localhost:0", "localhost:70000", "a b:9222"]) {
      expect(cdpEndpointProblem(bad), bad).not.toBeNull();
    }
  });

  it("filters pages by URL or title", () => {
    const pages = [
      { id: "1", title: "Shop", url: "https://shop.test/", kind: "page", webSocketDebuggerUrl: null },
      { id: "2", title: "Checkout", url: "https://shop.test/cart", kind: "page", webSocketDebuggerUrl: null },
      { id: "3", title: "Admin", url: "https://admin.test/", kind: "page", webSocketDebuggerUrl: null },
    ];
    expect(filterJsTargets(pages, "")).toEqual(pages);
    expect(filterJsTargets(pages, "CART").map((p) => p.id)).toEqual(["2"]);
    expect(filterJsTargets(pages, "admin").map((p) => p.id)).toEqual(["3"]);
    expect(filterJsTargets(pages, "missing")).toEqual([]);
  });

  it("builds a pwa-chrome attach launch for the selected page", () => {
    const launch = attachJsLaunchConfig(
      configOf({ webRoot: "./web" }),
      "/p/",
      "127.0.0.1",
      9333,
      "https://shop.test/cart",
    );
    expect(launch).toMatchObject({
      name: "Attach",
      adapter: "js-debug",
      request: "attach",
      program: null,
      cwd: "/p/",
    });
    expect(JSON.parse(launch.extraJson!)).toEqual({
      type: "pwa-chrome",
      address: "127.0.0.1",
      port: 9333,
      webRoot: "/p/web",
      skipFiles: ["**/node_modules/**"],
      targetSelection: "automatic",
      browserAttachLocation: "workspace",
      url: "https://shop.test/cart",
    });
  });

  it("attaches to the only page of a CDP endpoint", async () => {
    const spy = vi.spyOn(ipc.commands, "jsCdpTargets").mockResolvedValue({
      status: "ok",
      data: {
        address: "127.0.0.1",
        port: 9222,
        targets: [
          {
            id: "PAGE1",
            title: "Shop",
            url: "http://localhost:5173/",
            kind: "page",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/PAGE1",
          },
        ],
      },
    });
    await startAttachJs(configOf({ target: ATTACH_CDP, endpoint: "127.0.0.1:9222" }), "/p");
    expect(spy).toHaveBeenCalledWith("127.0.0.1:9222");
    expect(stateMock.launch?.adapter).toBe("js-debug");
    expect(stateMock.launch?.request).toBe("attach");
    expect(JSON.parse(stateMock.launch!.extraJson!)).toMatchObject({
      type: "pwa-chrome",
      address: "127.0.0.1",
      port: 9222,
      url: "http://localhost:5173/",
    });
  });
});
