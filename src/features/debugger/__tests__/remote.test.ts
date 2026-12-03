import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { registerRunConfigType } from "@/workbench/contributions";

const invoked: Array<[string, unknown[]]> = [];
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
  return {
    ...real,
    commands: {
      ...real.commands,
      javaDebugAdapter: () => ok("java-debug"),
      javaDebugServer: (...a: unknown[]) => {
        invoked.push(["javaDebugServer", a]);
        return ok(41234);
      },
    },
  };
});

const { javaAttachConfig } = await import("../java");
const remote = await import("../remote");
const { missingParams, newConfigOfType, isDebugOnly, terminalApplies, withParams } =
  await import("@/features/run/types");
const { validateConfig } = await import("@/features/run/configs");

const {
  REMOTE_TYPES,
  remoteJvmType,
  goRemoteType,
  pythonRemoteType,
  nodeRemoteType,
  phpRemoteType,
  jdwpAgentArgs,
  xdebugCommand,
  isTargetAttach,
  targetAttachConfig,
  remoteAttachConfig,
  remoteJvmTarget,
  remoteWaitingNote,
} = remote;

function configOf(type: (typeof REMOTE_TYPES)[number], params: Record<string, string> = {}): RunConfig {
  const c = newConfigOfType(type, []);
  return withParams({ ...c, name: "Remote" }, { ...c.params, ...params }, type);
}

let disposers: Array<() => void> = [];
beforeEach(() => {
  invoked.length = 0;
  disposers = REMOTE_TYPES.map(registerRunConfigType);
});
afterEach(() => disposers.forEach((d) => d()));

describe("remote debug configuration types", () => {
  it.each(REMOTE_TYPES.map((t) => [t.id, t] as const))(
    "%s is debug-only, launches nothing and is valid by default",
    (_, type) => {
      const c = configOf(type);
      expect(type.debugOnly).toBe(true);
      expect(isDebugOnly(c)).toBe(true);
      expect(c.debugAdapter).toBe(type.debugAdapter);
      expect(c.command).toBe("");
      expect(terminalApplies(c, type)).toBe(false);
      expect(validateConfig(c, [c])).toEqual({});
      expect(missingParams(c, type)).toEqual({});
    },
  );

  it.each(REMOTE_TYPES.map((t) => [t.id, t] as const))("%s rejects a bad port and an empty host", (_, type) => {
    expect(missingParams(configOf(type, { port: "70000" }), type)).toEqual({
      port: "Port must be a number from 1 to 65535",
    });
    expect(missingParams(configOf(type, { port: "abc" }), type).port).toBeDefined();
    // PHP Remote Debug has no host: php-debug listens itself, Xdebug connects to it.
    const host = type.fields.find((f) => f.key === "host");
    if (host) expect(missingParams(configOf(type, { host: "" }), type)).toEqual({ host: `${host.label} is required` });
  });

  it("Remote JVM Debug defaults to attaching to localhost:5005", () => {
    expect(configOf(remoteJvmType).params).toEqual({ mode: "attach", host: "localhost", port: "5005", jdk: "9" });
  });
});

describe("Remote JVM Debug: command line arguments for remote JVM", () => {
  it.each([
    [{ jdk: "9" }, "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005"],
    [{ jdk: "5" }, "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5005"],
    [{ jdk: "1.4" }, "-Xdebug -Xrunjdwp:transport=dt_socket,server=y,suspend=n,address=5005"],
    [{ jdk: "9", port: "8000" }, "-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:8000"],
    [
      { mode: "listen", host: "dev-box", port: "5005" },
      "-agentlib:jdwp=transport=dt_socket,server=n,address=dev-box:5005,suspend=y",
    ],
  ])("%j → %s", (params, expected) => {
    expect(jdwpAgentArgs({ ...remoteJvmType.defaults, ...params })).toBe(expected);
  });

  it("is shown as a read-only field that follows the form", () => {
    const field = remoteJvmType.fields.find((f) => f.key === "args")!;
    expect(field.control).toBe("output");
    expect(field.value!({ port: "6006", jdk: "5" })).toContain("address=6006");
  });
});

describe("remote attach requests", () => {
  it("Remote JVM Debug attaches java-debug to host:port with the module's sources", async () => {
    const c = configOf(remoteJvmType, { host: "10.0.0.5", port: "5006", module: "api" });
    const t = remoteJvmTarget(c);
    expect(t).toEqual({ mode: "attach", host: "10.0.0.5", port: 5006, module: "api" });
    const l = await javaAttachConfig({ name: c.name, module: t.module, hostName: t.host, port: t.port }, "/p");
    expect(invoked).toEqual([["javaDebugServer", ["api"]]]);
    expect(l.adapter).toBe("java-debug");
    expect(l.request).toBe("attach");
    expect(l.cwd).toBe("/p/api");
    expect(JSON.parse(l.extraJson!)).toMatchObject({ debugServer: 41234, hostName: "10.0.0.5", port: 5006 });
  });

  it("Remote JVM Debug in listen mode", () => {
    expect(remoteJvmTarget(configOf(remoteJvmType, { mode: "listen" })).mode).toBe("listen");
  });

  it("Go Remote connects to dlv --headless and maps the source root", () => {
    const l = remoteAttachConfig(configOf(goRemoteType, { host: "build", remoteRoot: "/go/src/app" }), "/p")!;
    expect(l).toMatchObject({ adapter: "delve", request: "attach", cwd: "/p" });
    expect(JSON.parse(l.extraJson!)).toEqual({
      debugServer: "build:2345",
      mode: "remote",
      substitutePath: [{ from: "/p", to: "/go/src/app" }],
    });
    const plain = JSON.parse(remoteAttachConfig(configOf(goRemoteType), "/p")!.extraJson!);
    expect(plain).toEqual({ debugServer: "localhost:2345", mode: "remote" });
  });

  it("a Python program in a container: the project root maps onto its folder there", () => {
    const target = { name: "app", adapter: "debugpy" as const, hostName: "127.0.0.1", port: 41234, remoteRoot: "/app" };
    expect(isTargetAttach({ ...target, process: 3 })).toBe(true);
    expect(isTargetAttach({ name: "app", module: "", hostName: "h", port: 5005 })).toBe(false);
    const l = targetAttachConfig(target, "/p");
    expect(l).toMatchObject({ name: "app", adapter: "debugpy", request: "attach", cwd: "/p" });
    expect(JSON.parse(l.extraJson!)).toMatchObject({
      debugServer: "127.0.0.1:41234",
      pathMappings: [{ localRoot: "/p", remoteRoot: "/app" }],
    });
  });

  it("a Node.js program on a run target: js-debug attaches to its inspector like Attach to Node.js", () => {
    const target = {
      name: "app",
      adapter: "js-debug" as const,
      hostName: "127.0.0.1",
      port: 41234,
      remoteRoot: "/app",
    };
    expect(isTargetAttach(target)).toBe(true);
    const l = targetAttachConfig(target, "/p");
    expect(l).toMatchObject({ name: "app", adapter: "js-debug", request: "attach", cwd: "/p" });
    expect(JSON.parse(l.extraJson!)).toMatchObject({
      type: "pwa-node",
      address: "127.0.0.1",
      port: 41234,
      localRoot: "/p",
      remoteRoot: "/app",
      continueOnAttach: true,
    });
  });

  it("Python remote connects to debugpy --listen with pathMappings", () => {
    const l = remoteAttachConfig(
      configOf(pythonRemoteType, { host: "::1", localRoot: "svc", remoteRoot: "/app" }),
      "/p",
    )!;
    expect(l.adapter).toBe("debugpy");
    expect(JSON.parse(l.extraJson!)).toMatchObject({
      debugServer: "[::1]:5678",
      pathMappings: [{ localRoot: "/p/svc", remoteRoot: "/app" }],
    });
  });

  it("Python Debug Server listens on loopback for a local program, everywhere for another machine", () => {
    const listen = (params: Record<string, string>) =>
      JSON.parse(remoteAttachConfig(configOf(remote.pythonDebugServerType, params), "/p")!.extraJson!);
    const l = remoteAttachConfig(configOf(remote.pythonDebugServerType), "/p")!;
    expect(l).toMatchObject({ adapter: "debugpy", request: "attach", cwd: "/p" });
    expect(JSON.parse(l.extraJson!)).toEqual({
      listen: { host: "127.0.0.1", port: 5678 },
      redirectOutput: true,
      justMyCode: expect.any(Boolean),
    });
    // Every loopback form stays on loopback; IPv6 loopback on 127.0.0.1, which every debugpy listens on.
    expect(listen({ host: "::1", port: "5679" }).listen).toEqual({ host: "127.0.0.1", port: 5679 });
    for (const host of ["[::1]", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "LOCALHOST"])
      expect(listen({ host }).listen.host, host).toBe("127.0.0.1");
    expect(listen({ host: "127.0.0.2" }).listen.host).toBe("127.0.0.2");
    expect(listen({ host: "127.1" }).listen.host).toBe("127.0.0.1");
    expect(listen({ host: "fd00::5" }).listen.host).toBe("::");
    expect(listen({ host: "a b" }).listen.host).toBe("a b");
    expect(listen({ host: "host.docker.internal", remoteRoot: "/app" })).toMatchObject({
      listen: { host: "0.0.0.0", port: 5678 },
      pathMappings: [{ localRoot: "/p", remoteRoot: "/app" }],
    });
  });

  it("Python Debug Server shows the line the program connects with", () => {
    const field = remote.pythonDebugServerType.fields.find((f) => f.key === "hint")!;
    expect(field.control).toBe("output");
    expect(field.value!({ host: "host.docker.internal", port: "5679" })).toBe(
      'import debugpy; debugpy.connect(("host.docker.internal", 5679)); debugpy.wait_for_client()',
    );
    expect(remote.debugpyConnectLine({ host: 'a"b' })).toContain('connect(("a\\"b", 5678))');
    // Python's connect takes an IPv6 address without brackets; IPv6 loopback connects where the IDE listens.
    expect(remote.debugpyConnectLine({ host: "[fd00::5]" })).toContain('connect(("fd00::5", 5678))');
    expect(remote.debugpyConnectLine({ host: "[::1]" })).toContain('connect(("127.0.0.1", 5678))');
    expect(remoteWaitingNote(configOf(remote.pythonDebugServerType, { host: "::1" }), false, true)).toContain(
      "connection on 127.0.0.1:5678…",
    );
  });

  it("Python Debug Server says it waits for a connection until the program connects, and listens again", () => {
    const rc = configOf(remote.pythonDebugServerType, { port: "5679" });
    expect(remoteWaitingNote(rc, false, true)).toBe(
      "Waiting for process connection on localhost:5679…\n" +
        'Add to the program: import debugpy; debugpy.connect(("localhost", 5679)); debugpy.wait_for_client()',
    );
    expect(remoteWaitingNote(rc)).toBeNull();
    expect(remote.listensAgain(rc)).toBe(true);
    expect(REMOTE_TYPES.filter((t) => remote.listensAgain(configOf(t)))).toEqual([remote.pythonDebugServerType]);
  });

  it("Attach to Godot connects to the editor's debug adapter for the project", () => {
    const l = remoteAttachConfig(configOf(remote.godotAttachType), "/p/game")!;
    expect(l).toMatchObject({ adapter: "godot", request: "attach", cwd: "/p/game" });
    expect(JSON.parse(l.extraJson!)).toEqual({ debugServer: "localhost:6006", project: "/p/game" });
    const custom = remoteAttachConfig(configOf(remote.godotAttachType, { port: "6010" }), "/p")!;
    expect(JSON.parse(custom.extraJson!).debugServer).toBe("localhost:6010");
  });

  it("Attach to Node.js attaches js-debug to the inspector with local/remote roots", () => {
    const l = remoteAttachConfig(configOf(nodeRemoteType, { host: "web", remoteRoot: "/usr/src/app" }), "/p")!;
    expect(l.adapter).toBe("js-debug");
    expect(JSON.parse(l.extraJson!)).toMatchObject({
      type: "pwa-node",
      address: "web",
      port: 9229,
      localRoot: "/p",
      remoteRoot: "/usr/src/app",
      autoAttachChildProcesses: false,
    });
    // Without a remote root the program may be local, and its child processes are followed.
    const local = JSON.parse(remoteAttachConfig(configOf(nodeRemoteType), "/p")!.extraJson!);
    expect(local).not.toHaveProperty("autoAttachChildProcesses");
  });

  it("Attach to Node.js reconnects automatically only when the option is on", () => {
    const attach = (params: Record<string, string> = {}) =>
      JSON.parse(remoteAttachConfig(configOf(nodeRemoteType, params), "/p")!.extraJson!);
    expect(attach()).not.toHaveProperty("restart");
    expect(attach({ restart: "true" })).toMatchObject({ restart: true, port: 9229 });
    expect(nodeRemoteType.fields.find((f) => f.key === "restart")!.control).toBe("checkbox");
    const hint = nodeRemoteType.fields.find((f) => f.key === "hint")!;
    expect(hint.value!({ restart: "true", port: "9230" })).toBe("nodemon --inspect=0.0.0.0:9230 app.js");
  });

  it("PHP Remote Debug defaults to port 9003 and shows the xdebug command line", () => {
    expect(configOf(phpRemoteType).params).toEqual({ port: "9003" });
    const field = phpRemoteType.fields.find((f) => f.key === "hint")!;
    expect(field.control).toBe("output");
    expect(field.value!({ port: "9004" })).toContain("-dxdebug.client_port=9004");
    expect(xdebugCommand({})).toBe(
      "php -dxdebug.mode=debug -dxdebug.start_with_request=yes -dxdebug.client_port=9003 script.php",
    );
  });

  it("PHP Remote Debug launches php-debug without a program and maps the roots", () => {
    const l = remoteAttachConfig(configOf(phpRemoteType, { localRoot: ".", remoteRoot: "/var/www/html" }), "/p")!;
    expect(l).toMatchObject({ adapter: "php-debug", request: "launch", cwd: "/p" });
    expect(l.program).toBeNull();
    expect(JSON.parse(l.extraJson!)).toEqual({ port: 9003, pathMappings: { "/var/www/html": "/p" } });
    const plain = JSON.parse(remoteAttachConfig(configOf(phpRemoteType), "/p")!.extraJson!);
    expect(plain).toEqual({ port: 9003 });
  });

  it.each([
    [{ remoteRoot: "/app", localRoot: "web" }, { "/app": "/p/web" }],
    [{ remoteRoot: "/app", localRoot: "/srv/site" }, { "/app": "/srv/site" }],
  ])("PHP Remote Debug maps the server path %j to the local root", (params, pathMappings) => {
    const l = remoteAttachConfig(configOf(phpRemoteType, params), "/p")!;
    expect(JSON.parse(l.extraJson!)).toEqual({ port: 9003, pathMappings });
    expect(l).toMatchObject({ args: [], env: {} });
  });

  it("PHP Remote Debug keeps its form when Port, its only value, is cleared", () => {
    const cleared = withParams(configOf(phpRemoteType), {}, phpRemoteType);
    expect(missingParams(cleared, phpRemoteType)).toEqual({ port: "Port is required" });
  });

  it("PHP Remote Debug says which port it waits on; the attaching types don't", () => {
    expect(remoteWaitingNote(configOf(phpRemoteType, { port: "9010" }))).toBe("Listening for Xdebug on port 9010");
    for (const t of REMOTE_TYPES.filter((x) => x !== phpRemoteType)) expect(remoteWaitingNote(configOf(t))).toBeNull();
  });

  it("Attach to Node.js with Reconnect automatically says it waits once its process has ended", () => {
    const rc = configOf(nodeRemoteType, { restart: "true", port: "9230" });
    expect(remoteWaitingNote(rc, true)).toBe("Waiting to reconnect to Node.js on localhost:9230");
    // The first attach (or one that never connects) isn't a reconnect.
    expect(remoteWaitingNote(rc)).toBeNull();
    expect(remoteWaitingNote(configOf(nodeRemoteType), true)).toBeNull();
  });

  it("start-the-remote-side hints follow the port", () => {
    expect(remote.delveServerCommand({ port: "4000" })).toBe(
      "dlv debug --headless --listen=:4000 --api-version=2 --accept-multiclient",
    );
    expect(remote.debugpyServerCommand({ port: "5679" })).toContain("--listen 0.0.0.0:5679");
    expect(remote.nodeInspectCommand({})).toBe("node --inspect=0.0.0.0:9229 app.js");
  });
});
