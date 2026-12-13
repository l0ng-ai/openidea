import { beforeEach, expect, it, vi } from "vitest";
import type { HttpExchange, HttpRequestBlock } from "@/platform/ipc";
import {
  cancelRunning,
  copyAsCurl,
  resetHttpClient,
  runAll,
  runRequest,
  selectEntry,
  setEnvironment,
  useHttpClient,
} from "./store";

const backend = vi.hoisted(() => ({
  httpEnvironments: vi.fn(),
  httpCurl: vi.fn(),
  httpExecute: vi.fn(),
  httpHistoryGet: vi.fn(),
  httpRequests: vi.fn(),
  cancelRequest: vi.fn(),
}));
const writeClipboardText = vi.hoisted(() => vi.fn());
vi.mock("@/platform/clipboard", () => ({ writeClipboardText }));
const notify = vi.hoisted(() => vi.fn());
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
  { index: 0, name: "First", method: "GET", url: "{{baseUrl}}/first", line: 1, startLine: 1, endLine: 2 },
  { index: 1, name: "Second", method: "GET", url: "{{baseUrl}}/second", line: 4, startLine: 4, endLine: 4 },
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

beforeEach(() => {
  localStorage.clear();
  useHttpClient.setState(initial);
  vi.resetAllMocks();
  backend.httpEnvironments.mockResolvedValue(ok(["A", "B"]));
  backend.httpExecute.mockResolvedValue(ok(exchange));
  backend.httpRequests.mockResolvedValue(blocks);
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
    expect(backend.httpExecute).toHaveBeenCalledExactlyOnceWith(expect.any(Number), path, text, 0, startingEnvironment),
  );
  setEnvironment(path, "B");
  releaseFirst();
  await batch;
  expect(backend.httpExecute).toHaveBeenNthCalledWith(2, expect.any(Number), path, text, 1, startingEnvironment);

  await runAll(path, text);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(3, expect.any(Number), path, text, 0, "B");
  expect(backend.httpExecute).toHaveBeenNthCalledWith(4, expect.any(Number), path, text, 1, "B");
  await runRequest(path, text, 1);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(5, expect.any(Number), path, text, 1, "B");
});

it.each(["A", "missing"])("validates the starting choice %s once when environments load", async (choice) => {
  setEnvironment(path, choice);
  let finishLoading!: (value: ReturnType<typeof ok<string[]>>) => void;
  backend.httpEnvironments.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLoading = resolve;
      }),
  );
  const batch = runAll(path, text);
  await vi.waitFor(() => expect(backend.httpEnvironments).toHaveBeenCalledExactlyOnceWith(path));
  setEnvironment(path, "B");
  finishLoading(ok(["A", "B"]));
  await batch;
  const environment = choice === "A" ? "A" : null;
  expect(backend.httpExecute).toHaveBeenNthCalledWith(1, expect.any(Number), path, text, 0, environment);
  expect(backend.httpExecute).toHaveBeenNthCalledWith(2, expect.any(Number), path, text, 1, environment);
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

function held<T>(value: T) {
  let release!: () => void;
  const promise = new Promise<T>((resolve) => {
    release = () => resolve(value);
  });
  return { promise, release };
}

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

it("Run All reports a file that does not parse", async () => {
  backend.httpRequests.mockRejectedValue(new Error("pre-request script has no request below it (line 1)"));

  await runAll(path, "< {% %}\n");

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
  const loading = held(ok(["A"]));
  backend.httpEnvironments.mockReturnValueOnce(loading.promise);
  const batch = runAll(path, text);
  await vi.waitFor(() => expect(backend.httpEnvironments).toHaveBeenCalled());
  resetHttpClient();
  loading.release();
  await batch;
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(useHttpClient.getState().environments).toEqual({});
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
