import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";

const h = vi.hoisted(() => ({
  attached: [] as number[],
  attachedModule: undefined as unknown,
  onLine: null as ((line: string) => void) | null,
  launch: null as RunConfig | null,
  ready: true,
  retry: null as (() => void) | null,
  waits: [] as {
    request: number;
    port: number;
    done: (relay: number | null) => void;
    fail: () => void;
    cancel: () => void;
    cancelled: boolean;
  }[],
  notes: [] as string[],
}));
vi.mock("@/platform/ipc", async (orig) => {
  const ipc = await orig<typeof import("@/platform/ipc")>();
  return {
    ...ipc,
    commands: {
      ...ipc.commands,
      debugFreePort: () => Promise.resolve({ status: "ok", data: 50123 }),
      debugWaitForJvm: (request: number, port: number) =>
        new Promise((resolve) => {
          const wait = {
            request,
            port,
            cancelled: false,
            done: (data: number | null) => resolve({ status: "ok", data }),
            fail: () => resolve({ status: "error", error: { kind: "unsupported", message: "unknown command" } }),
            cancel: () => {
              wait.cancelled = true;
              resolve({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
            },
          };
          h.waits.push(wait);
        }),
      cancelRequest: (request: number) => {
        h.waits.find((w) => w.request === request)?.cancel();
        return Promise.resolve({ status: "ok", data: null });
      },
      runGradleJvmArgsScript: (args: string[]) => Promise.resolve({ status: "ok", data: `/tmp/${args.length}.gradle` }),
    },
  };
});
vi.mock("@/platform/actions", async (orig) => ({
  ...(await orig<typeof import("@/platform/actions")>()),
  executeAction: async (
    id: string,
    arg: { port: number; attached?: () => unknown; retry: () => void; done: (ready: boolean) => void },
  ) => {
    if (id === "debug.attach") {
      h.attached.push(arg.port);
      h.attachedModule = arg.attached?.();
    }
    if (id === "debug.jvmAttachReady") {
      h.retry = arg.retry;
      arg.done(h.ready);
    }
    return true;
  },
}));
vi.mock("./store", async (orig) => ({
  ...(await orig<typeof import("./store")>()),
  startRun: async (
    _config: RunConfig,
    _reuse: unknown,
    _base: unknown,
    options: { onLine: (l: string) => void; launch: RunConfig },
  ) => {
    h.onLine = options.onLine;
    h.launch = options.launch;
    return useRun.getState().sessions[0];
  },
  printNote: (_id: string, text: string) => h.notes.push(text),
}));

import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { debugPluginJava, debugWithAgent, isTestForkBanner } from "./javaDebug";
import { useRun, type RunSession } from "./store";

const mavenTest: RunConfig = {
  id: "t",
  name: "SolutionTest.test_numSquares",
  kind: "maven",
  command: "mvn",
  args: ["test", "-Dtest=SolutionTest#test_numSquares"],
  cwd: "",
  env: {},
  isTest: true,
} as unknown as RunConfig;

const running: RunSession = {
  id: "s1",
  config: mavenTest,
  runId: 7,
  status: "running",
  exitCode: null,
  startedAt: 1,
  endedAt: null,
  stdinClosed: false,
};

const notify = vi.fn();

beforeEach(() => {
  useRun.setState({ sessions: [running] });
  h.attached = [];
  h.onLine = null;
  h.launch = null;
  h.ready = true;
  h.retry = null;
  h.waits = [];
  notify.mockClear();
  provideNotificationService({ notify });
  h.notes = [];
});

describe("Maven test debugging", () => {
  it("recognizes the banner Surefire prints before it starts the fork, coloured or not", () => {
    expect(isTestForkBanner("[INFO]  T E S T S")).toBe(true);
    expect(isTestForkBanner("[\x1b[1;34mINFO\x1b[m]  T E S T S")).toBe(true);
    expect(isTestForkBanner(" T E S T S")).toBe(true);
    expect(isTestForkBanner("[INFO] Tests run: 1, Failures: 0")).toBe(false);
  });

  const banner = "[INFO]  T E S T S";
  const listening = "Listening for transport dt_socket at address: 50123";

  it("attaches once the fork listens, not while Maven still compiles", async () => {
    await debugWithAgent(mavenTest);
    h.onLine!("[INFO] --- compiler:3.15.0:testCompile (default-testCompile) @ leetcode-java ---");
    expect(h.waits).toEqual([]);
    h.onLine!("[INFO] -------------------------------------------------------");
    h.onLine!(banner);
    expect(h.waits.map((w) => w.port)).toEqual([50123]);
    expect(h.attached).toEqual([]);
    h.waits[0]!.done(60001);
    await vi.waitFor(() => expect(h.attached).toEqual([60001]));
    // The fork's own line, released once the tests run, doesn't attach twice.
    h.onLine!(listening);
    expect(h.waits).toHaveLength(1);
    expect(h.attached).toEqual([60001]);
  });

  it("attaches to the next module's fork, which has the same port", async () => {
    await debugWithAgent(mavenTest);
    const module = async (n: number) => {
      h.onLine!(banner);
      expect(h.waits).toHaveLength(n);
      // Relay ports are free ones: the second may get the first one's number.
      h.waits[n - 1]!.done(60001);
      await vi.waitFor(() => expect(h.attached).toHaveLength(n));
      h.onLine!(listening);
    };
    await module(1);
    await module(2);
    expect(h.waits).toHaveLength(2);
  });

  it("ignores a test that prints the banner", async () => {
    await debugWithAgent(mavenTest);
    h.onLine!(banner);
    h.onLine!(banner);
    expect(h.waits).toHaveLength(1);
    h.waits[0]!.done(60001);
    await vi.waitFor(() => expect(h.attached).toEqual([60001]));
    h.onLine!(banner);
    h.waits[1]!.done(null);
    await new Promise((resolve) => setTimeout(resolve));
    useRun.setState({ sessions: [{ ...running, status: "finished", exitCode: 0 }] });
    expect(h.attached).toEqual([60001]);
    expect(h.waits.some((w) => w.cancelled)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("says in the console that it waits, and ends the wait on Stop", async () => {
    vi.useFakeTimers();
    try {
      await debugWithAgent(mavenTest);
      h.onLine!(banner);
      expect(h.notes).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(h.notes).toEqual(["Waiting for the test JVM to accept the debugger…\n"]);
      useRun.setState({ sessions: [{ ...running, status: "stopping", stopped: true }] });
      expect(h.waits[0]!.cancelled).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(notify).not.toHaveBeenCalled();
      expect(h.attached).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the note when Stop comes first", async () => {
    vi.useFakeTimers();
    try {
      await debugWithAgent(mavenTest);
      h.onLine!(banner);
      vi.advanceTimersByTime(490);
      useRun.setState({ sessions: [{ ...running, status: "stopping", stopped: true }] });
      vi.advanceTimersByTime(100);
      expect(h.notes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("attaches at once when the server can't wait", async () => {
    await debugWithAgent(mavenTest);
    h.onLine!(banner);
    h.waits[0]!.fail();
    await vi.waitFor(() => expect(h.attached).toEqual([50123]));
    // A test prints the banner.
    h.onLine!(banner);
    h.waits[1]!.fail();
    await new Promise((resolve) => setTimeout(resolve));
    expect(h.attached).toEqual([50123]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("ends the wait with the run and says that nothing was debugged", async () => {
    await debugWithAgent(mavenTest);
    h.onLine!(banner);
    useRun.setState({ sessions: [{ ...running, status: "finished", exitCode: 0 }] });
    expect(h.waits[0]!.cancelled).toBe(true);
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warning",
          title: "The debugger was not attached to 'SolutionTest.test_numSquares'",
        }),
      ),
    );
    expect(h.attached).toEqual([]);
  });

  it("doesn't start the build while the debugger is missing; its install debugs again", async () => {
    h.ready = false;
    expect(await debugWithAgent(mavenTest)).toBe(true);
    expect(h.onLine).toBeNull();
    h.ready = true;
    h.retry!();
    await vi.waitFor(() => expect(h.onLine).not.toBeNull());
  });
});

describe("Gradle task debugging", () => {
  const gradle = (args: string[]) =>
    ({
      id: "g",
      name: "runServer",
      kind: "gradle",
      command: "./gradlew",
      args,
      cwd: "",
      env: {},
    }) as unknown as RunConfig;

  it("gives every forked JVM of any other task the agent through an init script, and attaches to it", async () => {
    // A custom JavaExec task (#8824): no name OpenIDEA knows, so not `--debug-jvm`.
    expect(await debugWithAgent(gradle([":app:runServer"]))).toBe(true);
    expect(h.launch!.args[0]).toBe("--init-script");
    expect(h.launch!.args.slice(2)).toEqual([":app:runServer"]);
    h.onLine!("Listening for transport dt_socket at address: 50501");
    expect(h.attached).toEqual([50501]);
  });

  it("tells the debugger the module the JVM runs, for HotSwap", async () => {
    const projects = [{ path: ":app", name: "app", dir: "app", tasks: [] }];
    useProject.setState({ project: { root: "/p" } as never });
    useBuildModel.setState({ model: { gradle: [{ dir: "", projects }], maven: null } as never });
    try {
      await debugWithAgent(gradle([":app:runServer"]));
      h.onLine!("Listening for transport dt_socket at address: 50502");
      expect(h.attachedModule).toEqual({ module: "/p/app", test: false, gradle: true });
    } finally {
      useProject.setState({ project: null });
      useBuildModel.setState({ model: null });
    }
  });

  it("keeps --debug-jvm for the tasks that take it", async () => {
    await debugWithAgent(gradle(["run"]));
    expect(h.launch!.args.at(-1)).toBe("--debug-jvm");
    expect(h.launch!.args.filter((a) => a === "--init-script").length).toBeLessThanOrEqual(1);
  });
});

it("attaches to new JVMs only while the originating run is active", async () => {
  await debugWithAgent({ ...mavenTest, kind: "tomcat", isTest: false });
  const listen = (port: number) => h.onLine!(`Listening for transport dt_socket at address: ${port}`);
  listen(50101);
  listen(50102);
  useRun.setState({ sessions: [{ ...running, status: "stopping", stopped: true }] });
  listen(50103);
  useRun.setState({ sessions: [{ ...running, status: "finished" }] });
  listen(50104);
  useRun.setState({ sessions: [] });
  listen(50105);
  useRun.setState({ sessions: [{ ...running, runId: 8 }] });
  listen(50106);
  expect(h.attached).toEqual([50101, 50102]);
});

it("ignores a plugin JVM's first port announcement after Stop", async () => {
  await debugPluginJava({ ...mavenTest, params: { __pluginJavaDebug: "{}" } });
  useRun.setState({ sessions: [{ ...running, status: "stopping" }] });
  h.onLine!("Listening for transport dt_socket at address: 50107");
  expect(h.attached).toEqual([]);
});
