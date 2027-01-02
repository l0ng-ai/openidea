import { expect, it, vi } from "vitest";
import { lazyComponent } from "@/ui/lazy";

it("does not start loading a prefetched view after feature disposal", async () => {
  // Register first so the next idle callback would load this view.
  const load = vi.fn(async () => () => null);
  lazyComponent(load, { prefetch: true });
  const { activateFeaturesInStages, featuresReady } = await import("./index");
  const idle: Array<() => void> = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => idle.push(run));
  const start = (run: () => void) => {
    run();
    return () => {};
  };
  try {
    const dispose = activateFeaturesInStages({ interactive: start, background: start });
    await featuresReady();
    dispose();

    expect(idle.length).toBeGreaterThan(0);
    for (const run of idle.slice()) run();
    expect(load).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
}, 60_000);
