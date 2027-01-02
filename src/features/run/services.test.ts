import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";
import type { MenuItem } from "@/ui";
import { shortcutLabel } from "@/platform/keymap";
import { pickServices } from "./serviceImport";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerActions } from "@/platform/actions";

const ipc = vi.hoisted(() => ({ runConfigs: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: ipc,
}));

import {
  addType,
  cleanupRemovedProject,
  addMenuCategories,
  categorizedTypes,
  runServiceProvider,
  registerRunServiceActions,
  readHidden,
  readTypes,
  removeType,
  runServiceItems,
  runningServiceCount,
  sessionDetail,
  sessionStatus,
} from "./services";
import { KIND_OPTIONS, categoryOf } from "./configs";
import { springBootStartupEvent, startedServer } from "@/platform/serverPort";
import {
  notifications,
  provideNotificationService,
  registerRunConfigType,
  registerRunExecutor,
  useDebugRunSessions,
  type DebugServiceSession,
} from "@/workbench/contributions";
import { useRun, type RunSession } from "./store";

const { startRun, stopServiceSessions, openUrl, showContextMenu } = vi.hoisted(() => ({
  startRun: vi.fn(),
  openUrl: vi.fn(),
  showContextMenu: vi.fn(),
  stopServiceSessions: vi.fn(),
}));
vi.mock("./store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./store")>()), startRun }));
vi.mock("./serviceSessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./serviceSessions")>()),
  stopServiceSessions,
}));

vi.mock("./serviceImport", () => ({ pickServices: vi.fn() }));
vi.mock("./navigate", () => ({ openUrl }));
vi.mock("@/ui", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/ui")>()), showContextMenu }));

let disposeActions: () => void;
beforeEach(() => {
  disposeActions = registerRunServiceActions();
  useDebugRunSessions.setState({ serviceSessions: [] });
  openUrl.mockReset();
  showContextMenu.mockReset();
});
afterEach(() => disposeActions());

const config = (id: string, kind: string): RunConfig => ({
  id,
  name: id,
  kind,
  command: kind,
  args: [],
  cwd: null,
  env: {},
  detected: true,
  isTest: false,
  debugAdapter: null,
});

const session = (
  id: string,
  c: RunConfig,
  status: RunSession["status"],
  startedAt: number,
  extra: Partial<RunSession> = {},
): RunSession => ({
  id,
  config: c,
  runId: null,
  status,
  exitCode: null,
  startedAt,
  endedAt: null,
  stdinClosed: false,
  ...extra,
});

describe("run configurations in Services", () => {
  const build = config("build", "cargo");
  const test = config("test", "cargo");
  const dev = config("dev", "npm");
  const scratch = config("context:file", "python");

  it.each(["spring-boot", "node", "python", "go", "cargo"])(
    "shows configured %s debug roots without a Run session",
    (kind) => {
      const c = config("debug-app", kind);
      const d: DebugServiceSession = {
        id: 1,
        config: c,
        status: "running",
        processId: null,
        startedAt: 2,
        stop: async () => {},
        rerun: null,
        show: () => {},
      };
      const build = (status: DebugServiceSession["status"]) => runServiceItems([c], [], [kind], {}, [{ ...d, status }]);
      expect(build("running")[0]?.children?.[0]).toMatchObject({
        key: "run:config:debug-app",
        detail: "Debugging",
        icon: "debug",
        dim: false,
      });
      expect(build("paused")[0]?.children?.[0]?.detail).toBe("Suspended");
      expect(build("terminated")[0]?.children?.[0]).toMatchObject({ detail: "Finished", dim: true });
    },
  );

  it("does not reuse an old Run port for a new direct debug launch or double-count an attachment", () => {
    const c = config("app", "spring-boot");
    const r = session("run", c, "finished", 1, { runId: 7, httpPort: 8080 });
    const d: DebugServiceSession = {
      id: 1,
      config: c,
      status: "running",
      processId: null,
      startedAt: 2,
      stop: async () => {},
      rerun: null,
      show: () => {},
    };
    const direct = runServiceItems([c], [r], ["spring-boot"], {}, [d]);
    expect(direct[0]?.detail).toBe("1 running");
    expect(direct[0]?.children?.[0]?.detail).toBe("Debugging");
    const attached = runServiceItems([c], [{ ...r, status: "running" }], ["spring-boot"], {}, [{ ...d, processId: 7 }]);
    expect(attached[0]?.detail).toBe("1 running");
    expect(attached[0]?.children).toHaveLength(1);
    expect(attached[0]?.children?.[0]?.detail).toBe(":8080/");
  });

  it("shows the app port of a direct debug session like for Run", () => {
    const c = config("app", "spring-boot");
    const d: DebugServiceSession = {
      id: 1,
      config: c,
      status: "running",
      processId: null,
      startedAt: 2,
      httpPort: 8080,
      stop: async () => {},
      rerun: null,
      show: () => {},
    };
    expect(runServiceItems([c], [], ["spring-boot"], {}, [d])[0]?.children?.[0]).toMatchObject({
      detail: ":8080/",
      icon: "debug",
      dim: false,
    });
    // A paused debugger still wins over the announced port.
    expect(runServiceItems([c], [], ["spring-boot"], {}, [{ ...d, status: "paused" }])[0]?.children?.[0]?.detail).toBe(
      "Suspended",
    );
  });

  it("applies display order to detected and saved configurations of every language", () => {
    const configs = [
      config("java-a", "spring-boot"),
      config("java-b", "spring-boot"),
      config("node-a", "npm"),
      { ...config("node-b", "npm"), detected: false },
      config("py-a", "python"),
      config("py-b", "python"),
    ];
    const items = runServiceItems(configs, [], ["spring-boot", "npm", "python"], {
      "spring-boot": ["java-b", "java-a"],
      npm: ["node-b", "node-a"],
      python: ["py-b", "py-a"],
    });
    expect(items.map((g) => g.children!.map((c) => c.label))).toEqual([
      ["java-b", "java-a"],
      ["node-b", "node-a"],
      ["py-b", "py-a"],
    ]);
    expect(configs.map((c) => c.id)).toEqual(["java-a", "java-b", "node-a", "node-b", "py-a", "py-b"]);
  });

  it.each(["tomcat", "application", "compound"])("orders %s configurations across workspace members", (kind) => {
    const first = { ...config("workspace:one:app", kind), cwd: "/workspace/one", module: "one" };
    const second = { ...config("workspace:two:app", kind), cwd: "/workspace/two", module: "two" };
    const fresh = config("workspace:two:new", kind);
    const configs = [first, second, fresh];
    const items = runServiceItems(configs, [], [kind], { [kind]: [second.id, first.id] });
    expect(items[0]!.children!.map((c) => c.key)).toEqual([second, first, fresh].map((c) => `run:config:${c.id}`));
    expect(configs).toEqual([first, second, fresh]);
  });

  it("groups configurations by their folders first, as Run/Debug Configurations does", () => {
    const kind = "spring-boot";
    const gateway = { ...config("gateway", kind), folder: "Infra" };
    const auth = { ...config("auth", kind), folder: "Infra" };
    const orders = { ...config("orders", kind), folder: "Business" };
    const loose = config("loose", kind);
    const sessions = [session("s1", auth, "running", 1)];
    const [group] = runServiceItems([loose, gateway, orders, auth], sessions, [kind], {
      [kind]: [auth.id, gateway.id],
    });
    expect(group!.children!.map((c) => c.key)).toEqual([
      "run:folder:spring-boot:Infra",
      "run:folder:spring-boot:Business",
      "run:config:loose",
    ]);
    expect(group!.children![0]).toMatchObject({ label: "Infra", icon: "folder", detail: "1 running" });
    expect(group!.children![0]!.children!.map((c) => c.key)).toEqual(["run:config:auth", "run:config:gateway"]);
    expect(group!.children![1]!.children!.map((c) => c.key)).toEqual(["run:config:orders"]);
    expect(group!.detail).toBe("1 running");
  });

  it("keeps stable service identity and session details after refresh and rename", () => {
    const renamed = { ...build, name: "Renamed build" };
    const items = runServiceItems(
      [renamed, test],
      [session("s1", renamed, "running", 1, { httpPort: 8080 })],
      ["cargo"],
      { cargo: ["test", "build"] },
    );
    expect(items[0]!.children!.map((c) => [c.key, c.label, c.detail])).toEqual([
      ["run:config:test", "test", undefined],
      ["run:config:build", "Renamed build", ":8080"],
    ]);
  });

  it("lists added types fully and keeps other types out", () => {
    const sessions = [
      session("s1", dev, "finished", 1),
      session("s2", dev, "running", 2),
      session("s3", scratch, "failed", 3, { exitCode: 2 }),
    ];
    const items = runServiceItems([build, test, dev], sessions, ["cargo"]);
    expect(items.map((i) => [i.key, i.label, i.detail])).toEqual([["run:type:cargo", "Cargo", undefined]]);
    expect(items[0]!.children!.map((c) => [c.key, c.detail, c.dim])).toEqual([
      ["run:config:build", undefined, true],
      ["run:config:test", undefined, true],
    ]);
    // The newest session of a configuration decides its state once its type is added.
    const npm = runServiceItems([dev], sessions, ["npm"]);
    expect(npm[0]!.children!.map((c) => [c.label, c.detail, c.dim, c.icon])).toEqual([
      ["dev", "Running", false, "run"],
    ]);
  });

  it("has no groups without added types or sessions", () => {
    expect(runServiceItems([build], [], [])).toEqual([]);
  });

  it("describes session states", () => {
    expect(sessionStatus(undefined)).toBeUndefined();
    expect(sessionStatus(session("a", build, "starting", 0))).toBe("Starting");
    expect(sessionStatus(session("a", build, "running", 0, { startupState: "starting" }))).toBe("Starting");
    expect(sessionStatus(session("a", build, "running", 0, { startupState: "ready" }))).toBe("Running");
    expect(sessionStatus(session("a", build, "running", 0, { startupState: "failed" }))).toBe("Failed");
    expect(sessionStatus(session("a", build, "failed", 0, { stopped: true }))).toBe("Stopped");
    expect(sessionStatus(session("a", build, "finished", 0, { exitCode: 1 }))).toBe("Failed (exit 1)");
    expect(sessionStatus(session("a", build, "finished", 0, { exitCode: 1, stopped: true }))).toBe("Stopped");
    expect(sessionStatus(session("a", build, "finished", 0))).toBe("Finished");
  });

  it("shows loading spinner while starting and error icon/status on startup or exit failure", () => {
    const app = config("spring:app", "spring-boot");
    // While starting (before readiness), show loading spinner instead of green run arrow.
    const starting = runServiceItems(
      [app],
      [session("s1", app, "running", 1, { startupState: "starting" })],
      ["spring-boot"],
    )[0]!.children![0]!;
    expect(starting).toMatchObject({ detail: "Starting", loading: true, dim: false });

    // Once ready, stop spinning and show the green run arrow (with port if known).
    const ready = runServiceItems(
      [app],
      [session("s1", app, "running", 1, { startupState: "ready", httpPort: 8080, httpPath: "/api" })],
      ["spring-boot"],
    )[0]!.children![0]!;
    expect(ready).toMatchObject({ icon: "run", detail: ":8080/api/", dim: false });
    expect(ready.loading).toBeUndefined();

    // Spring Boot startup failure while lingering non-daemon threads keep the JVM alive.
    const failedLive = runServiceItems(
      [app],
      [session("s1", app, "running", 1, { startupState: "failed", httpPort: 8080 })],
      ["spring-boot"],
    )[0]!.children![0]!;
    expect(failedLive).toMatchObject({ icon: "error", detail: "Failed", dim: false });
    expect(failedLive.loading).toBeUndefined();

    // Process exited with non-zero code (not stopped by user): red error icon + exit code.
    const failedExit = runServiceItems([app], [session("s1", app, "finished", 1, { exitCode: 1 })], ["spring-boot"])[0]!
      .children![0]!;
    expect(failedExit).toMatchObject({ icon: "error", detail: "Failed (exit 1)", dim: true });
    expect(failedExit.loading).toBeUndefined();

    // User-stopped process with non-zero exit code never shows the error icon.
    const stopped = runServiceItems(
      [app],
      [session("s1", app, "finished", 1, { exitCode: 143, stopped: true })],
      ["spring-boot"],
    )[0]!.children![0]!;
    expect(stopped).toMatchObject({ icon: "spring-boot", detail: "Stopped", dim: true });
  });

  it("shows loading spinner and error states for debug sessions in Services", () => {
    const app = config("spring:dbg", "spring-boot");
    const base: DebugServiceSession = {
      id: 1,
      config: app,
      status: "running",
      processId: null,
      startedAt: 2,
      stop: async () => {},
      rerun: null,
      show: () => {},
    };
    const starting = runServiceItems([app], [], ["spring-boot"], {}, [{ ...base, startupState: "starting" }])[0]!
      .children![0]!;
    expect(starting).toMatchObject({ detail: "Starting", loading: true, dim: false });

    const failedLive = runServiceItems([app], [], ["spring-boot"], {}, [{ ...base, startupState: "failed" }])[0]!
      .children![0]!;
    expect(failedLive).toMatchObject({ icon: "error", detail: "Failed", dim: false });
    expect(failedLive.loading).toBeUndefined();

    const failedTerminated = runServiceItems([app], [], ["spring-boot"], {}, [
      { ...base, status: "terminated", exitCode: 1 },
    ])[0]!.children![0]!;
    expect(failedTerminated).toMatchObject({ icon: "error", detail: "Failed (exit 1)", dim: true });

    const stoppedTerminated = runServiceItems([app], [], ["spring-boot"], {}, [
      { ...base, status: "terminated", exitCode: 1, stopped: true },
    ])[0]!.children![0]!;
    expect(stoppedTerminated).toMatchObject({ icon: "spring-boot", detail: "Stopped", dim: true });
  });

  it("shows nothing for a type that was never added", () => {
    const app = config("spring:app", "spring-boot");
    expect(runServiceItems([build, app], [], [])).toEqual([]);
    const items = runServiceItems([build, app], [], ["spring-boot"]);
    expect(items.map((i) => [i.key, i.label, i.expanded])).toEqual([["run:type:spring-boot", "Spring Boot", true]]);
    expect(items[0]!.children!.map((c) => [c.label, c.detail, c.dim])).toEqual([["spring:app", undefined, true]]);
    // An added type stays listed without configurations until it is removed again.
    expect(runServiceItems([build], [], ["spring-boot"])[0]!.children).toEqual([]);
  });

  it("shows same-named applications of several modules apart", () => {
    const app = (id: string, module: string): RunConfig => ({
      ...config(id, "spring-boot"),
      name: "Application",
      module,
    });
    const items = runServiceItems(
      [app("application:svc-a:com.acme.Application", "svc-a"), app("application:svc-b:com.acme.Application", "svc-b")],
      [],
      ["spring-boot"],
    );
    expect(items[0]!.children!.map((c) => c.label)).toEqual(["Application (svc-a)", "Application (svc-b)"]);
    const one = runServiceItems([app("application:api:com.acme.Application", "api")], [], ["spring-boot"]);
    expect(one[0]!.children!.map((c) => c.label)).toEqual(["Application"]);
  });

  it("shows the HTTP port of a running application instead of its state", () => {
    const app = config("spring:app", "spring-boot");
    const running = session("s1", app, "running", 1, { httpPort: 8080 });
    expect(sessionDetail(running)).toBe(":8080/");
    expect(sessionDetail({ ...running, httpPath: "/api" })).toBe(":8080/api/");
    expect(sessionDetail(session("s1", app, "running", 1))).toBe("Running");
    expect(sessionDetail(session("s1", app, "finished", 1, { httpPort: 8080, stopped: true }))).toBe("Stopped");
    expect(runServiceItems([app], [running], ["spring-boot"])[0]!.children![0]!.detail).toBe(":8080/");
  });
});

describe("types added to Services", () => {
  beforeEach(() => localStorage.clear());

  it("includes Spring Boot and Tomcat by default and respects the user's saved list", () => {
    expect(readTypes("/p")).toEqual(["spring-boot", "tomcat"]);
    localStorage.setItem("openidea.services.runTypes:/p", JSON.stringify(["npm"]));
    expect(readTypes("/p")).toEqual(["npm"]);
    localStorage.setItem("openidea.services.runTypes:/p", "[]");
    expect(readTypes("/p")).toEqual([]);
    expect(readTypes("/q")).toEqual(["spring-boot", "tomcat"]);
  });
});

describe("sessions of types not added", () => {
  const dev = config("dev", "npm");
  const scratch = config("context:file", "python");

  it("keeps the type out of Services", () => {
    expect(runServiceItems([dev], [session("s1", dev, "running", 1)], [])).toEqual([]);
  });

  it("drops a deleted configuration once its run has ended (#1497)", () => {
    const removed = (id: string) => id === "dev";
    const ended = runServiceItems([], [session("s1", dev, "finished", 1)], ["npm"], {}, [], removed);
    expect(ended[0]!.children).toEqual([]);
    const live = runServiceItems([], [session("s1", dev, "running", 1)], ["npm"], {}, [], removed);
    expect(live[0]!.children!.map((c) => [c.label, c.detail])).toEqual([["dev", "Running"]]);
    // Never a saved configuration (a build task, an external tool): its finished run stays.
    const adHoc = runServiceItems([], [session("s2", scratch, "finished", 1)], ["python"], {}, [], removed);
    expect(adHoc[0]!.children!.map((c) => c.key)).toEqual(["run:config:context:file"]);
  });
});

describe("embedded web server port", () => {
  const port = (line: string) => startedServer(line)?.port ?? null;

  it("reads the port from the started line", () => {
    expect(port("TomcatWebServer  : Tomcat started on port 8080 (http) with context path '/'")).toBe(8080);
    expect(port("Tomcat started on port(s): 8081 (http) with context path ''")).toBe(8081);
    expect(port("o.s.b.web.embedded.netty.NettyWebServer  : Netty started on port 9090")).toBe(9090);
    expect(port("Netty started on port(s): 9091")).toBe(9091);
    expect(port("Undertow started on port(s) 8082 (http)")).toBe(8082);
    expect(port("Jetty started on port 9083 (http/1.1) with context path '/'")).toBe(9083);
    expect(port("Tomcat initialized with port 8080 (http)")).toBeNull();
    expect(port("Started DemoApplication in 1.2 seconds")).toBeNull();
    expect(port("Tomcat started on port 99999")).toBeNull();
  });

  it("reads the context path the same line reports", () => {
    const started = (line: string) => startedServer(line)?.path;
    expect(started("Tomcat started on port 8080 (http) with context path '/api'")).toBe("/api");
    expect(started("Tomcat started on port 8080 (http) with context path '/api/'")).toBe("/api");
    expect(started("Tomcat started on port 8080 (http) with context path 'api'")).toBe("/api");
    expect(started("Tomcat started on port 8080 (http) with context path '/'")).toBe("");
    expect(started("Tomcat started on port(s): 8081 (http) with context path ''")).toBe("");
    expect(started("Netty started on port 9090")).toBe("");
    expect(startedServer("Tomcat started on port 99999")).toBeNull();
  });

  it("detects Spring Boot startup lifecycle transitions", () => {
    expect(springBootStartupEvent("Starting DemoApplication using Java 17 on host with PID 1234")).toBe("starting");
    expect(springBootStartupEvent("Starting DemoApplication on host with PID 1234")).toBe("starting");
    expect(springBootStartupEvent("Starting service [Tomcat]")).toBeNull();
    expect(springBootStartupEvent("Tomcat initialized with port(s): 8989 (http)")).toBeNull();
    expect(springBootStartupEvent("Started DemoApplication in 2.341 seconds (JVM running for 2.8)")).toBe("ready");
    expect(springBootStartupEvent("Tomcat started on port(s): 8080 (http) with context path '/app'")).toBe("ready");
    expect(springBootStartupEvent("o.s.boot.SpringApplication : Application run failed")).toBe("failed");
    expect(springBootStartupEvent("\x1b[31mAPPLICATION FAILED TO START\x1b[0m")).toBe("failed");
  });
});

describe("hidden configurations", () => {
  const a = config("a", "spring-boot");
  const b = config("b", "spring-boot");

  it("hides a configuration even while it runs", () => {
    const hidden = { "spring-boot": ["a"] };
    const stopped = runServiceItems([a, b], [], ["spring-boot"], {}, [], () => false, hidden);
    expect(stopped[0]!.children!.map((c) => c.key)).toEqual(["run:config:b"]);
    const running = runServiceItems(
      [a, b],
      [session("s1", a, "running", 1)],
      ["spring-boot"],
      {},
      [],
      () => false,
      hidden,
    );
    expect(running[0]!.children!.map((c) => c.key)).toEqual(["run:config:b"]);
  });

  it("keeps an added type's group whose configurations are all hidden", () => {
    const items = runServiceItems([a], [], ["spring-boot"], {}, [], () => false, { "spring-boot": ["a"] });
    expect(items).toHaveLength(1);
    expect(items[0]!.children).toEqual([]);
  });

  it("persists hidden ids per project", () => {
    localStorage.clear();
    expect(readHidden("/p")).toEqual({});
    localStorage.setItem("openidea.services.runHidden:/p", JSON.stringify({ "spring-boot": ["a"] }));
    expect(readHidden("/p")).toEqual({ "spring-boot": ["a"] });
    expect(readHidden("/q")).toEqual({});
    expect(readHidden(null)).toEqual({});
  });

  describe("Docker run configurations", () => {
    const compose = config("docker:compose:compose.yml", "docker-compose");
    const dockerfile = config("docker:dockerfile:Dockerfile", "docker-dockerfile");
    const image = config("docker:image:postgres", "docker-image");
    const all = [compose, dockerfile, image];
    const kinds = all.map((c) => c.kind);

    it("lists the configurations of each added Docker type", () => {
      const items = runServiceItems(
        all,
        [session("s1", compose, "running", 1), session("s2", dockerfile, "finished", 2)],
        kinds,
      );
      expect(items.map((i) => [i.key, i.children!.map((c) => c.key)])).toEqual(
        all.map((c) => [`run:type:${c.kind}`, [`run:config:${c.id}`]]),
      );
      // The state is the docker command's: a detached one is finished once the container started.
      expect(items.map((i) => i.children![0]!.detail)).toEqual(["Running", "Finished", undefined]);
    });

    it("adds no group when one runs without its type being added", () => {
      const sessions = all.map((c, i) => session(`s${i}`, c, "running", i));
      expect(runServiceItems(all, sessions, [])).toEqual([]);
      expect(runServiceItems(all, sessions, ["docker-image"]).map((i) => i.key)).toEqual(["run:type:docker-image"]);
    });
  });
});

describe("running service count (the Services badge)", () => {
  const dev = config("dev", "npm");
  const app = config("app", "spring-boot");
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root: "/badge" } as never });
    useRun.setState({ configs: [], sessions: [] });
    useDebugRunSessions.setState({ serviceSessions: [] });
    addType("npm");
  });
  afterEach(() => useProject.setState({ project: null }));

  it("counts one per listed running configuration", () => {
    expect(runningServiceCount()).toBeNull();
    useRun.setState({ configs: [dev], sessions: [session("s1", dev, "running", 1)] });
    expect(runningServiceCount()).toBe(1);
    // A second parallel instance of the same configuration is still one service.
    useRun.setState((s) => ({ sessions: [...s.sessions, session("s2", dev, "running", 2)] }));
    expect(runningServiceCount()).toBe(1);
    useRun.setState({ sessions: [session("s1", dev, "finished", 1)] });
    expect(runningServiceCount()).toBeNull();
  });

  it("counts a Docker run once, only while its type is added", () => {
    const compose = config("compose", "docker-compose");
    useRun.setState({ configs: [compose], sessions: [session("s1", compose, "running", 1)] });
    expect(runningServiceCount()).toBeNull();
    addType("docker-compose");
    expect(runningServiceCount()).toBe(1);
    // `docker compose up -d` returned: the containers are the Docker connection's.
    useRun.setState({ sessions: [session("s1", compose, "finished", 1)] });
    expect(runningServiceCount()).toBeNull();
    useRun.setState({ sessions: [session("s1", compose, "running", 1)] });
    removeType("docker-compose");
    expect(runningServiceCount()).toBeNull();
  });

  it("leaves out removed types, and counts a live debugger", () => {
    removeType("spring-boot");
    useRun.setState({
      configs: [dev, app],
      sessions: [session("s1", dev, "running", 1), session("s2", app, "running", 2)],
    });
    expect(runningServiceCount()).toBe(1);
    const debugged: DebugServiceSession = {
      id: 1,
      config: app,
      status: "running",
      processId: null,
      startedAt: 4,
      stop: async () => {},
      rerun: null,
      show: () => {},
    };
    // The removed type only counts after it is added back.
    useDebugRunSessions.setState({ serviceSessions: [debugged] });
    expect(runningServiceCount()).toBe(1);
    addType("spring-boot");
    expect(runningServiceCount()).toBe(2);
  });

  it("describes a configuration node to other features and offers its executors", () => {
    useRun.setState({ configs: [dev], sessions: [session("s1", dev, "running", 1)] });
    const node = { key: "run:config:dev", label: "dev", icon: "" };
    expect(runServiceProvider.context!(node)).toEqual({
      provider: "runConfigurations",
      id: "dev",
      kind: dev.kind,
      name: "dev",
      running: true,
      runConfigurationId: "dev",
    });
    expect(runServiceProvider.context!({ key: `run:type:${dev.kind}`, label: "", icon: "" })).toBeNull();
    const off = registerRunExecutor({
      id: "probe",
      label: (name) => `Probe '${name}'`,
      icon: "run",
      action: "probe.run",
      supports: (c) => c.id === "dev",
      prepare: async () => null,
    });
    const labels = runServiceProvider.menu!(node).flatMap((e) =>
      e.kind === "separator" || e.kind === "header" || e.kind === "action" ? [] : [e.label],
    );
    expect(labels).toContain("Probe 'dev'");
    off();
  });

  it("does not count a configuration removed from the window while it runs", () => {
    useRun.setState({ configs: [dev], sessions: [session("s1", dev, "running", 1)] });
    const node = { key: "run:config:dev", label: "dev", icon: "" };
    for (const entry of runServiceProvider.menu!(node)) {
      if (entry.kind === "separator" || entry.kind === "header" || entry.kind === "action") continue;
      if (entry.label === "Remove from Services") {
        entry.run!();
        break;
      }
    }
    expect(runningServiceCount()).toBeNull();
  });
});

describe("add service categories", () => {
  it("categorizes every built-in kind; update the table when adding kinds", () => {
    const expected: Record<string, string> = {
      npm: "JavaScript",
      node: "JavaScript",
      bun: "JavaScript",
      deno: "JavaScript",
      cargo: "Rust",
      rustc: "Rust",
      gradle: "Build Tools",
      maven: "Build Tools",
      cmake: "Build Tools",
      make: "Build Tools",
      just: "Build Tools",
      sbt: "Build Tools",
      go: "Go",
      python: "Python",
      pytest: "Python",
      unittest: "Python",
      doctest: "Python",
      phpunit: "Others",
      composer: "Others",
      cc: "C/C++",
      "cmake-application": "C/C++",
      shell: "Shell",
      program: "Shell",
      compound: "Others",
      application: "Java",
      "jar-application": "Java",
      "spring-boot": "Java",
      native: "Java",
      "java-file": "Java",
      kotlin: "Java",
      kotlinc: "Java",
      "scala-cli": "Java",
      ruby: "Others",
      php: "Others",
      perl: "Others",
      lua: "Others",
      r: "Others",
      swift: "Others",
      dart: "Others",
      elixir: "Others",
    };
    for (const { value } of KIND_OPTIONS) expect(categoryOf(value), value).toBe(expected[value]);
  });

  it("orders buckets: fixed order first, unlisted plugin categories after, Others last", () => {
    const dispose = registerRunConfigType({
      id: "fake-cloud",
      label: "Cloud Run",
      icon: "cloud",
      group: "Clouds",
      fields: [],
      commandLine: () => null,
    });
    const buckets = categorizedTypes(["ruby", "spring-boot", "npm", "fake-cloud", "gradle"]);
    expect(buckets.map((b) => b.category)).toEqual(["Java", "Build Tools", "JavaScript", "Clouds", "Others"]);
    dispose();
  });

  it("keeps a single-member category as its own bucket", () => {
    expect(categorizedTypes(["go", "ruby"])).toEqual([
      { category: "Go", kinds: ["go"] },
      { category: "Others", kinds: ["ruby"] },
    ]);
  });

  it("sorts each bucket's kinds by their label", () => {
    const buckets = categorizedTypes(["spring-boot", "application", "java-file", "native"]);
    expect(buckets[0]).toEqual({ category: "Java", kinds: ["application", "java-file", "native", "spring-boot"] });
  });

  it("groups nothing for an empty list", () => {
    expect(categorizedTypes([])).toEqual([]);
  });

  it("lists a category once in the Add Service menu when the project uses only some of its kinds", () => {
    const { project, rest } = addMenuCategories(["go", "maven", "gradle", "python"], ["go", "maven"]);
    expect(project.map((b) => b.category)).toEqual(["Build Tools", "Go"]);
    expect(project[0]!.kinds).toEqual(expect.arrayContaining(["maven", "gradle"]));
    expect(rest.map((b) => b.category)).toEqual(["Python"]);
  });
});

describe("open in browser", () => {
  const item = () => ({ key: "run:config:a", label: "a", icon: "" });
  const hasBrowser = () => !runServiceProvider.actions!(item()).find((a) => a.id === "open-browser")?.disabled;
  const browser = () => runServiceProvider.actions!(item()).find((a) => a.id === "open-browser")!;

  beforeEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], sessions: [] });
  });

  it("opens the context path the embedded web server announced (#7383)", async () => {
    const running = config("a", "spring-boot");
    useRun.setState({
      configs: [running],
      sessions: [session("s1", running, "running", 1, { httpPort: 8080, httpPath: "/api" })],
    });
    await browser().run();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:8080/api/");
  });

  it("opens the root URL when the server reports no context path", async () => {
    const running = config("a", "spring-boot");
    useRun.setState({
      configs: [running],
      sessions: [session("s1", running, "running", 1, { httpPort: 8080 })],
    });
    await browser().run();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:8080");
  });

  it("passes the configuration's chosen browser while keeping other configurations on default", async () => {
    const custom = { ...config("a", "spring-boot"), params: { browser: "chrome" } };
    const plain = config("b", "spring-boot");
    useRun.setState({
      configs: [custom, plain],
      sessions: [session("s1", custom, "running", 1, { httpPort: 8081 })],
    });
    await browser().run();
    expect(openUrl).toHaveBeenLastCalledWith("http://localhost:8081", { browser: "chrome" });

    openUrl.mockClear();
    useRun.setState({
      configs: [custom, plain],
      sessions: [session("s2", plain, "running", 2, { httpPort: 8082 })],
    });
    const plainBrowser = runServiceProvider.actions!({ key: "run:config:b", label: "b", icon: "" } as never).find(
      (a) => a.id === "open-browser",
    )!;
    await plainBrowser.run();
    expect(openUrl).toHaveBeenLastCalledWith("http://localhost:8082");
  });

  it("offers Open in Browser while a session runs with an HTTP port", () => {
    useRun.setState({
      configs: [config("a", "spring-boot")],
      sessions: [session("s1", config("a", "spring-boot"), "running", 1, { httpPort: 8080 })],
    });
    expect(hasBrowser()).toBe(true);
  });

  it("disables Open in Browser without a port or a running session", () => {
    useRun.setState({
      configs: [config("a", "spring-boot")],
      sessions: [session("s1", config("a", "spring-boot"), "running", 1)],
    });
    expect(hasBrowser()).toBe(false);
    useRun.setState({ sessions: [session("s1", config("a", "spring-boot"), "finished", 1, { httpPort: 8080 })] });
    expect(hasBrowser()).toBe(false);
  });
});

describe("group batch actions", () => {
  const group = () => ({ key: "run:type:spring-boot", label: "Spring Boot", icon: "" });
  const action = (id: string) =>
    runServiceProvider.actions!(group() as never).find((a: { id: string }) => a.id === id)!;

  beforeEach(() => {
    startRun.mockReset().mockResolvedValue(null);
    stopServiceSessions.mockReset().mockImplementation(async (sessions) => {
      const ids = sessions.flatMap((s: { run?: RunSession }) => (s.run ? [s.run.id] : []));
      useRun.setState((state) => ({
        sessions: state.sessions.map((s) => (ids.includes(s.id) ? { ...s, status: "finished" } : s)),
      }));
    });
    useProject.setState({ project: null });
    useRun.setState({ configs: [], sessions: [] });
    addType("spring-boot");
  });

  it("enables Run All and Restart All with stopped configurations, Stop All only with running ones", () => {
    useRun.setState({ configs: [config("a", "spring-boot"), config("b", "spring-boot")], sessions: [] });
    expect(action("run-all").disabled).toBe(false);
    expect(action("restart-all").disabled).toBe(false);
    expect(action("stop-all").disabled).toBe(true);
  });

  it("enables Stop All when one runs and Run All while others are stopped", () => {
    useRun.setState({
      configs: [config("a", "spring-boot"), config("b", "spring-boot")],
      sessions: [session("s1", config("a", "spring-boot"), "running", 1)],
    });
    expect(action("stop-all").disabled).toBe(false);
    expect(action("run-all").disabled).toBe(false);
  });

  it("disables Run All when everything runs", () => {
    useRun.setState({
      configs: [config("a", "spring-boot")],
      sessions: [session("s1", config("a", "spring-boot"), "running", 1)],
    });
    expect(action("run-all").disabled).toBe(true);
  });

  it("starts stopped configurations in display order, skipping running ones", async () => {
    const a = config("a", "spring-boot");
    const b = config("b", "spring-boot");
    const c = config("c", "spring-boot");
    useRun.setState({ configs: [a, b, c], sessions: [session("s1", a, "running", 1)] });
    await action("run-all").run();
    expect(startRun.mock.calls).toEqual([
      [b, undefined, undefined, { show: false }],
      [c, undefined, undefined, { show: false }],
    ]);
  });

  it("overlaps up to five launches and refills a slot while the first is still pending", async () => {
    const configs = ["a", "b", "c", "d", "e", "f"].map((id) => config(id, "spring-boot"));
    useRun.setState({ configs });
    const first = deferred<void>();
    const second = deferred<void>();
    startRun.mockImplementation((c: RunConfig) => (c.id === "b" ? second.promise : first.promise));
    const pending = action("run-all").run();
    const started = () => startRun.mock.calls.map(([c]) => c.id);
    expect(started()).toEqual(["a", "b", "c", "d", "e"]);
    second.resolve();
    await vi.waitFor(() => expect(started()).toEqual(["a", "b", "c", "d", "e", "f"]));
    first.resolve();
    await pending;
  });

  it("rechecks live sessions and the project before dispatching queued launches", async () => {
    const configs = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => config(id, "spring-boot"));
    useRun.setState({ configs });
    const first = deferred<void>();
    const rest = deferred<void>();
    startRun.mockReturnValueOnce(first.promise).mockReturnValue(rest.promise);
    const pending = action("run-all").run();
    useRun.setState({ sessions: [session("s1", configs[5]!, "starting", 1)] });
    first.resolve();
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(6));
    useProject.setState({ project: { root: "/elsewhere" } as never });
    rest.resolve();
    await pending;
    expect(startRun.mock.calls.map(([c]) => c.id)).toEqual(["a", "b", "c", "d", "e", "g"]);
  });

  it("restarts: stops the running ones, then starts every configuration in order", async () => {
    const a = config("a", "spring-boot");
    const b = config("b", "spring-boot");
    useRun.setState({ configs: [a, b], sessions: [session("s1", a, "running", 1)] });
    await action("restart-all").run();
    expect(stopServiceSessions).toHaveBeenCalledOnce();
    expect(stopServiceSessions.mock.calls[0]![0].map((s: { config: RunConfig }) => s.config.id)).toEqual(["a"]);
    expect(startRun.mock.calls).toEqual([
      [a, undefined, undefined, { show: false }],
      [b, undefined, undefined, { show: false }],
    ]);
  });

  it("waits for process exit before restarting any configuration and continues after a launch failure", async () => {
    const a = config("a", "spring-boot");
    const b = config("b", "spring-boot");
    useRun.setState({ configs: [a, b], sessions: [session("s1", a, "running", 1, { runId: 1 })] });
    stopServiceSessions.mockResolvedValue(undefined);
    startRun.mockRejectedValueOnce(new Error("launch failed"));
    const pending = action("restart-all").run();
    await vi.waitFor(() => expect(stopServiceSessions).toHaveBeenCalledOnce());
    expect(startRun).not.toHaveBeenCalled();
    useRun.setState({ sessions: [session("s1", a, "finished", 1, { runId: 1 })] });
    await pending;
    expect(startRun.mock.calls.map(([c]) => c.id)).toEqual(["a", "b"]);
  });

  it("uses the saved display order and leaves other types alone", async () => {
    useProject.setState({ project: { root: "/group-order" } as never });
    localStorage.setItem("openidea.services.runTypes:/group-order", JSON.stringify(["spring-boot"]));
    localStorage.setItem("openidea.services.runOrder:/group-order", JSON.stringify({ "spring-boot": ["c", "a", "b"] }));
    const configs = [
      config("a", "spring-boot"),
      config("b", "spring-boot"),
      config("c", "spring-boot"),
      config("d", "npm"),
    ];
    useRun.setState({ configs, sessions: [session("other", configs[3]!, "running", 1)] });
    await action("run-all").run();
    expect(startRun.mock.calls.map(([c]) => c.id)).toEqual(["c", "a", "b"]);
    expect(action("stop-all").disabled).toBe(true);
    await action("stop-all").run();
    expect(stopServiceSessions).not.toHaveBeenCalled();
  });

  it("does not resurrect a deleted configuration retained only as finished output", async () => {
    const a = config("removed", "spring-boot");
    useRun.setState({ configs: [a], sessions: [] });
    useRun.setState({ configs: [], sessions: [session("old", a, "finished", 1)] });
    expect(action("run-all").disabled).toBe(true);
    expect(action("restart-all").disabled).toBe(true);
  });

  it("rechecks enabled state when a registered action runs", async () => {
    const a = config("a", "spring-boot");
    useRun.setState({ configs: [a], sessions: [] });
    const run = action("run-all");
    useRun.setState({ sessions: [session("s1", a, "starting", 1)] });
    await run.run();
    expect(startRun).not.toHaveBeenCalled();
  });

  describe("Debug All", () => {
    const debugConfig = vi.fn();
    let disposeDebug: () => void;
    const folderAction = (id: string, folder: string) =>
      runServiceProvider.actions!({ key: `run:folder:spring-boot:${folder}`, label: folder, icon: "" } as never).find(
        (a: { id: string }) => a.id === id,
      )!;
    const debugged = () => debugConfig.mock.calls.map(([arg]) => [arg.config.id, arg.show]);

    beforeEach(() => {
      debugConfig.mockReset().mockResolvedValue(undefined);
      disposeDebug = registerActions([
        { id: "run.debugConfig", title: "Debug Configuration", run: ({ arg }) => debugConfig(arg) },
      ]);
    });
    afterEach(() => disposeDebug());

    it("debugs the folder's stopped configurations in order, leaving running ones and other folders alone", async () => {
      const gateway = { ...config("gateway", "spring-boot"), folder: "Infra" };
      const orders = { ...config("orders", "spring-boot"), folder: "Infra" };
      const payments = { ...config("payments", "spring-boot"), folder: "Infra" };
      const reports = { ...config("reports", "spring-boot"), folder: "Back office" };
      useRun.setState({
        configs: [gateway, orders, payments, reports],
        sessions: [session("s1", orders, "running", 1)],
      });
      await folderAction("debug-all", "Infra").run();
      expect(debugged()).toEqual([
        ["gateway", false],
        ["payments", false],
      ]);
      expect(startRun).not.toHaveBeenCalled();
    });

    it("debugs the configurations of a debug-only type, which Run All leaves out", async () => {
      const dispose = registerRunConfigType({
        id: "fake-attach",
        label: "Fake Attach",
        icon: "debug",
        fields: [],
        commandLine: () => null,
        debugOnly: true,
      });
      addType("fake-attach");
      useRun.setState({ configs: [config("a", "fake-attach"), config("b", "fake-attach")], sessions: [] });
      const typeAction = (id: string) =>
        runServiceProvider.actions!({ key: "run:type:fake-attach", label: "", icon: "" } as never).find(
          (a: { id: string }) => a.id === id,
        )!;
      expect(typeAction("run-all").disabled).toBe(true);
      await typeAction("debug-all").run();
      expect(debugged()).toEqual([
        ["a", false],
        ["b", false],
      ]);
      dispose();
    });

    it("is disabled when every configuration runs or is being debugged", () => {
      const a = config("a", "spring-boot");
      const b = config("b", "spring-boot");
      useRun.setState({ configs: [a, b], sessions: [session("s1", a, "running", 1)] });
      expect(action("debug-all").disabled).toBe(false);
      useDebugRunSessions.setState({
        serviceSessions: [
          {
            id: 1,
            config: b,
            status: "running",
            processId: null,
            startedAt: 2,
            stop: async () => {},
            rerun: null,
            show: () => {},
          },
        ],
      });
      expect(action("debug-all").disabled).toBe(true);
    });

    it("skips a configuration that started while an earlier one was launching", async () => {
      const a = config("a", "spring-boot");
      const b = config("b", "spring-boot");
      useRun.setState({ configs: [a, b], sessions: [] });
      debugConfig.mockImplementationOnce(async () => {
        useRun.setState({ sessions: [session("s1", b, "starting", 1)] });
      });
      await action("debug-all").run();
      expect(debugged()).toEqual([["a", false]]);
    });

    it("serializes shared before-launch tasks while independent debuggers start", async () => {
      const task = { kind: "maven", target: "generate-sources", projectDir: "api" };
      const configs = [
        { ...config("a", "spring-boot"), beforeLaunch: [task] },
        { ...config("b", "spring-boot"), beforeLaunch: [{ kind: "build" }, { ...task }] },
        { ...config("c", "spring-boot"), beforeLaunch: [{ ...task, projectDir: "other" }] },
      ];
      useRun.setState({ configs });
      const first = deferred<void>();
      debugConfig.mockReturnValueOnce(first.promise);
      const pending = action("debug-all").run();
      await vi.waitFor(() => expect(debugged().map(([id]) => id)).toEqual(["a", "c"]));
      first.resolve();
      await pending;
      expect(debugged().map(([id]) => id)).toEqual(["a", "c", "b"]);
    });

    it("keeps going after a launch fails and stops when the project changes", async () => {
      const a = config("a", "spring-boot");
      const b = config("b", "spring-boot");
      const c = config("c", "spring-boot");
      useRun.setState({ configs: [a, b, c], sessions: [] });
      debugConfig.mockRejectedValueOnce(new Error("no debugger")).mockImplementationOnce(async () => {
        useProject.setState({ project: { root: "/elsewhere" } as never });
      });
      const previous = notifications();
      const notify = vi.fn();
      provideNotificationService({ notify });
      try {
        await action("debug-all").run();
      } finally {
        provideNotificationService(previous);
      }
      expect(debugged()).toEqual([
        ["a", false],
        ["b", false],
      ]);
      expect(notify).toHaveBeenCalledOnce();
      expect(notify.mock.calls[0]![0]).toMatchObject({ level: "error", title: "Cannot debug 'a'" });
    });
  });

  it("opens the known group URL and offers a named choice for several web apps", async () => {
    const a = config("a", "spring-boot");
    const b = config("b", "spring-boot");
    useRun.setState({ configs: [a, b], sessions: [session("s1", a, "running", 1, { httpPort: 8123 })] });
    await action("open-browser").run();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:8123");
    openUrl.mockClear();
    useDebugRunSessions.setState({
      serviceSessions: [
        {
          id: 1,
          config: b,
          status: "running",
          processId: null,
          startedAt: 2,
          httpPort: 8456,
          httpPath: "/b",
          stop: async () => {},
          rerun: null,
          show: () => {},
        },
      ],
    });
    await action("open-browser").run();
    expect(openUrl).not.toHaveBeenCalled();
    const choices = showContextMenu.mock.calls[0]![1];
    expect(choices.map((c: { label: string }) => c.label)).toEqual([
      "a — http://localhost:8123",
      "b — http://localhost:8456/b/",
    ]);
    choices[1].run();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:8456/b/");
  });
});

describe("removing a workspace member from Services", () => {
  const main = { ...config("app", "spring-boot"), cwd: "/w/main" };
  const vue = { ...config("dev", "npm"), cwd: "/w/vue" };

  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root: "/w/main" } as never });
    ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: [main] }));
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], sessions: [], temporary: [], selectedId: null });
  });

  it("stops and forgets the member's sessions and drops its empty type groups", async () => {
    useRun.setState({
      configs: [main, vue],
      temporary: ["dev"],
      sessions: [session("s1", main, "finished", 1), session("s2", vue, "running", 2, { runId: 7 })],
    });
    localStorage.setItem("openidea.services.runTypes:/w/main", JSON.stringify(["spring-boot", "npm"]));

    await cleanupRemovedProject("/w/vue");

    const s = useRun.getState();
    expect(s.sessions.map((x) => x.id)).toEqual(["s1"]);
    expect(s.configs.map((c) => c.id)).toEqual(["app"]);
    expect(s.temporary).toEqual([]);
    expect(readTypes("/w/main")).toEqual(["spring-boot"]);
    expect(ipc.runConfigs).toHaveBeenCalled();
  });

  it("keeps Spring Boot enabled by default when its last workspace member is removed", async () => {
    useRun.setState({ configs: [{ ...main, cwd: "/w/spring" }], sessions: [] });
    ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: [] }));

    await cleanupRemovedProject("/w/spring");

    expect(localStorage.getItem("openidea.services.runTypes:/w/main")).toBeNull();
    expect(readTypes("/w/main")).toEqual(["spring-boot", "tomcat"]);
  });

  it("keeps a type another project still uses, and a sibling with a shared prefix", async () => {
    const other = { ...config("serve", "npm"), cwd: "/w/main" };
    const sibling = { ...config("dev2", "npm"), cwd: "/w/vue2" };
    useRun.setState({ configs: [main, other, vue, sibling], sessions: [] });
    localStorage.setItem("openidea.services.runTypes:/w/main", JSON.stringify(["npm"]));
    // What the backend lists once /w/vue is no longer a workspace member.
    ipc.runConfigs.mockImplementation(async () => ({ status: "ok", data: [main, other, sibling] }));

    await cleanupRemovedProject("/w/vue");

    expect(useRun.getState().configs.map((c) => c.id)).toEqual(["app", "serve", "dev2"]);
    expect(readTypes("/w/main")).toEqual(["npm"]);
  });
});

describe("service selection", () => {
  const group = { key: "run:type:npm", label: "npm", icon: "" };
  const item = (id: string) => ({ key: `run:config:${id}`, label: id, icon: "" });
  const leaf = (items: MenuItem[], label: string): Extract<MenuItem, { run?: unknown }> => {
    for (const entry of items) {
      if (entry.kind === "separator" || entry.kind === "header" || entry.kind === "action") continue;
      if (entry.label === label) return entry;
      if (entry.submenu) {
        const found = leaf(entry.submenu, label);
        if (found) return found;
      }
    }
    return undefined!;
  };

  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root: "/selection" } as never });
    useRun.setState({ configs: [config("dev", "npm")], sessions: [] });
    vi.mocked(pickServices).mockReset();
    startRun.mockReset().mockResolvedValue(null);
  });

  it("restores a hidden single configuration through its group's Add Service", async () => {
    leaf(runServiceProvider.menu!(item("dev")), "Remove from Services").run!();
    expect(readHidden("/selection")).toEqual({ npm: ["dev"] });
    await leaf(runServiceProvider.menu!(group), "Add Service").run!();
    expect(readHidden("/selection")).toEqual({ npm: [] });
    expect(pickServices).not.toHaveBeenCalled();
  });

  it("keeps Run All and Restart All scoped to visible configurations", async () => {
    addType("npm");
    useRun.setState({ configs: [config("dev", "npm"), config("test", "npm")] });
    leaf(runServiceProvider.menu!(item("dev")), "Remove from Services").run!();
    for (const id of ["run-all", "restart-all"]) {
      startRun.mockClear();
      // oxlint-disable-next-line no-await-in-loop -- each action resets mocks and asserts its own calls before the next action runs
      await runServiceProvider.actions!(group)
        .find((a) => a.id === id)!
        .run();
      expect(startRun.mock.calls.map(([c]) => c.id)).toEqual(["test"]);
    }
  });

  it("does not apply a picker result after switching projects", async () => {
    useRun.setState({ configs: [config("dev", "npm"), config("test", "npm")] });
    let finish!: (value: Set<string>) => void;
    vi.mocked(pickServices).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = leaf(runServiceProvider.menu!(group), "Add Service").run!();
    useProject.setState({ project: { root: "/other-selection" } as never });
    finish(new Set(["dev"]));
    await pending;
    await Promise.resolve();
    expect(readHidden("/other-selection")).toEqual({});
    expect(readTypes("/other-selection")).toEqual(["spring-boot", "tomcat"]);
  });

  it("offers the Docker types in Add Service until they are added, and again once removed", async () => {
    const types = [
      ["docker-compose", "Docker Compose"],
      ["docker-dockerfile", "Dockerfile"],
      ["docker-image", "Docker Image"],
    ] as const;
    const disposers = types.map(([id, label]) =>
      registerRunConfigType({ id, label, icon: "file-docker", group: "Docker", fields: [], commandLine: () => null }),
    );
    for (const [kind, label] of types) {
      // oxlint-disable-next-line no-await-in-loop -- each type is added, then removed, before the next
      await leaf(runServiceProvider.addMenu!(), label).run!();
      expect(readTypes("/selection")).toContain(kind);
      expect(leaf(runServiceProvider.addMenu!(), label)).toBeUndefined();
      leaf(runServiceProvider.menu!({ key: `run:type:${kind}`, label, icon: "" }), "Remove from Services").run!();
      expect(readTypes("/selection")).not.toContain(kind);
      expect(leaf(runServiceProvider.addMenu!(), label)).toBeDefined();
    }
    disposers.forEach((dispose) => dispose());
  });
});

describe("default Tomcat Services placement", () => {
  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root: "/tomcat-proj" } as never });
    useRun.setState({ configs: [], sessions: [] });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useRun.setState({ configs: [], sessions: [] });
  });

  it("lists Tomcat in Services by default and honors type removal", async () => {
    const tc: RunConfig = {
      ...config("tc1", "tomcat"),
      params: { httpPort: "8080", contextPath: "/app" },
    };
    useRun.setState({ configs: [tc], sessions: [session("s1", tc, "running", 1, { httpPort: 8080 })] });

    expect(runningServiceCount()).toBe(1);

    await runServiceProvider.actions!({ key: "run:config:tc1", label: "tc1", icon: "" })
      .find((a) => a.id === "open-browser")!
      .run();
    expect(openUrl).toHaveBeenCalledWith("http://localhost:8080/app/");

    removeType("tomcat");
    expect(readTypes("/tomcat-proj")).toEqual(["spring-boot"]);
    expect(runningServiceCount()).toBeNull();

    addType("tomcat");
    expect(readTypes("/tomcat-proj")).toEqual(["spring-boot", "tomcat"]);
  });

  it("attaches shortcut labels to Run, Rerun, Debug and Stop menu and toolbar actions", () => {
    const app = config("app", "spring-boot");
    useRun.setState({ configs: [app], sessions: [] });

    const idleItem = { key: "run:config:app", label: "app", icon: "" };
    const idleActions = runServiceProvider.actions!(idleItem);
    const idleMenu = runServiceProvider.menu!(idleItem);
    expect(idleActions.find((a) => a.id === "run")?.shortcut).toBe(shortcutLabel("run.run"));
    expect(idleActions.find((a) => a.id === "debug")?.shortcut).toBe(shortcutLabel("run.debug"));
    expect(idleActions.find((a) => a.id === "stop")?.shortcut).toBe(shortcutLabel("run.stop"));
    const menuItem = (items: MenuItem[], label: string) =>
      items.find((i): i is Extract<MenuItem, { label: string }> => "label" in i && i.label === label);
    expect(menuItem(idleMenu, "Run")).toMatchObject({ shortcut: shortcutLabel("run.run") });
    expect(menuItem(idleMenu, "Debug")).toMatchObject({ shortcut: shortcutLabel("run.debug") });
    expect(menuItem(idleMenu, "Stop")).toMatchObject({ shortcut: shortcutLabel("run.stop") });

    useRun.setState({ sessions: [session("s1", app, "running", 1)] });
    const liveMenu = runServiceProvider.menu!(idleItem);
    expect(menuItem(liveMenu, "Rerun")).toMatchObject({ shortcut: shortcutLabel("run.rerun") });
    expect(runServiceProvider.actions!(idleItem).find((a) => a.id === "run")?.shortcut).toBe(
      shortcutLabel("run.rerun"),
    );
  });
});
