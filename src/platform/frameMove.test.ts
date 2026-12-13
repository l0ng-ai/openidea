import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { prepareFrameMove, registerFrameDocument } from "./popupFrame";

const bridgeSource = readFileSync("src/features/plugins/views/frame-bridge.js", "utf8");
const popupSource = readFileSync("public/tool-window.js", "utf8");
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function bridge() {
  const parent = { postMessage: vi.fn() };
  const handlers = new Map<string, Array<(event: unknown) => void>>();
  const guest = {
    parent,
    openidea: undefined as unknown,
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = handlers.get(type) ?? [];
      list.push(fn);
      handlers.set(type, list);
    },
  };
  new Function("window", "document", "const boot = " + bridgeSource + "\nboot(null);")(guest, {
    documentElement: document.createElement("html"),
  });
  const api = guest.openidea as { onBeforeMove(fn: () => void | Promise<void>): () => void };
  const request = (token: string, source: unknown = parent) => {
    for (const fn of handlers.get("message") ?? []) fn({ source, data: { tag: "openidea-view", prepareMove: token } });
  };
  return { api, parent, request };
}

it("legacy plugins without a hook acknowledge immediately; other senders cannot ask them to flush", () => {
  const { parent, request } = bridge();
  request("wrong", {});
  expect(parent.postMessage).not.toHaveBeenCalled();
  request("legacy");
  expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { tag: "openidea-view", movePrepared: "legacy", ok: true },
    "*",
  );
});

it("waits for all asynchronous hooks and stops calling a disposed hook", async () => {
  const { api, parent, request } = bridge();
  let finish!: () => void;
  const flush = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const stop = api.onBeforeMove(flush);
  request("pending");
  await Promise.resolve();
  expect(flush).toHaveBeenCalledOnce();
  expect(parent.postMessage).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() =>
    expect(parent.postMessage).toHaveBeenCalledWith({ tag: "openidea-view", movePrepared: "pending", ok: true }, "*"),
  );
  stop();
  parent.postMessage.mockClear();
  request("disposed");
  expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { tag: "openidea-view", movePrepared: "disposed", ok: true },
    "*",
  );
  expect(flush).toHaveBeenCalledOnce();
});

it("rejects a move even when a hook rejects without an Error value", async () => {
  const { api, parent, request } = bridge();
  api.onBeforeMove(() => Promise.reject());
  request("failed");
  await vi.waitFor(() =>
    expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ movePrepared: "failed", ok: false, error: expect.any(String) }),
      "*",
    ),
  );
});

async function frame(doc: Document = document) {
  const element = doc.createElement("iframe");
  element.setAttribute("sandbox", "allow-scripts");
  const loaded = new Promise<void>((resolve) => element.addEventListener("load", () => resolve(), { once: true }));
  doc.body.append(element);
  cleanup.push(() => element.remove());
  await loaded;
  return element;
}

function reply(host: Window, source: Window | null, token: string, ok = true) {
  host.dispatchEvent(
    new MessageEvent("message", {
      source,
      data: { tag: "openidea-view", movePrepared: token, ok, error: ok ? undefined : "checkpoint failed" },
    }),
  );
}

it("accepts only the current frame's matching acknowledgement, then leaves its DOM in place", async () => {
  const guest = await frame();
  const post = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  const settled = vi.fn();
  const prepared = prepareFrameMove(guest).then(settled);
  const token = (post.mock.calls[0]![0] as { prepareMove: string }).prepareMove;
  reply(window, window, token);
  reply(window, guest.contentWindow, "old-token");
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(guest.ownerDocument).toBe(document);
  reply(window, guest.contentWindow, token);
  await prepared;
  expect(settled).toHaveBeenCalledOnce();
  expect(guest.ownerDocument).toBe(document);
  expect(guest.getAttribute("sandbox")).toBe("allow-scripts");
});

it("times out without moving a frame, clears the attempt, and allows a fresh retry", async () => {
  const guest = await frame();
  const post = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  vi.useFakeTimers();
  const prepared = prepareFrameMove(guest);
  const rejected = expect(prepared).rejects.toThrow("did not finish preserving");
  await vi.advanceTimersByTimeAsync(3000);
  await rejected;
  expect(guest.ownerDocument).toBe(document);
  const retry = prepareFrameMove(guest);
  const token = (post.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  reply(window, guest.contentWindow, token);
  await retry;
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels on abort and page reload instead of accepting stale acknowledgements", async () => {
  const guest = await frame();
  const post = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  const controller = new AbortController();
  const first = prepareFrameMove(guest, controller.signal);
  const cancelled = expect(first).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await cancelled;
  const second = prepareFrameMove(guest);
  const reloaded = expect(second).rejects.toThrow("reloaded");
  guest.dispatchEvent(new Event("load"));
  await reloaded;
  const token = (post.mock.lastCall![0] as { prepareMove: string }).prepareMove;
  reply(window, guest.contentWindow, token);
  expect(guest.ownerDocument).toBe(document);
});

it("uses the popup's own bridge and rejects an acknowledgement delivered to the former parent", async () => {
  const popup = await frame();
  const host = popup.contentWindow!;
  new Function("window", "document", popupSource)(host, host.document);
  cleanup.push(registerFrameDocument(host.document));
  const guest = await frame(host.document);
  const post = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  const settled = vi.fn();
  const prepared = prepareFrameMove(guest).then(settled);
  const token = (post.mock.calls[0]![0] as { prepareMove: string }).prepareMove;
  reply(window, guest.contentWindow, token);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  reply(host, guest.contentWindow, token);
  await prepared;
  expect(settled).toHaveBeenCalledOnce();
  expect(guest.ownerDocument).toBe(host.document);
});
