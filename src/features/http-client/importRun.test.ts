import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { HttpRequestBlock } from "@/platform/ipc";
import { copyAtCaret, refreshRequests, requestsField, runAtCaret, runGutterButton } from "./editor";

const backend = vi.hoisted(() => ({
  httpCurl: vi.fn(),
  httpEnvironmentSources: vi.fn(),
  httpEnvironments: vi.fn(),
  httpExecute: vi.fn(),
  httpExecuteStream: vi.fn(),
  httpRequests: vi.fn(),
  httpRunSteps: vi.fn(),
}));
const notify = vi.hoisted(() => vi.fn());
const writeClipboardText = vi.hoisted(() => vi.fn());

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
  const httpRequests = async (text: string) => ({
    status: "ok",
    data: await backend.httpRequests(text),
  });
  return {
    ...actual,
    commands: { ...actual.commands, ...backend, httpRequests },
  };
});
vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
vi.mock("@/platform/clipboard", () => ({ writeClipboardText }));

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const views: EditorView[] = [];

function block(partial: Partial<HttpRequestBlock> & { index: number; kind?: string }): HttpRequestBlock {
  return {
    name: null,
    method: "GET",
    url: "https://example.test/x",
    line: 0,
    startLine: 0,
    endLine: 0,
    ...partial,
  } as HttpRequestBlock;
}

function openAt(text: string, anchor: number): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      selection: { anchor },
      extensions: [requestsField],
    }),
  });
  views.push(view);
  return view;
}

beforeEach(() => {
  vi.resetAllMocks();
  backend.httpEnvironmentSources.mockResolvedValue(ok([]));
  backend.httpEnvironments.mockResolvedValue(ok([]));
  backend.httpExecute.mockResolvedValue(ok({}));
  backend.httpExecuteStream.mockImplementation((request, filePath, body, index, env, envPath, overrides, envDir) =>
    backend.httpExecute(request, filePath, body, index, env, envPath, overrides, envDir),
  );
  backend.httpRunSteps.mockResolvedValue(ok([]));
});

afterEach(() => {
  for (const view of views) view.destroy();
  views.length = 0;
});

it.each([
  [block({ index: 0, kind: "run", method: "RUN", url: "#login (@user=demo)" }), "#login (@user=demo)"],
  [block({ index: 0, kind: "run", method: "RUN", url: "./file.http" }), "./file.http"],
  [block({ index: 0, kind: "request" }), "GET https://example.test/x"],
  [block({ index: 0, kind: "request", name: "login" }), "login"],
] as const)("labels the gutter button for %o", (request, label) => {
  const el = runGutterButton(request);
  expect(el.getAttribute("aria-label")).toBe(`Run '${label}'`);
  expect(el.tagName).toBe("BUTTON");
  expect(el.getAttribute("type")).toBe("button");
  expect(el.title).toBe(`Run '${label}'`);
});

it("runAtCaret on a run line", async () => {
  const text = "import ./auth.http\nrun #login\n";
  backend.httpRequests.mockResolvedValue([
    block({
      index: 1,
      method: "RUN",
      url: "#login",
      line: 1,
      startLine: 1,
      endLine: 1,
      kind: "run",
    }),
  ]);
  const view = openAt(text, text.indexOf("run"));

  await runAtCaret(view, "/project/caller.http");

  expect(backend.httpRunSteps).toHaveBeenCalledExactlyOnceWith(expect.any(Number), "/project/caller.http", text, 1);
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("copyAtCaret on a run line reports an error and keeps the clipboard", async () => {
  const text = "run #login\n";
  backend.httpRequests.mockResolvedValue([
    block({
      index: 0,
      method: "RUN",
      url: "#login",
      line: 0,
      startLine: 0,
      endLine: 0,
      kind: "run",
    }),
  ]);
  backend.httpCurl.mockResolvedValue({
    status: "error",
    error: {
      kind: "invalidInput",
      message: "line 1 is a run directive, not a request",
    },
  });
  const view = openAt(text, 0);

  await copyAtCaret(view, "/project/caller.http");

  expect(writeClipboardText).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledExactlyOnceWith({
    level: "error",
    title: "Cannot convert the request to cURL",
    body: "line 1 is a run directive, not a request",
    key: "http-curl",
  });
});

it("runAtCaret on an import line notifies and sends no requests", async () => {
  const text = "import ./auth.http\nrun #login\n";
  backend.httpRequests.mockResolvedValue([
    block({
      index: 1,
      method: "RUN",
      url: "#login",
      line: 1,
      startLine: 1,
      endLine: 1,
      kind: "run",
    }),
  ]);
  const view = openAt(text, 0);

  await runAtCaret(view, "/project/caller.http");

  expect(notify).toHaveBeenCalledExactlyOnceWith({
    level: "info",
    title: "Place the caret on a request or a run line",
    key: "http-run",
  });
  expect(backend.httpExecute).not.toHaveBeenCalled();
  expect(backend.httpRunSteps).not.toHaveBeenCalled();
});

it("clears stale gutter markers when parsing fails", async () => {
  const view = openAt("GET /", 0);
  backend.httpRequests.mockResolvedValueOnce([block({ index: 0 })]).mockRejectedValueOnce(new Error("unclosed"));
  await refreshRequests(view);
  expect(view.state.field(requestsField)).toHaveLength(1);
  view.dispatch({ changes: { from: 0, insert: "< {%\n" } });
  await expect(refreshRequests(view)).rejects.toThrow("unclosed");
  expect(view.state.field(requestsField)).toEqual([]);
});
