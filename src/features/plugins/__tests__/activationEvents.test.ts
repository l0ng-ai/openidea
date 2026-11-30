import { afterEach, describe, expect, it, vi } from "vitest";
import { useEditorRegistry } from "@/editor/api";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { trackActivationEvents } from "../bridge";

afterEach(() => {
  setPluginsBackend(null);
  useEditorRegistry.setState({ active: null });
});

describe("activation events", () => {
  it("fires on-language when the open file's language is recognized later", () => {
    const backend = createMemoryPluginsBackend();
    const activationEvent = vi.spyOn(backend, "activationEvent");
    setPluginsBackend(backend);
    const ctx = (language: string) => ({ active: { ctx: { path: "/p/page.twig", language } } }) as never;
    useEditorRegistry.setState(ctx("plaintext"));
    const stop = trackActivationEvents();
    // A remote server redetects the file once it has the plugin's language.
    useEditorRegistry.setState(ctx("twig"));
    stop();
    expect(activationEvent.mock.calls.filter(([kind]) => kind === "language").map(([, arg]) => arg)).toEqual([
      "plaintext",
      "twig",
    ]);
  });
});
