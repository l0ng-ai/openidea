import { afterEach, expect, it, vi } from "vitest";
import { Channel, invoke, setInvokeRoute } from "./tauriCore";

afterEach(() => {
  setInvokeRoute(null);
  vi.unstubAllGlobals();
});

it("lets a route answer a streaming command without a Tauri runtime", async () => {
  // Callers fall back at once where nobody can answer.
  expect(() => new Channel<string>()).toThrow();
  setInvokeRoute((_, args) => Promise.resolve((args as { onEvent: unknown }).onEvent === onEvent));
  const onEvent = new Channel<string>();
  onEvent.onmessage = () => {};
  await expect(invoke("stream", { onEvent })).resolves.toBe(true);
});

it("receives the runtime's messages in order", () => {
  let send!: (message: { index: number; message: string }) => void;
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: (callback: typeof send) => {
      send = callback;
      return 7;
    },
  });
  const received: string[] = [];
  const channel = new Channel<string>((message) => received.push(message));
  send({ index: 1, message: "b" });
  send({ index: 0, message: "a" });
  expect(channel).toBeInstanceOf(Channel);
  expect(channel.id).toBe(7);
  expect(received).toEqual(["a", "b"]);
});
