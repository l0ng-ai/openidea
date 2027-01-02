import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutputChunk } from "@/platform/ipc";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({
  exited: (_e: { run: number; code: number | null }) => {},
  started: null as null | { resolve: (id: number) => void; channel: { onmessage?: (c: OutputChunk) => void } },
  stdin: vi.fn(),
  python: "/venv/bin/python" as string | null,
  container: null as null | { target: string },
  command: "",
  env: {} as Record<string, string>,
  files: {} as Record<string, string>,
}));

const project = vi.hoisted(() => ({
  settings: undefined as unknown,
  listener: undefined as
    | ((state: { project?: { root?: string } | null }, previous: { project?: { root?: string } | null }) => void)
    | undefined,
}));

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/auxWindow", () => ({ windowLabel: () => "main" }));
vi.mock("@/workbench/contributions", () => ({ editorService: () => ({ activePath: () => null }) }));
vi.mock("@/platform/project", () => ({
  dirname: (p: string) => p,
  useProject: {
    getState: () => ({ project: { root: "/p" }, settings: project.settings }),
    subscribe: (listener: NonNullable<typeof project.listener>) => {
      project.listener = listener;
      return () => {
        if (project.listener === listener) project.listener = undefined;
      };
    },
  },
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    onIdeEvent: (_type: string, handler: typeof ipc.exited) => {
      ipc.exited = handler;
      return () => {};
    },
    commands: {
      runList: () => Promise.resolve([]),
      sdkPythonEffective: () => ok(ipc.python),
      sdkContainerPython: () => ok(ipc.container),
      findFilesNamed: () => ok([]),
      fsReadText: (path: string) => ok(ipc.files[path] ?? ""),
      runStart: (
        config: { command: string; env: Record<string, string> },
        channel: NonNullable<typeof ipc.started>["channel"],
      ) =>
        new Promise((resolve) => {
          ipc.command = config.command;
          ipc.env = config.env;
          ipc.started = { channel, resolve: (id) => resolve({ status: "ok", data: { id } }) };
        }),
      runStdin: (id: number, data: string) => {
        ipc.stdin(id, data);
        return ok(null);
      },
      runStop: () => ok(null),
    },
  };
});

const {
  MAX_HISTORY,
  bufferedOutputUnits,
  clearOutput,
  complete,
  execute,
  executeFile,
  historyKey,
  installConsole,
  loadHistory,
  restartConsole,
  saveHistory,
  settingsModule,
  stopConsole,
  tail,
  useConsole,
} = await import("./store");
const { completeRequest, fileRequest, request } = await import("./protocol");
// Waits for the async start (SDK lookups, the driver import) to reach `runStart` or give up, then lets
// the microtasks it queued run. A fixed delay raced the first driver import under load.
const settle = async () => {
  await vi.waitFor(() => expect(ipc.started !== null || useConsole.getState().status !== "starting").toBe(true), {
    timeout: 2000,
  });
  await new Promise((r) => setTimeout(r, 0));
};
const text = () =>
  useConsole
    .getState()
    .output.map((s) => s.text)
    .join("");

installConsole();
beforeEach(() => {
  stopConsole();
  clearOutput();
  localStorage.clear();
  useConsole.setState({ history: [] });
  ipc.started = null;
  ipc.stdin.mockClear();
  ipc.python = "/venv/bin/python";
  ipc.container = null;
  ipc.command = "";
  ipc.env = {};
  ipc.files = {};
  project.settings = undefined;
});

it("runs code sent while starting once the driver is ready, even before the start call returns", async () => {
  execute("x = 1");
  await settle();
  ipc.started!.channel.onmessage!({ kind: "stdout", text: '\x1e{"ready":{"version":"3.12.1","ipython":null}}\n' });
  expect(ipc.stdin).not.toHaveBeenCalled();
  ipc.started!.resolve(7);
  await settle();
  expect(ipc.stdin).toHaveBeenCalledWith(7, request("x = 1"));
  expect(useConsole.getState().status).toBe("busy");
});

it("starts the console for a file when stopped and sends its file request once ready", async () => {
  executeFile("/p/script.py");
  await settle();
  expect(ipc.started).not.toBeNull();
  ipc.started!.channel.onmessage!({ kind: "stdout", text: '\x1e{"ready":{"version":"3.12.1","ipython":null}}\n' });
  expect(ipc.stdin).not.toHaveBeenCalled();
  ipc.started!.resolve(7);
  await settle();
  expect(ipc.stdin).toHaveBeenCalledWith(7, fileRequest("/p/script.py"));
  expect(useConsole.getState().status).toBe("busy");
  expect(useConsole.getState().history).toEqual([]);
});

it("reports an interpreter that exits before the start call returns", async () => {
  execute("x = 1");
  await settle();
  ipc.exited({ run: 8, code: 1 });
  ipc.started!.resolve(8);
  // The exit line is published with the next frame, after the start call's microtask.
  await settle();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(useConsole.getState().status).toBe("stopped");
  expect(text()).toContain("exit code 1");
  expect(ipc.stdin).not.toHaveBeenCalled();
});

it("keeps the newest output within the cap, cutting into the oldest kept span", () => {
  const spans = [{ text: "aaaa" }, { text: "bb", fg: "red" }, { text: "cc" }];
  expect(tail(spans, 10)).toBe(spans);
  expect(tail(spans, 5)).toEqual([{ text: "a" }, { text: "bb", fg: "red" }, { text: "cc" }]);
  expect(tail(spans, 3)).toEqual([{ text: "b", fg: "red" }, { text: "cc" }]);
});

it("reads the settings module manage.py sets", () => {
  expect(settingsModule(`    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")`)).toBe(
    "config.settings",
  );
  expect(settingsModule(`os.environ['DJANGO_SETTINGS_MODULE'] = 'site.settings'`)).toBe("site.settings");
  expect(
    settingsModule(
      `# os.environ.setdefault("DJANGO_SETTINGS_MODULE", "old")\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "new")`,
    ),
  ).toBe("new");
  expect(settingsModule(`os.environ.setdefault("DJANGO_SETTINGS_MODULE", f"{SITE}.settings")`)).toBeNull();
  expect(settingsModule("print('hi')")).toBeNull();
});

it("passes the project's Flask app to the console driver", async () => {
  ipc.files = { "/p/app.py": "from flask import Flask\n\napp = Flask(__name__)\n" };
  execute("x = 1");
  await settle();
  expect(ipc.env).toEqual({ OPENIDEA_CONSOLE_IPYTHON: "1", OPENIDEA_FLASK_APP: "app:app" });
});

it("passes a Flask app factory under src/ as a module spec", async () => {
  ipc.files = {
    "/p/src/main.py": "from flask import Flask\n\ndef create_app():\n    return Flask(__name__)\n",
  };
  execute("x = 1");
  await settle();
  expect(ipc.env).toEqual({ OPENIDEA_CONSOLE_IPYTHON: "1", OPENIDEA_FLASK_APP: "src.main:create_app()" });
});

it("does not set a Flask app up when the project has none", async () => {
  ipc.files = { "/p/app.py": "print('hi')\n", "/p/wsgi.py": "# app = Flask(__name__)\n" };
  execute("x = 1");
  await settle();
  expect(ipc.env).toEqual({ OPENIDEA_CONSOLE_IPYTHON: "1" });
});

it("runs the console in IPython by default", async () => {
  execute("x = 1");
  await settle();
  expect(ipc.env).toEqual({ OPENIDEA_CONSOLE_IPYTHON: "1" });
});

it("turns IPython off in the console when the setting is off", async () => {
  project.settings = { languages: { python: { useIpython: false } } };
  execute("x = 1");
  await settle();
  expect(ipc.env).toEqual({ OPENIDEA_CONSOLE_IPYTHON: "0" });
});

it("adds the Flask version to the header when Flask is set up", async () => {
  const channel = await startedChannel();
  channel.onmessage!({
    kind: "stdout",
    text: '\x1e{"ready":{"version":"3.12.1","ipython":"IPython 8.20.0","flask":"3.1.0"}}\n',
  });
  expect(useConsole.getState().header).toBe("Python 3.12.1 (IPython 8.20.0, Flask 3.1.0)");
});

it("runs in the container when the project interpreter is a Docker or Compose target's", async () => {
  ipc.python = null;
  ipc.container = { target: "web" };
  execute("x = 1");
  await settle();
  expect(ipc.command).toBe("python");
  expect(useConsole.getState().noInterpreter).toBe(false);
});

it("asks for an interpreter when there is none, local or in a container", async () => {
  ipc.python = null;
  execute("x = 1");
  await settle();
  expect(ipc.started).toBeNull();
  expect(useConsole.getState().noInterpreter).toBe(true);
});

const outputWrites = (calls: readonly unknown[][]) =>
  calls.filter((call) => {
    const partial = call[0];
    return typeof partial === "object" && partial !== null && "output" in partial;
  });

async function startedChannel() {
  execute("x = 1");
  await settle();
  const channel = ipc.started?.channel;
  if (!channel?.onmessage) throw new Error("console channel was not started");
  return channel;
}

/** Idle, with the queued statement finished and the output pane cleared. */
async function reachIdle() {
  const channel = await startedChannel();
  channel.onmessage!({ kind: "stdout", text: '\x1e{"ready":{"version":"3.12.1","ipython":null}}\n' });
  ipc.started!.resolve(7);
  await settle();
  channel.onmessage!({ kind: "stdout", text: '\x1e{"done":{"variables":[]}}\n' });
  await settle();
  clearOutput();
  return channel;
}

const completionsMessage = (id: number, start: number, items: string[]) =>
  `\x1e${JSON.stringify({ completions: { id, start, items } })}\n`;

function completionRequest(callIndex = 0) {
  const line = ipc.stdin.mock.calls[callIndex]?.[1];
  if (typeof line !== "string") throw new Error(`no stdin write at ${callIndex}`);
  return (JSON.parse(line) as { complete: { id: number; code: string; cursor: number } }).complete;
}

describe("completion", () => {
  it("asks the driver without adding history or output and resolves with its answer", async () => {
    const channel = await reachIdle();
    ipc.stdin.mockClear();
    const history = [...useConsole.getState().history];
    const answer = complete("os.pa", 5);
    expect(ipc.stdin).toHaveBeenCalledTimes(1);
    expect(ipc.stdin.mock.calls[0]![0]).toBe(7);
    const sent = completionRequest();
    expect(sent).toMatchObject({ code: "os.pa", cursor: 5 });
    expect(ipc.stdin.mock.calls[0]![1]).toBe(completeRequest(sent.id, "os.pa", 5));
    channel.onmessage!({ kind: "stdout", text: completionsMessage(sent.id, 3, ["path", "pathsep"]) });
    await expect(answer).resolves.toEqual({ start: 3, items: ["path", "pathsep"] });
    expect(useConsole.getState().status).toBe("idle");
    expect(useConsole.getState().history).toEqual(history);
    expect(text()).toBe("");
  });

  it("matches answers to their request id and ignores answers to other requests", async () => {
    const channel = await reachIdle();
    ipc.stdin.mockClear();
    const first = complete("pri", 3);
    const second = complete("pat", 3);
    expect(ipc.stdin).toHaveBeenCalledTimes(2);
    const a = completionRequest(0);
    const b = completionRequest(1);
    let settled = false;
    void first.then(() => (settled = true));
    // The later request answers first; the earlier one waits for its own answer.
    channel.onmessage!({ kind: "stdout", text: completionsMessage(b.id, 0, ["path"]) });
    await expect(second).resolves.toEqual({ start: 0, items: ["path"] });
    await settle();
    expect(settled).toBe(false);
    channel.onmessage!({ kind: "stdout", text: completionsMessage(a.id + 1000, 0, ["wrong"]) });
    await settle();
    expect(settled).toBe(false);
    channel.onmessage!({ kind: "stdout", text: completionsMessage(a.id, 0, ["print"]) });
    await expect(first).resolves.toEqual({ start: 0, items: ["print"] });
  });

  it("clears pending completions when the console stops or restarts", async () => {
    await reachIdle();
    ipc.stdin.mockClear();
    const stopped = complete("pri", 3);
    stopConsole();
    await expect(stopped).resolves.toEqual({ start: 3, items: [] });
    // A stopped console writes nothing and answers at once.
    await expect(complete("pri", 3)).resolves.toEqual({ start: 3, items: [] });
    expect(ipc.stdin).toHaveBeenCalledTimes(1);

    const channel = await reachIdle();
    ipc.stdin.mockClear();
    const restarted = complete("pri", 3);
    const sent = completionRequest();
    restartConsole();
    await expect(restarted).resolves.toEqual({ start: 3, items: [] });
    // The replaced console's answer is ignored.
    channel.onmessage!({ kind: "stdout", text: completionsMessage(sent.id, 0, ["late"]) });
    await settle();
    expect(text()).toBe("");
  });

  it("does not ask the driver while busy or stopped", async () => {
    await expect(complete("x", 1)).resolves.toEqual({ start: 1, items: [] });
    const channel = await startedChannel();
    channel.onmessage!({ kind: "stdout", text: '\x1e{"ready":{"version":"3.12.1","ipython":null}}\n' });
    ipc.started!.resolve(7);
    await settle();
    ipc.stdin.mockClear();
    expect(useConsole.getState().status).toBe("busy");
    await expect(complete("os.pa", 5)).resolves.toEqual({ start: 5, items: [] });
    expect(ipc.stdin).not.toHaveBeenCalled();
  });
});

it("runs a file at once when idle, echoing it without adding to command history", async () => {
  await reachIdle();
  ipc.stdin.mockClear();
  useConsole.setState({ history: [] });
  localStorage.clear();
  executeFile("/p/app.py");
  expect(ipc.stdin).toHaveBeenCalledWith(7, fileRequest("/p/app.py"));
  expect(useConsole.getState().status).toBe("busy");
  expect(useConsole.getState().history).toEqual([]);
  expect(localStorage.length).toBe(0);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(text()).toBe(">>> runfile('/p/app.py')\n");
});

it("queues a file after the code in progress when busy", async () => {
  const channel = await reachIdle();
  ipc.stdin.mockClear();
  execute("x = 1");
  executeFile("/p/second.py");
  expect(ipc.stdin).toHaveBeenCalledTimes(1);
  expect(ipc.stdin).toHaveBeenLastCalledWith(7, request("x = 1"));
  channel.onmessage!({ kind: "stdout", text: '\x1e{"done":{"variables":[]}}\n' });
  await settle();
  expect(ipc.stdin).toHaveBeenCalledTimes(2);
  expect(ipc.stdin).toHaveBeenLastCalledWith(7, fileRequest("/p/second.py"));
  expect(useConsole.getState().status).toBe("busy");
});

function holdFrames() {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  return frames;
}

function runFrames(frames: FrameRequestCallback[]) {
  const run = frames.splice(0);
  for (const cb of run) cb(0);
}

describe("batched output", () => {
  beforeEach(() => {
    useConsole.setState({
      status: "stopped",
      header: null,
      output: [],
      variables: [],
      noInterpreter: false,
      history: [],
    });
  });
  afterEach(() => {
    clearOutput();
    vi.restoreAllMocks();
  });

  it("publishes N stdout chunks from one frame in a single setState", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    const setState = vi.spyOn(useConsole, "setState");
    const n = 8;
    for (let i = 0; i < n; i++) channel.onmessage!({ kind: "stdout", text: `line ${i}\n` });
    expect(outputWrites(setState.mock.calls)).toHaveLength(0);
    expect(frames).toHaveLength(1);
    runFrames(frames);
    expect(outputWrites(setState.mock.calls)).toHaveLength(1);
    expect(text()).toBe(Array.from({ length: n }, (_, i) => `line ${i}\n`).join(""));
  });

  it("keeps stdout, stderr, and echo in arrival order", async () => {
    const channel = await reachIdle();
    const frames = holdFrames();
    channel.onmessage!({ kind: "stdout", text: "before\n" });
    channel.onmessage!({ kind: "stderr", text: "warn\n" });
    execute("next_line");
    execute("after");
    channel.onmessage!({ kind: "stdout", text: 'result\n\x1e{"done":{"variables":[]}}\n' });
    runFrames(frames);
    expect(useConsole.getState().output).toEqual([
      { text: "before\n" },
      { text: "warn\n", fg: "var(--ansi-red)" },
      { text: ">>> next_line\n", fg: "var(--accent)" },
      { text: "result\n" },
      { text: ">>> after\n", fg: "var(--accent)" },
    ]);
  });

  it("keeps the exact tail when one frame passes the cap", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    const head = "H".repeat(10);
    const mid = "m".repeat(1_000_000);
    const end = "END";
    channel.onmessage!({ kind: "stdout", text: head });
    channel.onmessage!({ kind: "stderr", text: mid });
    channel.onmessage!({ kind: "stdout", text: end });
    runFrames(frames);
    const all = head + mid + end;
    expect(text()).toBe(all.slice(-1_000_000));
    expect(useConsole.getState().output).toEqual([
      { text: mid.slice(-(1_000_000 - end.length)), fg: "var(--ansi-red)" },
      { text: end },
    ]);
  });

  it("merges same-style spans only up to a bounded size", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    const chunks: string[] = [];
    const chunkSize = 1024;
    const perFrame = 8;
    const frameCount = 5;
    for (let i = 0; i < perFrame * frameCount; i++) {
      const chunk = String.fromCharCode(97 + (i % 26)).repeat(chunkSize);
      chunks.push(chunk);
      channel.onmessage!({ kind: "stdout", text: chunk });
      if (chunks.length % perFrame === 0) runFrames(frames);
    }
    const expected = chunks.join("");
    expect(text()).toBe(expected);
    const spans = useConsole.getState().output;
    for (const span of spans) expect(span.text.length).toBeLessThanOrEqual(16_384);
    expect(spans.length).toBeLessThanOrEqual(Math.ceil(expected.length / 16_384) + 1);
  });

  it("does not add an empty span when the tail exactly fills the cap", () => {
    expect(tail([{ text: "x" }, { text: "abc" }], 3)).toEqual([{ text: "abc" }]);
  });

  it("keeps the exact tail and a bounded span count past the output cap", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    const chunks: string[] = [];
    const chunkSize = 1024;
    const perFrame = 96;
    const frameCount = 14;
    for (let i = 0; i < perFrame * frameCount; i++) {
      const chunk = String.fromCharCode(97 + (i % 26)).repeat(chunkSize);
      chunks.push(chunk);
      channel.onmessage!({ kind: "stdout", text: chunk });
      if (chunks.length % perFrame === 0) runFrames(frames);
    }
    expect(text()).toBe(chunks.join("").slice(-1_000_000));
    expect(useConsole.getState().output.length).toBeLessThanOrEqual(Math.ceil(1_000_000 / 16_384) + 2);
  });

  it("discards output still waiting for a frame when cleared", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    channel.onmessage!({ kind: "stdout", text: "secret" });
    clearOutput();
    runFrames(frames);
    expect(useConsole.getState().output).toEqual([]);
  });

  it("drops output still waiting for a frame when the console restarts", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    channel.onmessage!({ kind: "stdout", text: "secret" });
    restartConsole();
    runFrames(frames);
    expect(text()).not.toContain("secret");
    expect(useConsole.getState().output).toEqual([]);
  });

  it("does not grow a paused animation frame past the tail cap", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    channel.onmessage!({ kind: "stdout", text: "a".repeat(1_000_000) });
    runFrames(frames);
    expect(text()).toBe("a".repeat(1_000_000));
    const chunk = "b".repeat(100_000);
    for (let i = 0; i < 25; i++) channel.onmessage!({ kind: "stdout", text: chunk });
    expect(
      useConsole
        .getState()
        .output.map((s) => s.text)
        .join(""),
    ).toBe("a".repeat(1_000_000));
    expect(bufferedOutputUnits()).toBeLessThanOrEqual(1_000_000);
    expect(bufferedOutputUnits()).toBe(1_000_000);
    runFrames(frames);
    expect(text()).toBe("b".repeat(1_000_000));
  });

  it("drops output still waiting for a frame when the project changes", async () => {
    const channel = await startedChannel();
    const frames = holdFrames();
    channel.onmessage!({ kind: "stdout", text: "secret" });
    project.listener!({ project: { root: "/other" } }, { project: { root: "/p" } });
    runFrames(frames);
    expect(useConsole.getState()).toMatchObject({ status: "stopped", output: [], variables: [], header: null });
    expect(text()).not.toContain("secret");
  });
});

describe("command history", () => {
  beforeEach(() => {
    localStorage.clear();
    useConsole.setState({ status: "idle", history: [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("keys history by a normalised project root", () => {
    expect(historyKey("C:\\p")).toBe("openidea.pythonConsole.history.v1:C:/p");
    expect(historyKey("C:/p/")).toBe("openidea.pythonConsole.history.v1:C:/p");
    expect(historyKey("C:\\p\\")).toBe("openidea.pythonConsole.history.v1:C:/p");
    expect(historyKey(null)).toBeNull();
    expect(historyKey(undefined)).toBeNull();
    expect(historyKey("/")).toBe("openidea.pythonConsole.history.v1:/");
  });

  it("persists executed commands under the project root", () => {
    execute("x = 1");
    execute("x = 2");
    expect(useConsole.getState().history).toEqual(["x = 1", "x = 2"]);
    expect(JSON.parse(localStorage.getItem("openidea.pythonConsole.history.v1:/p") ?? "[]")).toEqual([
      "x = 1",
      "x = 2",
    ]);
  });

  it("caps persisted history at 200 and skips consecutive duplicates", () => {
    execute("x = 1");
    execute("x = 1");
    expect(loadHistory("/p")).toEqual(["x = 1"]);
    for (let i = 0; i < MAX_HISTORY + 5; i++) execute(`v${i}`);
    const history = useConsole.getState().history;
    expect(history).toHaveLength(MAX_HISTORY);
    expect(history[0]).toBe("v5");
    expect(history[history.length - 1]).toBe("v204");
    expect(loadHistory("/p")).toEqual(history);
  });

  it("restores saved history for the same project and ignores other projects", () => {
    saveHistory("/p", ["a", "b"]);
    expect(loadHistory("/p")).toEqual(["a", "b"]);
    expect(loadHistory("/other")).toEqual([]);
    expect(loadHistory(null)).toEqual([]);
  });

  it("shares history across separator and trailing-slash spellings", () => {
    saveHistory("C:\\p\\", ["a"]);
    expect(loadHistory("C:/p")).toEqual(["a"]);
  });

  it("saves the old project's history and loads the new project's history on a project switch", () => {
    saveHistory("/other", ["from other"]);
    useConsole.setState({ history: ["from p"] });
    project.listener!({ project: { root: "/other" } }, { project: { root: "/p" } });
    expect(loadHistory("/p")).toEqual(["from p"]);
    expect(useConsole.getState().history).toEqual(["from other"]);
  });

  it("keeps executing when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(loadHistory("/p")).toEqual([]);
    expect(() => saveHistory("/p", ["x"])).not.toThrow();
    expect(() => execute("x = 1")).not.toThrow();
    expect(useConsole.getState().history).toEqual(["x = 1"]);
  });

  it("loads saved history when the store module initialises for the open project", async () => {
    localStorage.setItem("openidea.pythonConsole.history.v1:/p", JSON.stringify(["saved"]));
    vi.resetModules();
    const fresh = await import("./store");
    expect(fresh.useConsole.getState().history).toEqual(["saved"]);
  });
});
