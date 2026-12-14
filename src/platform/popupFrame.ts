interface PopupFrameBridge {
  post(frame: HTMLIFrameElement, message: unknown, transfer: Transferable[]): void;
}

type PopupWindow = Window & { __openideaToolWindowBridge?: PopupFrameBridge };
type FrameBinding = { attach(host: Window): void; detach(host: Window): void };

const documents = new Map<Document, number>();
const bindings = new Set<FrameBinding>();

/** Register before moving a panel: its frame can reload and send ready immediately. */
export function registerFrameDocument(doc: Document): () => void {
  const host = doc.defaultView;
  if (!host || doc === document) return () => {};
  const count = documents.get(doc) ?? 0;
  documents.set(doc, count + 1);
  if (!count) for (const binding of bindings) binding.attach(host);
  let live = true;
  return () => {
    if (!live) return;
    live = false;
    const remaining = (documents.get(doc) ?? 1) - 1;
    if (remaining) documents.set(doc, remaining);
    else {
      documents.delete(doc);
      for (const binding of bindings) binding.detach(host);
    }
  };
}

/** Receive only from this frame in the document that currently contains it. */
export function bindFrameMessages(
  frame: HTMLIFrameElement | null | (() => HTMLIFrameElement | null),
  receive: (event: MessageEvent) => void,
): () => void {
  if (!frame) return () => {};
  const currentFrame = typeof frame === "function" ? frame : () => frame;
  const hosts = new Map<Window, (event: MessageEvent) => void>();
  const binding: FrameBinding = {
    attach(host) {
      if (hosts.has(host)) return;
      const onMessage = (event: MessageEvent) => {
        const target = currentFrame();
        if (target?.isConnected && event.source === target.contentWindow && host === target.ownerDocument.defaultView)
          receive(event);
      };
      hosts.set(host, onMessage);
      host.addEventListener("message", onMessage);
    },
    detach(host) {
      const onMessage = hosts.get(host);
      if (!onMessage) return;
      hosts.delete(host);
      host.removeEventListener("message", onMessage);
    },
  };
  bindings.add(binding);
  binding.attach(window);
  for (const doc of documents.keys()) {
    if (doc.defaultView) binding.attach(doc.defaultView);
  }
  return () => {
    bindings.delete(binding);
    for (const host of hosts.keys()) binding.detach(host);
  };
}

/** Keep the sender equal to the frame's parent after adopting it into a popup. */
export function postToFrame(frame: HTMLIFrameElement | null, message: unknown, transfer: Transferable[] = []): void {
  if (!frame?.isConnected) return;
  const host = frame.ownerDocument.defaultView as PopupWindow | null;
  if (host === window) {
    if (transfer.length) frame.contentWindow?.postMessage(message, "*", transfer);
    else frame.contentWindow?.postMessage(message, "*");
  } else host?.__openideaToolWindowBridge?.post(frame, message, transfer);
}

/** Preserve a plugin's transient state while its current parent can still exchange messages with it. */
export function prepareFrameMove(frame: HTMLIFrameElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || !frame.isConnected) {
      reject(new DOMException("The tool window move was cancelled", "AbortError"));
      return;
    }
    const token = crypto.randomUUID();
    let done = false;
    let stop = () => {};
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      stop();
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      frame.removeEventListener("load", reload);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(new DOMException("The tool window move was cancelled", "AbortError"));
    const reload = () => finish(new Error("The plugin page reloaded before preserving its view. Try again."));
    stop = bindFrameMessages(frame, (event) => {
      const message = event.data;
      if (message?.tag !== "openidea-view" || message.movePrepared !== token) return;
      finish(
        message.ok === true ? undefined : new Error(String(message.error || "The plugin could not preserve its view.")),
      );
    });
    signal?.addEventListener("abort", abort, { once: true });
    frame.addEventListener("load", reload, { once: true });
    const timer = window.setTimeout(
      () => finish(new Error("The plugin did not finish preserving its view. Try again.")),
      3000,
    );
    try {
      postToFrame(frame, { tag: "openidea-view", prepareMove: token });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
