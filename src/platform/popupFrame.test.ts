import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { bindFrameMessages, postToFrame, registerFrameDocument } from "./popupFrame";

const source = readFileSync("public/tool-window.js", "utf8");
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  vi.restoreAllMocks();
});

function frame(doc: Document = document) {
  const element = doc.createElement("iframe");
  element.setAttribute("sandbox", "allow-scripts");
  doc.body.append(element);
  cleanup.push(() => element.remove());
  return element;
}

function popup() {
  const element = frame();
  const host = element.contentWindow!;
  const doc = host.document;
  // jsdom validates routing here; the browser test verifies the sender's realm.
  new Function("window", "document", source)(host, doc);
  return { host, doc };
}

function send(host: Window, source: Window | null, text: string) {
  host.dispatchEvent(new MessageEvent("message", { source, data: { text } }));
}

it("follows a frame across popup moves and accepts neither another frame nor the former parent", () => {
  const guest = frame();
  const other = frame();
  const receive = vi.fn();
  const stop = bindFrameMessages(guest, receive);
  cleanup.push(stop);
  send(window, guest.contentWindow, "docked");
  expect(receive).toHaveBeenCalledTimes(1);
  send(window, other.contentWindow, "wrong frame");
  expect(receive).toHaveBeenCalledTimes(1);

  const { host, doc } = popup();
  const unregister = registerFrameDocument(doc);
  cleanup.push(unregister);
  doc.body.append(guest);
  send(host, guest.contentWindow, "first ready");
  expect(receive).toHaveBeenCalledTimes(2);
  send(window, guest.contentWindow, "former parent");
  send(host, other.contentWindow, "other source");
  expect(receive).toHaveBeenCalledTimes(2);

  document.body.append(guest);
  send(host, guest.contentWindow, "stale popup");
  send(window, guest.contentWindow, "redocked");
  expect(receive).toHaveBeenCalledTimes(3);
  stop();
  send(window, guest.contentWindow, "after disposal");
  expect(receive).toHaveBeenCalledTimes(3);
});

it("registers new bindings in an existing popup once and removes closed popup listeners", () => {
  const { host, doc } = popup();
  const unregister = registerFrameDocument(doc);
  const unregisterAgain = registerFrameDocument(doc);
  cleanup.push(unregister, unregisterAgain);
  const guest = frame(doc);
  const receive = vi.fn();
  cleanup.push(bindFrameMessages(guest, receive));
  send(host, guest.contentWindow, "once");
  expect(receive).toHaveBeenCalledTimes(1);
  unregister();
  unregister();
  send(host, guest.contentWindow, "still registered");
  expect(receive).toHaveBeenCalledTimes(2);
  unregisterAgain();
  send(host, guest.contentWindow, "closed popup");
  expect(receive).toHaveBeenCalledTimes(2);
});

it("routes replies and transferables through the popup's own helper and switches back when docked", () => {
  const { host, doc } = popup();
  const guest = frame();
  const docked = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  const message = { tag: "openidea-view", text: "docked" };
  postToFrame(guest, message);
  expect(docked).toHaveBeenLastCalledWith(message, "*");

  doc.body.append(guest);
  const detached = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  const buffer = new ArrayBuffer(2);
  const transfer = [buffer];
  postToFrame(guest, { bytes: buffer }, transfer);
  expect(detached).toHaveBeenLastCalledWith({ bytes: buffer }, "*", transfer);

  const bridge = (
    host as Window & {
      __openideaToolWindowBridge: { post(frame: HTMLIFrameElement, message: unknown): void };
    }
  ).__openideaToolWindowBridge;
  expect(Object.isFrozen(bridge)).toBe(true);
  const invalid = frame();
  bridge.post(invalid, { text: "wrong owner" });
  expect(detached).toHaveBeenCalledTimes(1);

  document.body.append(guest);
  const redocked = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  postToFrame(guest, message);
  expect(redocked).toHaveBeenLastCalledWith(message, "*");
  expect(guest.getAttribute("sandbox")).toBe("allow-scripts");
});

it("does not send from the wrong realm when a popup helper is missing or the frame was removed", () => {
  const container = frame();
  const guest = frame(container.contentWindow!.document);
  const post = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  postToFrame(guest, { text: "no helper" });
  expect(post).not.toHaveBeenCalled();
  document.body.append(guest);
  const docked = vi.spyOn(guest.contentWindow!, "postMessage").mockImplementation(() => {});
  guest.remove();
  postToFrame(guest, { text: "removed" });
  expect(docked).not.toHaveBeenCalled();
});

it("accepts messages in a detached frame only from its current parent", () => {
  const { host, doc } = popup();
  const guest = frame(doc).contentWindow!;
  const bridge = readFileSync("src/features/plugins/views/frame-bridge.js", "utf8");
  new Function("window", "document", "const boot = " + bridge + "\nboot(null);")(guest, guest.document);
  const receive = vi.fn();
  (guest as Window & { openidea: { onMessage(fn: (text: string) => void): void } }).openidea.onMessage(receive);
  const data = { tag: "openidea-view", text: "reply" };
  guest.dispatchEvent(new MessageEvent("message", { source: window, data }));
  expect(receive).not.toHaveBeenCalled();
  guest.dispatchEvent(new MessageEvent("message", { source: host, data }));
  expect(receive).toHaveBeenCalledExactlyOnceWith("reply");
});
