export const PREVIEW_SOURCE_EDIT_DELAY = 500;

/** Yield to browser tasks without the nested setTimeout minimum delay. */
export async function yieldPreviewWork(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const channel = new MessageChannel();
    const cleanup = () => {
      channel.port1.close();
      channel.port2.close();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    channel.port1.onmessage = () => {
      cleanup();
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
    channel.port2.postMessage(null);
  });
  signal.throwIfAborted();
}
