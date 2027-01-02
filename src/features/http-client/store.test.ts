import type { Channel } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import {
  IpcError,
  type HttpEnvironmentSource,
  type HttpExchange,
  type HttpRequestBlock,
  type HttpStreamEvent,
} from "@/platform/ipc";
import {
  cancelRunning,
  copyAsCurl,
  effectiveEnvironment,
  effectiveEnvironmentSource,
  loadEnvironments,
  openEnvironmentFile,
  resetHttpClient,
  runAll,
  runRequest,
  selectEntry,
  selectRunning,
  setEnvironment,
  setEnvironmentSource,
  useHttpClient,
} from "./store";

const backend = vi.hoisted(() => ({
  httpEnvironmentFile: vi.fn(),
  httpEnvironmentSources: vi.fn(),
  httpEnvironments: vi.fn(),
  httpCurl: vi.fn(),
  httpExecute: vi.fn(),
  httpExecuteStream: vi.fn(),
  httpHistoryGet: vi.fn(),
  httpRequests: vi.fn(),
  httpRunSteps: vi.fn(),
  cancelRequest: vi.fn(),
  httpSignInAnswer: vi.fn(),
  oauthCallbackBegin: vi.fn(),
  oauthCallbackClose: vi.fn(),
  oauthCallbackWait: vi.fn(),
}));
const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock("@/platform/openUrl", () => ({ openExternalUrl }));
vi.mock("@/platform/phoneApp", () => ({ isPhoneApp: () => false }));
const web = vi.hoisted(() => ({ mode: false }));
vi.mock("@/platform/webBridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/webBridge")>()),
  isWebMode: () => web.mode,
}));
const writeClipboardText = vi.hoisted(() => vi.fn());
vi.mock("@/platform/clipboard", () => ({ writeClipboardText }));
const notify = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class MockChannel<T> {
    onmessage: (msg: T) => void = () => {};
    constructor(onmessage?: (msg: T) => void) {
      if (onmessage) this.onmessage = onmessage;
    }
  },
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  // The command answers with a `Result`; the tests stub the blocks alone.
  const httpRequests = async (text: string) => ({ status: "ok", data: await backend.httpRequests(text) });
  return { ...actual, commands: { ...actual.commands, ...backend, httpRequests } };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  showServiceView: vi.fn(),
  notifications: () => ({ notify }),
}));

const path = "/project/batch.http";
const text = "### First\nGET {{baseUrl}}/first\n\n### Second\nGET {{baseUrl}}/second\n";
const blocks: HttpRequestBlock[] = [
  {
    index: 0,
    name: "First",
    method: "GET",
    url: "{{baseUrl}}/first",
    line: 1,
    startLine: 1,
    endLine: 2,
    kind: "request",
  },
  {
    index: 1,
    name: "Second",
    method: "GET",
    url: "{{baseUrl}}/second",
    line: 4,
    startLine: 4,
    endLine: 4,
    kind: "request",
  },
];
const exchange: HttpExchange = {
  entry: {
    id: "test",
    timeMs: null,
    name: null,
    method: "GET",
    url: "http://127.0.0.1/first",
    status: 200,
    totalMs: null,
    file: path,
    error: null,
  },
  request: { name: null, method: "GET", url: "http://127.0.0.1/first", headers: [], body: null },
  response: null,
};
const ok = <T>(data: T) => ({ status: "ok" as const, data });
const initial = useHttpClient.getState();

const defaultSources: HttpEnvironmentSource[] = [
  { dir: "/project", label: "http-client.env.json", environments: ["A", "B"], error: null },
];

beforeEach(() => {
  localStorage.clear();
  useHttpClient.setState(initial);
  vi.resetAllMocks();
  web.mode = false;
  backend.httpEnvironmentSources.mockResolvedValue(ok(defaultSources));
  backend.httpEnvironments.mockResolvedValue(ok(["A", "B"]));
  backend.httpExecute.mockResolvedValue(ok(exchange));
  backend.httpExecuteStream.mockImplementation((request, filePath, body, index, env, envPath, overrides, envDir) =>
    backend.httpExecute(request, filePath, body, index, env, envPath, overrides, envDir),
  );
  backend.httpRequests.mockResolvedValue(blocks);
  backend.httpRunSteps.mockResolvedValue(ok([]));
});

it.each(["A", null])("keeps the starting environment %s throughout a batch", async (startingEnvironment) => {
  useHttpClient.setState({ environments: { [path]: ["A", "B"] } });
  setEnvironment(path, startingEnvironment);
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  backend.httpExecute.mockImplementationOnce(async () => {
    await holdFirst;
    return ok(exchange);
  });

  const batch = runAll(path, text);
  await vi.waitFor(() =>
    expect(backend.httpExecute).toHaveBeenCalledExactlyOnceWith(
      expect.any(Number),
      path,
      text,
      0,
      startingEnvironment,
      null,
      [],
      null,
    ),
  );
  setEnvironment(path, "B");
  releaseFirst();
  await batch;
  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    2,
    expect.any(Number),
    path,
    text,
    1,
    startingEnvironment,
    null,
    [],
    null,
  );

  await runAll(path, text);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(3, expect.any(Number), path, text, 0, "B", null, [], null);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(4, expect.any(Number), path, text, 1, "B", null, [], null);
  await runRequest(path, text, 1);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(5, expect.any(Number), path, text, 1, "B", null, [], null);
});

it.each(["A", "missing"])("validates the starting choice %s once when environments load", async (choice) => {
  setEnvironment(path, choice);
  let finishLoading!: (value: ReturnType<typeof ok<HttpEnvironmentSource[]>>) => void;
  backend.httpEnvironmentSources.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLoading = resolve;
      }),
  );
  const batch = runAll(path, text);
  await vi.waitFor(() => expect(backend.httpEnvironmentSources).toHaveBeenCalledExactlyOnceWith(path));
  setEnvironment(path, "B");
  finishLoading(ok(defaultSources));
  await batch;
  const environment = choice === "A" ? "A" : null;
  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    1,
    expect.any(Number),
    path,
    text,
    0,
    environment,
    null,
    [],
    null,
  );
  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    2,
    expect.any(Number),
    path,
    text,
    1,
    environment,
    null,
    [],
    null,
  );
});

function response(id: string): HttpExchange {
  return { ...exchange, entry: { ...exchange.entry, id } };
}

it("keeps 100 history rows and the four most recently used exchanges", async () => {
  for (let n = 0; n < 101; n++) {
    backend.httpExecute.mockResolvedValueOnce(ok(response(String(n))));
    // oxlint-disable-next-line no-await-in-loop -- each request mutates the shared history/exchanges store in order
    await runRequest(null, text, 0);
  }
  const state = useHttpClient.getState();
  expect(state.history).toHaveLength(100);
  expect(state.history.at(-1)?.id).toBe("1");
  expect(state.exchanges).toHaveLength(4);

  await selectEntry("97"); // Touch the oldest resident before opening a cold row.
  backend.httpHistoryGet.mockResolvedValueOnce(ok(response("1")));
  await selectEntry("1");
  await selectEntry("97");
  expect(backend.httpHistoryGet.mock.calls).toEqual([["1"]]);
  expect(useHttpClient.getState().exchanges.map((e) => e.entry.id)).toEqual(["97", "1", "100", "99"]);
});

it("keeps the latest selection when two cold reads finish out of order", async () => {
  let finishFirst!: (result: ReturnType<typeof ok<HttpExchange>>) => void;
  const first = new Promise<ReturnType<typeof ok<HttpExchange>>>((resolve) => {
    finishFirst = resolve;
  });
  backend.httpHistoryGet.mockReturnValueOnce(first).mockResolvedValueOnce(ok(response("b")));
  const pending = selectEntry("a");
  await selectEntry("b");
  finishFirst(ok(response("a")));
  await pending;
  const { selected, exchanges } = useHttpClient.getState();
  expect(selected).toBe("b");
  expect(exchanges).toEqual([response("b")]);
});

it("lists failed tests along with a response handler error", async () => {
  backend.httpExecute.mockResolvedValueOnce(
    ok({
      ...exchange,
      script: {
        tests: [
          { name: "status is 201", passed: false, message: "got 200" },
          { name: "has body", passed: true, message: null },
          { name: "has token", passed: false, message: null },
        ],
        logs: [],
        error: "boom is not defined",
      },
    }),
  );
  await runRequest(null, text, 0);
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    level: "warning",
    title: "Response handler error",
    body: "boom is not defined\nstatus is 201: got 200\nhas token",
    key: "http-script",
  });
});

const caller = "/project/caller.http";

function requestBlock(partial: Partial<HttpRequestBlock> & { index: number; kind?: string }): HttpRequestBlock {
  return {
    name: null,
    method: "GET",
    url: "https://example.test/x",
    line: partial.index,
    startLine: partial.index,
    endLine: partial.index,
    ...partial,
  } as HttpRequestBlock;
}

it("run executes steps in order", async () => {
  const file = "run #login\n";
  const login = "GET https://example.test/login\n";
  const orders = "POST https://example.test/orders\n";
  backend.httpRequests.mockImplementation(async (body: string) => {
    if (body === file) return [requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })];
    if (body === login)
      return [requestBlock({ index: 2, method: "GET", url: "https://example.test/login", kind: "request" })];
    return [requestBlock({ index: 4, method: "POST", url: "https://example.test/orders", kind: "request" })];
  });
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/auth.http", text: login, index: 2, overrides: [] },
      { file: "/project/orders.http", text: orders, index: 4, overrides: [["token", "abc"]] },
    ]),
  );

  expect(await runRequest(caller, file, 0)).toBe(true);

  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    1,
    expect.any(Number),
    "/project/auth.http",
    login,
    2,
    null,
    caller,
    [],
    null,
  );
  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    2,
    expect.any(Number),
    "/project/orders.http",
    orders,
    4,
    null,
    caller,
    [["token", "abc"]],
    null,
  );
});

it("a step gets the env_path of the calling file", async () => {
  useHttpClient.setState({ environments: { [caller]: ["dev"] }, envByFile: { [caller]: "dev" } });
  const file = "run ./auth.http\n";
  const step = "GET https://{{host}}/login\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "./auth.http", kind: "run" })]
      : [requestBlock({ index: 0, method: "GET", url: "https://{{host}}/login", kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(ok([{ file: "/project/auth.http", text: step, index: 0, overrides: [] }]));

  await runRequest(caller, file, 0);

  expect(backend.httpExecute).toHaveBeenCalledExactlyOnceWith(
    expect.any(Number),
    "/project/auth.http",
    step,
    0,
    "dev",
    caller,
    [],
    null,
  );
});

it("nested run steps get the env_path of the starting file", async () => {
  useHttpClient.setState({ environments: { [caller]: ["dev"] }, envByFile: { [caller]: "dev" } });
  const file = "run ./orders.http\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "./orders.http", kind: "run" })]
      : [requestBlock({ index: 0, kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/orders.http", text: "GET /a\n", index: 0, overrides: [] },
      { file: "/project/leaf.http", text: "GET /b\n", index: 1, overrides: [["host", "outer"]] },
    ]),
  );

  await runRequest(caller, file, 0);

  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    1,
    expect.any(Number),
    "/project/orders.http",
    "GET /a\n",
    0,
    "dev",
    caller,
    [],
    null,
  );
  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    2,
    expect.any(Number),
    "/project/leaf.http",
    "GET /b\n",
    1,
    "dev",
    caller,
    [["host", "outer"]],
    null,
  );
});

it("a preparation error stops the remaining steps", async () => {
  const file = "run #login\n";
  backend.httpRequests.mockResolvedValue([requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })]);
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/a.http", text: "GET /a\n", index: 0, overrides: [] },
      { file: "/project/b.http", text: "GET /b\n", index: 0, overrides: [] },
    ]),
  );
  backend.httpExecute.mockResolvedValueOnce({
    status: "error",
    error: { kind: "invalidInput", message: "line 1 is a run directive, not a request" },
  });

  expect(await runRequest(caller, file, 0)).toBe(false);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ level: "error", title: "Cannot send the request", key: "http-run" }),
  );
});

it("a network error does not stop the run", async () => {
  const file = "run #login\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })]
      : [requestBlock({ index: 0, kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/a.http", text: "GET /a\n", index: 0, overrides: [] },
      { file: "/project/b.http", text: "GET /b\n", index: 0, overrides: [] },
    ]),
  );
  backend.httpExecute
    .mockResolvedValueOnce(ok({ ...exchange, entry: { ...exchange.entry, id: "net", error: "dns" } }))
    .mockResolvedValueOnce(ok(exchange));

  expect(await runRequest(caller, file, 0)).toBe(true);
  expect(backend.httpExecute).toHaveBeenCalledTimes(2);
  expect(notify).not.toHaveBeenCalled();
});

it("Run All with run lines and ordinary requests", async () => {
  const file = "run #login\n###\nGET https://example.test/next\n";
  const step = "GET https://example.test/login\n";
  const fileBlocks = [
    requestBlock({ index: 0, method: "RUN", url: "#login", line: 0, startLine: 0, endLine: 0, kind: "run" }),
    requestBlock({
      index: 1,
      method: "GET",
      url: "https://example.test/next",
      line: 2,
      startLine: 2,
      endLine: 2,
      kind: "request",
    }),
  ];
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === step
      ? [requestBlock({ index: 0, method: "GET", url: "https://example.test/login", kind: "request" })]
      : fileBlocks,
  );
  backend.httpRunSteps.mockResolvedValue(ok([{ file: "/project/auth.http", text: step, index: 0, overrides: [] }]));
  useHttpClient.setState({ environments: { [caller]: ["dev"] }, envByFile: { [caller]: "dev" } });

  await runAll(caller, file);

  expect(backend.httpExecute).toHaveBeenNthCalledWith(
    1,
    expect.any(Number),
    "/project/auth.http",
    step,
    0,
    "dev",
    caller,
    [],
    null,
  );
  expect(backend.httpExecute).toHaveBeenNthCalledWith(2, expect.any(Number), caller, file, 1, "dev", null, [], null);
});

it("Stop in the calling file cancels the current and remaining steps", async () => {
  const file = "run #login\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })]
      : [requestBlock({ index: 0, kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/a.http", text: "GET /a\n", index: 0, overrides: [] },
      { file: "/project/b.http", text: "GET /b\n", index: 0, overrides: [] },
    ]),
  );
  let rejectFirst!: (error: unknown) => void;
  backend.httpExecute.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }),
  );

  const pending = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));
  expect(useHttpClient.getState().running).toMatchObject({ path: caller, index: 0 });
  rejectFirst(new IpcError({ kind: "cancelled", message: "cancelled" }));

  expect(await pending).toBe(false);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(notify).not.toHaveBeenCalled();
});

it("the pending Services row shows the method and address of the current step", async () => {
  const file = "run #login\n";
  const step = "POST https://example.test/orders\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })]
      : [requestBlock({ index: 1, method: "POST", url: "https://example.test/orders", kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(ok([{ file: "/project/orders.http", text: step, index: 1, overrides: [] }]));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  backend.httpExecute.mockImplementationOnce(async () => {
    await hold;
    return ok(exchange);
  });

  const pending = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(useHttpClient.getState().running?.method).toBe("POST"));
  expect(useHttpClient.getState().running).toMatchObject({
    path: caller,
    index: 0,
    method: "POST",
    url: "https://example.test/orders",
  });
  release();
  expect(await pending).toBe(true);
});

/** A `run` of two steps on the caller's line 0. */
function twoSteps() {
  const file = "run #login\n";
  backend.httpRequests.mockImplementation(async (body: string) =>
    body === file
      ? [requestBlock({ index: 0, method: "RUN", url: "#login", kind: "run" })]
      : [requestBlock({ index: 0, kind: "request" })],
  );
  backend.httpRunSteps.mockResolvedValue(
    ok([
      { file: "/project/a.http", text: "GET /a\n", index: 0, overrides: [] },
      { file: "/project/b.http", text: "GET /b\n", index: 0, overrides: [] },
    ]),
  );
  return file;
}

function held<T>(value: T) {
  let release!: () => void;
  const promise = new Promise<T>((resolve) => {
    release = () => resolve(value);
  });
  return { promise, release };
}

it("Stop, pressed as a step succeeds, sends no further step", async () => {
  const file = twoSteps();
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);

  const pending = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));
  cancelRunning();
  first.release();

  expect(await pending).toBe(false);
  expect(backend.cancelRequest).toHaveBeenCalledTimes(1);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(useHttpClient.getState().running).toBeNull();
});

it("Stop works while the run expands and between its steps", async () => {
  const file = twoSteps();
  const expanding = held(ok([{ file: "/project/a.http", text: "GET /a\n", index: 0, overrides: [] }]));
  backend.httpRunSteps.mockReturnValueOnce(expanding.promise);
  let pending = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpRunSteps).toHaveBeenCalledTimes(1));
  expect(useHttpClient.getState().running).toMatchObject({ path: caller, index: 0 });
  cancelRunning();
  const request = useHttpClient.getState().running?.request;
  expanding.release();
  expect(await pending).toBe(false);
  expect(backend.httpExecute).not.toHaveBeenCalled();

  expect(backend.httpRunSteps).toHaveBeenCalledWith(request, caller, file, 0);
  expect(backend.cancelRequest).toHaveBeenCalledWith(request);
  expect(backend.httpEnvironments).not.toHaveBeenCalled();
  expect(backend.httpRequests).toHaveBeenCalledTimes(1);
  const parsing = held([requestBlock({ index: 0 })]);
  const parse = backend.httpRequests.getMockImplementation()!;
  backend.httpRequests.mockImplementation((body: string) => (body === "GET /b\n" ? parsing.promise : parse(body)));
  pending = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpRequests).toHaveBeenCalledWith("GET /b\n"));
  // Stop stays enabled between steps.
  expect(useHttpClient.getState().running).toMatchObject({ path: caller, index: 0 });
  cancelRunning();
  parsing.release();
  expect(await pending).toBe(false);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(useHttpClient.getState().running).toBeNull();
});

it("another request abandons the steps of a run", async () => {
  const file = twoSteps();
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);

  const run = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));
  const other = runRequest(caller, "GET /other\n", 0);
  first.release();

  expect(await run).toBe(false);
  expect(await other).toBe(true);
  expect(backend.httpExecute).toHaveBeenCalledTimes(2);
});

it("a preparation error stops Run All before the next request", async () => {
  backend.httpExecute.mockResolvedValueOnce({
    status: "error",
    error: { kind: "invalidInput", message: "pre-request script failed" },
  });
  await runAll(path, text);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: "pre-request script failed" }));
});

it("a network error leaves Run All free to send the next request", async () => {
  backend.httpExecute.mockResolvedValueOnce(ok({ ...exchange, entry: { ...exchange.entry, error: "offline" } }));
  await runAll(path, text);
  expect(backend.httpExecute).toHaveBeenCalledTimes(2);
});

it.each([cancelRunning, resetHttpClient])("cancels a single request during parsing with %s", async (stop) => {
  const parsing = held(blocks);
  backend.httpRequests.mockReturnValueOnce(parsing.promise);
  const pending = runRequest(path, text, 0);
  stop();
  parsing.release();
  expect(await pending).toBe(false);
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(useHttpClient.getState().running).toBeNull();
});

it("Stop, pressed as a request succeeds, ends Run All", async () => {
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);

  const batch = runAll(path, text);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));
  cancelRunning();
  first.release();
  await batch;

  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
});

it("clears the previous request when a new launch fails to parse", async () => {
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);
  const run = runRequest(path, text, 0);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));

  backend.httpRequests.mockRejectedValueOnce(new Error("does not parse"));
  expect(await runRequest(path, "< {%\n", 0)).toBe(false);
  first.release();

  expect(await run).toBe(false);
  expect(useHttpClient.getState().running).toBeNull();
});

it("a launch that does not parse leaves no replaced run shown as running", async () => {
  const file = twoSteps();
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);
  const run = runRequest(caller, file, 0);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));

  backend.httpRequests.mockRejectedValueOnce(new Error("does not parse"));
  expect(await runRequest(caller, "< {%\n", 0)).toBe(false);
  first.release();

  expect(await run).toBe(false);
  expect(useHttpClient.getState().running).toBeNull();
});

it.each([
  [path, "< {% %}\n"],
  [caller, "< {% %}\nrun #login\n"],
])("Run All reports a file that does not parse (%s)", async (file, contents) => {
  backend.httpRequests.mockRejectedValue(new Error("pre-request script has no request below it (line 1)"));

  await runAll(file, contents);

  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ body: "pre-request script has no request below it (line 1)" }),
  );
  expect(backend.httpExecute).not.toHaveBeenCalled();
});

it.each([cancelRunning, resetHttpClient])("cancels Run All during initial parsing with %s", async (stop) => {
  const parsing = held(blocks);
  backend.httpRequests.mockReturnValueOnce(parsing.promise);
  const batch = runAll(path, text);
  const running = useHttpClient.getState().running;
  stop();
  parsing.release();
  await batch;
  expect(running?.path).toBe(path);
  expect(backend.httpEnvironments).not.toHaveBeenCalled();
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(useHttpClient.getState().running).toBeNull();
});

it("cancels Run All while loading environments", async () => {
  const loading = held(ok(defaultSources));
  backend.httpEnvironmentSources.mockReturnValueOnce(loading.promise);
  const batch = runAll(path, text);
  await vi.waitFor(() => expect(backend.httpEnvironmentSources).toHaveBeenCalled());
  resetHttpClient();
  loading.release();
  await batch;
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(useHttpClient.getState().environments).toEqual({});
  expect(useHttpClient.getState().environmentSources).toEqual({});
});

it.each(["single", "all"])("ignores an exchange completed after switching projects (%s)", async (mode) => {
  const first = held(ok(exchange));
  backend.httpExecute.mockReturnValueOnce(first.promise);
  const pending = mode === "single" ? runRequest(path, text, 0) : runAll(path, text);
  await vi.waitFor(() => expect(backend.httpExecute).toHaveBeenCalledTimes(1));
  resetHttpClient();
  first.release();
  await pending;
  expect(useHttpClient.getState().exchanges).toEqual([]);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
});

it("stops copying when the project changes during environment loading", async () => {
  setEnvironment(path, "missing");
  const copy = copyAsCurl(path, text, 0);
  resetHttpClient();
  await copy;
  expect(backend.httpCurl).not.toHaveBeenCalled();
});

it("keeps the clipboard when the project changes during conversion", async () => {
  backend.httpCurl.mockResolvedValue(ok("curl example.com"));
  const copy = copyAsCurl(null, text, 0);
  resetHttpClient();
  await copy;
  expect(writeClipboardText).not.toHaveBeenCalled();
});

it("remembers explicit environment source per file and passes it to Run, Run All, Copy as cURL and Add Environment File", async () => {
  const listA = "/scratches/requests/orders/list.http";
  const listB = "/scratches/requests/orders/other.http";
  const sources: HttpEnvironmentSource[] = [
    {
      dir: "/scratches/requests/orders",
      label: "requests/orders/http-client.env.json",
      environments: ["dev", "orders-only"],
      error: null,
    },
    {
      dir: "/scratches/requests",
      label: "requests/http-client.env.json",
      environments: ["dev", "shared-only"],
      error: null,
    },
  ];
  backend.httpEnvironmentSources.mockResolvedValue(ok(sources));
  backend.httpCurl.mockResolvedValue(ok("curl https://shared.test/orders"));
  backend.httpEnvironmentFile.mockResolvedValue(ok("/scratches/requests/http-client.private.env.json"));

  // Default (no choice made): envDir is null (nearest source applies).
  await loadEnvironments(listA);
  expect(effectiveEnvironmentSource(listA)).toBeNull();
  setEnvironment(listA, "orders-only");
  expect(effectiveEnvironment(listA)).toBe("orders-only");

  // Explicit choice for listA does not affect listB and persists in localStorage.
  setEnvironmentSource(listA, "/scratches/requests");
  expect(effectiveEnvironmentSource(listA)).toBe("/scratches/requests");
  expect(effectiveEnvironmentSource(listB)).toBeNull();
  expect(JSON.parse(localStorage.getItem("openidea.httpClient.environmentSources")!)).toEqual({
    [listA]: "/scratches/requests",
  });
  // `orders-only` is not in the selected source, so effectiveEnvironment clears to null until a valid env is chosen.
  expect(effectiveEnvironment(listA)).toBeNull();

  setEnvironment(listA, "dev");
  expect(effectiveEnvironment(listA)).toBe("dev");

  await runRequest(listA, text, 0);
  expect(backend.httpExecute).toHaveBeenLastCalledWith(
    expect.any(Number),
    listA,
    text,
    0,
    "dev",
    null,
    [],
    "/scratches/requests",
  );

  // Run All keeps the starting source throughout the batch even if the user changes it mid-batch.
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  backend.httpExecute.mockImplementationOnce(async () => {
    await holdFirst;
    return ok(exchange);
  });
  const batch = runAll(listA, text);
  await vi.waitFor(() =>
    expect(backend.httpExecute).toHaveBeenLastCalledWith(
      expect.any(Number),
      listA,
      text,
      0,
      "dev",
      null,
      [],
      "/scratches/requests",
    ),
  );
  setEnvironmentSource(listA, "/scratches/requests/orders");
  releaseFirst();
  await batch;
  expect(backend.httpExecute).toHaveBeenLastCalledWith(
    expect.any(Number),
    listA,
    text,
    1,
    "dev",
    null,
    [],
    "/scratches/requests",
  );

  // Copy as cURL and openEnvironmentFile use the current selected source.
  setEnvironmentSource(listA, "/scratches/requests");
  await copyAsCurl(listA, text, 0);
  expect(backend.httpCurl).toHaveBeenCalledWith(listA, text, 0, "dev", "/scratches/requests");

  await openEnvironmentFile(listA, true);
  expect(backend.httpEnvironmentFile).toHaveBeenCalledWith(listA, true, "/scratches/requests");

  // If a remembered source disappears from disk, fall back to the default (null).
  backend.httpEnvironmentSources.mockResolvedValueOnce(ok([sources[0]!]));
  await loadEnvironments(listA);
  expect(effectiveEnvironmentSource(listA)).toBeNull();
});

it.each([
  { kind: "protocol" as const, message: "command http_environment_sources is not available remotely" },
  {
    kind: "unavailable" as const,
    message: "openidea-server 0.1.61: command http_environment_sources is not available remotely",
  },
  { kind: "unavailable" as const, message: "command http_environment_sources is not available" },
])("falls back to httpEnvironments when remote server returns $kind", async (error) => {
  backend.httpEnvironmentSources.mockResolvedValueOnce({ status: "error", error });
  backend.httpEnvironments.mockResolvedValueOnce(ok(["dev"]));
  expect(await loadEnvironments(path)).toEqual(["dev"]);
  expect(useHttpClient.getState().environments[path]).toEqual(["dev"]);
  expect(notify).not.toHaveBeenCalled();
});

it("drops envDir override when discovered sources collapse to a single source", async () => {
  const list = "/proj/api/orders/list.http";
  const two: HttpEnvironmentSource[] = [
    { dir: "/proj/api/orders", label: "api/orders/http-client.env.json", environments: ["dev"], error: null },
    { dir: "/proj/api", label: "api/http-client.private.env.json", environments: ["dev"], error: null },
  ];
  backend.httpEnvironmentSources.mockResolvedValueOnce(ok(two));
  await loadEnvironments(list);
  setEnvironmentSource(list, "/proj/api");
  expect(effectiveEnvironmentSource(list)).toBe("/proj/api");

  // Deleting orders/http-client.env.json leaves a single source matching the remembered dir.
  backend.httpEnvironmentSources.mockResolvedValueOnce(
    ok([{ dir: "/proj/api", label: "api/http-client.private.env.json", environments: ["dev", "prod"], error: null }]),
  );
  await loadEnvironments(list);
  expect(effectiveEnvironmentSource(list)).toBeNull();
});

it("openEnvironmentFile validates stale remembered source before opening and ignores superseded loads", async () => {
  const list = "/scratches/requests/orders/list.http";
  // Simulate a stale localStorage choice before environments have loaded.
  setEnvironmentSource(list, "/scratches/requests");
  backend.httpEnvironmentSources.mockResolvedValueOnce(
    ok([
      {
        dir: "/scratches/requests/orders",
        label: "requests/orders/http-client.env.json",
        environments: ["dev"],
        error: null,
      },
    ]),
  );
  backend.httpEnvironmentFile.mockResolvedValueOnce(ok("/scratches/requests/orders/http-client.private.env.json"));

  await openEnvironmentFile(list, true);
  expect(backend.httpEnvironmentFile).toHaveBeenCalledWith(list, true, null);

  // Concurrent loadEnvironments: an earlier slow reply must not overwrite a newer reply.
  const first = held(
    ok([
      {
        dir: "/scratches/requests/orders",
        label: "requests/orders/http-client.env.json",
        environments: ["stale"],
        error: null,
      },
    ]),
  );
  const second = held(
    ok([
      {
        dir: "/scratches/requests/orders",
        label: "requests/orders/http-client.env.json",
        environments: ["fresh"],
        error: null,
      },
    ]),
  );
  backend.httpEnvironmentSources.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const p1 = loadEnvironments(list);
  const p2 = loadEnvironments(list);
  second.release();
  await p2;
  first.release();
  await p1;
  expect(useHttpClient.getState().environments[list]).toEqual(["fresh"]);

  // Superseded earlier load waits for the newer load instead of letting callers proceed with unvalidated localStorage state.
  const list2 = "/scratches/requests/orders/raced.http";
  setEnvironmentSource(list2, "/scratches/requests");
  const firstRaced = held(
    ok([
      {
        dir: "/scratches/requests/orders",
        label: "requests/orders/http-client.env.json",
        environments: ["dev"],
        error: null,
      },
    ]),
  );
  const secondRaced = held(
    ok([
      {
        dir: "/scratches/requests/orders",
        label: "requests/orders/http-client.env.json",
        environments: ["dev"],
        error: null,
      },
    ]),
  );
  backend.httpEnvironmentSources.mockReturnValueOnce(firstRaced.promise).mockReturnValueOnce(secondRaced.promise);
  backend.httpEnvironmentFile.mockResolvedValueOnce(ok("/scratches/requests/orders/http-client.private.env.json"));

  const opening = openEnvironmentFile(list2, true);
  await vi.waitFor(() => expect(backend.httpEnvironmentSources).toHaveBeenCalledWith(list2));
  const newerLoad = loadEnvironments(list2);
  firstRaced.release();
  await Promise.resolve();
  expect(backend.httpEnvironmentFile).not.toHaveBeenCalledWith(list2, expect.anything(), expect.anything());
  secondRaced.release();
  await Promise.all([opening, newerLoad]);
  expect(backend.httpEnvironmentFile).toHaveBeenCalledWith(list2, true, null);
});

it("streams response headers and chunks live into state and lets the user toggle between history and live", async () => {
  let channel!: Channel<HttpStreamEvent>;
  let finish!: (value: ReturnType<typeof ok<HttpExchange>>) => void;
  backend.httpExecuteStream.mockImplementationOnce(
    (_req, _path, _text, _index, _env, _envPath, _overrides, _envDir, onEvent: Channel<HttpStreamEvent>) => {
      channel = onEvent;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  );
  const older = response("old");
  useHttpClient.setState({ history: [older.entry], exchanges: [older], selected: "old" });

  const pending = runRequest(path, text, 0);
  await vi.waitFor(() => expect(backend.httpExecuteStream).toHaveBeenCalledTimes(1));
  expect(useHttpClient.getState().viewingLive).toBe(true);

  channel.onmessage({
    type: "head",
    request: { name: "SSE", method: "GET", url: "http://127.0.0.1/events", headers: [], body: null },
    status: 200,
    statusText: "OK",
    version: "HTTP/1.1",
    headers: [["content-type", "text/event-stream"]],
    contentType: "text/event-stream",
    redirects: [],
    ttfbMs: 12,
    binary: false,
  });
  expect(useHttpClient.getState().running?.live?.response).toMatchObject({
    status: 200,
    body: "",
    size: 0,
  });

  channel.onmessage({ type: "chunk", text: "data: one\n\n", size: 11, truncated: false, elapsedMs: 25 });
  channel.onmessage({ type: "chunk", text: "data: two\n\n", size: 22, truncated: false, elapsedMs: 50 });
  expect(useHttpClient.getState().running?.live?.response).toMatchObject({ body: "data: one\n\n", size: 11 });
  await vi.waitFor(() =>
    expect(useHttpClient.getState().running?.live?.response).toMatchObject({
      body: "data: one\n\ndata: two\n\n",
      size: 22,
      totalMs: 50,
    }),
  );

  // Peeking at an earlier history row does not stop the stream; selectRunning switches back.
  await selectEntry("old");
  expect(useHttpClient.getState().viewingLive).toBe(false);
  selectRunning();
  expect(useHttpClient.getState().viewingLive).toBe(true);

  const finalExchange: HttpExchange = {
    ...exchange,
    entry: { ...exchange.entry, id: "done" },
    response: {
      status: 200,
      statusText: "OK",
      version: "HTTP/1.1",
      headers: [["content-type", "text/event-stream"]],
      contentType: "text/event-stream",
      redirects: [],
      body: "data: one\n\ndata: two\n\n",
      size: 22,
      truncated: false,
      stopped: false,
      ttfbMs: 12,
      totalMs: 60,
    },
  };
  finish(ok(finalExchange));
  expect(await pending).toBe(true);
  expect(useHttpClient.getState().running).toBeNull();
  expect(useHttpClient.getState().selected).toBe("done");

  // Late frames arriving after resolution are ignored.
  channel.onmessage({ type: "chunk", text: "stale", size: 27, truncated: false, elapsedMs: 70 });
  expect(useHttpClient.getState().running).toBeNull();
});

it.each([
  { kind: "protocol" as const, message: "command http_execute_stream is not available remotely" },
  { kind: "unavailable" as const, message: "command http_execute_stream is not available" },
])("falls back to httpExecute when remote server lacks http_execute_stream ($kind)", async (error) => {
  backend.httpExecuteStream.mockResolvedValueOnce({ status: "error", error });
  backend.httpExecute.mockResolvedValueOnce(ok(response("legacy")));
  expect(await runRequest(path, text, 0)).toBe(true);
  expect(backend.httpExecute).toHaveBeenCalledTimes(1);
  expect(useHttpClient.getState().selected).toBe("legacy");
  expect(notify).not.toHaveBeenCalled();
});

it("does not send the request again when streaming fails for another reason", async () => {
  const error = { kind: "notFound" as const, message: "body.json not found" };
  backend.httpExecuteStream.mockResolvedValueOnce({ status: "error", error });
  await runRequest(path, text, 0);
  expect(backend.httpExecute).not.toHaveBeenCalled();
});

/** A promise settled from outside. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const signIn: HttpStreamEvent = {
  type: "signIn",
  state: "s1",
  url: "https://a.test/authorize?tenant=1&state=s1",
  port: 0,
  path: "/callback",
  redirectUri: null,
};

/** A host that asks for `event` and sends the request once the window answered; what it was told. */
function hostAsking(event: HttpStreamEvent) {
  const answered = deferred<unknown>();
  backend.cancelRequest.mockResolvedValue(null);
  backend.httpSignInAnswer.mockImplementation(async (_state, answer) => {
    answered.resolve(answer);
    return ok(null);
  });
  backend.httpExecuteStream.mockImplementation(async (...args: unknown[]) => {
    (args.at(-1) as Channel<HttpStreamEvent>).onmessage(event);
    await answered.promise;
    return ok(exchange);
  });
  return answered.promise;
}

it("signs in in the browser and sends the request with the answer", async () => {
  const answered = hostAsking(signIn);
  const browser = deferred<string>();
  backend.oauthCallbackBegin.mockResolvedValue(ok({ id: 7, redirectUri: "http://127.0.0.1:5000/callback" }));
  backend.oauthCallbackWait.mockImplementation(async () => ok(await browser.promise));

  const run = runRequest(path, text, 0);
  await vi.waitFor(() => expect(useHttpClient.getState().running?.signInUrl).toBeTruthy());
  const page = "https://a.test/authorize?tenant=1&state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback";
  expect(useHttpClient.getState().running?.signInUrl).toBe(page);
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(page);
  expect(backend.oauthCallbackBegin).toHaveBeenCalledWith(0, "/callback");
  expect(backend.oauthCallbackWait).toHaveBeenCalledWith(7, "s1", expect.any(Number));

  browser.resolve("code=c&state=s1");
  expect(await answered).toEqual({
    type: "returned",
    redirectUri: "http://127.0.0.1:5000/callback",
    query: "code=c&state=s1",
  });
  expect(await run).toBe(true);
});

it("sends the configured redirect URL as it is", async () => {
  const answered = hostAsking({ ...signIn, port: 8080, path: "/a", redirectUri: "http://localhost:8080/a" });
  backend.oauthCallbackBegin.mockResolvedValue(ok({ id: 7, redirectUri: "http://127.0.0.1:8080/a" }));
  backend.oauthCallbackWait.mockResolvedValue(ok("code=c&state=s1"));
  await runRequest(path, text, 0);
  await answered;
  expect(backend.oauthCallbackBegin).toHaveBeenCalledWith(8080, "/a");
  expect(new URL(openExternalUrl.mock.calls[0]![0]).searchParams.get("redirect_uri")).toBe("http://localhost:8080/a");
});

it("tells the host why nobody can sign in", async () => {
  const taken = hostAsking(signIn);
  const error = { kind: "io", message: "Can't listen for the browser's answer on port 1" };
  backend.oauthCallbackBegin.mockResolvedValue({ status: "error", error });
  await runRequest(path, text, 0);
  expect(await taken).toEqual({ type: "failed", message: error.message });

  web.mode = true;
  const remote = hostAsking(signIn);
  await runRequest(path, text, 0);
  expect(await remote).toMatchObject({ type: "failed", message: expect.stringContaining("desktop app") });
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("stops listening for the browser when the request is stopped", async () => {
  hostAsking(signIn);
  const stopped = deferred<unknown>();
  backend.httpExecuteStream.mockImplementation(async (...args: unknown[]) => {
    (args.at(-1) as Channel<HttpStreamEvent>).onmessage(signIn);
    return stopped.promise;
  });
  const cancelled = { status: "error", error: { kind: "cancelled", message: "cancelled" } };
  const browser = deferred<unknown>();
  backend.oauthCallbackBegin.mockResolvedValue(ok({ id: 7, redirectUri: "http://127.0.0.1:5000/callback" }));
  backend.oauthCallbackWait.mockImplementation(() => browser.promise);

  const run = runRequest(path, text, 0);
  await vi.waitFor(() => expect(backend.oauthCallbackWait).toHaveBeenCalled());
  cancelRunning();
  stopped.resolve(cancelled);
  expect(await run).toBe(false);
  expect(backend.cancelRequest).toHaveBeenCalledWith(backend.oauthCallbackWait.mock.calls[0]![2]);
  browser.resolve(cancelled);
  await Promise.resolve();
  expect(backend.httpSignInAnswer).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});
