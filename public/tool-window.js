/* global document, window */
// Calls must run in this realm: sandboxed frames accept messages only from their parent.
Object.defineProperty(window, "__openideaToolWindowBridge", {
  value: Object.freeze({
    post(frame, message, transfer = []) {
      if (!frame || frame.ownerDocument !== document || frame.localName !== "iframe" || !frame.isConnected) return;
      frame.contentWindow?.postMessage(message, "*", transfer);
    },
  }),
});
